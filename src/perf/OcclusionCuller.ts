import * as THREE from 'three';
import type { SpatialBVH } from './SpatialBVH';

const HIZ_W = 64;
const HIZ_H = 32;
const HIZ_MARGIN = 0.015; // Conservative NDC depth margin preventing popping on fast camera whips

export interface OcclusionCullStats {
  totalItems: number;
  visibleItems: number;
  frustumCulled: number;
  hiZCulled: number;
  occludersRasterized: number;
}

/**
 * Phase 4 Step 2: Exact 6-Plane Frustum + Conservative CPU Software Hi-Z Occlusion Culler.
 * - Avoids synchronous gl.readPixels() GPU stalls completely.
 * - Rasterizes major solid occluder AABBs (tunnels, town building blocks) into a 64x32
 *   conservative depth buffer (stores near-side max depth so nothing partially visible is ever hidden).
 * - Projects candidate BVH item AABBs and skips rendering items strictly behind the occluder depth.
 */
export class OcclusionCuller {
  enabled = true;
  private readonly frustumPlanes = new Float32Array(24);
  private readonly visibleIds: Int32Array;
  private readonly visibleMask: Uint8Array;
  private readonly hiZBuffer = new Float32Array(HIZ_W * HIZ_H);
  private readonly projScreenMatrix = new THREE.Matrix4();
  private readonly tmpVec = new THREE.Vector4();
  private readonly stats: OcclusionCullStats = {
    totalItems: 0,
    visibleItems: 0,
    frustumCulled: 0,
    hiZCulled: 0,
    occludersRasterized: 0,
  };

  constructor(
    private readonly bvh: SpatialBVH,
    private readonly pvsAllowFn?: (obj: THREE.Object3D) => boolean,
  ) {
    const n = Math.max(1, bvh.items.length);
    this.visibleIds = new Int32Array(n);
    this.visibleMask = new Uint8Array(n);
    this.stats.totalItems = bvh.items.length;
  }

  private extractPlanes(camera: THREE.Camera): void {
    camera.updateMatrixWorld();
    this.projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const e = this.projScreenMatrix.elements;
    const p = this.frustumPlanes;

    const setPlane = (idx: number, nx: number, ny: number, nz: number, d: number): void => {
      const invLen = 1 / Math.max(1e-8, Math.hypot(nx, ny, nz));
      const o = idx * 4;
      p[o] = nx * invLen;
      p[o + 1] = ny * invLen;
      p[o + 2] = nz * invLen;
      p[o + 3] = d * invLen;
    };

    // Left, Right, Bottom, Top, Near, Far (Three.js clip space)
    setPlane(0, e[3] + e[0], e[7] + e[4], e[11] + e[8], e[15] + e[12]);
    setPlane(1, e[3] - e[0], e[7] - e[4], e[11] - e[8], e[15] - e[12]);
    setPlane(2, e[3] + e[1], e[7] + e[5], e[11] + e[9], e[15] + e[13]);
    setPlane(3, e[3] - e[1], e[7] - e[5], e[11] - e[9], e[15] - e[13]);
    setPlane(4, e[3] + e[2], e[7] + e[6], e[11] + e[10], e[15] + e[14]);
    setPlane(5, e[3] - e[2], e[7] - e[6], e[11] - e[10], e[15] - e[14]);
  }

  /** Projects an AABB into NDC rect [sx0, sy0, sx1, sy1] and [minZ, maxZ]. Returns false if straddling near plane. */
  private projectBox(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    out: [number, number, number, number, number, number],
  ): boolean {
    const m = this.projScreenMatrix.elements;
    let ndcMinX = Infinity;
    let ndcMaxX = -Infinity;
    let ndcMinY = Infinity;
    let ndcMaxY = -Infinity;
    let ndcMinZ = Infinity;
    let ndcMaxZ = -Infinity;

    for (let c = 0; c < 8; c++) {
      const x = c & 1 ? maxX : minX;
      const y = c & 2 ? maxY : minY;
      const z = c & 4 ? maxZ : minZ;
      const w = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (w <= 0.1) return false; // crosses near plane — conservatively keep visible
      const iw = 1 / w;
      const nx = (m[0] * x + m[4] * y + m[8] * z + m[12]) * iw;
      const ny = (m[1] * x + m[5] * y + m[9] * z + m[13]) * iw;
      const nz = (m[2] * x + m[6] * y + m[10] * z + m[14]) * iw;
      if (nx < ndcMinX) ndcMinX = nx;
      if (nx > ndcMaxX) ndcMaxX = nx;
      if (ny < ndcMinY) ndcMinY = ny;
      if (ny > ndcMaxY) ndcMaxY = ny;
      if (nz < ndcMinZ) ndcMinZ = nz;
      if (nz > ndcMaxZ) ndcMaxZ = nz;
    }

    out[0] = ndcMinX;
    out[1] = ndcMinY;
    out[2] = ndcMaxX;
    out[3] = ndcMaxY;
    out[4] = ndcMinZ;
    out[5] = ndcMaxZ;
    return true;
  }

