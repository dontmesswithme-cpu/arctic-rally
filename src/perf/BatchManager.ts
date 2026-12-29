import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { StageSplines } from '@world/StageSplines';
import type { HeroCarRig } from '@vehicle/HeroCarMesh';

export interface BatchManagerReport {
  terrainChunksBefore: number;
  terrainBatchesAfter: number;
  carMeshesBefore: number;
  carMeshesAfter: number;
  wheelSpokesMerged: number;
  gantryMerged: number;
  totalDrawObjectsEliminated: number;
  dispose(): void;
}

const TERRAIN_BANDS = 10; // ~500 m per merged terrain super-chunk (preserves PVS & frustum culling)

/**
 * Normalizes a geometry clone with matrix baked in so mergeGeometries() succeeds reliably
 * without dropping custom attributes (aCrestMask, aSurfaceKind, aSnowExposure, color).
 */
function prepareGeoForMerge(
  src: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  requiredAttrs: readonly string[],
  disposables: Array<{ dispose(): void }>,
): THREE.BufferGeometry | null {
  const nonIndexed = src.index ? src.toNonIndexed() : src.clone();
  nonIndexed.applyMatrix4(matrix);

  // Strip any unexpected extra attributes so every geometry in the batch has the exact same layout
  const reqSet = new Set(requiredAttrs);
  for (const attrName of Object.keys(nonIndexed.attributes)) {
    if (!reqSet.has(attrName)) {
      nonIndexed.deleteAttribute(attrName);
    }
  }
  for (const attrName of requiredAttrs) {
    if (!nonIndexed.attributes[attrName]) {
      nonIndexed.dispose();
      return null;
    }
  }

  disposables.push(nonIndexed);
  return nonIndexed;
}

function mergeMeshList(
  meshes: THREE.Mesh[],
  parent: THREE.Object3D,
  name: string,
  material: THREE.Material,
  castShadow: boolean,
  receiveShadow: boolean,
  disposables: Array<{ dispose(): void }>,
): THREE.Mesh | null {
  if (meshes.length < 2) return null;

  // Intersect attribute keys present on every mesh in the batch
  const firstAttrs = Object.keys(meshes[0].geometry.attributes);
  const sharedAttrs = firstAttrs.filter((attr) =>
    meshes.every((m) => Boolean(m.geometry.attributes[attr])),
  );
  if (!sharedAttrs.includes('position')) return null;

  const prepGeos: THREE.BufferGeometry[] = [];
  for (const m of meshes) {
    m.updateMatrix();
    const g = prepareGeoForMerge(m.geometry, m.matrix, sharedAttrs, []);
    if (g) prepGeos.push(g);
  }
  if (prepGeos.length < 2) {
    for (const g of prepGeos) g.dispose();
    return null;
  }

  const merged = mergeGeometries(prepGeos, false);
  for (const g of prepGeos) g.dispose();
  if (!merged) return null;
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  disposables.push(merged);

  const out = new THREE.Mesh(merged, material);
  out.name = name;
  out.castShadow = castShadow;
  out.receiveShadow = receiveShadow;
  parent.add(out);

  for (const m of meshes) {
    m.removeFromParent();
  }
  return out;
}

/**
 * Phase 3 Step 3: Draw Call Batching & Instancing Consolidation.
 * - Merges terrain chunks into 10 spatial spline bands (preserving custom attributes & Jolt HeightFields).
 * - Merges static Rally Car chassis meshes sharing identical PBR materials (leaving sockets/wheels intact).
 * - Merges repeated wheel spokes on each wheel into 1 mesh per wheel.
 * - Merges Finish Gantry steel legs & banner into 1 mesh.
 * Run BEFORE FrustumAuditor & SectorOcclusion so they index the newly batched bounds.
 */
