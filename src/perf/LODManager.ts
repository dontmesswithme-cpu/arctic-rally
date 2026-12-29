import * as THREE from 'three';
import type { HeroCarRig } from '@vehicle/HeroCarMesh';

interface CompactedGroup {
  mesh: THREE.InstancedMesh;
  kind: 'prop' | 'heroPine';
  maxDistSq: number;
  srcCount: number;
  /** Flattened 16-float matrices in original order (zero GC). */
  srcMatrices: Float32Array;
  /** Flattened xyz world positions for fast squared-distance tests. */
  srcPositions: Float32Array;
}

interface PineLODGroup {
  lod0Mesh: THREE.InstancedMesh;
  lod1Mesh: THREE.InstancedMesh;
  srcCount: number;
  srcMatrices: Float32Array;
  srcPositions: Float32Array;
}

export interface LODStats {
  totalTrackedInstances: number;
  activeInstances: number;
  culledInstances: number;
  pineLod1Count: number;
  vehicleDetailActive: boolean;
}

const MAX_DIST_BY_PREFIX: ReadonlyArray<{ prefix: string; maxDist: number; kind: 'prop' | 'heroPine' }> = [
  // Only compact immutable meshes — interactive/breakable meshes (SnowClump_*, PineHero_Small, FallenLog, SnowFence, HazardBeacon)
  // are mutated by WorldPopulator using fixed boot-time instanceIdx handles.
  { prefix: 'PineHero_Tall', maxDist: 6000, kind: 'heroPine' },
  { prefix: 'PineHero_Med', maxDist: 6000, kind: 'heroPine' },
  { prefix: 'PineTrunks', maxDist: 6000, kind: 'prop' },
  { prefix: 'BoulderA', maxDist: 6000, kind: 'prop' },
  { prefix: 'BoulderB', maxDist: 6000, kind: 'prop' },
  { prefix: 'TownHVAC', maxDist: 6000, kind: 'prop' },
  { prefix: 'StreetLamp', maxDist: 6000, kind: 'prop' },
  { prefix: 'JerseyBarrier', maxDist: 6000, kind: 'prop' },
  { prefix: 'TunnelJetFan', maxDist: 6000, kind: 'prop' },
];

const REBUCKET_DIST_SQ = 12 * 12;
const NEAR_SAFE_DIST_SQ = 42 * 42; // 360-deg shadow/turn safety ring around car

/**
 * Phase 3 Step 4: Distance-Bucketed Instanced LOD & Per-Instance Frustum-Cone Culling.
 * Compacts active instances in-place using partial GPU uploads (addUpdateRange) so only
 * visible instances cross the CPU->GPU bus (zero full-buffer re-upload or GC stalls).
 */
export class LODManager {
  private readonly compacted: CompactedGroup[] = [];
  private readonly pineLods: PineLODGroup[] = [];
  private readonly disposables: Array<{ dispose(): void }> = [];
  private readonly lastUpdatePos = new THREE.Vector3(Infinity, Infinity, Infinity);
  private lastCamFwdX = 0;
  private lastCamFwdZ = 1;
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpPos = new THREE.Vector3();
  private totalTracked = 0;
  private activeCount = 0;
  private pineLod1Count = 0;
  private vehicleDetailActive = true;
  private impostorModeEnabled = true;
  private coneCullEnabled = false;
  private pineLod0DistSq = 2500 * 2500;
  private pineLod1DistSq = 6000 * 6000;
  private vehicleMicroDistSq = 1000 * 1000;

  constructor(
    scene: THREE.Scene,
    private readonly carRig: HeroCarRig,
  ) {
    // Shared low-poly LOD1 pine crown geometry (4-seg pyramid = ~29% tris of 7-seg cone)
    const lod1Geo = new THREE.ConeGeometry(2.55, 8.6, 4);
    const expArr = new Float32Array(lod1Geo.attributes.position.count);
    expArr.fill(1.0);
    lod1Geo.setAttribute('aSnowExposure', new THREE.BufferAttribute(expArr, 1));
    lod1Geo.computeBoundingBox();
    lod1Geo.computeBoundingSphere();
    this.disposables.push(lod1Geo);

    const pineTargets: THREE.InstancedMesh[] = [];
    const compactTargets: Array<{ mesh: THREE.InstancedMesh; maxDist: number; kind: 'prop' | 'heroPine' }> = [];

    scene.traverse((obj) => {
      if (!(obj instanceof THREE.InstancedMesh)) return;
      if (obj.name.startsWith('PineCrowns')) {
        pineTargets.push(obj);
        return;
      }
      for (const rule of MAX_DIST_BY_PREFIX) {
        if (obj.name.startsWith(rule.prefix)) {
          compactTargets.push({ mesh: obj, maxDist: rule.maxDist, kind: rule.kind });
          return;
        }
      }
    });

    for (const mesh of compactTargets) {
      const n = mesh.mesh.count;
      const srcMatrices = new Float32Array(n * 16);
      const srcPositions = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        mesh.mesh.getMatrixAt(i, this.tmpMat);
        srcMatrices.set(this.tmpMat.elements, i * 16);
        this.tmpPos.setFromMatrixPosition(this.tmpMat);
        srcPositions[i * 3] = this.tmpPos.x;
        srcPositions[i * 3 + 1] = this.tmpPos.y;
        srcPositions[i * 3 + 2] = this.tmpPos.z;
      }
      // CPU per-instance compaction handles visibility cleanly — disable stale whole-world sphere culling
      mesh.mesh.frustumCulled = false;
      this.compacted.push({
        mesh: mesh.mesh,
        kind: mesh.kind,
        maxDistSq: mesh.maxDist * mesh.maxDist,
        srcCount: n,
        srcMatrices,
        srcPositions,
      });
      this.totalTracked += n;
    }

