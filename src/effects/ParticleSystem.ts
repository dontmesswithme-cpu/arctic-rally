import * as THREE from 'three';
import { ShaderUniformBus } from '@rendering/ShaderUniformBus';
import { ParticleRingPool } from '@perf/ObjectPool';
import { SURFACE_IDS } from '@world/SectorTypes';
import type { RallyCar } from '@vehicle/RallyCar';

const SNOW_COUNT = 260;
const SPARK_COUNT = 120;

const SNOW_VERT = /* glsl */ `
  attribute float aSize;
  attribute float aAlpha;
  attribute vec3 aColor;
  varying float vAlpha;
  varying vec3 vColor;
  void main() {
    vAlpha = aAlpha;
    vColor = aColor;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = clamp(aSize * (340.0 / max(1.0, -mvPos.z)), 0.0, 96.0);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const SNOW_FRAG = /* glsl */ `
  uniform float uParticlesEnabled;
  varying float vAlpha;
  varying vec3 vColor;
  void main() {
    if (uParticlesEnabled < 0.5 || vAlpha <= 0.005) discard;
    float d = length(gl_PointCoord - 0.5) * 2.0;
    float soft = 1.0 - smoothstep(0.15, 1.0, d);
    gl_FragColor = vec4(vColor, soft * soft * vAlpha);
  }
