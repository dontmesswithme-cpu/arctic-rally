import * as THREE from 'three';
import type { StageSplines } from '@world/StageSplines';
import type { PVSConfig } from './QualityPreset';

const CELL_COUNT = 25; // ~200 m intervals along the 5.0 km stage

interface RegisteredObject {
  obj: THREE.Object3D;
  /** Bitmask over the 25 spline cells indicating where this object is conservatively potentially visible. */
  pvsMask: number;
  alwaysVisible: boolean;
  cx: number;
  cz: number;
  radius: number;
  objS: number;
  isTunnelObj: boolean;
}

export interface SectorOcclusionStats {
  totalRegistered: number;
  visibleCount: number;
  occludedCount: number;
  activeCell: number;
}

const DEFAULT_PVS: PVSConfig = {
  tunnelSameDist: 1800,
  tunnelOtherDist: 1100,
  townDist: 2200,
  openDist: 3200,
  tunnelDeltaS: 0.18,
  townDeltaS: 0.24,
  openDeltaS: 0.30,
};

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
  private readonly registeredSet = new Set<THREE.Object3D>();
  private readonly pvsVisibleSet = new Set<THREE.Object3D>();

  constructor(
    splines: StageSplines,
    groups: THREE.Object3D[],
    initialPvs: PVSConfig = DEFAULT_PVS,
  ) {
    // Pre-sample 25 spline cell centers (200 m intervals)
    for (let c = 0; c < CELL_COUNT; c++) {
      const s = (c + 0.5) / CELL_COUNT;
      this.cellCenters.push(splines.getPointAtS(s).clone());
    }

    for (const rootGroup of groups) {
      rootGroup.updateMatrixWorld(true);
      for (const child of rootGroup.children) {
        this.registeredSet.add(child);
        if (
          child.name.startsWith('OuterMountainSkirt') ||
          child.name === 'AO_Static_Layer' ||
          child.name.startsWith('RoadRibbon_') ||
          child.name.startsWith('RallyRoadStakes') ||
          child.name.startsWith('ValleyFloor')
        ) {
          this.items.push({ obj: child, pvsMask: 0x1ffffff, alwaysVisible: true, cx: 0, cz: 0, radius: 0, objS: 0, isTunnelObj: false });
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
          this.items.push({ obj: child, pvsMask: 0x1ffffff, alwaysVisible: true, cx: 0, cz: 0, radius: 0, objS: 0, isTunnelObj: false });
          continue;
        }

        this.tmpBox.getCenter(this.tmpCenter);
        this.tmpBox.getSize(this.tmpSize);
        const radius = Math.hypot(this.tmpSize.x, this.tmpSize.z) * 0.5;
        const objQuery = splines.query(this.tmpCenter.x, this.tmpCenter.z);
        const objS = objQuery.s;
        const isTunnelObj = objS >= 0.42 && objS <= 0.60;

        this.items.push({
          obj: child,
          pvsMask: 0x1ffffff,
          alwaysVisible: false,
          cx: this.tmpCenter.x,
          cz: this.tmpCenter.z,
          radius,
          objS,
          isTunnelObj,
        });
      }
    }

    this.applyPreset(initialPvs);
  }

  /** Recomputes 25-cell PVS bitmasks for the active quality preset and forces a visibility refresh. */
  applyPreset(cfg: PVSConfig): void {
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i];
      if (it.alwaysVisible) continue;

      let mask = 0;
      for (let c = 0; c < CELL_COUNT; c++) {
        const cellS = (c + 0.5) / CELL_COUNT;
        const cellPos = this.cellCenters[c];
        const inTunnelCell = cellS >= 0.44 && cellS <= 0.58;
        const inTownCell = cellS >= 0.80 && cellS <= 0.96;

        const maxWorldDist = inTunnelCell
          ? it.isTunnelObj
            ? cfg.tunnelSameDist
            : cfg.tunnelOtherDist
          : inTownCell
            ? cfg.townDist
            : cfg.openDist;
        const maxDeltaS = inTunnelCell ? cfg.tunnelDeltaS : inTownCell ? cfg.townDeltaS : cfg.openDeltaS;

        const distXZ = Math.hypot(it.cx - cellPos.x, it.cz - cellPos.z) - it.radius;
        const rawDelta = Math.abs(it.objS - cellS);
        const deltaS = Math.min(rawDelta, 1.0 - rawDelta);

        if (distXZ <= maxWorldDist || deltaS <= maxDeltaS) {
          mask |= 1 << c;
        }
      }

      // Always keep at least the closest cell visible
      const ownCell = Math.max(0, Math.min(CELL_COUNT - 1, Math.floor(it.objS * CELL_COUNT)));
      mask |= 1 << ownCell;
      it.pvsMask = mask;
    }

    this.lastCell = -1;
  }

  /**
   * Updates object visibility in O(1) per object only when the car crosses a 200 m cell boundary.
   * Run BEFORE CSM shadow pass and Planar Reflection so occluded cells skip shadow & reflection draws too.
   */
  update(progressS: number): void {
    const cell = Math.max(0, Math.min(CELL_COUNT - 1, Math.floor(progressS * CELL_COUNT)));
    if (cell === this.lastCell) {
      this.restoreVisibility();
      return;
    }
    this.lastCell = cell;

    const bit = 1 << cell;
    let vis = 0;
    let occ = 0;
    this.pvsVisibleSet.clear();
    for (let i = 0; i < this.items.length; i++) {
      const item = this.items[i];
      if (item.alwaysVisible) {
        item.obj.visible = true;
        this.pvsVisibleSet.add(item.obj);
        vis++;
        continue;
      }
      const show = (item.pvsMask & bit) !== 0;
      item.obj.visible = show;
      if (show) {
        this.pvsVisibleSet.add(item.obj);
        vis++;
      } else {
        occ++;
      }
    }
    this.visibleCount = vis;
    this.occludedCount = occ;
  }

  /** Restores PVS visibility flags before shadow passes so off-camera casters aren't left culled. */
  restoreVisibility(): void {
    if (this.lastCell < 0) return;
    for (let i = 0; i < this.items.length; i++) {
      const item = this.items[i];
      item.obj.visible = item.alwaysVisible || this.pvsVisibleSet.has(item.obj);
    }
  }

  /** Returns whether this object is permitted by the active PVS cell. Unregistered objects default visible. */
  isObjectVisible(obj: THREE.Object3D): boolean {
    if (this.lastCell < 0 || !this.registeredSet.has(obj)) return true;
    return this.pvsVisibleSet.has(obj);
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
