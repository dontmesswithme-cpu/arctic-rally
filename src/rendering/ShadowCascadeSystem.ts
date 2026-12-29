import * as THREE from 'three';

export interface CascadeConfig {
  label: string;
  halfSize: number;
  mapSize: number;
  intensity: number;
  shadowIntensity: number;
  bias: number;
  normalBias: number;
  depthSpan: number;
  updateEveryNFrames: number;
  moveThresholdM: number;
}

const DEFAULT_CASCADES: readonly CascadeConfig[] = [
  // Cascade 0: razor-sharp Ultra car, wheel & near-track shadows (4096px, 60 Hz)
  {
    label: 'C0_Near',
    halfSize: 64,
    mapSize: 4096,
    intensity: 1.2,
    shadowIntensity: 0.94,
    bias: -0.00032,
    normalBias: 0.06,
    depthSpan: 1100,
    updateEveryNFrames: 1,
    moveThresholdM: 0,
  },
  // Cascade 1: crisp mid-range pines, snowbanks, tunnels & town (2048px, 60 Hz)
  {
    label: 'C1_Mid',
    halfSize: 475,
    mapSize: 2048,
    intensity: 0.72,
    shadowIntensity: 0.88,
    bias: -0.00065,
    normalBias: 0.28,
    depthSpan: 2100,
    updateEveryNFrames: 1,
    moveThresholdM: 0,
  },
  // Cascade 2: far ridge & valley silhouettes (2048px, refreshed every 25 m)
  {
    label: 'C2_Far',
    halfSize: 1400,
    mapSize: 2048,
    intensity: 0.43,
    shadowIntensity: 0.78,
    bias: -0.001,
    normalBias: 0.65,
    depthSpan: 4000,
    updateEveryNFrames: 0,
    moveThresholdM: 25,
  },
];

// Pre-allocated scratch math (zero hot-loop allocations)
const lightRight = new THREE.Vector3();
const lightUp = new THREE.Vector3();
const tmpFocus = new THREE.Vector3();
const tmpForward = new THREE.Vector3();
const worldUp = new THREE.Vector3(0, 1, 0);

interface CascadeEntry {
  config: CascadeConfig;
  light: THREE.DirectionalLight;
  anchor: THREE.Vector3;
  initialized: boolean;
}

/**
 * 3-Tier Texel-Snapped Cascaded Shadow Map System (Phase 2 Step 6):
 * - Cascade 0 (2048x2048, ±28m): 60 Hz near-car shadows
 * - Cascade 1 (1024x1024, ±95m): 30 Hz mid-range shadows
 * - Cascade 2 (1024x1024, ±280m): Cached, refreshes only after >25 m travel
 *
 * Uses Three.js native DirectionalLightShadow.intensity (0.0 / cfg.shadowIntensity)
 * so toggling uCSMEnabled never triggers WebGL2 shader recompilation.
 */
