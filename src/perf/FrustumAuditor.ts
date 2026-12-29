import * as THREE from 'three';

export interface FrustumAuditReport {
  totalMeshes: number;
  instancedMeshes: number;
  recomputedInstancedBounds: number;
  splitClustersCreated: number;
  tightenedMeshBounds: number;
  alwaysVisibleSetFalse: number;
}

const ALWAYS_VISIBLE_NAMES = [
  'Plasma_',
  'Headlight_Beam_',
  'RoofPod_Beam_',
  'Wheel_Snow_Particles',
  'Wall_Scrape_Sparks',
  'AO_Car_Contact',
  'OuterMountainSkirt',
  'ValleyFloor',
];

const SPLIT_SPAN_THRESHOLD_M = 700;
const SPLIT_MIN_INSTANCES = 40;
const CLUSTER_COUNT = 4;

/**
 * Phase 3 Step 1: Frustum Culling Audit.
 * - Explicitly computes tight boundingBox / boundingSphere on every InstancedMesh (Three.js never
 *   auto-computes them after setMatrixAt(), leaving them un-cullable).
 * - Splits continent-spanning InstancedMeshes (> 700 m span) into spatial clusters along their
 *   dominant horizontal axis so one oversized bounding sphere doesn't defeat frustum culling.
 * - Tightens bounds on displaced terrain & curved tunnel meshes.
 * - Disables redundant frustum sphere checks strictly on intentionally always-visible rigs.
 */
export function runFrustumAudit(scene: THREE.Scene): FrustumAuditReport {
  const report: FrustumAuditReport = {
    totalMeshes: 0,
    instancedMeshes: 0,
    recomputedInstancedBounds: 0,
    splitClustersCreated: 0,
    tightenedMeshBounds: 0,
    alwaysVisibleSetFalse: 0,
  };

  scene.updateMatrixWorld(true);

  const instancedToProcess: THREE.InstancedMesh[] = [];

  scene.traverse((obj) => {
    if (obj instanceof THREE.Points || obj instanceof THREE.LineSegments) {
      if (ALWAYS_VISIBLE_NAMES.some((p) => obj.name.startsWith(p))) {
        obj.frustumCulled = false;
        report.alwaysVisibleSetFalse++;
      }
      return;
    }

    if (!(obj instanceof THREE.Mesh)) return;
    report.totalMeshes++;

    if (ALWAYS_VISIBLE_NAMES.some((p) => obj.name.startsWith(p))) {
      obj.frustumCulled = false;
      report.alwaysVisibleSetFalse++;
      return;
    }

    if (obj instanceof THREE.InstancedMesh) {
      report.instancedMeshes++;
      instancedToProcess.push(obj);
      return;
    }

    // Tighten custom bounding boxes & spheres on terrain chunks, tunnels, gantry, and ramps
    if (obj.geometry) {
      obj.geometry.computeBoundingBox();
      obj.geometry.computeBoundingSphere();
      obj.frustumCulled = true;
      report.tightenedMeshBounds++;
    }
  });

  const tmpMat = new THREE.Matrix4();
  const tmpPos = new THREE.Vector3();
  const tmpColor = new THREE.Color();
  const boxSize = new THREE.Vector3();

  for (const inst of instancedToProcess) {
    inst.computeBoundingBox();
    inst.computeBoundingSphere();
    inst.frustumCulled = true;
    report.recomputedInstancedBounds++;

    const instName = inst.name || '';
    const isDynamicOrOwned =
      instName.startsWith('PineHero_') ||
      instName.startsWith('SnowClump_') ||
      instName.startsWith('SnowFence_') ||
      instName.startsWith('HazardBeacon_') ||
      instName.startsWith('FallenLog_') ||
      instName.startsWith('PineOctahedral') ||
      instName.startsWith('Tier3_') ||
      instName.startsWith('DecalPool_');
    if (isDynamicOrOwned) continue;

    const parent = inst.parent;
    const bb = inst.boundingBox;
    if (!parent || !bb || inst.count < SPLIT_MIN_INSTANCES) continue;

    bb.getSize(boxSize);
    const maxSpan = Math.max(boxSize.x, boxSize.z);
    if (maxSpan < SPLIT_SPAN_THRESHOLD_M) continue;

    // Split along the dominant horizontal axis into spatial clusters for tight frustum culling
    const useX = boxSize.x >= boxSize.z;
    const minAxis = useX ? bb.min.x : bb.min.z;
    const invSpan = CLUSTER_COUNT / Math.max(1, useX ? boxSize.x : boxSize.z);

    const buckets: number[][] = Array.from({ length: CLUSTER_COUNT }, () => []);
    for (let i = 0; i < inst.count; i++) {
      inst.getMatrixAt(i, tmpMat);
      tmpPos.setFromMatrixPosition(tmpMat);
      const val = useX ? tmpPos.x : tmpPos.z;
      const b = Math.max(0, Math.min(CLUSTER_COUNT - 1, Math.floor((val - minAxis) * invSpan)));
      buckets[b].push(i);
    }

    const activeBuckets = buckets.filter((b) => b.length > 0);
    if (activeBuckets.length <= 1) continue;

    for (let bi = 0; bi < activeBuckets.length; bi++) {
      const indices = activeBuckets[bi];
      const cluster = new THREE.InstancedMesh(inst.geometry, inst.material, indices.length);
      cluster.name = `${inst.name || 'Instanced'}_Cluster_${bi}`;
      cluster.position.copy(inst.position);
      cluster.quaternion.copy(inst.quaternion);
      cluster.scale.copy(inst.scale);
      cluster.layers.mask = inst.layers.mask;
      cluster.visible = inst.visible;
      cluster.castShadow = inst.castShadow;
      cluster.receiveShadow = inst.receiveShadow;
      cluster.renderOrder = inst.renderOrder;
      cluster.customDepthMaterial = inst.customDepthMaterial;
      cluster.frustumCulled = true;

      for (let j = 0; j < indices.length; j++) {
        inst.getMatrixAt(indices[j], tmpMat);
        cluster.setMatrixAt(j, tmpMat);
        if (inst.instanceColor) {
          inst.getColorAt(indices[j], tmpColor);
          cluster.setColorAt(j, tmpColor);
        }
      }
      cluster.instanceMatrix.needsUpdate = true;
      if (cluster.instanceColor) cluster.instanceColor.needsUpdate = true;
      cluster.computeBoundingBox();
      cluster.computeBoundingSphere();

      parent.add(cluster);
      report.splitClustersCreated++;
    }

    // Remove oversized original InstancedMesh without disposing shared geometry/material
    parent.remove(inst);
    inst.dispose();
  }

  console.log('[FrustumAuditor]', report);
  return report;
}
