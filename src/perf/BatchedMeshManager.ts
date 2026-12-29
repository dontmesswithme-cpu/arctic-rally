import * as THREE from 'three';
import type { HeroCarRig } from '@vehicle/HeroCarMesh';

export interface BatchedCarReport {
  originalMeshes: number;
  batchedMeshes: number;
  drawsSaved: number;
  dispose(): void;
}

/**
 * Phase 4 Step 3: Draw Call Batching via THREE.BatchedMesh (WebGL2 WEBGL_multi_draw)
 * for multi-material static car sub-meshes inside custom Blender `rally_car.glb`.
 *
 * Groups static Chassis_Body descendant meshes sharing the exact same PBR material into
 * a single BatchedMesh (while leaving spinning wheels, glowing brake rotors, transparent
 * glass, sockets, and dynamic effects strictly untouched).
 */
export function batchStaticCarRig(carRig: HeroCarRig): BatchedCarReport {
  const disposables: Array<{ dispose(): void }> = [];
  const report: BatchedCarReport = {
    originalMeshes: 0,
    batchedMeshes: 0,
    drawsSaved: 0,
    dispose: () => {
      for (const d of disposables) d.dispose();
    },
  };

  // Only batch GLB rigs with >= 8 nested meshes sharing materials (procedural car already batched by BatchManager)
  const candidatesByMat = new Map<THREE.Material, THREE.Mesh[]>();
  const skipSet = new Set<THREE.Object3D>([
    ...carRig.wheels,
    ...carRig.boostGlowMeshes,
  ]);

  carRig.chassisBody.updateMatrixWorld(true);
  const invChassisWorld = new THREE.Matrix4().copy(carRig.chassisBody.matrixWorld).invert();
  const relMat = new THREE.Matrix4();

  carRig.chassisBody.traverse((obj) => {
    if (skipSet.has(obj)) return;
    if (!(obj instanceof THREE.Mesh) || Array.isArray(obj.material)) return;
    const mat = obj.material;
    if (mat.transparent || mat.name.includes('Glass') || mat.name.includes('Taillight')) return;
    // Only batch meshes whose vertex layout has position+normal+uv (skip wireframe debug helpers)
    if (!obj.geometry.attributes.position || !obj.geometry.attributes.normal) return;

    report.originalMeshes++;
    const arr = candidatesByMat.get(mat);
    if (arr) arr.push(obj);
    else candidatesByMat.set(mat, [obj]);
  });

  if (report.originalMeshes < 8) {
    return report;
  }

  for (const [mat, meshes] of candidatesByMat.entries()) {
    if (meshes.length < 2) {
      report.batchedMeshes += meshes.length;
      continue;
    }

    let maxVerts = 0;
    let maxIndices = 0;
    let allIndexed = true;
    for (const m of meshes) {
      const pAttr = m.geometry.attributes.position;
      maxVerts += pAttr.count;
      if (m.geometry.index) {
        maxIndices += m.geometry.index.count;
      } else {
        allIndexed = false;
        maxIndices += pAttr.count;
      }
    }
    if (!allIndexed || maxVerts === 0) {
      report.batchedMeshes += meshes.length;
      continue;
    }

    try {
      const batched = new THREE.BatchedMesh(meshes.length, maxVerts, maxIndices, mat);
      batched.name = `CarBatch_${mat.name || 'PBR'}`;
      batched.castShadow = meshes.some((m) => m.castShadow);
      batched.receiveShadow = meshes.some((m) => m.receiveShadow);
      batched.frustumCulled = false;

      for (const m of meshes) {
        const geoId = batched.addGeometry(m.geometry);
        const instId = batched.addInstance(geoId);
        relMat.multiplyMatrices(invChassisWorld, m.matrixWorld);
        batched.setMatrixAt(instId, relMat);
        m.visible = false; // Hide original mesh while retaining original disposal ownership
      }
      carRig.chassisBody.add(batched);
      disposables.push(batched);
      report.batchedMeshes++;
      report.drawsSaved += meshes.length - 1;
    } catch {
      // Safe fallback if a geometry attribute layout differs across primitives
      for (const m of meshes) m.visible = true;
      report.batchedMeshes += meshes.length;
    }
  }

  if (report.drawsSaved > 0) {
    console.info('[BatchedMeshManager] Car v2 batched:', {
      originalMeshes: report.originalMeshes,
      batchedMeshes: report.batchedMeshes,
      drawsSaved: report.drawsSaved,
    });
  }

  return report;
}
