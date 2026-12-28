import * as THREE from 'three';
import { LAYER_NON_MOVING, type JoltManager } from '@physics/JoltManager';
import { SURFACE_IDS, type SurfaceId } from './SectorTypes';
import { StageSplines } from './StageSplines';
import type { WorldEnvironment } from './ProvingGround';

export interface TerrainSample {
  height: number;
  surfaceId: SurfaceId;
  snowWeight: number;
  crestMask: number;
  roadDistance: number;
  progressS: number;
}

const CHUNK_INTERVALS = 63; // 64 x 64 samples, mSampleCount = 64 (multiple of mBlockSize = 2)
const SAMPLE_COUNT = 64;
const GRID_STEP = 2.0; // exact 2.0 m spacing -> 126 m x 126 m chunk
const CHUNK_SIZE = CHUNK_INTERVALS * GRID_STEP; // 126.0 m

// Deterministic hash-based value noise + ridged multifractal + domain-warped FBM
function hash2(ix: number, iz: number): number {
  let n = ix * 374761393 + iz * 668265263;
  n = (n ^ (n >> 13)) * 1274126177;
  return ((n ^ (n >> 16)) >>> 0) / 4294967295;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function valueNoise(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);

  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm(x: number, z: number, octaves = 4): number {
  let val = 0;
  let amp = 0.5;
  let freq = 1;
  for (let i = 0; i < octaves; i++) {
    val += amp * (valueNoise(x * freq, z * freq) * 2 - 1);
    freq *= 2.02;
    amp *= 0.5;
  }
  return val;
}

function ridgedNoise(x: number, z: number): number {
  let sum = 0;
  let amp = 0.55;
  let freq = 1;
  for (let i = 0; i < 3; i++) {
    const n = valueNoise(x * freq, z * freq) * 2 - 1;
    const ridge = 1 - Math.abs(n);
    sum += ridge * ridge * amp;
    freq *= 2.1;
    amp *= 0.45;
  }
  return sum;
}

export interface StageWorld extends WorldEnvironment {
  splines: StageSplines;
  sampleTerrain(x: number, z: number): TerrainSample;
  chunkCount: number;
}

/**
 * Single-Source-of-Truth 5.0 km procedural terrain generator & Jolt HeightField builder.
 * Both visual chunks and Jolt HeightFieldShapes sample sampleTerrain(x, z) identically
 * with 126 m x 126 m chunks, 64 x 64 samples, 2.0 m spacing, and shared boundary edges.
 */
export function buildAlpineStageTerrain(jolt: JoltManager, scene: THREE.Scene): StageWorld {
  const splines = new StageSplines();
  const group = new THREE.Group();
  group.name = 'AlpineStageTerrain';

  const disposables: Array<{ dispose(): void }> = [];
  const track = <T extends { dispose(): void }>(d: T): T => {
    disposables.push(d);
    return d;
  };

  const sampleTerrain = (x: number, z: number): TerrainSample => {
    const q = splines.query(x, z);
    const warpX = x * 0.0022 + fbm(x * 0.001, z * 0.001, 2) * 0.6;
    const warpZ = z * 0.0022 + fbm(x * 0.001 + 31.7, z * 0.001 - 19.3, 2) * 0.6;
    const mountain = ridgedNoise(warpX, warpZ) * 48 + fbm(x * 0.005, z * 0.005, 3) * 14;

    // Sculpt smooth roadbed + raised snowbank berms (+1.2 to +2.2 m) along road shoulders
    const dist = q.distance;
    const hw = q.halfWidth;
    const roadFlat = 1 - smoothstep(hw * 0.72, hw * 1.48, dist);
    const bermPeak = Math.exp(-Math.pow((dist - (hw + 3.2)) / 3.2, 2));
    const lakeFactor = Math.exp(-Math.pow((q.s - 0.69) / 0.085, 2));
    const bermHeight = bermPeak * (1.85 * (1 - lakeFactor * 0.85));

    const offRoadRise = smoothstep(hw * 1.15, hw + 95, dist);
    const rawValleyY = q.roadY + mountain * offRoadRise * (1 - lakeFactor * 0.75) + offRoadRise * (28 * (1 - lakeFactor * 0.7));
    const height = THREE.MathUtils.lerp(rawValleyY, q.roadY, roadFlat) + bermHeight;

    // Determine surface ID cleanly across road, shoulder powder, and lake
    let surfaceId: SurfaceId = q.surfaceId;
    if (dist > hw * 0.88 && dist <= hw + 12) {
      surfaceId = q.s > 0.6 && q.s < 0.78 ? SURFACE_IDS.PACKED_SNOW : SURFACE_IDS.DEEP_POWDER;
    } else if (dist > hw + 12) {
      surfaceId = SURFACE_IDS.DEEP_POWDER;
    }

    const snowWeight = surfaceId === SURFACE_IDS.WET_TARMAC ? 0.1 : surfaceId === SURFACE_IDS.GLARE_ICE ? 0.2 : 1.0;
    const crestMask = THREE.MathUtils.clamp(0.15 + bermPeak * 0.85, 0.15, 1.0);

    return {
      height,
      surfaceId,
      snowWeight,
      crestMask,
      roadDistance: dist,
      progressS: q.s,
    };
  };

  // Identify terrain chunks whose bounds lie close to main or branch splines (keeps memory & tris lean)
  const chunkSet = new Set<string>();
  const registerChunk = (wx: number, wz: number): void => {
    const cx = Math.floor(wx / CHUNK_SIZE);
    const cz = Math.floor(wz / CHUNK_SIZE);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const ncx = cx + dx;
        const ncz = cz + dz;
        const centerX = (ncx + 0.5) * CHUNK_SIZE;
        const centerZ = (ncz + 0.5) * CHUNK_SIZE;
        if (Math.hypot(wx - centerX, wz - centerZ) <= 135) {
          chunkSet.add(`${ncx},${ncz}`);
        }
      }
    }
  };
  for (let i = 0; i < splines.samples.length; i += 2) {
    const s = splines.samples[i];
    registerChunk(s.x, s.z);
  }

  // Shared PBR material with crisp vertex coloring for readable Phase 1 sightlines
  const terrainMat = track(
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.84,
      metalness: 0.04,
      flatShading: false,
    }),
  );

  const VIS_INTERVALS = 21; // 22 x 22 visual vertices = 882 tris/chunk (vs 7,938 tris/chunk)
  const VIS_SAMPLES = VIS_INTERVALS + 1;
  const VIS_STEP = CHUNK_SIZE / VIS_INTERVALS;

  const { Jolt, bodyInterface } = jolt;
  const heightBuffer = new Float32Array(SAMPLE_COUNT * SAMPLE_COUNT);
  const tmpColor = new THREE.Color();

  const cPacked = new THREE.Color(0xc5d8ea);
  const cPowder = new THREE.Color(0xf0f6fc);
  const cIce = new THREE.Color(0x6eb5eb);
  const cTarmac = new THREE.Color(0x36404e);
  const cRock = new THREE.Color(0x526072);

  let chunkCount = 0;
  for (const key of chunkSet) {
    const [cxStr, czStr] = key.split(',');
    const cx = Number(cxStr);
    const cz = Number(czStr);
    const originX = cx * CHUNK_SIZE;
    const originZ = cz * CHUNK_SIZE;

    // 1. Visual mesh (lean 22x22 grid sharing exact chunk edges & sampleTerrain function)
    const geo = track(new THREE.PlaneGeometry(CHUNK_SIZE, CHUNK_SIZE, VIS_INTERVALS, VIS_INTERVALS));
    geo.rotateX(-Math.PI / 2);
    const posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
    const colors = new Float32Array(VIS_SAMPLES * VIS_SAMPLES * 3);
    const crestArr = new Float32Array(VIS_SAMPLES * VIS_SAMPLES);
    const surfKindArr = new Float32Array(VIS_SAMPLES * VIS_SAMPLES);

    for (let iz = 0; iz < VIS_SAMPLES; iz++) {
      for (let ix = 0; ix < VIS_SAMPLES; ix++) {
        const idx = iz * VIS_SAMPLES + ix;
        const wx = originX + ix * VIS_STEP;
        const wz = originZ + iz * VIS_STEP;
        const sample = sampleTerrain(wx, wz);

        posAttr.setXYZ(idx, ix * VIS_STEP, sample.height, iz * VIS_STEP);
        crestArr[idx] = sample.crestMask;
        surfKindArr[idx] =
          sample.surfaceId === SURFACE_IDS.GLARE_ICE
            ? 1.0
            : sample.surfaceId === SURFACE_IDS.WET_TARMAC
              ? 2.0
              : 0.0;

        if (sample.surfaceId === SURFACE_IDS.WET_TARMAC) {
          tmpColor.copy(cTarmac);
        } else if (sample.surfaceId === SURFACE_IDS.GLARE_ICE) {
          tmpColor.copy(cIce);
        } else if (sample.surfaceId === SURFACE_IDS.DEEP_POWDER) {
          tmpColor.copy(cPowder);
        } else {
          tmpColor.copy(cPacked);
        }
        if (sample.roadDistance > 24 && (sample.roadDistance > 38 || Math.abs(fbm(wx * 0.02, wz * 0.02, 2)) > 0.4)) {
          tmpColor.lerp(cRock, 0.52);
        }
        colors[idx * 3] = tmpColor.r;
        colors[idx * 3 + 1] = tmpColor.g;
        colors[idx * 3 + 2] = tmpColor.b;
      }
    }

    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.setAttribute('aCrestMask', new THREE.BufferAttribute(crestArr, 1));
    geo.setAttribute('aSurfaceKind', new THREE.BufferAttribute(surfKindArr, 1));
    geo.computeVertexNormals();
    geo.computeBoundingBox();
    geo.computeBoundingSphere();

    const mesh = new THREE.Mesh(geo, terrainMat);
    mesh.position.set(originX, 0, originZ);
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    group.add(mesh);

    // 2. Full-resolution Jolt HeightFieldShape tile (64 x 64, mBlockSize = 2, 2.0 m spacing)
    let minH = Infinity;
    let maxH = -Infinity;
    for (let iz = 0; iz < SAMPLE_COUNT; iz++) {
      for (let ix = 0; ix < SAMPLE_COUNT; ix++) {
        const idx = iz * SAMPLE_COUNT + ix;
        const h = sampleTerrain(originX + ix * GRID_STEP, originZ + iz * GRID_STEP).height;
        heightBuffer[idx] = h;
        if (h < minH) minH = h;
        if (h > maxH) maxH = h;
      }
    }

    // Matching Jolt HeightFieldShape tile (64 x 64, mBlockSize = 2, 2.0 m spacing)
    const hfSettings = new Jolt.HeightFieldShapeSettings();
    hfSettings.mOffset = new Jolt.Vec3(originX, 0, originZ);
    hfSettings.mScale = new Jolt.Vec3(GRID_STEP, 1.0, GRID_STEP);
    hfSettings.mSampleCount = SAMPLE_COUNT;
    hfSettings.mBlockSize = 2;
    hfSettings.mMinHeightValue = minH - 1.0;
    hfSettings.mMaxHeightValue = maxH + 1.0;
    hfSettings.mHeightSamples.clear();
    hfSettings.mHeightSamples.reserve(SAMPLE_COUNT * SAMPLE_COUNT);
    for (let i = 0; i < heightBuffer.length; i++) {
      hfSettings.mHeightSamples.push_back(heightBuffer[i]);
    }

    const shapeResult = hfSettings.Create();
    if (!shapeResult.HasError()) {
      const shape = shapeResult.Get();
      shape.AddRef();

      const zeroPos = new Jolt.RVec3(0, 0, 0);
      const idQuat = Jolt.Quat.prototype.sIdentity();
      const bcs = new Jolt.BodyCreationSettings(
        shape,
        zeroPos,
        idQuat,
        Jolt.EMotionType_Static,
        LAYER_NON_MOVING,
      );
      bcs.mFriction = 0.85;
      bcs.mRestitution = 0.0;

      const body = bodyInterface.CreateBody(bcs);
      const bodyId = body.GetID();
      bodyInterface.AddBody(bodyId, Jolt.EActivation_DontActivate);

      jolt.registry.trackBody(bodyId);
      jolt.registry.trackRefTarget(shape, false);

      Jolt.destroy(bcs);
      Jolt.destroy(zeroPos);
    }
    shapeResult.Clear();
    hfSettings.ClearCachedResult();
    Jolt.destroy(hfSettings);
    chunkCount++;
  }

  scene.add(group);

  const startPt = splines.getPointAtS(0.008);
  const startYaw = splines.getYawAtS(0.008);

  return {
    group,
    splines,
    sampleTerrain,
    chunkCount,
    terrainMaterials: [terrainMat],
    spawnPos: { x: startPt.x, y: startPt.y + 1.8, z: startPt.z },
    spawnYaw: startYaw,
    sampleSurfaceId: (x: number, z: number) => sampleTerrain(x, z).surfaceId,
    getRespawnPoint: (x: number, z: number) => {
      const q = splines.query(x, z);
      const s = THREE.MathUtils.clamp(q.s, 0.005, 0.99);
      const pt = splines.getPointAtS(s);
      const yaw = splines.getYawAtS(s);
      return {
        pos: { x: pt.x, y: pt.y + 2.0, z: pt.z },
        yaw,
      };
    },
    dispose: () => {
      group.removeFromParent();
      for (const d of disposables) d.dispose();
    },
  };
}
