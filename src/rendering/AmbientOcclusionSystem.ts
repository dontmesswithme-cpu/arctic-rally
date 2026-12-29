import * as THREE from 'three';
import { ShaderUniformBus } from '@rendering/ShaderUniformBus';
import type { RallyCar } from '@vehicle/RallyCar';

const CONTACT_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const CAR_AO_FRAG = /* glsl */ `
  uniform float uAOEnabled;
  uniform float uStrength;
  varying vec2 vUv;
  void main() {
    if (uAOEnabled < 0.5 || uStrength <= 0.001) discard;
    // Rounded-box soft contact shadow matching 4.35m (L) x 1.88m (W) rally chassis
    vec2 p = abs(vUv * 2.0 - 1.0);
    vec2 b = vec2(0.42, 0.58); // inner flat dark core
    vec2 q = max(p - b, vec2(0.0));
    float d = length(q) / 0.48;
    float alpha = (1.0 - smoothstep(0.0, 1.0, d)) * uStrength;
    // Subtle cold steel-blue ambient shadow tint (never pure harsh black on snow)
    gl_FragColor = vec4(0.06, 0.11, 0.19, alpha);
  }
`;

const RADIAL_AO_FRAG = /* glsl */ `
  uniform float uAOEnabled;
  uniform float uOpacity;
  varying vec2 vUv;
  void main() {
    if (uAOEnabled < 0.5) discard;
    float d = length(vUv * 2.0 - 1.0);
    float alpha = (1.0 - smoothstep(0.15, 1.0, d));
    alpha = alpha * alpha * uOpacity;
    gl_FragColor = vec4(0.06, 0.10, 0.18, alpha);
  }
`;

const tmpPos = new THREE.Vector3();
const tmpQuat = new THREE.Quaternion();
const tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');

/**
 * Dynamic Car Contact Shadow + Shared Static Grounding AO System (Phase 2 Step 4).
 * Uses ShaderUniformBus.uAOEnabled directly for O(1) live toggling with zero shader recompiles.
 */
export class AmbientOcclusionSystem {
  readonly carDecal: THREE.Mesh;
  private readonly carDecalGeo: THREE.PlaneGeometry;
  private readonly carDecalMat: THREE.ShaderMaterial;
  private readonly radialAOMat: THREE.ShaderMaterial;
  private readonly disposables: Array<{ dispose(): void }> = [];

  constructor(scene: THREE.Scene) {
    this.carDecalGeo = new THREE.PlaneGeometry(2.75, 5.15);
    this.carDecalGeo.rotateX(-Math.PI / 2);

    this.carDecalMat = new THREE.ShaderMaterial({
      vertexShader: CONTACT_VERT,
      fragmentShader: CAR_AO_FRAG,
      uniforms: {
        uAOEnabled: ShaderUniformBus.uAOEnabled,
        uStrength: { value: 0.58 },
      },
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    this.carDecal = new THREE.Mesh(this.carDecalGeo, this.carDecalMat);
    this.carDecal.name = 'Car_ContactAO';
    this.carDecal.renderOrder = 1;
    scene.add(this.carDecal);

    this.radialAOMat = new THREE.ShaderMaterial({
      vertexShader: CONTACT_VERT,
      fragmentShader: RADIAL_AO_FRAG,
      uniforms: {
        uAOEnabled: ShaderUniformBus.uAOEnabled,
        uOpacity: { value: 0.44 },
      },
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });

    this.disposables.push(this.carDecalGeo, this.carDecalMat, this.radialAOMat);
  }

  /** Builds a single InstancedMesh grounding AO skirt layer from world transforms. */
  createStaticAOLayer(
    matrices: THREE.Matrix4[],
    targetGroup: THREE.Group,
    unitSize = 1.0,
  ): THREE.InstancedMesh | null {
    if (matrices.length === 0) return null;
    const geo = new THREE.PlaneGeometry(unitSize, unitSize);
    geo.rotateX(-Math.PI / 2);
    const inst = new THREE.InstancedMesh(geo, this.radialAOMat, matrices.length);
    for (let i = 0; i < matrices.length; i++) {
      inst.setMatrixAt(i, matrices[i]);
    }
    inst.instanceMatrix.needsUpdate = true;
    inst.renderOrder = 1;
    targetGroup.add(inst);
    this.disposables.push(geo);
    return inst;
  }

  /**
   * Aligns the car contact shadow decal directly beneath the chassis onto the ground height,
   * scaling opacity and spread dynamically with suspension clearance (fades cleanly on jumps).
   */
  update(car: RallyCar, sampleHeight: (x: number, z: number) => number): void {
    const enabled = ShaderUniformBus.uAOEnabled.value >= 0.5;
    if (!enabled) {
      this.carDecal.visible = false;
      return;
    }

    car.getWorldPosition(tmpPos);
    car.getWorldQuaternion(tmpQuat);
    tmpEuler.setFromQuaternion(tmpQuat, 'YXZ');

    const groundY = sampleHeight(tmpPos.x, tmpPos.z);
    const clearance = Math.max(0, tmpPos.y - 0.56 - groundY);
    const fade = 1.0 - THREE.MathUtils.clamp(clearance / 3.2, 0, 1);

    if (fade <= 0.01) {
      this.carDecal.visible = false;
      return;
    }

    this.carDecal.visible = true;
    this.carDecal.position.set(tmpPos.x, groundY + 0.045, tmpPos.z);

    // Estimate local ground pitch/roll lightly from finite differences so shadow hugs slopes
    const hL = sampleHeight(tmpPos.x - 1.0, tmpPos.z);
    const hR = sampleHeight(tmpPos.x + 1.0, tmpPos.z);
    const hB = sampleHeight(tmpPos.x, tmpPos.z - 1.0);
    const hF = sampleHeight(tmpPos.x, tmpPos.z + 1.0);
    const nx = hL - hR;
    const nz = hB - hF;
    const ny = 2.0;
    const invLen = 1 / Math.hypot(nx, ny, nz);
    const gx = nx * invLen;
    const gz = nz * invLen;

    const sy = Math.sin(tmpEuler.y);
    const cy = Math.cos(tmpEuler.y);
    // Project horizontal slope gradient onto car right (cy, -sy) and forward (sy, cy)
    const rightSlope = gx * cy - gz * sy;
    const fwdSlope = gx * sy + gz * cy;

    this.carDecal.rotation.order = 'YXZ';
    this.carDecal.rotation.set(
      THREE.MathUtils.clamp(fwdSlope * 0.95, -0.45, 0.45),
      tmpEuler.y,
      THREE.MathUtils.clamp(-rightSlope * 0.95, -0.45, 0.45),
    );

    const spread = 1.0 + clearance * 0.24;
    this.carDecal.scale.set(spread, 1.0, spread);
    this.carDecalMat.uniforms.uStrength.value = 0.62 * fade * fade;
  }

  dispose(): void {
    this.carDecal.removeFromParent();
    for (const d of this.disposables) d.dispose();
  }
}
