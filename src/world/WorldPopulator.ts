import * as THREE from 'three';
import { LAYER_NON_MOVING, type ImpactMaterial, type JoltManager } from '@physics/JoltManager';
import {
  applySnowAccumulationShader,
  createSnowAccumulationUniforms,
  createSnowNoiseTexture,
} from '@rendering/shaders/snowAccumulation';
import { createSharedTrimSheets, remapGeometryUVBand } from '@rendering/TrimSheets';
import type { AmbientOcclusionSystem } from '@rendering/AmbientOcclusionSystem';
import type { DebrisPool } from '@perf/DebrisPool';
import { addKitInstances, type WorldAssetKits } from './WorldAssetKits';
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

interface TreeSnowClumpSpot {
  x: number;
  y: number;
  z: number;
  scale: number;
  heightM: number;
  cooldownSec: number;
  variant: 0 | 1 | 2;
  instanceIdx: number;
  baseMatrix: THREE.Matrix4;
}

interface BreakableProp {
  meshes: THREE.InstancedMesh[];
  clumpMeshes?: THREE.InstancedMesh[];
  instanceIdx: number;
  x: number;
  y: number;
  z: number;
  radius: number;
  baseScale: THREE.Vector3;
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  vel: THREE.Vector3;
  angVel: THREE.Vector3;
  state: 'intact' | 'flying' | 'gone';
  age: number;
  debrisScale: number;
}

export interface PopulatedWorld {
  group: THREE.Group;
  finishPos: THREE.Vector3;
  /** RDR2-style interactive tree snow clump shedding when car drives past pines. */
  updateTreeSnowDrops(dt: number, carPos: THREE.Vector3, speedKmh: number, debrisPool: DebrisPool): void;
  /** Updates breakable/knockable props (snow fences, beacons, fallen logs, small saplings). */
  updateBreakables(
    dt: number,
    carPos: THREE.Vector3,
    carVel: THREE.Vector3,
    speedKmh: number,
    debrisPool: DebrisPool,
    onSmash?: (strength: number) => void,
  ): void;
  dispose(): void;
}

/**
 * Deterministic spline-driven WorldPopulator:
 * Uses all 4 heavy-greebled Blender GLB kits when provided (`foliage_kit`, `tunnels_kit`,
 * `town_kit`, `street_kit`) with clean procedural fallbacks for any missing kit.
 */