`;

const SPARK_VERT = /* glsl */ `
  attribute float aSize;
  attribute float aAlpha;
  varying float vAlpha;
  void main() {
    vAlpha = aAlpha;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = clamp(aSize * (260.0 / max(1.0, -mvPos.z)), 0.0, 48.0);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const SPARK_FRAG = /* glsl */ `
  uniform float uParticlesEnabled;
  varying float vAlpha;
  void main() {
    if (uParticlesEnabled < 0.5 || vAlpha <= 0.005) discard;
    float d = length(gl_PointCoord - 0.5) * 2.0;
    float core = 1.0 - smoothstep(0.0, 1.0, d);
    // HDR > 3.5 emissive orange-yellow so Selective HDR Bloom catches sparks cleanly
    vec3 hdrSpark = mix(vec3(3.8, 1.2, 0.2), vec3(5.2, 3.6, 1.4), core);
    gl_FragColor = vec4(hdrSpark, core * vAlpha);
  }
`;

const tmpWheelPos = new THREE.Vector3();
const tmpCarVel = new THREE.Vector3();

/**
 * Pooled Four-Wheel Snow Plumes, Ice Chips & HDR Wall-Scrape Sparks.
 * Backed by Phase 3 Step 7 ParticleRingPool (zero GC allocations, skips idle GPU uploads & draws).
 */
export class ParticleSystem {
  readonly snowPoints: THREE.Points;
  readonly sparkPoints: THREE.Points;
  private readonly snowPool: ParticleRingPool;
  private readonly sparkPool: ParticleRingPool;
  private readonly snowMat: THREE.ShaderMaterial;
  private readonly sparkMat: THREE.ShaderMaterial;
  private snowAccum = 0;

  constructor(scene: THREE.Scene) {
    this.snowPool = new ParticleRingPool(SNOW_COUNT, true);
    this.sparkPool = new ParticleRingPool(SPARK_COUNT, false);

    this.snowMat = new THREE.ShaderMaterial({
      vertexShader: SNOW_VERT,
      fragmentShader: SNOW_FRAG,
      uniforms: {
        uParticlesEnabled: ShaderUniformBus.uParticlesEnabled,
      },
      transparent: true,
      depthWrite: false,
    });

    this.sparkMat = new THREE.ShaderMaterial({
      vertexShader: SPARK_VERT,
      fragmentShader: SPARK_FRAG,
      uniforms: {
        uParticlesEnabled: ShaderUniformBus.uParticlesEnabled,
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    });

    this.snowPoints = new THREE.Points(this.snowPool.geo, this.snowMat);
    this.snowPoints.name = 'Wheel_Snow_Particles';
    this.snowPoints.frustumCulled = false;
    this.snowPoints.renderOrder = 4;

    this.sparkPoints = new THREE.Points(this.sparkPool.geo, this.sparkMat);
    this.sparkPoints.name = 'Wall_Scrape_Sparks';
    this.sparkPoints.frustumCulled = false;
    this.sparkPoints.renderOrder = 5;

    scene.add(this.snowPoints, this.sparkPoints);
  }

  /** Emits a directional burst of HDR orange-yellow wall-scrape sparks. */
  emitSparks(origin: THREE.Vector3, baseVel: THREE.Vector3, strength: number): void {
    if (ShaderUniformBus.uParticlesEnabled.value < 0.5) return;
    const burst = Math.max(8, Math.min(28, Math.round(strength * 28)));
    for (let i = 0; i < burst; i++) {
      this.sparkPool.spawn(
        origin.x + (Math.random() - 0.5) * 0.6,
        origin.y + 0.25 + (Math.random() - 0.5) * 0.35,
        origin.z + (Math.random() - 0.5) * 0.6,
        baseVel.x * 0.35 + (Math.random() - 0.5) * 9.0,
        2.0 + Math.random() * 5.5,
        baseVel.z * 0.35 + (Math.random() - 0.5) * 9.0,
        0.25 + Math.random() * 0.4,
        0.24 + Math.random() * 0.22,
        1.0,
      );
    }
  }

  update(dt: number, car: RallyCar): void {
    const enabled = ShaderUniformBus.uParticlesEnabled.value >= 0.5;
    if (!enabled) {
      this.snowPoints.visible = false;
      this.sparkPoints.visible = false;
      return;
    }

    const vt = car.getTelemetry();
    car.getLinearVelocity(tmpCarVel);
    const speed = tmpCarVel.length();

    // Emit snow plumes / ice chips from grounded wheels scaled by speed, slip, and surface type
    if (speed > 1.2) {
      this.snowAccum += dt;
      const emitInterval = Math.max(0.018, 0.065 - speed * 0.0012);
      if (this.snowAccum >= emitInterval) {
        this.snowAccum = 0;
        for (let i = 0; i < 4; i++) {
          const w = vt.wheels[i];
          if (!w.grounded) continue;
          const isPowder = w.surfaceId === SURFACE_IDS.DEEP_POWDER;
          const isIce = w.surfaceId === SURFACE_IDS.GLARE_ICE;
          const isTarmac = w.surfaceId === SURFACE_IDS.WET_TARMAC;
          const count = isPowder ? 2 : 1;
          car.rig.wheels[i].getWorldPosition(tmpWheelPos);

          const cr = isIce ? 0.68 : isTarmac ? 0.55 : 0.76;
          const cg = isIce ? 0.86 : isTarmac ? 0.6 : 0.8;
          const cb = isIce ? 0.98 : isTarmac ? 0.66 : 0.86;
          const baseAlpha = isPowder ? 0.52 : isIce ? 0.72 : isTarmac ? 0.22 : 0.38;

          for (let c = 0; c < count; c++) {
            const kick = 0.25 + Math.min(0.65, w.slipRatio * 0.45);
            this.snowPool.spawn(
              tmpWheelPos.x + (Math.random() - 0.5) * 0.36,
              tmpWheelPos.y - 0.2 + Math.random() * 0.16,
              tmpWheelPos.z + (Math.random() - 0.5) * 0.36,
              -tmpCarVel.x * 0.18 + (Math.random() - 0.5) * (2.6 + kick * 2.0),
              (isPowder ? 2.8 : 1.7) + Math.random() * (speed * 0.08 + kick * 1.4),
              -tmpCarVel.z * 0.18 + (Math.random() - 0.5) * (2.6 + kick * 2.0),
              isPowder ? 0.9 + Math.random() * 0.65 : isIce ? 0.45 + Math.random() * 0.3 : 0.65 + Math.random() * 0.4,
              isPowder ? 1.55 + Math.random() * 1.15 : isIce ? 0.45 + Math.random() * 0.35 : isTarmac ? 0.85 : 1.05 + Math.random() * 0.6,
              baseAlpha,
              cr,
              cg,
              cb,
            );
          }
        }
      }
    }

    // Hide empty point clouds so idle cars emit zero particle draw calls
    const aliveSnow = this.snowPool.step(dt, -3.2, 1.35);
    const aliveSparks = this.sparkPool.step(dt, -14.0, 0.35);
    this.snowPoints.visible = aliveSnow > 0;
    this.sparkPoints.visible = aliveSparks > 0;
  }

  getActiveCounts(): { snow: number; sparks: number } {
    return {
      snow: this.snowPool.getActiveCount(),
      sparks: this.sparkPool.getActiveCount(),
    };
  }

  dispose(): void {
    this.snowPoints.removeFromParent();
    this.sparkPoints.removeFromParent();
    this.snowPool.dispose();
    this.sparkPool.dispose();
    this.snowMat.dispose();
    this.sparkMat.dispose();
  }
}
