import * as THREE from 'three';

export interface BVHItem {
  id: number;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  /** Optional occluder flag (tunnels, solid town buildings, ridge slabs). */
  isOccluder?: boolean;
  /** Optional Three.js object handle for direct main-thread visibility toggles. */
  obj?: THREE.Object3D;
}

export interface BVHStats {
  itemCount: number;
  nodeCount: number;
  maxDepth: number;
  buildMs: number;
}

const LEAF_SIZE = 4;
const NODE_BOUND_STRIDE = 6; // minX, minY, minZ, maxX, maxY, maxZ
const NODE_META_STRIDE = 4; // leftOrStart, rightOrCount, isLeaf, axis

/**
 * Phase 4 Step 1: Unified Cache-Friendly Flat 3D BVH.
 * All nodes live in contiguous Float32Array / Int32Array buffers (zero pointers, zero GC on queries,
 * directly transferable to Web Workers via ArrayBuffer/SharedArrayBuffer).
 */
export class SpatialBVH {
  readonly items: BVHItem[];
  readonly nodeBounds: Float32Array;
  readonly nodeMeta: Int32Array;
  readonly primOrder: Int32Array;
  readonly stats: BVHStats;

  private readonly centers: Float32Array;
  private readonly stack = new Int32Array(128);
  private nodeCursor = 0;
  private maxDepth = 0;

  constructor(items: BVHItem[]) {
    const t0 = performance.now();
    this.items = items;
    const n = items.length;
    const maxNodes = Math.max(1, n * 2 + 1);
    this.nodeBounds = new Float32Array(maxNodes * NODE_BOUND_STRIDE);
    this.nodeMeta = new Int32Array(maxNodes * NODE_META_STRIDE);
    this.primOrder = new Int32Array(n);
    this.centers = new Float32Array(n * 3);

    for (let i = 0; i < n; i++) {
      this.primOrder[i] = i;
      const it = items[i];
      const i3 = i * 3;
      this.centers[i3] = (it.minX + it.maxX) * 0.5;
      this.centers[i3 + 1] = (it.minY + it.maxY) * 0.5;
      this.centers[i3 + 2] = (it.minZ + it.maxZ) * 0.5;
    }

    if (n > 0) {
      this.buildRecursive(0, n, 0);
    }

    this.stats = {
      itemCount: n,
      nodeCount: this.nodeCursor,
      maxDepth: this.maxDepth,
      buildMs: performance.now() - t0,
    };
  }

  private buildRecursive(start: number, count: number, depth: number): number {
    const nodeIdx = this.nodeCursor++;
    if (depth > this.maxDepth) this.maxDepth = depth;

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
    let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;

    for (let i = start; i < start + count; i++) {
      const it = this.items[this.primOrder[i]];
      if (it.minX < minX) minX = it.minX;
      if (it.minY < minY) minY = it.minY;
      if (it.minZ < minZ) minZ = it.minZ;
      if (it.maxX > maxX) maxX = it.maxX;
      if (it.maxY > maxY) maxY = it.maxY;
      if (it.maxZ > maxZ) maxZ = it.maxZ;

      const c3 = this.primOrder[i] * 3;
      const cx = this.centers[c3];
      const cy = this.centers[c3 + 1];
      const cz = this.centers[c3 + 2];
      if (cx < cMinX) cMinX = cx;
      if (cy < cMinY) cMinY = cy;
      if (cz < cMinZ) cMinZ = cz;
      if (cx > cMaxX) cMaxX = cx;
      if (cy > cMaxY) cMaxY = cy;
      if (cz > cMaxZ) cMaxZ = cz;
    }

    const bOff = nodeIdx * NODE_BOUND_STRIDE;
    this.nodeBounds[bOff] = minX;
    this.nodeBounds[bOff + 1] = minY;
    this.nodeBounds[bOff + 2] = minZ;
    this.nodeBounds[bOff + 3] = maxX;
    this.nodeBounds[bOff + 4] = maxY;
    this.nodeBounds[bOff + 5] = maxZ;

    const mOff = nodeIdx * NODE_META_STRIDE;
    if (count <= LEAF_SIZE || depth >= 28) {
      this.nodeMeta[mOff] = start;
      this.nodeMeta[mOff + 1] = count;
      this.nodeMeta[mOff + 2] = 1; // leaf
      this.nodeMeta[mOff + 3] = -1;
      return nodeIdx;
    }

    const ex = cMaxX - cMinX;
    const ey = cMaxY - cMinY;
    const ez = cMaxZ - cMinZ;
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    const extent = axis === 0 ? ex : axis === 1 ? ey : ez;
    if (extent < 1e-4) {
      this.nodeMeta[mOff] = start;
      this.nodeMeta[mOff + 1] = count;
      this.nodeMeta[mOff + 2] = 1;
      this.nodeMeta[mOff + 3] = axis;
      return nodeIdx;
    }

    // Approximate SAH midpoint partition along widest centroid axis (fast O(n) in-place partition)
    const splitPos =
      axis === 0
        ? (cMinX + cMaxX) * 0.5
        : axis === 1
          ? (cMinY + cMaxY) * 0.5
          : (cMinZ + cMaxZ) * 0.5;

    let lo = start;
    let hi = start + count - 1;
    while (lo <= hi) {
      const idx = this.primOrder[lo];
      const val = this.centers[idx * 3 + axis];
      if (val < splitPos) {
        lo++;
      } else {
        const tmp = this.primOrder[lo];
        this.primOrder[lo] = this.primOrder[hi];
        this.primOrder[hi] = tmp;
        hi--;
      }
    }

    let leftCount = lo - start;
    if (leftCount === 0 || leftCount === count) {
      leftCount = count >> 1;
    }

    const leftIdx = this.buildRecursive(start, leftCount, depth + 1);
    const rightIdx = this.buildRecursive(start + leftCount, count - leftCount, depth + 1);
    this.nodeMeta[mOff] = leftIdx;
    this.nodeMeta[mOff + 1] = rightIdx;
    this.nodeMeta[mOff + 2] = 0; // internal
    this.nodeMeta[mOff + 3] = axis;
    return nodeIdx;
  }

