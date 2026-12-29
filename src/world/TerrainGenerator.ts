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
export function buildAlpineStageTerrain(
  jolt: JoltManager,
  scene: THREE.Scene,
  visIntervals = 63,
): StageWorld {
  const splines = new StageSplines();
  const group = new THREE.Group();
  group.name = 'AlpineStageTerrain';

  const disposables: Array<{ dispose(): void }> = [];
  const track = <T extends { dispose(): void }>(d: T): T => {
    disposables.push(d);
    return d;
  };

  // Continuous world-space Frozen Lake factor (zero Voronoi seam jumps from q.s)
  const lakeCenter = splines.getPointAtS(0.69);
  const sampleMacroY = (x: number, z: number): number => {
    const warpX = x * 0.0020 + fbm(x * 0.0009, z * 0.0009, 2) * 0.55;
    const warpZ = z * 0.0020 + fbm(x * 0.0009 + 31.7, z * 0.0009 - 19.3, 2) * 0.55;
    const mountain = ridgedNoise(warpX, warpZ) * 44 + fbm(x * 0.0045, z * 0.0045, 3) * 14;
    const northSlope = smoothstep(540, -540, z);
    const valleyBase = -32.0 + northSlope * 76.0;
    const lakeW = Math.exp(
      -(Math.pow((x - lakeCenter.x) / 480, 2) + Math.pow((z - lakeCenter.z) / 185, 2)),
    );
    // Gentle rolling interior valley + softly rising outer alpine foothills meeting the mountain cards
    const ellipR = Math.hypot((x + 40) / 1020, z / 740);
    const outerRise = smoothstep(0.95, 2.35, ellipR) * 135;
    const innerMound = (1 - smoothstep(0.15, 0.85, ellipR)) * 24;
    return (
      valleyBase +
      (mountain * 0.78 + outerRise + innerMound) * (1 - lakeW * 0.90) -
      lakeW * 0.6
    );
  };

  const sampleTerrain = (x: number, z: number): TerrainSample => {
    const q = splines.query(x, z);
    const dist = q.distance;
    const hw = q.halfWidth;
    const lakeFactor = Math.exp(
      -(Math.pow((x - lakeCenter.x) / 480, 2) + Math.pow((z - lakeCenter.z) / 185, 2)),
    );

    // Sculpt smooth roadbed locked to q.roadY under the RoadRibbon
    const roadFlat = 1 - smoothstep(hw * 1.12, hw * 2.25, dist);

    // Organic wind-sculpted snowbank berms localized tightly near the road shoulders
    const driftMacro = fbm(x * 0.032, z * 0.032, 3) * 0.5 + 0.5;
    const driftFine = valueNoise(x * 0.095 + 17.3, z * 0.095 - 9.1);
    const bermOffset = (driftMacro - 0.5) * 2.2;
    const bermCenter = hw + 4.8 + bermOffset;
    const bermWidth = 3.8 + driftFine * 1.8;
    const bermPeak =
      Math.exp(-Math.pow((dist - bermCenter) / bermWidth, 2)) *
      smoothstep(hw * 1.10, hw + 2.8, dist) *
      (1 - smoothstep(hw + 14, hw + 28, dist));
    const bermHeight =
      bermPeak * (0.95 + driftMacro * 0.95) * (1 - lakeFactor * 0.90);

    // Blend cleanly to continuous world-space macroY well before the 73.5 m inter-segment Voronoi boundary
    // so q.roadY jumps NEVER produce vertical cliff seams across the snowfield.
    const macroBlend = smoothstep(hw + 12, hw + 62, dist);
    const macroY = sampleMacroY(x, z);
    const rawValleyY = THREE.MathUtils.lerp(q.roadY, macroY, macroBlend);
    const height = THREE.MathUtils.lerp(rawValleyY, q.roadY, roadFlat) + bermHeight;

    // Determine surface ID cleanly across road, shoulder powder, and lake (no q.s seams)
    let surfaceId: SurfaceId = q.surfaceId;
    if (dist > hw * 1.0 && dist <= hw + 14) {
      surfaceId = lakeFactor > 0.35 ? SURFACE_IDS.PACKED_SNOW : SURFACE_IDS.DEEP_POWDER;
    } else if (dist > hw + 14) {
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

  // Shared PBR material with clean alpine snow colors + dual-scale procedural snow/cliff shader
  const terrainMat = track(
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.78,
      metalness: 0.02,
      flatShading: false,
    }),
  );

  const VIS_INTERVALS = Math.max(15, Math.min(63, Math.round(visIntervals))); // 64x64 desktop, 32x32 mobile (Jolt physics always 64x64)
  const VIS_SAMPLES = VIS_INTERVALS + 1;
  const VIS_STEP = CHUNK_SIZE / VIS_INTERVALS;

  const { Jolt, bodyInterface } = jolt;
  const heightBuffer = new Float32Array(SAMPLE_COUNT * SAMPLE_COUNT);
  const tmpColor = new THREE.Color();

  const cPacked = new THREE.Color(0x8899ae);
  const cPowder = new THREE.Color(0xf4f8fc);
  const cIce = new THREE.Color(0x4a8bc0);
  const cTarmac = new THREE.Color(0x28303b);

  let chunkCount = 0;
  for (const key of chunkSet) {
    const [cxStr, czStr] = key.split(',');
    const cx = Number(cxStr);
    const cz = Number(czStr);
    const originX = cx * CHUNK_SIZE;
    const originZ = cz * CHUNK_SIZE;

    // 1. Visual mesh (crisp 43x43 grid sharing exact chunk edges & sampleTerrain function)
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
        const roadClearance = VIS_INTERVALS < 63 && sample.roadDistance < 7.8 ? -0.08 : 0.0;

        posAttr.setXYZ(idx, ix * VIS_STEP, sample.height + roadClearance, iz * VIS_STEP);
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
        // Subtle cool-blue tint in large snow hollows (rock cliffs handled cleanly in fragment shader by steep slope only)
        if (sample.roadDistance > 14) {
          const driftShade = Math.max(0, Math.min(1, fbm(wx * 0.015, wz * 0.015, 2) * 0.5 + 0.5));
          tmpColor.multiplyScalar(0.90 + driftShade * 0.12);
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

    // Matching Jolt HeightFieldShape tile (64 x 64, mBlockSize = 2, 2.0 m spacing, 16-bit precision!)
    const hfSettings = new Jolt.HeightFieldShapeSettings();
    hfSettings.mOffset.Set(originX, 0, originZ);
    hfSettings.mScale.Set(GRID_STEP, 1.0, GRID_STEP);
    hfSettings.mSampleCount = SAMPLE_COUNT;
    hfSettings.mBlockSize = 2;
    hfSettings.mBitsPerSample = 16;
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

  // 3. Continuous visual-only ValleyFloor + Outer Foothills mesh (zero Jolt colliders, 1 draw call).
  // Subdivides on CHUNK_SIZE / 2 (63.0 m) so every edge lands identically on high-res chunk borders;
  // quads inside chunkSet are skipped completely -> zero center void, zero jagged edges, zero z-fighting.
  const VALLEY_STEP = CHUNK_SIZE / 2; // 63.0 m exact divisor of 126.0 m chunks
  const VALLEY_MIN_X = -21 * CHUNK_SIZE; // -2646 m
  const VALLEY_MAX_X = 21 * CHUNK_SIZE;  // +2646 m
  const VALLEY_MIN_Z = -18 * CHUNK_SIZE; // -2268 m
  const VALLEY_MAX_Z = 18 * CHUNK_SIZE;  // +2268 m
  const vCols = Math.round((VALLEY_MAX_X - VALLEY_MIN_X) / VALLEY_STEP); // 84
  const vRows = Math.round((VALLEY_MAX_Z - VALLEY_MIN_Z) / VALLEY_STEP); // 72
  const vStride = vCols + 1;
  const vVertCount = vStride * (vRows + 1);

  const vPos = new Float32Array(vVertCount * 3);
  const vUv = new Float32Array(vVertCount * 2);
  const vCol = new Float32Array(vVertCount * 3);
  const vCrest = new Float32Array(vVertCount);
  const vSurf = new Float32Array(vVertCount);

  for (let iz = 0; iz <= vRows; iz++) {
    const wz = VALLEY_MIN_Z + iz * VALLEY_STEP;
    for (let ix = 0; ix <= vCols; ix++) {
      const wx = VALLEY_MIN_X + ix * VALLEY_STEP;
      const idx = iz * vStride + ix;
      const sample = sampleTerrain(wx, wz);

      vPos[idx * 3] = wx;
      vPos[idx * 3 + 1] = sample.height;
      vPos[idx * 3 + 2] = wz;
      vUv[idx * 2] = wx / CHUNK_SIZE;
      vUv[idx * 2 + 1] = wz / CHUNK_SIZE;
      vCrest[idx] = 0.15;
      vSurf[idx] = 0.0;

      const driftShade = Math.max(0, Math.min(1, fbm(wx * 0.015, wz * 0.015, 2) * 0.5 + 0.5));
      tmpColor.copy(cPowder).multiplyScalar(0.90 + driftShade * 0.12);
      vCol[idx * 3] = tmpColor.r;
      vCol[idx * 3 + 1] = tmpColor.g;
      vCol[idx * 3 + 2] = tmpColor.b;
    }
  }

  const vIndices: number[] = [];
  for (let iz = 0; iz < vRows; iz++) {
    const cz = Math.floor((VALLEY_MIN_Z + (iz + 0.5) * VALLEY_STEP) / CHUNK_SIZE);
    for (let ix = 0; ix < vCols; ix++) {
      const cx = Math.floor((VALLEY_MIN_X + (ix + 0.5) * VALLEY_STEP) / CHUNK_SIZE);
      if (chunkSet.has(`${cx},${cz}`)) continue;
      const i00 = iz * vStride + ix;
      const i10 = i00 + 1;
      const i01 = i00 + vStride;
      const i11 = i01 + 1;
      // CCW winding when viewed from +Y looking down (face normal +Y)
      vIndices.push(i00, i01, i10, i10, i01, i11);
    }
  }

  const valleyGeo = track(new THREE.BufferGeometry());
  valleyGeo.setAttribute('position', new THREE.BufferAttribute(vPos, 3));
  valleyGeo.setAttribute('uv', new THREE.BufferAttribute(vUv, 2));
  valleyGeo.setAttribute('color', new THREE.BufferAttribute(vCol, 3));
  valleyGeo.setAttribute('aCrestMask', new THREE.BufferAttribute(vCrest, 1));
  valleyGeo.setAttribute('aSurfaceKind', new THREE.BufferAttribute(vSurf, 1));
  valleyGeo.setIndex(vIndices);
  valleyGeo.computeVertexNormals();
  valleyGeo.computeBoundingBox();
  valleyGeo.computeBoundingSphere();

  const valleyMesh = new THREE.Mesh(valleyGeo, terrainMat);
  valleyMesh.name = 'OuterMountainSkirt_ValleyFloor'; // Always-visible in SectorOcclusion / SpatialBVH / FrustumAuditor
  valleyMesh.castShadow = false;
  valleyMesh.receiveShadow = true;
  valleyMesh.frustumCulled = false;
  group.add(valleyMesh);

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
