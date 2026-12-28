import * as THREE from 'three';
import { LAYER_NON_MOVING, type JoltManager } from '@physics/JoltManager';
import {
  applySnowAccumulationShader,
  createSnowAccumulationUniforms,
  createSnowNoiseTexture,
} from '@rendering/shaders/snowAccumulation';
import { createSharedTrimSheets, remapGeometryUVBand } from '@rendering/TrimSheets';
import type { StageWorld } from './TerrainGenerator';

function createSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Stamps a constant per-vertex aSnowExposure attribute (0.0 sheltered interior, 1.0 exterior). */
function tagSnowExposure(geo: THREE.BufferGeometry, exposure: number): THREE.BufferGeometry {
  const count = geo.getAttribute('position').count;
  const arr = new Float32Array(count);
  arr.fill(exposure);
  geo.setAttribute('aSnowExposure', new THREE.BufferAttribute(arr, 1));
  return geo;
}

import type { AmbientOcclusionSystem } from '@rendering/AmbientOcclusionSystem';

export interface PopulatedWorld {
  group: THREE.Group;
  finishPos: THREE.Vector3;
  dispose(): void;
}

/**
 * Deterministic spline-driven WorldPopulator (Phase 1 Spec §4.2):
 * - Sector 2 alpine pine belts (InstancedMesh)
 * - Sector 3 modular blasted rock tunnels & avalanche sheds (aSnowExposure = 0.0 inside, 1.0 outside)
 * - Sector 4 frozen lake markers & island jump ramp
 * - Sector 5 snowbound alpine town blocks, streetlamps, industrial rooftop greebles, & floodlit finish gantry
 * - Roadside snow drift fences, concrete Jersey barriers, amber hazard beacons
 * - Distant alpine mountain peak horizon ring
 */