  /**
   * Zero-allocation 6-plane AABB frustum query (p-vertex fast reject).
   * `planes` is 24 floats: [nx, ny, nz, d] * 6 in world space (facing inward).
   * Returns count written into `outIndices`.
   */
  queryFrustum(planes: Float32Array, outIndices: Int32Array): number {
    if (this.stats.nodeCount === 0) return 0;
    let sp = 0;
    let outCount = 0;
    this.stack[sp++] = 0;
    const maxOut = outIndices.length;

    while (sp > 0) {
      const nodeIdx = this.stack[--sp];
      const bOff = nodeIdx * NODE_BOUND_STRIDE;
      const minX = this.nodeBounds[bOff];
      const minY = this.nodeBounds[bOff + 1];
      const minZ = this.nodeBounds[bOff + 2];
      const maxX = this.nodeBounds[bOff + 3];
      const maxY = this.nodeBounds[bOff + 4];
      const maxZ = this.nodeBounds[bOff + 5];

      let visible = true;
      for (let p = 0; p < 24; p += 4) {
        const nx = planes[p];
        const ny = planes[p + 1];
        const nz = planes[p + 2];
        const d = planes[p + 3];
        const px = nx >= 0 ? maxX : minX;
        const py = ny >= 0 ? maxY : minY;
        const pz = nz >= 0 ? maxZ : minZ;
        if (nx * px + ny * py + nz * pz + d < 0) {
          visible = false;
          break;
        }
      }
      if (!visible) continue;

      const mOff = nodeIdx * NODE_META_STRIDE;
      if (this.nodeMeta[mOff + 2] === 1) {
        const start = this.nodeMeta[mOff];
        const count = this.nodeMeta[mOff + 1];
        for (let i = start; i < start + count && outCount < maxOut; i++) {
          const itemIdx = this.primOrder[i];
          const it = this.items[itemIdx];
          // Exact leaf AABB check
          let hit = true;
          for (let p = 0; p < 24; p += 4) {
            const nx = planes[p];
            const ny = planes[p + 1];
            const nz = planes[p + 2];
            const d = planes[p + 3];
            const px = nx >= 0 ? it.maxX : it.minX;
            const py = ny >= 0 ? it.maxY : it.minY;
            const pz = nz >= 0 ? it.maxZ : it.minZ;
            if (nx * px + ny * py + nz * pz + d < 0) {
              hit = false;
              break;
            }
          }
          if (hit) outIndices[outCount++] = itemIdx;
        }
      } else if (sp + 2 <= this.stack.length) {
        this.stack[sp++] = this.nodeMeta[mOff];
        this.stack[sp++] = this.nodeMeta[mOff + 1];
      }
    }
    return outCount;
  }

  /** Zero-allocation sphere overlap query. Returns count written into `outIndices`. */
  querySphere(cx: number, cy: number, cz: number, radius: number, outIndices: Int32Array): number {
    if (this.stats.nodeCount === 0) return 0;
    const rSq = radius * radius;
    let sp = 0;
    let outCount = 0;
    this.stack[sp++] = 0;
    const maxOut = outIndices.length;

    while (sp > 0) {
      const nodeIdx = this.stack[--sp];
      const bOff = nodeIdx * NODE_BOUND_STRIDE;
      const dx = Math.max(this.nodeBounds[bOff] - cx, 0, cx - this.nodeBounds[bOff + 3]);
      const dy = Math.max(this.nodeBounds[bOff + 1] - cy, 0, cy - this.nodeBounds[bOff + 4]);
      const dz = Math.max(this.nodeBounds[bOff + 2] - cz, 0, cz - this.nodeBounds[bOff + 5]);
      if (dx * dx + dy * dy + dz * dz > rSq) continue;

      const mOff = nodeIdx * NODE_META_STRIDE;
      if (this.nodeMeta[mOff + 2] === 1) {
        const start = this.nodeMeta[mOff];
        const count = this.nodeMeta[mOff + 1];
        for (let i = start; i < start + count && outCount < maxOut; i++) {
          const itemIdx = this.primOrder[i];
          const it = this.items[itemIdx];
          const ix = Math.max(it.minX - cx, 0, cx - it.maxX);
          const iy = Math.max(it.minY - cy, 0, cy - it.maxY);
          const iz = Math.max(it.minZ - cz, 0, cz - it.maxZ);
          if (ix * ix + iy * iy + iz * iz <= rSq) {
            outIndices[outCount++] = itemIdx;
          }
        }
      } else if (sp + 2 <= this.stack.length) {
        this.stack[sp++] = this.nodeMeta[mOff];
        this.stack[sp++] = this.nodeMeta[mOff + 1];
      }
    }
    return outCount;
  }