    for (const lod0Mesh of pineTargets) {
      const parent = lod0Mesh.parent;
      if (!parent) continue;
      const n = lod0Mesh.count;
      const srcMatrices = new Float32Array(n * 16);
      const srcPositions = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        lod0Mesh.getMatrixAt(i, this.tmpMat);
        srcMatrices.set(this.tmpMat.elements, i * 16);
        this.tmpPos.setFromMatrixPosition(this.tmpMat);
        srcPositions[i * 3] = this.tmpPos.x;
        srcPositions[i * 3 + 1] = this.tmpPos.y;
        srcPositions[i * 3 + 2] = this.tmpPos.z;
      }

      lod0Mesh.frustumCulled = false;
      const lod1Mesh = new THREE.InstancedMesh(lod1Geo, lod0Mesh.material, n);
      lod1Mesh.name = `${lod0Mesh.name}_LOD1`;
      lod1Mesh.castShadow = false; // distant LOD1 crowns skip CSM shadow draws
      lod1Mesh.receiveShadow = true;
      lod1Mesh.frustumCulled = false;
      lod1Mesh.count = 0;
      parent.add(lod1Mesh);

      this.pineLods.push({ lod0Mesh, lod1Mesh, srcCount: n, srcMatrices, srcPositions });
      this.totalTracked += n;
    }
  }

  /**
   * Re-buckets LOD tiers strictly when car moves > 12 m or camera yaws > ~22 deg (zero allocations).
   * Uses addUpdateRange() so only active instance matrices upload to WebGL2.
   */
  update(
    carPos: THREE.Vector3,
    cameraPos: THREE.Vector3,
    force = false,
    camFwd?: THREE.Vector3,
  ): void {
    // Vehicle mechanical detail shadow LOD
    const camDistSq = cameraPos.distanceToSquared(carPos);
    const detailOn = camDistSq <= this.vehicleMicroDistSq;
    if (detailOn !== this.vehicleDetailActive) {
      this.vehicleDetailActive = detailOn;
      for (const w of this.carRig.wheels) {
        for (const child of w.children) {
          if (child instanceof THREE.Mesh && child.name.includes('Spokes')) {
            child.castShadow = detailOn;
          }
        }
      }
    }

    let fwdX = this.lastCamFwdX;
    let fwdZ = this.lastCamFwdZ;
    let useCone = false;
    if (this.coneCullEnabled && camFwd) {
      const fLen = Math.hypot(camFwd.x, camFwd.z);
      if (fLen > 0.05) {
        fwdX = camFwd.x / fLen;
        fwdZ = camFwd.z / fLen;
        useCone = true;
      }
    }

    const yawTurned = useCone && fwdX * this.lastCamFwdX + fwdZ * this.lastCamFwdZ < 0.927;
    if (!force && !yawTurned && carPos.distanceToSquared(this.lastUpdatePos) < REBUCKET_DIST_SQ) {
      return;
    }
    this.lastUpdatePos.copy(carPos);
    if (useCone) {
      this.lastCamFwdX = fwdX;
      this.lastCamFwdZ = fwdZ;
    }

    let active = 0;
    let lod1Total = 0;
    const cx = carPos.x;
    const cz = carPos.z;
    const camX = cameraPos.x;
    const camZ = cameraPos.z;

    for (let gi = 0; gi < this.compacted.length; gi++) {
      const g = this.compacted[gi];
      const dst = g.mesh.instanceMatrix.array as Float32Array;
      const maxDSq = g.maxDistSq;
      let outIdx = 0;
      for (let i = 0; i < g.srcCount; i++) {
        const px = g.srcPositions[i * 3];
        const pz = g.srcPositions[i * 3 + 2];
        const dx = px - cx;
        const dz = pz - cz;
        const dSq = dx * dx + dz * dz;
        if (dSq > maxDSq) continue;
        // Skip instances strictly behind camera beyond near-car shadow ring (42 m)
        if (useCone && dSq > NEAR_SAFE_DIST_SQ) {
          const vx = px - camX;
          const vz = pz - camZ;
          const vLenSq = vx * vx + vz * vz;
          const dot = vx * fwdX + vz * fwdZ;
          if (dot < 0 || dot * dot < vLenSq * 0.015) continue;
        }
        dst.set(g.srcMatrices.subarray(i * 16, i * 16 + 16), outIdx * 16);
        outIdx++;
      }
      g.mesh.count = outIdx;
      g.mesh.instanceMatrix.clearUpdateRanges();
      if (outIdx > 0) {
        g.mesh.instanceMatrix.addUpdateRange(0, outIdx * 16);
        g.mesh.instanceMatrix.needsUpdate = true;
      }
      active += outIdx;
    }

    for (let pi = 0; pi < this.pineLods.length; pi++) {
      const p = this.pineLods[pi];
      const dst0 = p.lod0Mesh.instanceMatrix.array as Float32Array;
      const dst1 = p.lod1Mesh.instanceMatrix.array as Float32Array;
      let c0 = 0;
      let c1 = 0;
      for (let i = 0; i < p.srcCount; i++) {
        const px = p.srcPositions[i * 3];
        const pz = p.srcPositions[i * 3 + 2];
        const dx = px - cx;
        const dz = pz - cz;
        const dSq = dx * dx + dz * dz;
        if (dSq > this.pineLod1DistSq) continue;
        if (useCone && dSq > NEAR_SAFE_DIST_SQ) {
          const vx = px - camX;
          const vz = pz - camZ;
          const vLenSq = vx * vx + vz * vz;
          const dot = vx * fwdX + vz * fwdZ;
          if (dot < 0 || dot * dot < vLenSq * 0.015) continue;
        }
        if (dSq <= this.pineLod0DistSq) {
          dst0.set(p.srcMatrices.subarray(i * 16, i * 16 + 16), c0 * 16);
          c0++;
        } else if (!this.impostorModeEnabled && dSq <= this.pineLod1DistSq) {
          dst1.set(p.srcMatrices.subarray(i * 16, i * 16 + 16), c1 * 16);
          c1++;
        }
      }
      p.lod0Mesh.count = c0;
      p.lod0Mesh.instanceMatrix.clearUpdateRanges();
      if (c0 > 0) {
        p.lod0Mesh.instanceMatrix.addUpdateRange(0, c0 * 16);
        p.lod0Mesh.instanceMatrix.needsUpdate = true;
      }

      p.lod1Mesh.count = c1;
      p.lod1Mesh.instanceMatrix.clearUpdateRanges();
      if (c1 > 0) {
        p.lod1Mesh.instanceMatrix.addUpdateRange(0, c1 * 16);
        p.lod1Mesh.instanceMatrix.needsUpdate = true;
      }

      active += c0 + c1;
      lod1Total += c1;
    }

    this.activeCount = active;
    this.pineLod1Count = lod1Total;
  }

  /** Enables per-instance camera forward-cone culling (mobile optimization). */
  setConeCull(enabled: boolean): void {
    this.coneCullEnabled = enabled;
    this.lastUpdatePos.set(Infinity, Infinity, Infinity);
  }

  /** Applies distance culling thresholds from the active QualityPreset and forces immediate re-bucket. */
  applyPreset(cfg: {
    maxPropDist: number;
    pineLod0Dist: number;
    pineLod1Dist: number;
    pineHeroMaxDist?: number;
    vehicleMicroDist: number;
  }): void {
    const propDistSq = cfg.maxPropDist * cfg.maxPropDist;
    const heroPineDist = cfg.pineHeroMaxDist ?? 6000;
    const heroPineDistSq = heroPineDist * heroPineDist;
    for (let i = 0; i < this.compacted.length; i++) {
      this.compacted[i].maxDistSq = this.compacted[i].kind === 'heroPine' ? heroPineDistSq : propDistSq;
    }
    this.pineLod0DistSq = cfg.pineLod0Dist * cfg.pineLod0Dist;
    this.pineLod1DistSq = cfg.pineLod1Dist * cfg.pineLod1Dist;
    this.vehicleMicroDistSq = cfg.vehicleMicroDist * cfg.vehicleMicroDist;
    this.lastUpdatePos.set(Infinity, Infinity, Infinity);
  }

  setImpostorMode(enabled: boolean): void {
    this.impostorModeEnabled = enabled;
    this.lastUpdatePos.set(Infinity, Infinity, Infinity);
  }

  getStats(): LODStats {
    return {
      totalTrackedInstances: this.totalTracked,
      activeInstances: this.activeCount,
      culledInstances: Math.max(0, this.totalTracked - this.activeCount),
      pineLod1Count: this.pineLod1Count,
      vehicleDetailActive: this.vehicleDetailActive,
    };
  }

  dispose(): void {
    for (const p of this.pineLods) {
      p.lod1Mesh.removeFromParent();
      p.lod1Mesh.dispose();
    }
    for (const d of this.disposables) d.dispose();
  }
}