export function populateAlpineWorld(
  jolt: JoltManager,
  stage: StageWorld,
  scene: THREE.Scene,
  seed = 42,
  aoSystem?: AmbientOcclusionSystem,
): PopulatedWorld {
  const rng = createSeededRng(seed);
  const group = new THREE.Group();
  group.name = 'PopulatedAlpineWorld';
  const disposables: Array<{ dispose(): void }> = [];
  const track = <T extends { dispose(): void }>(d: T): T => {
    disposables.push(d);
    return d;
  };

  const { splines, sampleTerrain } = stage;
  const dummy = new THREE.Object3D();

  // Phase 2 Step 3: Shared upward snow accumulation shader uniforms (zero recompiles on toggle)
  const snowNoiseTex = track(createSnowNoiseTexture(256));
  const snowUniforms = createSnowAccumulationUniforms(snowNoiseTex);

  // Phase 3 Step 9: 3 shared master PBR trim sheets (albedo + packed ORM + normal)
  // Consolidates 8 separate materials down to 3 shader programs / texture sets.
  const trimSheets = track(createSharedTrimSheets());
  const snowFenceMat = trimSheets.streetMat;
  const barrierMat = trimSheets.streetMat;
  const tunnelRockMat = trimSheets.tunnelMat;
  const tunnelRoofMat = trimSheets.tunnelMat;
  const buildingWallMat = trimSheets.townMat;
  const buildingAccentMat = trimSheets.townMat;
  const greebleMat = trimSheets.townMat;
  const lampPoleMat = trimSheets.townMat;

  // Shared materials (patched with pbr_snow_accum_v1; tunnel interiors excluded via aSnowExposure = 0.0)
  const pineFoliageMat = track(new THREE.MeshStandardMaterial({ color: 0x1d4034, roughness: 0.9 }));
  const pineTrunkMat = track(new THREE.MeshStandardMaterial({ color: 0x4b382a, roughness: 0.95 }));
  const beaconMat = track(new THREE.MeshStandardMaterial({ color: 0xffb703, emissive: 0xff8800, emissiveIntensity: 2.0 }));
  const tunnelLampMat = track(new THREE.MeshStandardMaterial({ color: 0xffe4a0, emissive: 0xffc86b, emissiveIntensity: 2.4 }));
  const finishGantryMat = track(new THREE.MeshStandardMaterial({ color: 0xe63946, roughness: 0.45, metalness: 0.35 }));
  const rampMat = track(new THREE.MeshStandardMaterial({ color: 0x784c2a, roughness: 0.88 }));

  for (const m of [
    pineFoliageMat,
    trimSheets.streetMat,
    trimSheets.tunnelMat,
    trimSheets.townMat,
    finishGantryMat,
    rampMat,
  ]) {
    applySnowAccumulationShader(m, snowUniforms);
  }

  // 1. Sector 2 Alpine Pine Forest (and scattered pines in S1/S4 edges) via InstancedMesh
  const pineTransforms: Array<{ x: number; y: number; z: number; s: number }> = [];
  for (let i = 0; i < 650; i++) {
    const s = 0.14 + rng() * 0.68;
    if (s > 0.41 && s < 0.61) continue; // Keep tunnel mountain bare of pines inside bores
    const p = splines.getPointAtS(s);
    const t = splines.mainCurve.getTangentAt(s);
    const lenXZ = Math.max(0.001, Math.hypot(t.x, t.z));
    const nx = -t.z / lenXZ;
    const nz = t.x / lenXZ;
    const side = rng() > 0.5 ? 1 : -1;
    const offset = 18 + rng() * 68;
    const wx = p.x + nx * side * offset;
    const wz = p.z + nz * side * offset;
    const ts = sampleTerrain(wx, wz);
    if (ts.roadDistance < 16) continue;
    pineTransforms.push({ x: wx, y: ts.height, z: wz, s: 0.75 + rng() * 0.85 });
  }

  const staticAOMatrices: THREE.Matrix4[] = [];
  if (pineTransforms.length > 0) {
    const trunkGeo = track(new THREE.CylinderGeometry(0.28, 0.42, 3.2, 6));
    const foliageGeo = track(tagSnowExposure(new THREE.ConeGeometry(2.6, 8.8, 7), 1.0));
    const trunks = new THREE.InstancedMesh(trunkGeo, pineTrunkMat, pineTransforms.length);
    trunks.name = 'PineTrunks';
    const crowns = new THREE.InstancedMesh(foliageGeo, pineFoliageMat, pineTransforms.length);
    crowns.name = 'PineCrowns';
    for (let i = 0; i < pineTransforms.length; i++) {
      const pt = pineTransforms[i];
      dummy.position.set(pt.x, pt.y + 1.5 * pt.s, pt.z);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.setScalar(pt.s);
      dummy.updateMatrix();
      trunks.setMatrixAt(i, dummy.matrix);

      dummy.position.set(pt.x, pt.y + 6.4 * pt.s, pt.z);
      dummy.updateMatrix();
      crowns.setMatrixAt(i, dummy.matrix);

      dummy.position.set(pt.x, pt.y + 0.08, pt.z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(6.2 * pt.s, 1.0, 6.2 * pt.s);
      dummy.updateMatrix();
      staticAOMatrices.push(dummy.matrix.clone());
    }
    trunks.instanceMatrix.needsUpdate = true;
    crowns.instanceMatrix.needsUpdate = true;
    trunks.castShadow = true;
    trunks.receiveShadow = true;
    crowns.castShadow = true;
    crowns.receiveShadow = true;
    group.add(trunks, crowns);
  }

  // 2. Roadside snow fences, Jersey barriers, and flashing amber beacons (InstancedMesh)
  const fenceMats: THREE.Matrix4[] = [];
  const barrierMats: THREE.Matrix4[] = [];
  const beaconMats: THREE.Matrix4[] = [];

  for (let i = 8; i < 450; i += 6) {
    const s = i / 460;
    const p = splines.getPointAtS(s);
    const t = splines.mainCurve.getTangentAt(s);
    const yaw = Math.atan2(t.x, t.z);
    const nx = -t.z / Math.max(0.001, Math.hypot(t.x, t.z));
    const nz = t.x / Math.max(0.001, Math.hypot(t.x, t.z));
    const offset = s > 0.6 && s < 0.78 ? 26 : 14.5;

    for (const side of [-1, 1]) {
      const wx = p.x + nx * side * offset;
      const wz = p.z + nz * side * offset;
      const wy = sampleTerrain(wx, wz).height;
      dummy.position.set(wx, wy + 0.75, wz);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();

      if (s > 0.42 && s < 0.6) {
        barrierMats.push(dummy.matrix.clone());
      } else if (i % 12 === 0) {
        fenceMats.push(dummy.matrix.clone());
      }
      if (i % 18 === 0) {
        dummy.position.set(wx, wy + 2.2, wz);
        dummy.updateMatrix();
        beaconMats.push(dummy.matrix.clone());
      }
    }
  }

  if (fenceMats.length > 0) {
    const geo = track(
      remapGeometryUVBand(tagSnowExposure(new THREE.BoxGeometry(0.25, 1.35, 4.4), 1.0), 0.5, 1.0, 2.0),
    );
    const inst = new THREE.InstancedMesh(geo, snowFenceMat, fenceMats.length);
    inst.name = 'SnowFences';
    fenceMats.forEach((m, i) => inst.setMatrixAt(i, m));
    inst.instanceMatrix.needsUpdate = true;
    inst.castShadow = true;
    inst.receiveShadow = true;
    group.add(inst);
  }
  if (barrierMats.length > 0) {
    const geo = track(
      remapGeometryUVBand(tagSnowExposure(new THREE.BoxGeometry(0.75, 1.05, 3.8), 1.0), 0.0, 0.5, 1.0),
    );
    const inst = new THREE.InstancedMesh(geo, barrierMat, barrierMats.length);
    inst.name = 'JerseyBarriers';
    barrierMats.forEach((m, i) => inst.setMatrixAt(i, m));
    inst.instanceMatrix.needsUpdate = true;
    inst.castShadow = true;
    inst.receiveShadow = true;
    group.add(inst);
  }
  if (beaconMats.length > 0) {
    const geo = track(new THREE.BoxGeometry(0.38, 0.38, 0.38));
    const inst = new THREE.InstancedMesh(geo, beaconMat, beaconMats.length);
    inst.name = 'HazardBeacons';
    beaconMats.forEach((m, i) => inst.setMatrixAt(i, m));
    inst.instanceMatrix.needsUpdate = true;
    // Micro-greeble: never casts shadow
    inst.castShadow = false;
    group.add(inst);
  }

  // 3. Sector 3 Modular Blasted Rock Tunnels & Avalanche Sheds (InstancedMesh)
  // Interior faces tagged with aSnowExposure = 0.0; exterior roof shell tagged 1.0
  const innerArchGeo = track(
    remapGeometryUVBand(
      tagSnowExposure(new THREE.CylinderGeometry(11.5, 11.5, 28, 10, 1, true, 0, Math.PI), 0.0),
      0.0,
      0.55,
      2.0,
    ),
  );
  innerArchGeo.rotateZ(Math.PI / 2);
  innerArchGeo.rotateY(Math.PI / 2);
  const outerRoofGeo = track(
    remapGeometryUVBand(tagSnowExposure(new THREE.BoxGeometry(25, 1.4, 28), 1.0), 0.55, 1.0, 2.0),
  );
  const lampStripGeo = track(new THREE.BoxGeometry(0.6, 0.25, 4.5));

  const tunnelMatrices: THREE.Matrix4[] = [];
  const roofMatrices: THREE.Matrix4[] = [];
  const tLampMatrices: THREE.Matrix4[] = [];
  for (let s = 0.44; s <= 0.56; s += 0.015) {
    const p = splines.getPointAtS(s);
    const t = splines.mainCurve.getTangentAt(s);
    const yaw = Math.atan2(t.x, t.z);
    dummy.position.set(p.x, p.y - 0.5, p.z);
    dummy.rotation.set(0, yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    tunnelMatrices.push(dummy.matrix.clone());

    dummy.position.set(p.x, p.y + 10.7, p.z);
    dummy.updateMatrix();
    roofMatrices.push(dummy.matrix.clone());

    dummy.position.set(p.x, p.y + 10.1, p.z);
    dummy.updateMatrix();
    tLampMatrices.push(dummy.matrix.clone());
  }
  const addInstanced = (
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    mats: THREE.Matrix4[],
    castShadow = false,
    name = '',
  ): void => {
    if (mats.length === 0) return;
    const inst = new THREE.InstancedMesh(geo, mat, mats.length);
    if (name) inst.name = name;
    for (let i = 0; i < mats.length; i++) inst.setMatrixAt(i, mats[i]);
    inst.instanceMatrix.needsUpdate = true;
    inst.castShadow = castShadow;
    inst.receiveShadow = true;
    group.add(inst);
  };
  addInstanced(innerArchGeo, tunnelRockMat, tunnelMatrices, true, 'TunnelArches');
  addInstanced(outerRoofGeo, tunnelRoofMat, roofMatrices, true, 'TunnelRoofs');
  addInstanced(lampStripGeo, tunnelLampMat, tLampMatrices, false, 'TunnelLamps');

  // 4. Timber Jump Ramps (Sector 2 & Sector 4 island cut)
  const jumpSpots = [
    { s: 0.29, width: 8.5, angleDeg: 14 },
    { s: 0.68, width: 10.5, angleDeg: 12 },
  ];
  for (const js of jumpSpots) {
    const p = splines.getPointAtS(js.s);
    const t = splines.mainCurve.getTangentAt(js.s);
    const yaw = Math.atan2(t.x, t.z);
    const rad = THREE.MathUtils.degToRad(js.angleDeg);
    const len = 12;
    const thick = 0.8;
    const geo = track(tagSnowExposure(new THREE.BoxGeometry(js.width, thick, len), 1.0));
    const mesh = new THREE.Mesh(geo, rampMat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(-rad, yaw, 0, 'YXZ'));
    const cy = p.y + Math.sin(rad) * (len * 0.42);
    mesh.position.set(p.x, cy, p.z);
    mesh.quaternion.copy(quat);
    group.add(mesh);

    jolt.createStaticBox(
      { x: js.width * 0.5, y: thick * 0.5, z: len * 0.5 },
      { x: p.x, y: cy, z: p.z },
      0.78,
      0.0,
      LAYER_NON_MOVING,
      { x: quat.x, y: quat.y, z: quat.z, w: quat.w },
    );
  }

  // 5. Sector 5 Snowbound Alpine Industrial Town + Greebles + Streetlamps (shared Trim_Town sheet)
  const buildingGeo = track(
    remapGeometryUVBand(tagSnowExposure(new THREE.BoxGeometry(1, 1, 1), 1.0), 0.0, 0.5, 1.0),
  );
  const buildingAccentGeo = track(
    remapGeometryUVBand(tagSnowExposure(new THREE.BoxGeometry(1, 1, 1), 1.0), 0.5, 0.72, 1.0),
  );
  const hvacGeo = track(
    remapGeometryUVBand(tagSnowExposure(new THREE.BoxGeometry(2.6, 1.4, 2.2), 1.0), 0.72, 0.88, 1.0),
  );
  const poleGeo = track(
    remapGeometryUVBand(tagSnowExposure(new THREE.CylinderGeometry(0.18, 0.24, 9.5, 6), 1.0), 0.88, 1.0, 1.0),
  );
  const lampHeadGeo = track(new THREE.BoxGeometry(1.4, 0.28, 0.6));

  const wallMats: THREE.Matrix4[] = [];
  const accentMats: THREE.Matrix4[] = [];
  const hvacMats: THREE.Matrix4[] = [];
  const poleMats: THREE.Matrix4[] = [];
  const headMats: THREE.Matrix4[] = [];

  for (let s = 0.79; s <= 0.985; s += 0.018) {
    const p = splines.getPointAtS(s);
    const t = splines.mainCurve.getTangentAt(s);
    const yaw = Math.atan2(t.x, t.z);
    const nx = -t.z / Math.max(0.001, Math.hypot(t.x, t.z));
    const nz = t.x / Math.max(0.001, Math.hypot(t.x, t.z));

    for (const side of [-1, 1]) {
      const dist = 22 + rng() * 14;
      const bw = 12 + rng() * 12;
      const bh = 9 + rng() * 16;
      const bd = 14 + rng() * 12;
      const bx = p.x + nx * side * dist;
      const bz = p.z + nz * side * dist;
      const by = sampleTerrain(bx, bz).height;

      dummy.position.set(bx, by + bh * 0.5 - 1.5, bz);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(bw, bh, bd);
      dummy.updateMatrix();
      if (rng() > 0.45) {
        wallMats.push(dummy.matrix.clone());
      } else {
        accentMats.push(dummy.matrix.clone());
      }

      dummy.position.set(bx, by + 0.08, bz);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(bw * 1.45, 1.0, bd * 1.45);
      dummy.updateMatrix();
      staticAOMatrices.push(dummy.matrix.clone());

      dummy.position.set(bx + (rng() - 0.5) * 3, by + bh - 0.8, bz + (rng() - 0.5) * 3);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      hvacMats.push(dummy.matrix.clone());

      const lx = p.x + nx * side * 14.5;
      const lz = p.z + nz * side * 14.5;
      const ly = sampleTerrain(lx, lz).height;
      dummy.position.set(lx, ly + 4.75, lz);
      dummy.rotation.set(0, yaw, 0);
      dummy.updateMatrix();
      poleMats.push(dummy.matrix.clone());

      dummy.position.set(lx - nx * side * 0.8, ly + 9.4, lz - nz * side * 0.8);
      dummy.updateMatrix();
      headMats.push(dummy.matrix.clone());
    }
  }
  addInstanced(buildingGeo, buildingWallMat, wallMats, true, 'TownBuildingsWall');
  addInstanced(buildingAccentGeo, buildingAccentMat, accentMats, true, 'TownBuildingsAccent');
  addInstanced(hvacGeo, greebleMat, hvacMats, false, 'TownHVAC'); // micro-greeble: no shadow cast
  addInstanced(poleGeo, lampPoleMat, poleMats, true, 'StreetPoles');
  addInstanced(lampHeadGeo, tunnelLampMat, headMats, false, 'StreetLampHeads');
  if (aoSystem) {
    aoSystem.createStaticAOLayer(staticAOMatrices, group, 1.0);
  }

  // Floodlit Finish Gantry at s = 0.992
  const finishPos = splines.getPointAtS(0.992);
  const finT = splines.mainCurve.getTangentAt(0.992);
  const finYaw = Math.atan2(finT.x, finT.z);
  const gantry = new THREE.Group();
  gantry.name = 'FinishGantry';
  gantry.position.copy(finishPos);
  gantry.rotation.y = finYaw;

  const legGeo = track(tagSnowExposure(new THREE.BoxGeometry(1.4, 11, 1.4), 1.0));
  const legL = new THREE.Mesh(legGeo, finishGantryMat);
  legL.position.set(12.5, 5.5, 0);
  const legR = new THREE.Mesh(legGeo, finishGantryMat);
  legR.position.set(-12.5, 5.5, 0);
  const bannerGeo = track(tagSnowExposure(new THREE.BoxGeometry(27, 2.8, 1.6), 1.0));
  const banner = new THREE.Mesh(bannerGeo, finishGantryMat);
  banner.position.set(0, 10.6, 0);
  const lightBarGeo = track(new THREE.BoxGeometry(24, 0.5, 1.9));
  const lightBar = new THREE.Mesh(lightBarGeo, tunnelLampMat);
  lightBar.position.set(0, 9.1, 0);
  gantry.add(legL, legR, banner, lightBar);
  group.add(gantry);

  // 6. Coarse Visual-Only Outer Alpine Mountain Skirt (zero Jolt colliders, seamless wrap)
  const ringSegs = 96;
  const radSegs = 8;
  const skirtVerts: number[] = [];
  const skirtCols: number[] = [];
  const skirtIndices: number[] = [];
  const cSkirtLow = new THREE.Color(0x2d3f55);
  const cSkirtSnow = new THREE.Color(0x88a0bc);
  const cTmp = new THREE.Color();

  for (let ir = 0; ir <= radSegs; ir++) {
    const rt = ir / radSegs;
    // Start smoothly outside track corridor and sweep gently out to distant alpine horizon
    const radiusX = THREE.MathUtils.lerp(2480, 5600, rt);
    const radiusZ = THREE.MathUtils.lerp(1320, 3600, rt);
    for (let ia = 0; ia <= ringSegs; ia++) {
      // Exact wrap angle on final vertex so ia === ringSegs matches ia === 0 identically
      const a = ia === ringSegs ? 0 : (ia / ringSegs) * Math.PI * 2;
      const rx = Math.cos(a) * radiusX;
      const rz = Math.sin(a) * radiusZ;

      const ridge =
        Math.sin(a * 4 + 0.3) * 0.36 +
        Math.sin(a * 9 - 1.1) * 0.24 +
        Math.sin(a * 17 + 2.0) * 0.14 +
        Math.cos(a * 29 - 0.5) * 0.08;
      // Gentle valley dip at inner edge rising smoothly to rolling alpine peaks at rt ~ 0.65
      const rise = Math.pow(Math.sin(Math.min(1, rt) * Math.PI * 0.72), 1.35);
      const baseMacro = -280 + THREE.MathUtils.clamp(-rx / 2600, -0.5, 1.0) * 260;
      const ry = baseMacro - (1 - rt) * 240 + rise * (320 + ridge * 190);

      skirtVerts.push(rx, ry, rz);
      const snowMix = THREE.MathUtils.clamp((ry - baseMacro + 40) / 360, 0, 0.85);
      cTmp.copy(cSkirtLow).lerp(cSkirtSnow, snowMix);
      skirtCols.push(cTmp.r, cTmp.g, cTmp.b);
    }
  }
  const stride = ringSegs + 1;
  for (let ir = 0; ir < radSegs; ir++) {
    for (let ia = 0; ia < ringSegs; ia++) {
      const a = ir * stride + ia;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      skirtIndices.push(a, b, c, b, d, c);
    }
  }
  const skirtGeo = track(new THREE.BufferGeometry());
  skirtGeo.setAttribute('position', new THREE.Float32BufferAttribute(skirtVerts, 3));
  skirtGeo.setAttribute('color', new THREE.Float32BufferAttribute(skirtCols, 3));
  skirtGeo.setIndex(skirtIndices);
  skirtGeo.computeVertexNormals();
  const skirtMat = track(
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.92,
      metalness: 0.02,
      side: THREE.DoubleSide,
    }),
  );
  const skirtMesh = new THREE.Mesh(skirtGeo, skirtMat);
  skirtMesh.name = 'OuterMountainSkirt';
  group.add(skirtMesh);

  scene.add(group);

  return {
    group,
    finishPos,
    dispose: () => {
      group.removeFromParent();
      for (const d of disposables) d.dispose();
    },
  };
}