export function populateAlpineWorld(
  jolt: JoltManager,
  stage: StageWorld,
  scene: THREE.Scene,
  seed = 42,
  aoSystem?: AmbientOcclusionSystem,
  kits?: WorldAssetKits | null,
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

  // Shared upward snow accumulation shader uniforms (used for procedural fallbacks & jump ramps)
  const snowNoiseTex = track(createSnowNoiseTexture(256));
  const snowUniforms = createSnowAccumulationUniforms(snowNoiseTex);

  const trimSheets = track(createSharedTrimSheets());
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

  const staticAOMatrices: THREE.Matrix4[] = [];
  const treeSnowSpots: TreeSnowClumpSpot[] = [];
  const breakables: BreakableProp[] = [];
  const clumpMeshes: [THREE.InstancedMesh[], THREE.InstancedMesh[], THREE.InstancedMesh[]] = [[], [], []];
  const tmpDropMat = new THREE.Matrix4();
  const tmpDropPos = new THREE.Vector3();
  const tmpDropQuat = new THREE.Quaternion();
  const tmpDropScale = new THREE.Vector3();
  const tmpColQuat = new THREE.Quaternion();
  const tmpColAxis = new THREE.Vector3(0, 1, 0);
  const tmpTumbleQ = new THREE.Quaternion();
  const tmpTumbleEuler = new THREE.Euler();
  const tmpZeroMat = new THREE.Matrix4().makeScale(0, 0, 0);

  const addStaticYawBox = (
    hx: number,
    hy: number,
    hz: number,
    cx: number,
    cy: number,
    cz: number,
    yaw: number,
    friction = 0.28,
    restitution = 0.14,
    material: ImpactMaterial = 'concrete',
  ): void => {
    tmpColQuat.setFromAxisAngle(tmpColAxis, yaw);
    jolt.createStaticBox(
      { x: hx, y: hy, z: hz },
      { x: cx, y: cy, z: cz },
      friction,
      restitution,
      LAYER_NON_MOVING,
      { x: tmpColQuat.x, y: tmpColQuat.y, z: tmpColQuat.z, w: tmpColQuat.w },
      material,
    );
  };

  const registerBreakables = (
    meshes: THREE.InstancedMesh[],
    mats: THREE.Matrix4[],
    radius: number,
    debrisScale = 0.9,
    extraClumpMeshes?: THREE.InstancedMesh[],
  ): void => {
    if (meshes.length === 0) return;
    for (let i = 0; i < mats.length; i++) {
      mats[i].decompose(tmpDropPos, tmpDropQuat, tmpDropScale);
      breakables.push({
        meshes,
        clumpMeshes: extraClumpMeshes,
        instanceIdx: i,
        x: tmpDropPos.x,
        y: tmpDropPos.y,
        z: tmpDropPos.z,
        radius,
        baseScale: tmpDropScale.clone(),
        pos: tmpDropPos.clone(),
        quat: tmpDropQuat.clone(),
        vel: new THREE.Vector3(),
        angVel: new THREE.Vector3(),
        state: 'intact',
        age: 0,
        debrisScale,
      });
    }
  };

  // Helper to register procedural/fallback single-material InstancedMesh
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

  // =========================================================================
  // 1. Sector 1/2/4 Alpine Pines, Snow Clumps, Boulders & Fallen Logs
  // =========================================================================
  const hasFoliageKit = Boolean(kits?.foliage.pineTall || kits?.foliage.pineMed || kits?.foliage.pineSmall);

  const tallMats: THREE.Matrix4[] = [];
  const medMats: THREE.Matrix4[] = [];
  const smallMats: THREE.Matrix4[] = [];
  const tallSpots: TreeSnowClumpSpot[] = [];
  const medSpots: TreeSnowClumpSpot[] = [];
  const smallSpots: TreeSnowClumpSpot[] = [];

  // Slightly richer count for hero visual framing around the track corridor
  const targetPines = hasFoliageKit ? 520 : 650;
  for (let i = 0; i < targetPines; i++) {
    const s = 0.03 + rng() * 0.80;
    if (s > 0.415 && s < 0.595) continue; // Keep tunnel mountain clear of pines inside bores
    const p = splines.getPointAtS(s);
    const t = splines.mainCurve.getTangentAt(s);
    const lenXZ = Math.max(0.001, Math.hypot(t.x, t.z));
    const nx = -t.z / lenXZ;
    const nz = t.x / lenXZ;
    const side = rng() > 0.5 ? 1 : -1;
    // Keep inner belt closer so RDR2 interactive snow drops trigger naturally when brushing corners
    const nearEdge = rng() < 0.24;
    const offset = nearEdge ? 10.5 + rng() * 6.5 : 17.0 + rng() * 64;
    const wx = p.x + nx * side * offset;
    const wz = p.z + nz * side * offset;
    const ts = sampleTerrain(wx, wz);
    if (ts.roadDistance < 10.2) continue;
    // Skip trees sitting directly on top of the frozen lake water surface
    if (s > 0.62 && s < 0.76 && side < 0) continue;

    const r = rng();
    const scale = hasFoliageKit ? 0.68 + rng() * 0.36 : 0.75 + rng() * 0.85;
    const yaw = rng() * Math.PI * 2;
    dummy.position.set(wx, ts.height - 0.12, wz);
    dummy.rotation.set(0, yaw, 0);
    dummy.scale.setScalar(scale);
    dummy.updateMatrix();
    const matCopy = dummy.matrix.clone();

    if (r < 0.34) {
      tallSpots.push({ x: wx, y: ts.height, z: wz, scale, heightM: 16.5 * scale, cooldownSec: 0, variant: 0, instanceIdx: tallMats.length, baseMatrix: matCopy.clone() });
      tallMats.push(matCopy);
    } else if (r < 0.72) {
      medSpots.push({ x: wx, y: ts.height, z: wz, scale, heightM: 11.5 * scale, cooldownSec: 0, variant: 1, instanceIdx: medMats.length, baseMatrix: matCopy.clone() });
      medMats.push(matCopy);
    } else {
      smallSpots.push({ x: wx, y: ts.height, z: wz, scale, heightM: 6.2 * scale, cooldownSec: 0, variant: 2, instanceIdx: smallMats.length, baseMatrix: matCopy.clone() });
      smallMats.push(matCopy);
    }

    // Grounding AO skirt under every tree
    dummy.position.set(wx, ts.height + 0.08, wz);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(5.8 * scale, 1.0, 5.8 * scale);
    dummy.updateMatrix();
    staticAOMatrices.push(dummy.matrix.clone());
  }

  if (hasFoliageKit && kits) {
    // Extra low/mid roadside Pine_Small saplings replacing the stubby procedural crossed-card shrubs
    if (kits.foliage.pineSmall) {
      for (let i = 0; i < 240; i++) {
        const s = 0.02 + rng() * 0.94;
        if ((s > 0.42 && s < 0.58) || (s > 0.625 && s < 0.755)) continue;
        const p = splines.getPointAtS(s);
        const t = splines.mainCurve.getTangentAt(s);
        const lenXZ = Math.max(0.001, Math.hypot(t.x, t.z));
        const nx = -t.z / lenXZ;
        const nz = t.x / lenXZ;
        const side = rng() > 0.5 ? 1 : -1;
        const offset = 11.4 + rng() * 28;
        const wx = p.x + nx * side * offset;
        const wz = p.z + nz * side * offset;
        const ts = sampleTerrain(wx, wz);
        if (ts.roadDistance < 10.6) continue;
        const sc = 0.40 + rng() * 0.34;
        dummy.position.set(wx, ts.height - 0.14, wz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.setScalar(sc);
        dummy.updateMatrix();
        const mCopy = dummy.matrix.clone();
        smallSpots.push({ x: wx, y: ts.height, z: wz, scale: sc, heightM: 6.2 * sc, cooldownSec: 0, variant: 2, instanceIdx: smallMats.length, baseMatrix: mCopy.clone() });
        smallMats.push(mCopy);
      }
    }

    addKitInstances(kits.foliage.pineTall, tallMats, group, 'PineHero_Tall', true, true, true);
    addKitInstances(kits.foliage.pineMed, medMats, group, 'PineHero_Med', true, true, true);
    const smallPineMeshes = addKitInstances(kits.foliage.pineSmall, smallMats, group, 'PineHero_Small', true, true, true);

    // Separate SnowClump_Pine_* meshes for RDR2 interactive snow shedding
    clumpMeshes[0] = addKitInstances(kits.foliage.snowTall, tallMats, group, 'SnowClump_Tall', false, true);
    clumpMeshes[1] = addKitInstances(kits.foliage.snowMed, medMats, group, 'SnowClump_Med', false, true);
    clumpMeshes[2] = addKitInstances(kits.foliage.snowSmall, smallMats, group, 'SnowClump_Small', false, true);
    treeSnowSpots.push(...tallSpots, ...medSpots, ...smallSpots);

    // Solid trunk colliders for mature trees (Tall/Med); small saplings are breakable!
    for (const sp of tallSpots) {
      addStaticYawBox(0.46 * sp.scale, 3.8 * sp.scale, 0.46 * sp.scale, sp.x, sp.y + 3.6 * sp.scale, sp.z, 0, 0.35, 0.12, 'wood');
    }
    for (const sp of medSpots) {
      addStaticYawBox(0.36 * sp.scale, 3.2 * sp.scale, 0.36 * sp.scale, sp.x, sp.y + 3.0 * sp.scale, sp.z, 0, 0.35, 0.12, 'wood');
    }
    registerBreakables(smallPineMeshes, smallMats, 1.35, 0.95, clumpMeshes[2]);

    // Scatter jagged granite boulders & frost-covered fallen logs along slopes/shoulders
    const boulderAMats: THREE.Matrix4[] = [];
    const boulderBMats: THREE.Matrix4[] = [];
    const logMats: THREE.Matrix4[] = [];
    for (let i = 0; i < 160; i++) {
      const s = rng();
      if (s > 0.43 && s < 0.57) continue;
      const p = splines.getPointAtS(s);
      const t = splines.mainCurve.getTangentAt(s);
      const lenXZ = Math.max(0.001, Math.hypot(t.x, t.z));
      const nx = -t.z / lenXZ;
      const nz = t.x / lenXZ;
      const side = rng() > 0.5 ? 1 : -1;
      const offset = 12.5 + rng() * 52;
      const wx = p.x + nx * side * offset;
      const wz = p.z + nz * side * offset;
      const ts = sampleTerrain(wx, wz);
      if (ts.roadDistance < 11.8) continue;

      const rYaw = rng() * Math.PI * 2;
      dummy.position.set(wx, ts.height - 0.18, wz);
      dummy.rotation.set(0, rYaw, 0);
      const sc = 0.72 + rng() * 1.15;
      dummy.scale.setScalar(sc);
      dummy.updateMatrix();
      const pick = rng();
      if (pick < 0.42) {
        boulderAMats.push(dummy.matrix.clone());
        addStaticYawBox(1.65 * sc, 0.95 * sc, 1.15 * sc, wx, ts.height + 0.75 * sc, wz, rYaw, 0.35, 0.15, 'rock');
      } else if (pick < 0.80) {
        boulderBMats.push(dummy.matrix.clone());
        addStaticYawBox(0.95 * sc, 0.70 * sc, 0.85 * sc, wx, ts.height + 0.55 * sc, wz, rYaw, 0.35, 0.15, 'rock');
      } else {
        dummy.position.y = ts.height - 0.08;
        dummy.scale.setScalar(0.85 + rng() * 0.45);
        dummy.updateMatrix();
        logMats.push(dummy.matrix.clone());
      }
    }
    addKitInstances(kits.foliage.boulderA, boulderAMats, group, 'BoulderA', true, true);
    addKitInstances(kits.foliage.boulderB, boulderBMats, group, 'BoulderB', true, true);
    const logMeshes = addKitInstances(kits.foliage.fallenLog, logMats, group, 'FallenLog', true, true);
    registerBreakables(logMeshes, logMats, 1.8, 0.85);
  } else {
    // Fallback procedural cones if GLB unavailable
    const allMats = [...tallMats, ...medMats, ...smallMats];
    if (allMats.length > 0) {
      const trunkGeo = track(new THREE.CylinderGeometry(0.28, 0.42, 3.2, 6));
      const foliageGeo = track(tagSnowExposure(new THREE.ConeGeometry(2.6, 8.8, 7), 1.0));
      const trunks = new THREE.InstancedMesh(trunkGeo, pineTrunkMat, allMats.length);
      trunks.name = 'PineTrunks';
      const crowns = new THREE.InstancedMesh(foliageGeo, pineFoliageMat, allMats.length);
      crowns.name = 'PineCrowns';
      for (let i = 0; i < allMats.length; i++) {
        allMats[i].decompose(tmpDropPos, tmpDropQuat, tmpDropScale);
        dummy.position.set(tmpDropPos.x, tmpDropPos.y + 1.5 * tmpDropScale.y, tmpDropPos.z);
        dummy.quaternion.copy(tmpDropQuat);
        dummy.scale.copy(tmpDropScale);
        dummy.updateMatrix();
        trunks.setMatrixAt(i, dummy.matrix);
        dummy.position.set(tmpDropPos.x, tmpDropPos.y + 6.4 * tmpDropScale.y, tmpDropPos.z);
        dummy.updateMatrix();
        crowns.setMatrixAt(i, dummy.matrix);
      }
      trunks.instanceMatrix.needsUpdate = true;
      crowns.instanceMatrix.needsUpdate = true;
      trunks.castShadow = true;
      trunks.receiveShadow = true;
      crowns.castShadow = true;
      crowns.receiveShadow = true;
      group.add(trunks, crowns);
    }
  }

  // =========================================================================
  // 2. Roadside Snow Fences, Jersey Barriers & Amber Hazard Beacons
  // =========================================================================
  const fenceMats: THREE.Matrix4[] = [];
  const barrierMats: THREE.Matrix4[] = [];
  const beaconMats: THREE.Matrix4[] = [];
  const useStreetKit = Boolean(kits?.street.barrier || kits?.street.snowFence || kits?.street.beacon);

  let propStep = 0;
  for (let i = 8; i < 450; i += 6) {
    propStep++;
    const s = i / 460;
    const p = splines.getPointAtS(s);
    const t = splines.mainCurve.getTangentAt(s);
    const yaw = Math.atan2(t.x, t.z);
    const lenXZ = Math.max(0.001, Math.hypot(t.x, t.z));
    const nx = -t.z / lenXZ;
    const nz = t.x / lenXZ;
    const offset = s > 0.6 && s < 0.78 ? 22 : 12.2;
    const inTunnelBore = s > 0.44 && s < 0.56;

    for (const side of [-1, 1]) {
      const wx = p.x + nx * side * offset;
      const wz = p.z + nz * side * offset;
      const ts = sampleTerrain(wx, wz);
      // Never spawn roadside props/colliders on top of overlapping branch roads
      if (ts.roadDistance < 8.5) continue;
      const wy = ts.height;

      // street_kit barriers & snow fences are 4 m wide along X -> rotate +PI/2 so long axis runs parallel to road
      const alignYaw = useStreetKit ? yaw + Math.PI * 0.5 + (side < 0 ? Math.PI : 0) : yaw;
      const baseY = useStreetKit ? wy - 0.08 : wy + 0.75;
      dummy.position.set(wx, baseY, wz);
      dummy.rotation.set(0, alignYaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();

      if (s > 0.42 && s < 0.58 && !inTunnelBore) {
        barrierMats.push(dummy.matrix.clone());
      } else if (!inTunnelBore && propStep % 2 === 0) {
        fenceMats.push(dummy.matrix.clone());
      }
      if (!inTunnelBore && propStep % 3 === 0) {
        dummy.position.set(wx, useStreetKit ? wy - 0.04 : wy + 2.2, wz);
        dummy.rotation.set(0, yaw, 0);
        dummy.updateMatrix();
        beaconMats.push(dummy.matrix.clone());
      }
    }
  }

  if (kits?.street.snowFence) {
    const fenceMeshes = addKitInstances(kits.street.snowFence, fenceMats, group, 'SnowFence', true, true);
    registerBreakables(fenceMeshes, fenceMats, 2.1, 0.85);
  } else if (fenceMats.length > 0) {
    const geo = track(remapGeometryUVBand(tagSnowExposure(new THREE.BoxGeometry(0.25, 1.35, 4.4), 1.0), 0.5, 1.0, 2.0));
    addInstanced(geo, trimSheets.streetMat, fenceMats, true, 'SnowFences');
  }

  if (kits?.street.barrier) {
    addKitInstances(kits.street.barrier, barrierMats, group, 'JerseyBarrier', true, true);
    // Low-friction concrete K-rail collider (smooth Asphalt-8 wall glancing)
    for (const m of barrierMats) {
      m.decompose(tmpDropPos, tmpDropQuat, tmpDropScale);
      jolt.createStaticBox(
        { x: 2.0, y: 0.55, z: 0.36 },
        { x: tmpDropPos.x, y: tmpDropPos.y + 0.52, z: tmpDropPos.z },
        0.18,
        0.16,
        LAYER_NON_MOVING,
        { x: tmpDropQuat.x, y: tmpDropQuat.y, z: tmpDropQuat.z, w: tmpDropQuat.w },
      );
    }
  } else if (barrierMats.length > 0) {
    const geo = track(remapGeometryUVBand(tagSnowExposure(new THREE.BoxGeometry(0.75, 1.05, 3.8), 1.0), 0.0, 0.5, 1.0));
    addInstanced(geo, trimSheets.streetMat, barrierMats, true, 'JerseyBarriers');
  }

  if (kits?.street.beacon) {
    const beaconMeshes = addKitInstances(kits.street.beacon, beaconMats, group, 'HazardBeacon', false, true);
    registerBreakables(beaconMeshes, beaconMats, 1.15, 0.65);
  } else if (beaconMats.length > 0) {
    const geo = track(new THREE.BoxGeometry(0.38, 0.38, 0.38));
    addInstanced(geo, beaconMat, beaconMats, false, 'HazardBeacons');
  }

  // =========================================================================
  // 3. Sector 3 Modular Rock Tunnels & Avalanche Sheds (exact 28.0 m tiling)
  // =========================================================================
  const tunnelSegMats: THREE.Matrix4[] = [];
  const tunnelPortalMats: THREE.Matrix4[] = [];
  const tunnelLampMats: THREE.Matrix4[] = [];
  const tunnelFanMats: THREE.Matrix4[] = [];
  const roofMatsFallback: THREE.Matrix4[] = [];

  if (kits?.tunnels.segment) {
    const segLenM = 28.0;
    const ds = segLenM / Math.max(100, splines.totalLengthM);
    const startS = 0.445;
    const numSegs = 12; // ~336 m continuous heavy-greebled rock tunnel bore

    for (let i = 0; i < numSegs; i++) {
      const s = startS + i * ds;
      const p = splines.getPointAtS(s);
      const t = splines.mainCurve.getTangentAt(s);
      const lenXZ = Math.max(0.001, Math.hypot(t.x, t.z));
      const nx = -t.z / lenXZ;
      const nz = t.x / lenXZ;
      const yaw = Math.atan2(t.x, t.z);

      dummy.position.set(p.x, p.y - 0.12, p.z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      tunnelSegMats.push(dummy.matrix.clone());

      // Left & right open-bore tunnel concrete wall colliders (exact 18.0 m open drive-through interior)
      for (const side of [-1, 1]) {
        addStaticYawBox(
          1.6,
          5.8,
          14.0,
          p.x + nx * side * 10.6,
          p.y + 5.6,
          p.z + nz * side * 10.6,
          yaw,
          0.18,
          0.16,
        );
      }

      // Flush-mounted overhead sodium vapor lamp & alternating twin jet fan pods inside vault (ceiling Y=12.75 m)
      dummy.position.set(p.x, p.y + 12.56, p.z);
      dummy.updateMatrix();
      tunnelLampMats.push(dummy.matrix.clone());

      if (i % 2 === 1) {
        dummy.position.set(p.x, p.y + 12.42, p.z);
        dummy.updateMatrix();
        tunnelFanMats.push(dummy.matrix.clone());
      }

      // Attach dramatic cantilevered blasted-rock portals cleanly to entry (i=0) & exit (i=last)
      if (i === 0) {
        dummy.position.set(p.x, p.y - 0.12, p.z);
        dummy.rotation.set(0, yaw, 0);
        dummy.updateMatrix();
        tunnelPortalMats.push(dummy.matrix.clone());
      } else if (i === numSegs - 1) {
        dummy.position.set(p.x, p.y - 0.12, p.z);
        dummy.rotation.set(0, yaw + Math.PI, 0);
        dummy.updateMatrix();
        tunnelPortalMats.push(dummy.matrix.clone());
      }
    }

    addKitInstances(kits.tunnels.segment, tunnelSegMats, group, 'TunnelSegment', true, true);
    addKitInstances(kits.tunnels.portal, tunnelPortalMats, group, 'TunnelPortal', true, true);
    addKitInstances(kits.tunnels.lamp, tunnelLampMats, group, 'TunnelLamp', false, false);
    addKitInstances(kits.tunnels.jetFan, tunnelFanMats, group, 'TunnelJetFan', false, true);
  } else {
    const innerArchGeo = track(
      remapGeometryUVBand(tagSnowExposure(new THREE.CylinderGeometry(11.5, 11.5, 28, 10, 1, true, 0, Math.PI), 0.0), 0.0, 0.55, 2.0),
    );
    innerArchGeo.rotateZ(Math.PI / 2);
    innerArchGeo.rotateY(Math.PI / 2);
    const outerRoofGeo = track(
      remapGeometryUVBand(tagSnowExposure(new THREE.BoxGeometry(25, 1.4, 28), 1.0), 0.55, 1.0, 2.0),
    );
    const lampStripGeo = track(new THREE.BoxGeometry(0.6, 0.25, 4.5));

    for (let s = 0.44; s <= 0.56; s += 0.015) {
      const p = splines.getPointAtS(s);
      const t = splines.mainCurve.getTangentAt(s);
      const yaw = Math.atan2(t.x, t.z);
      dummy.position.set(p.x, p.y - 0.5, p.z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      tunnelSegMats.push(dummy.matrix.clone());
      dummy.position.set(p.x, p.y + 10.7, p.z);
      dummy.updateMatrix();
      roofMatsFallback.push(dummy.matrix.clone());
      dummy.position.set(p.x, p.y + 10.1, p.z);
      dummy.updateMatrix();
      tunnelLampMats.push(dummy.matrix.clone());
    }
    addInstanced(innerArchGeo, trimSheets.tunnelMat, tunnelSegMats, true, 'TunnelArches');
    addInstanced(outerRoofGeo, trimSheets.tunnelMat, roofMatsFallback, true, 'TunnelRoofs');
    addInstanced(lampStripGeo, tunnelLampMat, tunnelLampMats, false, 'TunnelLamps');
  }

  // (Placeholder Phase 1 timber jump ramps removed at user request)

  // =========================================================================
  // 5. Sector 5 Snowbound Alpine Industrial Town & Cobrahead Streetlamps
  // =========================================================================
  const cabinMats: THREE.Matrix4[] = [];
  const garageMats: THREE.Matrix4[] = [];
  const warehouseMats: THREE.Matrix4[] = [];
  const streetLampMats: THREE.Matrix4[] = [];
  const hasTownKit = Boolean(kits?.town.cabinA || kits?.town.garageB || kits?.town.warehouseC);

  if (hasTownKit && kits) {
    for (let s = 0.795; s <= 0.985; s += 0.015) {
      const p = splines.getPointAtS(s);
      const t = splines.mainCurve.getTangentAt(s);
      const lenXZ = Math.max(0.001, Math.hypot(t.x, t.z));
      const nx = -t.z / lenXZ;
      const nz = t.x / lenXZ;

      for (const side of [-1, 1]) {
        // Place cobrahead streetlamp pointing inward over the road on both shoulders
        const lx = p.x + nx * side * 11.4;
        const lz = p.z + nz * side * 11.4;
        const lts = sampleTerrain(lx, lz);
        const toRoadYaw = Math.atan2(-nx * side, -nz * side);
        if (lts.roadDistance >= 8.5) {
          const ly = lts.height;
          dummy.position.set(lx, ly - 0.08, lz);
          dummy.rotation.set(0, toRoadYaw, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          streetLampMats.push(dummy.matrix.clone());
          // Solid streetlamp pole base column collider for EVERY placed lamp
          addStaticYawBox(0.28, 4.2, 0.28, lx, ly + 4.1, lz, toRoadYaw, 0.25, 0.16, 'metal');
        }

        // Space heavy-greebled buildings comfortably off-road so footprints never clip each other
        if (Math.round(s * 1000) % 2 === 0 && side === 1) continue;
        const dist = 24 + rng() * 14;
        const bx = p.x + nx * side * dist;
        const bz = p.z + nz * side * dist;
        if (sampleTerrain(bx, bz).roadDistance < 19) continue;
        const by = sampleTerrain(bx, bz).height;
        const bScale = 0.92 + rng() * 0.18;

        const pick = rng();
        const bYaw = toRoadYaw + (rng() - 0.5) * 0.14;
        dummy.position.set(bx, by - 0.45, bz);
        dummy.rotation.set(0, bYaw, 0);
        dummy.scale.setScalar(bScale);
        dummy.updateMatrix();

        if (pick < 0.45) {
          cabinMats.push(dummy.matrix.clone());
          addStaticYawBox(5.2 * bScale, 4.5 * bScale, 4.9 * bScale, bx, by + 4.0 * bScale, bz, bYaw, 0.25, 0.14, 'wood');
        } else if (pick < 0.78) {
          garageMats.push(dummy.matrix.clone());
          addStaticYawBox(8.8 * bScale, 5.1 * bScale, 6.4 * bScale, bx, by + 4.6 * bScale, bz, bYaw, 0.25, 0.14, 'wood');
        } else {
          warehouseMats.push(dummy.matrix.clone());
          addStaticYawBox(12.0 * bScale, 6.2 * bScale, 8.0 * bScale, bx, by + 5.7 * bScale, bz, bYaw, 0.25, 0.14, 'metal');
        }

        dummy.position.set(bx, by + 0.08, bz);
        dummy.scale.set(18 * bScale, 1.0, 14 * bScale);
        dummy.updateMatrix();
        staticAOMatrices.push(dummy.matrix.clone());
      }
    }

    addKitInstances(kits.town.cabinA, cabinMats, group, 'TownCabinA', true, true);
    addKitInstances(kits.town.garageB, garageMats, group, 'TownGarageB', true, true);
    addKitInstances(kits.town.warehouseC, warehouseMats, group, 'TownWarehouseC', true, true);

    if (kits.street.lamp) {
      addKitInstances(kits.street.lamp, streetLampMats, group, 'StreetLamp', true, true);
    }
  } else {
    const buildingGeo = track(remapGeometryUVBand(tagSnowExposure(new THREE.BoxGeometry(1, 1, 1), 1.0), 0.0, 0.5, 1.0));
    const buildingAccentGeo = track(remapGeometryUVBand(tagSnowExposure(new THREE.BoxGeometry(1, 1, 1), 1.0), 0.5, 0.72, 1.0));
    const hvacGeo = track(remapGeometryUVBand(tagSnowExposure(new THREE.BoxGeometry(2.6, 1.4, 2.2), 1.0), 0.72, 0.88, 1.0));
    const poleGeo = track(remapGeometryUVBand(tagSnowExposure(new THREE.CylinderGeometry(0.18, 0.24, 9.5, 6), 1.0), 0.88, 1.0, 1.0));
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
        if (rng() > 0.45) wallMats.push(dummy.matrix.clone());
        else accentMats.push(dummy.matrix.clone());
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
    addInstanced(buildingGeo, trimSheets.townMat, wallMats, true, 'TownBuildingsWall');
    addInstanced(buildingAccentGeo, trimSheets.townMat, accentMats, true, 'TownBuildingsAccent');
    addInstanced(hvacGeo, trimSheets.townMat, hvacMats, false, 'TownHVAC');
    addInstanced(poleGeo, trimSheets.townMat, poleMats, true, 'StreetPoles');
    addInstanced(lampHeadGeo, tunnelLampMat, headMats, false, 'StreetLampHeads');
  }

  if (aoSystem) {
    aoSystem.createStaticAOLayer(staticAOMatrices, group, 1.0);
  }

  // Hero Floodlit WRC Finish Gantry at s = 0.992
  const finishPos = splines.getPointAtS(0.992);
  const finT = splines.mainCurve.getTangentAt(0.992);
  const finYaw = Math.atan2(finT.x, finT.z);
  const gantry = new THREE.Group();
  gantry.name = 'FinishGantry';
  gantry.position.copy(finishPos);
  gantry.position.y -= 0.08;
  gantry.rotation.y = finYaw;

  if (kits?.street.finishGantry) {
    dummy.position.set(0, 0, 0);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    addKitInstances(kits.street.finishGantry, [dummy.matrix.clone()], gantry, 'FinishGantryHero', true, true);
  } else {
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
  }
  // Solid left & right Finish Gantry steel truss towers (open >= 21 m drive-through span)
  const finLenXZ = Math.max(0.001, Math.hypot(finT.x, finT.z));
  const finNX = -finT.z / finLenXZ;
  const finNZ = finT.x / finLenXZ;
  for (const side of [-1, 1]) {
    addStaticYawBox(
      1.1,
      7.0,
      1.3,
      finishPos.x + finNX * side * 11.6,
      finishPos.y + 6.9,
      finishPos.z + finNZ * side * 11.6,
      finYaw,
      0.22,
      0.16,
      'metal',
    );
  }
  group.add(gantry);

  // Placeholder OuterMountainSkirt replaced right afterward by SkylineImpostors
  const placeholderSkirtGeo = track(new THREE.BufferGeometry());
  const placeholderSkirt = new THREE.Mesh(placeholderSkirtGeo);
  placeholderSkirt.name = 'OuterMountainSkirt';
  group.add(placeholderSkirt);

  scene.add(group);

  // RDR2-style interactive tree snow shedding when car brushes/speeds past pines
  const updateTreeSnowDrops = (
    dt: number,
    carPos: THREE.Vector3,
    speedKmh: number,
    debrisPool: DebrisPool,
  ): void => {
    if (treeSnowSpots.length === 0) return;
    const canTrigger = speedKmh >= 12;
    const triggerRadiusSq = 13.5 * 13.5;

    for (let i = 0; i < treeSnowSpots.length; i++) {
      const sp = treeSnowSpots[i];
      if (sp.cooldownSec > 0) {
        sp.cooldownSec -= dt;
        if (sp.cooldownSec <= 0) {
          // Restore snow clump smoothly once cooldown completes
          const meshes = clumpMeshes[sp.variant];
          for (let m = 0; m < meshes.length; m++) {
            meshes[m].setMatrixAt(sp.instanceIdx, sp.baseMatrix);
            meshes[m].instanceMatrix.needsUpdate = true;
          }
        }
        continue;
      }

      if (!canTrigger) continue;
      const dx = sp.x - carPos.x;
      const dz = sp.z - carPos.z;
      if (dx * dx + dz * dz > triggerRadiusSq) continue;

      sp.cooldownSec = 14.0;
      sp.baseMatrix.decompose(tmpDropPos, tmpDropQuat, tmpDropScale);
      tmpDropScale.multiplyScalar(0.55);
      tmpDropMat.compose(tmpDropPos, tmpDropQuat, tmpDropScale);
      const meshes = clumpMeshes[sp.variant];
      for (let m = 0; m < meshes.length; m++) {
        meshes[m].setMatrixAt(sp.instanceIdx, tmpDropMat);
        meshes[m].instanceMatrix.needsUpdate = true;
      }

      const count = 7;
      for (let k = 0; k < count; k++) {
        const angle = (k / count) * Math.PI * 2 + Math.random() * 0.5;
        const r = 0.8 + Math.random() * 2.2;
        debrisPool.spawn(
          sp.x + Math.cos(angle) * r,
          sp.y + sp.heightM * (0.35 + Math.random() * 0.45),
          sp.z + Math.sin(angle) * r,
          Math.cos(angle) * (0.8 + Math.random() * 1.4),
          -0.8 + Math.random() * 0.9,
          Math.sin(angle) * (0.8 + Math.random() * 1.4),
          0.9 + Math.random() * 0.9,
          1.4 + Math.random() * 0.9,
        );
      }
    }
  };

  // Breakable / knockable props (snow fences, hazard beacons, fallen logs, small saplings)
  const updateBreakables = (
    dt: number,
    carPos: THREE.Vector3,
    carVel: THREE.Vector3,
    speedKmh: number,
    debrisPool: DebrisPool,
    onSmash?: (strength: number) => void,
  ): void => {
    if (breakables.length === 0) return;
    const carRadius = 1.45;
    const touchedMeshes = new Set<THREE.InstancedMesh>();

    for (let i = 0; i < breakables.length; i++) {
      const b = breakables[i];
      if (b.state === 'gone') continue;

      if (b.state === 'intact') {
        const dx = b.x - carPos.x;
        const dz = b.z - carPos.z;
        const dy = b.y - carPos.y;
        const hitR = b.radius + carRadius;
        if (Math.abs(dy) < 3.4 && dx * dx + dz * dz < hitR * hitR && speedKmh > 10) {
          b.state = 'flying';
          b.age = 0;
          const speedScale = Math.max(0.4, Math.min(1.5, speedKmh / 65));
          const sideSign = (dx * carVel.z - dz * carVel.x) >= 0 ? 1 : -1;
          b.vel.set(
            carVel.x * 1.05 + (Math.random() - 0.5) * 6.5 + sideSign * 2.5,
            4.2 + 4.8 * speedScale + Math.random() * 2.2,
            carVel.z * 1.05 + (Math.random() - 0.5) * 6.5,
          );
          b.angVel.set(
            (Math.random() - 0.5) * 11,
            (Math.random() - 0.5) * 9,
            (Math.random() - 0.5) * 11,
          );

          // Punchy wood/snow/plastic debris burst
          for (let k = 0; k < 7; k++) {
            debrisPool.spawn(
              b.x + (Math.random() - 0.5) * 1.1,
              b.y + 0.5 + Math.random() * 0.8,
              b.z + (Math.random() - 0.5) * 1.1,
              b.vel.x * 0.45 + (Math.random() - 0.5) * 6.0,
              2.2 + Math.random() * 4.5,
              b.vel.z * 0.45 + (Math.random() - 0.5) * 6.0,
              b.debrisScale * (0.7 + Math.random() * 0.6),
              0.9 + Math.random() * 0.7,
            );
          }
          onSmash?.(Math.min(0.65, 0.22 + speedScale * 0.28));
        }
        continue;
      }

      // Ballistic tumble & fade-out for smashed prop
      b.age += dt;
      b.vel.y -= 18.5 * dt;
      b.pos.addScaledVector(b.vel, dt);
      tmpTumbleEuler.set(b.angVel.x * dt, b.angVel.y * dt, b.angVel.z * dt);
      tmpTumbleQ.setFromEuler(tmpTumbleEuler);
      b.quat.premultiply(tmpTumbleQ);

      const groundY = sampleTerrain(b.pos.x, b.pos.z).height - 0.08;
      if (b.pos.y < groundY) {
        b.pos.y = groundY;
        b.vel.y = Math.abs(b.vel.y) * 0.3;
        b.vel.x *= 0.72;
        b.vel.z *= 0.72;
        b.angVel.multiplyScalar(0.65);
      }

      const fade = b.age > 2.2 ? Math.max(0, 1 - (b.age - 2.2) / 0.85) : 1.0;
      if (fade <= 0.01) {
        b.state = 'gone';
        for (const m of b.meshes) {
          m.setMatrixAt(b.instanceIdx, tmpZeroMat);
          touchedMeshes.add(m);
        }
        if (b.clumpMeshes) {
          for (const cm of b.clumpMeshes) {
            cm.setMatrixAt(b.instanceIdx, tmpZeroMat);
            touchedMeshes.add(cm);
          }
        }
      } else {
        tmpDropScale.copy(b.baseScale).multiplyScalar(fade);
        tmpDropMat.compose(b.pos, b.quat, tmpDropScale);
        for (const m of b.meshes) {
          m.setMatrixAt(b.instanceIdx, tmpDropMat);
          touchedMeshes.add(m);
        }
        if (b.clumpMeshes) {
          for (const cm of b.clumpMeshes) {
            cm.setMatrixAt(b.instanceIdx, tmpDropMat);
            touchedMeshes.add(cm);
          }
        }
      }
    }

    for (const m of touchedMeshes) {
      m.instanceMatrix.needsUpdate = true;
    }
  };

  return {
    group,
    finishPos,
    updateTreeSnowDrops,
    updateBreakables,
    dispose: () => {
      group.removeFromParent();
      for (const d of disposables) d.dispose();
    },
  };
}