export function runBatchManager(
  splines: StageSplines | null,
  terrainGroup: THREE.Group | null,
  populatedGroup: THREE.Group | null,
  carRig: HeroCarRig,
): BatchManagerReport {
  const disposables: Array<{ dispose(): void }> = [];
  const report: BatchManagerReport = {
    terrainChunksBefore: 0,
    terrainBatchesAfter: 0,
    carMeshesBefore: 0,
    carMeshesAfter: 0,
    wheelSpokesMerged: 0,
    gantryMerged: 0,
    totalDrawObjectsEliminated: 0,
    dispose: () => {
      for (const d of disposables) d.dispose();
    },
  };

  // 1. Merge 126×126 m terrain chunks into 10 spline-band super-chunks (identical terrainMat)
  if (splines && terrainGroup) {
    const chunkMeshes: THREE.Mesh[] = [];
    for (const child of terrainGroup.children) {
      if (
        child instanceof THREE.Mesh &&
        !(child instanceof THREE.InstancedMesh) &&
        !child.name.startsWith('OuterMountainSkirt') &&
        !child.name.startsWith('ValleyFloor')
      ) {
        chunkMeshes.push(child);
      }
    }
    report.terrainChunksBefore = chunkMeshes.length;

    const buckets: THREE.Mesh[][] = Array.from({ length: TERRAIN_BANDS }, () => []);
    for (const mesh of chunkMeshes) {
      const q = splines.query(mesh.position.x + 63, mesh.position.z + 63);
      const band = Math.max(0, Math.min(TERRAIN_BANDS - 1, Math.floor(q.s * TERRAIN_BANDS)));
      buckets[band].push(mesh);
    }

    let afterCount = 0;
    for (let b = 0; b < TERRAIN_BANDS; b++) {
      const list = buckets[b];
      if (list.length === 0) continue;
      if (list.length === 1) {
        afterCount++;
        continue;
      }
      const mat = Array.isArray(list[0].material) ? list[0].material[0] : list[0].material;
      const merged = mergeMeshList(
        list,
        terrainGroup,
        `TerrainBand_${b}`,
        mat,
        false,
        true,
        disposables,
      );
      if (merged) {
        afterCount++;
        report.totalDrawObjectsEliminated += list.length - 1;
      } else {
        afterCount += list.length;
      }
    }
    report.terrainBatchesAfter = afterCount;
  }

  // 2. Batch static Hero Car chassis meshes by shared PBR material (leaves sockets/lights/glass intact)
  const chassisMeshes: THREE.Mesh[] = [];
  for (const child of carRig.chassisBody.children) {
    if (child instanceof THREE.Mesh && !Array.isArray(child.material)) {
      if (child.material.transparent) continue;
      chassisMeshes.push(child);
    }
  }
  report.carMeshesBefore = chassisMeshes.length;

  const byMat = new Map<THREE.Material, THREE.Mesh[]>();
  for (const m of chassisMeshes) {
    const mat = m.material as THREE.Material;
    const arr = byMat.get(mat);
    if (arr) arr.push(m);
    else byMat.set(mat, [m]);
  }

  let carAfter = 0;
  let matIdx = 0;
  for (const [mat, list] of byMat.entries()) {
    if (list.length < 2) {
      carAfter += list.length;
      continue;
    }
    const cast = list.some((m) => m.castShadow);
    const recv = list.some((m) => m.receiveShadow);
    const merged = mergeMeshList(
      list,
      carRig.chassisBody,
      `Chassis_Batch_${mat.name || matIdx}`,
      mat,
      cast,
      recv,
      disposables,
    );
    matIdx++;
    if (merged) {
      carAfter++;
      report.totalDrawObjectsEliminated += list.length - 1;
    } else {
      carAfter += list.length;
    }
  }
  report.carMeshesAfter = carAfter;

  // 3. Merge the 3 repeated white wheel spokes on each wheel into 1 draw call per wheel
  for (let wi = 0; wi < carRig.wheels.length; wi++) {
    const wheelGroup = carRig.wheels[wi];
    const spokesByMat = new Map<THREE.Material, THREE.Mesh[]>();
    for (const child of wheelGroup.children) {
      if (child instanceof THREE.Mesh && !Array.isArray(child.material)) {
        const mat = child.material as THREE.Material;
        if (mat.name === 'Clearcoat_Stripe') {
          const arr = spokesByMat.get(mat);
          if (arr) arr.push(child);
          else spokesByMat.set(mat, [child]);
        }
      }
    }
    for (const [mat, list] of spokesByMat.entries()) {
      const merged = mergeMeshList(
        list,
        wheelGroup,
        `Wheel_${wi}_Spokes_Batch`,
        mat,
        true,
        true,
        disposables,
      );
      if (merged) {
        report.wheelSpokesMerged += list.length - 1;
        report.totalDrawObjectsEliminated += list.length - 1;
      }
    }
  }

  // 4. Merge Finish Gantry legs & banner sharing identical finishGantryMat
  if (populatedGroup) {
    const gantry = populatedGroup.getObjectByName('FinishGantry');
    if (gantry) {
      const gByMat = new Map<THREE.Material, THREE.Mesh[]>();
      for (const child of gantry.children) {
        if (child instanceof THREE.Mesh && !Array.isArray(child.material)) {
          const mat = child.material as THREE.Material;
          const arr = gByMat.get(mat);
          if (arr) arr.push(child);
          else gByMat.set(mat, [child]);
        }
      }
      for (const [mat, list] of gByMat.entries()) {
        if (list.length < 2) continue;
        const merged = mergeMeshList(
          list,
          gantry,
          `FinishGantry_Batch_${mat.name || 'steel'}`,
          mat,
          true,
          true,
          disposables,
        );
        if (merged) {
          report.gantryMerged += list.length - 1;
          report.totalDrawObjectsEliminated += list.length - 1;
        }
      }
    }
  }

  console.log('[BatchManager]', {
    terrainChunksBefore: report.terrainChunksBefore,
    terrainBatchesAfter: report.terrainBatchesAfter,
    carMeshesBefore: report.carMeshesBefore,
    carMeshesAfter: report.carMeshesAfter,
    wheelSpokesMerged: report.wheelSpokesMerged,
    gantryMerged: report.gantryMerged,
    totalDrawObjectsEliminated: report.totalDrawObjectsEliminated,
  });

  return report;
}