export class ShadowCascadeSystem {
  private readonly cascades: CascadeEntry[] = [];
  private readonly sunDir = new THREE.Vector3();
  private frameIndex = 0;
  private lastEnabled = true;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    sunDirection: THREE.Vector3,
    sunColor = 0xffcb99,
  ) {
    this.sunDir.copy(sunDirection).normalize();

    // Build orthonormal basis aligned with sun direction for texel snapping
    lightRight.crossVectors(worldUp, this.sunDir).normalize();
    if (lightRight.lengthSq() < 0.001) lightRight.set(1, 0, 0);
    lightUp.crossVectors(this.sunDir, lightRight).normalize();

    // Configure renderer for PCFShadowMap (PCFSoftShadowMap removed in Three.js r187)
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;

    for (const cfg of DEFAULT_CASCADES) {
      const light = new THREE.DirectionalLight(sunColor, cfg.intensity);
      light.name = `CSM_${cfg.label}`;
      light.castShadow = true;
      light.shadow.mapSize.set(cfg.mapSize, cfg.mapSize);
      light.shadow.bias = cfg.bias;
      light.shadow.normalBias = cfg.normalBias;
      light.shadow.intensity = cfg.shadowIntensity;
      light.shadow.autoUpdate = false;

      const cam = light.shadow.camera;
      cam.left = -cfg.halfSize;
      cam.right = cfg.halfSize;
      cam.top = cfg.halfSize;
      cam.bottom = -cfg.halfSize;
      cam.near = 1;
      cam.far = cfg.depthSpan;
      cam.updateProjectionMatrix();

      scene.add(light);
      scene.add(light.target);

      this.cascades.push({
        config: cfg,
        light,
        anchor: new THREE.Vector3(99999, 99999, 99999),
        initialized: false,
      });
    }
  }

  /**
   * Updates cascade light frustums using texel-snapped targets and tiered caching rules.
   * Note: Three.js r187 DirectionalLightShadow uses renderer.shadowMap.needsUpdate +
   * per-light shadow.needsUpdate. We toggle light.shadow.needsUpdate selectively per tier.
   */
  update(carPos: THREE.Vector3, camera: THREE.Camera, enabled: boolean): void {
    if (enabled !== this.lastEnabled) {
      this.lastEnabled = enabled;
      for (let i = 0; i < this.cascades.length; i++) {
        const c = this.cascades[i];
        const active = enabled && !(this.lowSpecMode && i > 0);
        c.light.castShadow = active;
        c.light.shadow.intensity = active ? c.config.shadowIntensity : 0.0;
        if (active) c.initialized = false;
      }
      if (!enabled) {
        this.renderer.shadowMap.needsUpdate = false;
        return;
      }
    }

    if (!enabled) return;

    camera.getWorldDirection(tmpForward);
    let anyNeedsUpdate = false;

    for (let i = 0; i < this.cascades.length; i++) {
      const entry = this.cascades[i];
      const cfg = entry.config;

      if (this.lowSpecMode && i > 0) {
        entry.light.castShadow = false;
        entry.light.shadow.intensity = 0.0;
        entry.light.shadow.needsUpdate = false;
        continue;
      } else if (enabled) {
        entry.light.castShadow = true;
        entry.light.shadow.intensity = cfg.shadowIntensity;
      }

      let shouldUpdate = !entry.initialized;
      if (!shouldUpdate) {
        const updateEvery = this.lowSpecMode && i === 0 ? 2 : cfg.updateEveryNFrames;
        if (updateEvery > 0) {
          shouldUpdate = this.frameIndex % updateEvery === 0;
        } else if (cfg.moveThresholdM > 0) {
          shouldUpdate = entry.anchor.distanceToSquared(carPos) > cfg.moveThresholdM * cfg.moveThresholdM;
        }
      }

      if (!shouldUpdate) {
        entry.light.shadow.needsUpdate = false;
        continue;
      }

      // Bias cascade center slightly ahead along view direction
      const forwardBias = i === 0 ? 10 : i === 1 ? 38 : 110;
      tmpFocus.copy(carPos).addScaledVector(tmpForward, forwardBias);

      // Snap target onto light-space texel grid to eliminate shadow edge swimming
      const activeMapSize = entry.light.shadow.mapSize.x || cfg.mapSize;
      const texelSize = (cfg.halfSize * 2) / activeMapSize;
      const projX = Math.round(tmpFocus.dot(lightRight) / texelSize) * texelSize;
      const projY = Math.round(tmpFocus.dot(lightUp) / texelSize) * texelSize;
      const projZ = tmpFocus.dot(this.sunDir);

      tmpFocus
        .copy(lightRight)
        .multiplyScalar(projX)
        .addScaledVector(lightUp, projY)
        .addScaledVector(this.sunDir, projZ);

      entry.light.target.position.copy(tmpFocus);
      entry.light.position.copy(tmpFocus).addScaledVector(this.sunDir, cfg.depthSpan * 0.5);
      entry.light.target.updateMatrixWorld();
      entry.light.updateMatrixWorld();

      entry.light.shadow.needsUpdate = true;
      entry.anchor.copy(carPos);
      entry.initialized = true;
      anyNeedsUpdate = true;
    }

    if (anyNeedsUpdate) {
      this.renderer.shadowMap.needsUpdate = true;
    }

    this.frameIndex++;
  }

  private lowSpecMode = false;

  setLowSpecMode(enabled: boolean): void {
    this.lowSpecMode = enabled;
    for (let i = 0; i < this.cascades.length; i++) {
      const entry = this.cascades[i];
      if (i === 0) {
        const targetSize = enabled ? 1024 : entry.config.mapSize;
        if (entry.light.shadow.mapSize.x !== targetSize) {
          entry.light.shadow.mapSize.set(targetSize, targetSize);
          entry.light.shadow.map?.dispose();
          entry.light.shadow.map = null;
          entry.initialized = false;
        }
        entry.light.castShadow = this.lastEnabled;
      } else if (enabled) {
        entry.light.castShadow = false;
        entry.light.shadow.map?.dispose();
        entry.light.shadow.map = null;
        entry.light.shadow.intensity = 0.0;
        continue;
      } else {
        entry.light.castShadow = this.lastEnabled;
      }
      entry.light.shadow.intensity = !this.lastEnabled ? 0.0 : entry.config.shadowIntensity;
      if (!enabled) entry.initialized = false;
    }
  }

  isLowSpecMode(): boolean {
    return this.lowSpecMode;
  }

  getActiveCascadeCount(): number {
    return this.lowSpecMode ? Math.min(1, this.cascades.length) : this.cascades.length;
  }

  dispose(): void {
    for (const entry of this.cascades) {
      entry.light.shadow.dispose();
      entry.light.target.removeFromParent();
      entry.light.removeFromParent();
    }
    this.cascades.length = 0;
  }
}
