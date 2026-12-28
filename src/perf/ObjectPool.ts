import * as THREE from 'three';

/**
 * Phase 3 Step 7: Reusable Zero-Allocation Fixed-Capacity Particle Ring Pool.
 * Stores all particle state inside contiguous typed arrays (Float32Array) and updates
 * GPU BufferAttributes in-place with zero per-frame heap allocations or GC churn.
 */
export class ParticleRingPool {
  readonly positions: Float32Array;
  readonly velocities: Float32Array;
  readonly ages: Float32Array;
  readonly lifetimes: Float32Array;
  readonly sizes: Float32Array;
  readonly alphas: Float32Array;
  readonly baseAlphas: Float32Array;
  readonly colors?: Float32Array;

  readonly geo: THREE.BufferGeometry;
  readonly posAttr: THREE.BufferAttribute;
  readonly sizeAttr: THREE.BufferAttribute;
  readonly alphaAttr: THREE.BufferAttribute;
  readonly colorAttr?: THREE.BufferAttribute;

  readonly capacity: number;
  private cursor = 0;
  private activeCount = 0;

  constructor(capacity: number, hasColor = false) {
    this.capacity = capacity;
    this.positions = new Float32Array(capacity * 3);
    this.velocities = new Float32Array(capacity * 3);
    this.ages = new Float32Array(capacity);
    this.lifetimes = new Float32Array(capacity);
    this.sizes = new Float32Array(capacity);
    this.alphas = new Float32Array(capacity);
    this.baseAlphas = new Float32Array(capacity);
    this.ages.fill(99);
    this.lifetimes.fill(1);

    this.geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.positions, 3);
    this.sizeAttr = new THREE.BufferAttribute(this.sizes, 1);
    this.alphaAttr = new THREE.BufferAttribute(this.alphas, 1);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.sizeAttr.setUsage(THREE.DynamicDrawUsage);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('position', this.posAttr);
    this.geo.setAttribute('aSize', this.sizeAttr);
    this.geo.setAttribute('aAlpha', this.alphaAttr);

    if (hasColor) {
      this.colors = new Float32Array(capacity * 3);
      this.colorAttr = new THREE.BufferAttribute(this.colors, 3);
      this.colorAttr.setUsage(THREE.DynamicDrawUsage);
      this.geo.setAttribute('aColor', this.colorAttr);
    }
  }

  /** Claims the next ring-buffer slot in O(1) with zero allocation. */
  spawn(
    px: number,
    py: number,
    pz: number,
    vx: number,
    vy: number,
    vz: number,
    lifetime: number,
    size: number,
    alpha: number,
    cr?: number,
    cg?: number,
    cb?: number,
  ): void {
    const idx = this.cursor;
    this.cursor = (this.cursor + 1) % this.capacity;
    const i3 = idx * 3;
    this.positions[i3] = px;
    this.positions[i3 + 1] = py;
    this.positions[i3 + 2] = pz;
    this.velocities[i3] = vx;
    this.velocities[i3 + 1] = vy;
    this.velocities[i3 + 2] = vz;
    this.ages[idx] = 0;
    this.lifetimes[idx] = lifetime;
    this.sizes[idx] = size;
    this.baseAlphas[idx] = alpha;
    this.alphas[idx] = alpha;

    if (this.colors && cr !== undefined && cg !== undefined && cb !== undefined) {
      this.colors[i3] = cr;
      this.colors[i3 + 1] = cg;
      this.colors[i3 + 2] = cb;
    }
  }

  /** Steps all live particles in-place and flags GPU attributes dirty only when active. */
  step(dt: number, gravity: number, growRate: number, dragRate = 1.4): number {
    const drag = Math.exp(-dragRate * dt);
    let alive = 0;
    for (let i = 0; i < this.capacity; i++) {
      if (this.ages[i] >= this.lifetimes[i]) {
        this.alphas[i] = 0;
        continue;
      }
      this.ages[i] += dt;
      const lifeT = this.ages[i] / this.lifetimes[i];
      if (lifeT >= 1.0) {
        this.alphas[i] = 0;
        continue;
      }
      const i3 = i * 3;
      this.velocities[i3] *= drag;
      this.velocities[i3 + 1] += gravity * dt;
      this.velocities[i3 + 2] *= drag;

      this.positions[i3] += this.velocities[i3] * dt;
      this.positions[i3 + 1] += this.velocities[i3 + 1] * dt;
      this.positions[i3 + 2] += this.velocities[i3 + 2] * dt;

      this.sizes[i] += growRate * dt;
      this.alphas[i] = (1.0 - lifeT) * this.baseAlphas[i];
      alive++;
    }

    if (alive > 0 || this.activeCount > 0) {
      this.posAttr.needsUpdate = true;
      this.sizeAttr.needsUpdate = true;
      this.alphaAttr.needsUpdate = true;
      if (this.colorAttr) this.colorAttr.needsUpdate = true;
    }
    this.activeCount = alive;
    return alive;
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  dispose(): void {
    this.geo.dispose();
  }
}
