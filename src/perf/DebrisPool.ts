import * as THREE from 'three';

const POOL_CAPACITY = 96;

/**
 * Phase 4 Step 5: Zero-Allocation Instanced Debris Chunk Pool.
 * Pre-allocates 96 faceted snow/ice/rock clods inside a single InstancedMesh driven
 * strictly by contiguous Float32Array physics state — zero per-frame allocations or GC churn.
 */
export class DebrisPool {
  readonly mesh: THREE.InstancedMesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.MeshStandardMaterial;

  private readonly pos = new Float32Array(POOL_CAPACITY * 3);
  private readonly vel = new Float32Array(POOL_CAPACITY * 3);
  private readonly rot = new Float32Array(POOL_CAPACITY * 3);
  private readonly angVel = new Float32Array(POOL_CAPACITY * 3);
  private readonly age = new Float32Array(POOL_CAPACITY);
  private readonly life = new Float32Array(POOL_CAPACITY);
  private readonly scale = new Float32Array(POOL_CAPACITY);
  private cursor = 0;
  private activeCount = 0;

  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();

  constructor(scene: THREE.Scene) {
    this.age.fill(99);
    this.life.fill(1);
    this.geo = new THREE.DodecahedronGeometry(0.11, 0);
    this.mat = new THREE.MeshStandardMaterial({
      name: 'Debris_SnowIceClod',
      color: 0xdce8f4,
      roughness: 0.72,
      metalness: 0.05,
    });
    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, POOL_CAPACITY);
    this.mesh.name = 'DebrisChunkPool';
    this.mesh.count = 0;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    scene.add(this.mesh);
  }

  /** Claims the next ring-buffer slot in O(1) with zero allocation. */
  spawn(
    px: number,
    py: number,
    pz: number,
    vx: number,
    vy: number,
    vz: number,
    size = 1.0,
    lifetime = 1.4,
  ): void {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % POOL_CAPACITY;
    const i3 = i * 3;
    this.pos[i3] = px;
    this.pos[i3 + 1] = py;
    this.pos[i3 + 2] = pz;
    this.vel[i3] = vx;
    this.vel[i3 + 1] = vy;
    this.vel[i3 + 2] = vz;
    this.rot[i3] = Math.random() * Math.PI * 2;
    this.rot[i3 + 1] = Math.random() * Math.PI * 2;
    this.rot[i3 + 2] = Math.random() * Math.PI * 2;
    this.angVel[i3] = (Math.random() - 0.5) * 14;
    this.angVel[i3 + 1] = (Math.random() - 0.5) * 14;
    this.angVel[i3 + 2] = (Math.random() - 0.5) * 14;
    this.age[i] = 0;
    this.life[i] = lifetime;
    this.scale[i] = size;
  }

  /** Steps all active chunks in-place and compacts visible transforms to the GPU. */
  update(dt: number): void {
    let outIdx = 0;
    for (let i = 0; i < POOL_CAPACITY; i++) {
      if (this.age[i] >= this.life[i]) continue;
      this.age[i] += dt;
      const t = this.age[i] / this.life[i];
      if (t >= 1) continue;

      const i3 = i * 3;
      this.vel[i3 + 1] -= 13.5 * dt;
      this.pos[i3] += this.vel[i3] * dt;
      this.pos[i3 + 1] += this.vel[i3 + 1] * dt;
      this.pos[i3 + 2] += this.vel[i3 + 2] * dt;

      this.rot[i3] += this.angVel[i3] * dt;
      this.rot[i3 + 1] += this.angVel[i3 + 1] * dt;
      this.rot[i3 + 2] += this.angVel[i3 + 2] * dt;

      const s = this.scale[i] * (1.0 - t * 0.72);
      this.tmpPos.set(this.pos[i3], this.pos[i3 + 1], this.pos[i3 + 2]);
      this.tmpEuler.set(this.rot[i3], this.rot[i3 + 1], this.rot[i3 + 2]);
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.tmpScale.setScalar(Math.max(0.01, s));
      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      this.mesh.setMatrixAt(outIdx++, this.tmpMat);
    }

    this.activeCount = outIdx;
    this.mesh.count = outIdx;
    if (outIdx > 0) {
      this.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  getCapacity(): number {
    return POOL_CAPACITY;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
