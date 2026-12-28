import * as THREE from 'three';
import { LAYER_NON_MOVING, type JoltManager } from '@physics/JoltManager';
import { SURFACE_TABLE } from '@physics/SurfaceGrid';
import { SURFACE_IDS, type SurfaceId } from '@world/SectorTypes';

export interface WorldEnvironment {
  group: THREE.Group;
  spawnPos: { x: number; y: number; z: number };
  spawnYaw: number;
  terrainMaterials: THREE.MeshStandardMaterial[];
  surfaceMaterials?: Partial<Record<SurfaceId, THREE.MeshStandardMaterial>>;
  sampleSurfaceId(x: number, z: number): SurfaceId;
  getRespawnPoint(x: number, z: number): { pos: { x: number; y: number; z: number }; yaw: number };
  dispose(): void;
}

/**
 * 400 m x 400 m Proving Ground Test Arena (Phase 1 Spec §2.1):
 * - Four color-coded surface strips (Packed Snow, Deep Powder, Glare Ice, Wet Tarmac)
 * - 60 m slalom cone course
 * - Three calibrated jump ramps (12 deg, 18 deg, 25 deg)
 * - Banked drift bowl ring markers
 */
export function buildProvingGround(jolt: JoltManager, scene: THREE.Scene): WorldEnvironment {
  const group = new THREE.Group();
  group.name = 'ProvingGround';
  const disposables: Array<{ dispose(): void }> = [];
  const track = <T extends { dispose(): void }>(d: T): T => {
    disposables.push(d);
    return d;
  };

  // Base flat collision floor (400 x 400 m, top at y = 0)
  jolt.createStaticBox({ x: 200, y: 0.5, z: 200 }, { x: 0, y: -0.5, z: 0 }, 0.85, 0.0, LAYER_NON_MOVING);

  // Subtle perimeter barrier walls
  const wallDefs: Array<{ hx: number; hz: number; x: number; z: number }> = [
    { hx: 200, hz: 1, x: 0, z: 200 },
    { hx: 200, hz: 1, x: 0, z: -200 },
    { hx: 1, hz: 200, x: 200, z: 0 },
    { hx: 1, hz: 200, x: -200, z: 0 },
  ];
  const wallMat = track(new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.9 }));
  for (const w of wallDefs) {
    jolt.createStaticBox({ x: w.hx, y: 2.0, z: w.hz }, { x: w.x, y: 2.0, z: w.z }, 0.5, 0.1, LAYER_NON_MOVING);
    const geo = track(new THREE.BoxGeometry(w.hx * 2, 4, w.hz * 2));
    const mesh = new THREE.Mesh(geo, wallMat);
    mesh.position.set(w.x, 2, w.z);
    group.add(mesh);
  }

  // Main Packed Snow ground base
  const baseGeo = track(new THREE.PlaneGeometry(400, 400));
  const baseMat = track(new THREE.MeshStandardMaterial({ color: SURFACE_TABLE[0].colorHex, roughness: 0.88 }));
  const baseMesh = new THREE.Mesh(baseGeo, baseMat);
  baseMesh.rotation.x = -Math.PI / 2;
  group.add(baseMesh);

  // Reference grid for crisp speed perception
  const grid = new THREE.GridHelper(400, 40, 0x64748b, 0xb6c8dc);
  grid.position.y = 0.02;
  group.add(grid);

  // Four color-coded surface test strips along Z (-100 to +140)
  // X bands: [-60,-30] Deep Powder | [-30,0] Packed Snow | [0,30] Glare Ice | [30,60] Wet Tarmac
  const strips: Array<{ xCenter: number; id: SurfaceId; width: number; roughness: number }> = [
    { xCenter: -45, id: SURFACE_IDS.DEEP_POWDER, width: 30, roughness: 0.98 },
    { xCenter: -15, id: SURFACE_IDS.PACKED_SNOW, width: 30, roughness: 0.82 },
    { xCenter: 15, id: SURFACE_IDS.GLARE_ICE, width: 30, roughness: 0.14 },
    { xCenter: 45, id: SURFACE_IDS.WET_TARMAC, width: 30, roughness: 0.32 },
  ];
  const terrainMaterials: THREE.MeshStandardMaterial[] = [baseMat];
  const surfaceMaterials: Partial<Record<SurfaceId, THREE.MeshStandardMaterial>> = {};
  for (const s of strips) {
    const info = SURFACE_TABLE[s.id];
    const geo = track(new THREE.PlaneGeometry(s.width, 240));
    const mat = track(
      new THREE.MeshStandardMaterial({
        color: info.colorHex,
        roughness: s.roughness,
        metalness: s.id === SURFACE_IDS.GLARE_ICE ? 0.35 : 0.05,
      }),
    );
    surfaceMaterials[s.id] = mat;
    if (s.id === SURFACE_IDS.PACKED_SNOW || s.id === SURFACE_IDS.DEEP_POWDER) {
      terrainMaterials.push(mat);
    }
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(s.xCenter, 0.03, 20);
    group.add(mesh);
  }

  // Three calibrated jump ramps (12 deg, 18 deg, 25 deg) at x = -15, 15, 45, z = 65
  const rampDefs = [
    { x: -15, z: 65, angleDeg: 12, color: 0x38d9ff },
    { x: 15, z: 65, angleDeg: 18, color: 0xfbbf24 },
    { x: 45, z: 65, angleDeg: 25, color: 0xf87171 },
  ];
  for (const r of rampDefs) {
    const rad = THREE.MathUtils.degToRad(r.angleDeg);
    const length = 10.0;
    const width = 8.0;
    const thickness = 0.8;
    const height = Math.sin(rad) * length;
    const geo = track(new THREE.BoxGeometry(width, thickness, length));
    const mat = track(new THREE.MeshStandardMaterial({ color: r.color, roughness: 0.6 }));
    const mesh = new THREE.Mesh(geo, mat);

    const quat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -rad);
    const cy = height * 0.5 - Math.cos(rad) * (thickness * 0.5);
    mesh.position.set(r.x, cy, r.z);
    mesh.quaternion.copy(quat);
    group.add(mesh);

    jolt.createStaticBox(
      { x: width * 0.5, y: thickness * 0.5, z: length * 0.5 },
      { x: r.x, y: cy, z: r.z },
      0.8,
      0.0,
      LAYER_NON_MOVING,
      { x: quat.x, y: quat.y, z: quat.z, w: quat.w },
    );
  }

  // 60 m Slalom cone course (InstancedMesh) along x = -15, z = -70 .. -10
  const coneGeo = track(new THREE.ConeGeometry(0.28, 0.82, 8));
  const coneMat = track(new THREE.MeshStandardMaterial({ color: 0xf97316, roughness: 0.55 }));
  const coneCount = 12;
  const cones = new THREE.InstancedMesh(coneGeo, coneMat, coneCount);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < coneCount; i++) {
    dummy.position.set(-15 + (i % 2 === 0 ? -4.2 : 4.2), 0.41, -70 + i * 5.4);
    dummy.updateMatrix();
    cones.setMatrixAt(i, dummy.matrix);
  }
  cones.instanceMatrix.needsUpdate = true;
  group.add(cones);

  // Banked drift bowl marker ring around (x = -115, z = 20, radius = 42 m)
  const bowlGeo = track(new THREE.RingGeometry(34, 48, 48));
  const bowlMat = track(new THREE.MeshStandardMaterial({ color: 0x7cb9e8, roughness: 0.18, side: THREE.DoubleSide }));
  const bowlMesh = new THREE.Mesh(bowlGeo, bowlMat);
  bowlMesh.rotation.x = -Math.PI / 2;
  bowlMesh.position.set(-115, 0.04, 20);
  group.add(bowlMesh);

  const pylonGeo = track(new THREE.CylinderGeometry(0.35, 0.35, 3.2, 8));
  const pylonMat = track(new THREE.MeshStandardMaterial({ color: 0xfacc15, roughness: 0.5 }));
  const pylons = new THREE.InstancedMesh(pylonGeo, pylonMat, 12);
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    dummy.position.set(-115 + Math.cos(a) * 50, 1.6, 20 + Math.sin(a) * 50);
    dummy.updateMatrix();
    pylons.setMatrixAt(i, dummy.matrix);
  }
  pylons.instanceMatrix.needsUpdate = true;
  group.add(pylons);

  scene.add(group);

  const sampleSurfaceId = (x: number, z: number): SurfaceId => {
    // Drift bowl ice ring
    const dx = x - -115;
    const dz = z - 20;
    const distSq = dx * dx + dz * dz;
    if (distSq >= 34 * 34 && distSq <= 48 * 48) return SURFACE_IDS.GLARE_ICE;

    if (z >= -100 && z <= 140) {
      if (x >= -60 && x < -30) return SURFACE_IDS.DEEP_POWDER;
      if (x >= -30 && x < 0) return SURFACE_IDS.PACKED_SNOW;
      if (x >= 0 && x < 30) return SURFACE_IDS.GLARE_ICE;
      if (x >= 30 && x <= 60) return SURFACE_IDS.WET_TARMAC;
    }
    return SURFACE_IDS.PACKED_SNOW;
  };

  return {
    group,
    spawnPos: { x: -15, y: 1.5, z: -85 },
    spawnYaw: 0,
    terrainMaterials,
    surfaceMaterials,
    sampleSurfaceId,
    getRespawnPoint: () => ({ pos: { x: -15, y: 1.5, z: -85 }, yaw: 0 }),
    dispose: () => {
      group.removeFromParent();
      for (const d of disposables) d.dispose();
    },
  };
}
