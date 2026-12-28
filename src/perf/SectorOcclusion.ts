import * as THREE from 'three';
import type { StageSplines } from '@world/StageSplines';

const CELL_COUNT = 25; // ~200 m intervals along the 5.0 km stage

interface RegisteredObject {
  obj: THREE.Object3D;
  /** Bitmask over the 25 spline cells indicating where this object is conservatively potentially visible. */
  pvsMask: number;
  alwaysVisible: boolean;
}

export interface SectorOcclusionStats {
  totalRegistered: number;
  visibleCount: number;
  occludedCount: number;
  activeCell: number;
}

/**
 * Phase 3 Step 2: Track-Spline Sector & Portal Occlusion Culling.
 * Partitions the 5.0 km stage into 25 linear cells (200 m each) with a conservative
 * Potentially Visible Set (PVS) bitmask per object, toggling `.visible` in O(1) before
 * CSM shadow passes, Planar Lake Reflection, and the main render pass.
 * Tighter portal occlusion inside Sector 3 rock tunnels hides exterior S1/S5 geometry.
 */
export class SectorOcclusion {
  private readonly items: RegisteredObject[] = [];
  private readonly tmpBox = new THREE.Box3();
  private readonly tmpCenter = new THREE.Vector3();
  private readonly tmpSize = new THREE.Vector3();
  private readonly cellCenters: THREE.Vector3[] = [];
  private lastCell = -1;
  private visibleCount = 0;
  private occludedCount = 0;

  constructor(
    splines: StageSplines,
    groups: THREE.Object3D[],
  ) {
    // Pre-sample 25 spline cell centers (200 m intervals)
    for (let c = 0; c < CELL_COUNT; c++) {
      const s = (c + 0.5) / CELL_COUNT;
      this.cellCenters.push(splines.getPointAtS(s).clone());
    }

    for (const rootGroup of groups) {
      rootGroup.updateMatrixWorld(true);
      for (const child of rootGroup.children) {
        if (child.name.startsWith('OuterMountainSkirt') || child.name === 'AO_Static_Layer') {
          this.items.push({ obj: child, pvsMask: 0x1ffffff, alwaysVisible: true });
          continue;
        }

        // Compute world AABB for terrain chunk, gantry, jump ramp, or InstancedMesh cluster
        this.tmpBox.makeEmpty();
        if (child instanceof THREE.InstancedMesh) {
          if (!child.boundingBox) child.computeBoundingBox();
          if (child.boundingBox) {
            this.tmpBox.copy(child.boundingBox).applyMatrix4(child.matrixWorld);
          }
        } else {
          this.tmpBox.setFromObject(child);
        }

        if (this.tmpBox.isEmpty()) {
          this.items.push({ obj: child, pvsMask: 0x1ffffff, alwaysVisible: true });
          continue;
        }

        this.tmpBox.getCenter(this.tmpCenter);
        this.tmpBox.getSize(this.tmpSize);
        const radius = Math.hypot(this.tmpSize.x, this.tmpSize.z) * 0.5;
        const objQuery = splines.query(this.tmpCenter.x, this.tmpCenter.z);
        const objS = objQuery.s;
        const isTunnelObj = objS >= 0.43 && objS <= 0.57;

        let mask = 0;
        for (let c = 0; c < CELL_COUNT; c++) {
          const cellS = (c + 0.5) / CELL_COUNT;
          const cellPos = this.cellCenters[c];
          const inTunnelCell = cellS >= 0.445 && cellS <= 0.555;
          const inTownCell = cellS >= 0.80;

          // Conservative portal visibility radius:
          // - Inside Sector 3 rock tunnels: strict portal occlusion hides distant S1/S5
          // - Inside Sector 5 downtown street canyon: hide distant S1/S2 mountain chunks
          // - Open alpine sectors (S1, S2, S4): generous sightline so zero horizon pop-in
          const maxWorldDist = inTunnelCell
            ? isTunnelObj
              ? 680
              : 460
            : inTownCell
              ? 780
              : 960;
          const maxDeltaS = inTunnelCell ? 0.16 : inTownCell ? 0.24 : 0.30;

          const distXZ = Math.hypot(this.tmpCenter.x - cellPos.x, this.tmpCenter.z - cellPos.z) - radius;
          const deltaS = Math.abs(objS - cellS);

          if (distXZ <= maxWorldDist || deltaS <= maxDeltaS) {
            mask |= 1 << c;
          }
        }

        // Always keep at least the closest cell visible
        const ownCell = Math.max(0, Math.min(CELL_COUNT - 1, Math.floor(objS * CELL_COUNT)));
        mask |= 1 << ownCell;

        this.items.push({ obj: child, pvsMask: mask, alwaysVisible: false });
      }
    }
  }

  /**
   * Updates object visibility in O(1) per object only when the car crosses a 200 m cell boundary.
   * Run BEFORE CSM shadow pass and Planar Reflection so occluded cells skip shadow & reflection draws too.
   */
  update(progressS: number): void {
    const cell = Math.max(0, Math.min(CELL_COUNT - 1, Math.floor(progressS * CELL_COUNT)));
    if (cell === this.lastCell) return;
    this.lastCell = cell;

    const bit = 1 << cell;
    let vis = 0;
    let occ = 0;
    for (let i = 0; i < this.items.length; i++) {
      const item = this.items[i];
      if (item.alwaysVisible) {
        item.obj.visible = true;
        vis++;
        continue;
      }
      const show = (item.pvsMask & bit) !== 0;
      item.obj.visible = show;
      if (show) vis++;
      else occ++;
    }
    this.visibleCount = vis;
    this.occludedCount = occ;
  }

  getStats(): SectorOcclusionStats {
    return {
      totalRegistered: this.items.length,
      visibleCount: this.visibleCount,
      occludedCount: this.occludedCount,
      activeCell: this.lastCell,
    };
  }
}