  /** Builds a single-draw LineSegments wireframe overlay of BVH bounds (for F1 Debug). */
  createDebugWireframe(maxDepthToShow = 5): { mesh: THREE.LineSegments; dispose(): void } {
    const verts: number[] = [];
    const pushBox = (bOff: number): void => {
      const x0 = this.nodeBounds[bOff];
      const y0 = this.nodeBounds[bOff + 1];
      const z0 = this.nodeBounds[bOff + 2];
      const x1 = this.nodeBounds[bOff + 3];
      const y1 = this.nodeBounds[bOff + 4];
      const z1 = this.nodeBounds[bOff + 5];
      // 12 edges
      verts.push(
        x0, y0, z0, x1, y0, z0,  x1, y0, z0, x1, y0, z1,  x1, y0, z1, x0, y0, z1,  x0, y0, z1, x0, y0, z0,
        x0, y1, z0, x1, y1, z0,  x1, y1, z0, x1, y1, z1,  x1, y1, z1, x0, y1, z1,  x0, y1, z1, x0, y1, z0,
        x0, y0, z0, x0, y1, z0,  x1, y0, z0, x1, y1, z0,  x1, y0, z1, x1, y1, z1,  x0, y0, z1, x0, y1, z1,
      );
    };

    const visit = (nodeIdx: number, depth: number): void => {
      const bOff = nodeIdx * NODE_BOUND_STRIDE;
      const mOff = nodeIdx * NODE_META_STRIDE;
      if (depth <= maxDepthToShow || this.nodeMeta[mOff + 2] === 1) {
        pushBox(bOff);
      }
      if (this.nodeMeta[mOff + 2] === 0 && depth < maxDepthToShow) {
        visit(this.nodeMeta[mOff], depth + 1);
        visit(this.nodeMeta[mOff + 1], depth + 1);
      }
    };
    if (this.stats.nodeCount > 0) visit(0, 0);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    const mat = new THREE.LineBasicMaterial({ color: 0x38d9ff, transparent: true, opacity: 0.45 });
    const mesh = new THREE.LineSegments(geo, mat);
    mesh.name = 'SpatialBVH_Debug';
    mesh.visible = false;
    mesh.frustumCulled = false;

    return {
      mesh,
      dispose: () => {
        geo.dispose();
        mat.dispose();
      },
    };
  }
}

/**
 * Helper: indexes all static world meshes & InstancedMesh clusters from root groups
 * into a unified SpatialBVH (marks tunnel shells & town buildings as major occluders).
 */
export function buildWorldSpatialBVH(groups: THREE.Object3D[]): SpatialBVH {
  const items: BVHItem[] = [];
  const tmpBox = new THREE.Box3();
  let nextId = 0;

  for (const root of groups) {
    root.updateMatrixWorld(true);
    for (const child of root.children) {
      if (
        child.name.startsWith('OuterMountainSkirt') ||
        child.name === 'AO_Static_Layer' ||
        child.name === 'SpatialBVH_Debug'
      ) {
        continue;
      }
      tmpBox.makeEmpty();
      if (child instanceof THREE.InstancedMesh) {
        if (!child.boundingBox) child.computeBoundingBox();
        if (child.boundingBox) tmpBox.copy(child.boundingBox).applyMatrix4(child.matrixWorld);
      } else {
        tmpBox.setFromObject(child);
      }
      if (tmpBox.isEmpty()) continue;

      const isOccluder =
        !(child instanceof THREE.InstancedMesh) &&
        (child.name.startsWith('TownBuildings') ||
          child.name.startsWith('TunnelRoofs') ||
          child.name.startsWith('TunnelArches') ||
          child.name.startsWith('TownCabinA') ||
          child.name.startsWith('TownGarageB') ||
          child.name.startsWith('TownWarehouseC'));

      items.push({
        id: nextId++,
        minX: tmpBox.min.x,
        minY: tmpBox.min.y,
        minZ: tmpBox.min.z,
        maxX: tmpBox.max.x,
        maxY: tmpBox.max.y,
        maxZ: tmpBox.max.z,
        isOccluder,
        obj: child,
      });
    }
  }

  return new SpatialBVH(items);
}