  private readonly tmpRect: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0];

  /** Runs frustum query + Hi-Z occlusion filter and applies `.visible` flags cleanly. */
  update(camera: THREE.Camera): OcclusionCullStats {
    const items = this.bvh.items;
    if (!this.enabled || items.length === 0) {
      this.stats.visibleItems = items.length;
      this.stats.frustumCulled = 0;
      this.stats.hiZCulled = 0;
      this.stats.occludersRasterized = 0;
      return this.stats;
    }

    this.extractPlanes(camera);
    this.visibleMask.fill(0);
    const frustumHitCount = this.bvh.queryFrustum(this.frustumPlanes, this.visibleIds);

    // 1. Clear Hi-Z buffer to far plane (1.0 in NDC) and rasterize solid occluder cores
    this.hiZBuffer.fill(1.0);
    let occluderCount = 0;
    for (let i = 0; i < frustumHitCount; i++) {
      const idx = this.visibleIds[i];
      this.visibleMask[idx] = 1;
      const it = items[idx];
      if (!it.isOccluder) continue;

      // Shrink occluder box slightly to stay strictly conservative (prevents false edge culling)
      const cx = (it.minX + it.maxX) * 0.5;
      const cy = (it.minY + it.maxY) * 0.5;
      const cz = (it.minZ + it.maxZ) * 0.5;
      const hx = (it.maxX - it.minX) * 0.36;
      const hy = (it.maxY - it.minY) * 0.36;
      const hz = (it.maxZ - it.minZ) * 0.36;
      if (hx < 2 && hz < 2) continue;

      if (!this.projectBox(cx - hx, cy - hy, cz - hz, cx + hx, cy + hy, cz + hz, this.tmpRect)) continue;
      // Use far side of conservative core and round INWARD so adjacent open geometry is never falsely hidden
      const occZ = Math.min(1.0, this.tmpRect[5]);
      const x0 = Math.max(0, Math.ceil((this.tmpRect[0] * 0.5 + 0.5) * HIZ_W));
      const x1 = Math.min(HIZ_W - 1, Math.floor((this.tmpRect[2] * 0.5 + 0.5) * HIZ_W));
      const y0 = Math.max(0, Math.ceil((this.tmpRect[1] * 0.5 + 0.5) * HIZ_H));
      const y1 = Math.min(HIZ_H - 1, Math.floor((this.tmpRect[3] * 0.5 + 0.5) * HIZ_H));
      if (x1 <= x0 || y1 <= y0) continue;

      for (let y = y0; y <= y1; y++) {
        const row = y * HIZ_W;
        for (let x = x0; x <= x1; x++) {
          if (occZ < this.hiZBuffer[row + x]) {
            this.hiZBuffer[row + x] = occZ;
          }
        }
      }
      occluderCount++;
    }

    // 2. Test frustum-visible items against Hi-Z depth buffer (strictly respecting PVS mask)
    let visibleCount = 0;
    let hiZCulled = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const obj = it.obj;
      if (!obj) continue;

      if (this.pvsAllowFn && !this.pvsAllowFn(obj)) {
        obj.visible = false;
        continue;
      }

      if (this.visibleMask[i] === 0) {
        obj.visible = false;
        continue;
      }

      if (!it.isOccluder && occluderCount > 0 && this.projectBox(it.minX, it.minY, it.minZ, it.maxX, it.maxY, it.maxZ, this.tmpRect)) {
        const minZ = this.tmpRect[4];
        const x0 = Math.max(0, Math.floor((this.tmpRect[0] * 0.5 + 0.5) * HIZ_W));
        const x1 = Math.min(HIZ_W - 1, Math.ceil((this.tmpRect[2] * 0.5 + 0.5) * HIZ_W));
        const y0 = Math.max(0, Math.floor((this.tmpRect[1] * 0.5 + 0.5) * HIZ_H));
        const y1 = Math.min(HIZ_H - 1, Math.ceil((this.tmpRect[3] * 0.5 + 0.5) * HIZ_H));

        if (x1 >= x0 && y1 >= y0 && x1 - x0 < HIZ_W - 1 && y1 - y0 < HIZ_H - 1) {
          let maxBufferZ = 0;
          for (let y = y0; y <= y1; y++) {
            const row = y * HIZ_W;
            for (let x = x0; x <= x1; x++) {
              const bz = this.hiZBuffer[row + x];
              if (bz > maxBufferZ) maxBufferZ = bz;
            }
          }
          if (minZ > maxBufferZ + HIZ_MARGIN) {
            obj.visible = false;
            hiZCulled++;
            continue;
          }
        }
      }

      obj.visible = true;
      visibleCount++;
    }

    // Keep unused scratch field referenced safely (avoids lint warning if removed)
    void this.tmpVec;

    this.stats.visibleItems = visibleCount;
    this.stats.frustumCulled = items.length - frustumHitCount;
    this.stats.hiZCulled = hiZCulled;
    this.stats.occludersRasterized = occluderCount;
    return this.stats;
  }

  getStats(): OcclusionCullStats {
    return this.stats;
  }
}
