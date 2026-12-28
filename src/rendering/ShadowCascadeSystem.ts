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
  // Cascade 0: crisp near-car & wheel shadows (60 Hz)
  {
    label: 'C0_Near',
    halfSize: 28,
    mapSize: 2048,
    intensity: 1.2,
    shadowIntensity: 0.92,
    bias: -0.00035,
    normalBias: 0.045,
    depthSpan: 220,
    updateEveryNFrames: 1,
    moveThresholdM: 0,
  },
  // Cascade 1: mid-range pines, snowbanks, tunnels & town (30 Hz)
  {
    label: 'C1_Mid',
    halfSize: 95,
    mapSize: 1024,
    intensity: 0.72,
    shadowIntensity: 0.85,
    bias: -0.0006,
    normalBias: 0.14,
    depthSpan: 420,
    updateEveryNFrames: 2,
    moveThresholdM: 0,
  },
  // Cascade 2: far ridge & skyline silhouettes (cached, >25 m travel)
  {
    label: 'C2_Far',
    halfSize: 280,
    mapSize: 1024,
    intensity: 0.43,
    shadowIntensity: 0.75,
    bias: -0.001,
    normalBias: 0.35,
    depthSpan: 800,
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

    // Configure renderer for PCFSoftShadowMap with manual tiered cascade caching
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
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
      for (const c of this.cascades) {
        c.light.shadow.intensity = enabled ? c.config.shadowIntensity : 0.0;
        if (enabled) c.initialized = false;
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

      let shouldUpdate = !entry.initialized;
      if (!shouldUpdate) {
        if (cfg.updateEveryNFrames > 0) {
          shouldUpdate = this.frameIndex % cfg.updateEveryNFrames === 0;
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
      const texelSize = (cfg.halfSize * 2) / cfg.mapSize;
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

  getActiveCascadeCount(): number {
    return this.cascades.length;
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
