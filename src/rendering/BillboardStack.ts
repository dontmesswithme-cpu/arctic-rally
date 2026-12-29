import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { StageSplines } from '@world/StageSplines';
import type { TerrainSample } from '@world/TerrainGenerator';
import { ShaderUniformBus } from './ShaderUniformBus';

export interface BillboardStackSystem {
  group: THREE.Group;
  setCrossedCardsEnabled(on: boolean): void;
  setClassicBillboardsEnabled(on: boolean): void;
  setMobileMode(on: boolean): void;
  setFog(colorHex: number, density: number): void;
  getStats(): {
    crossedCardsCount: number;
    classicTreesActive: number;
    haloBillboardsCount: number;
  };
  update(cameraPos: THREE.Vector3): void;
  dispose(): void;
}

function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Generates a crisp 256x256 alpha-cutout snow-dusted alpine shrub/sapling texture
 * for Tier 2 Crossed Cards / Billboard Clouds (fixed world-space 3-plane clusters = 6 tris).
 */
function createShrubCardTexture(): THREE.CanvasTexture {
  const S = 256;
  const canvas = document.createElement('canvas');
  canvas.width = S;
  canvas.height = S;
  const ctx = canvas.getContext('2d');
  if (!ctx) return new THREE.CanvasTexture(canvas);

  ctx.clearRect(0, 0, S, S);
  const rng = seededRng(701);

  // Subtle woody dark twigs radiating from base center
  ctx.strokeStyle = '#33241a';
  ctx.lineWidth = 4;
  for (let i = 0; i < 6; i++) {
    ctx.beginPath();
    ctx.moveTo(S * 0.5, S - 6);
    const angle = -Math.PI * 0.5 + (rng() - 0.5) * 1.4;
    const len = 70 + rng() * 110;
    ctx.lineTo(S * 0.5 + Math.cos(angle) * len, S - 6 + Math.sin(angle) * len);
    ctx.stroke();
  }

  // Layered evergreen needle tufts + snow-capped tops
  for (let i = 0; i < 42; i++) {
    const t = i / 42;
    const spread = (1 - t * 0.55) * 96;
    const cx = S * 0.5 + (rng() - 0.5) * spread * 1.65;
    const cy = S - 24 - t * 180 + (rng() - 0.5) * 18;
    const rx = 18 + rng() * 24;
    const ry = 10 + rng() * 12;

    // Dark pine bough underside
    ctx.fillStyle = `rgb(${18 + Math.floor(rng() * 14)}, ${46 + Math.floor(rng() * 24)}, ${36 + Math.floor(rng() * 20)})`;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, (rng() - 0.5) * 0.5, 0, Math.PI * 2);
    ctx.fill();

    // Bright frosted snow cap on upper edge of bough
    if (rng() > 0.25) {
      ctx.fillStyle = `rgba(${210 + Math.floor(rng() * 35)}, ${225 + Math.floor(rng() * 25)}, ${242 + Math.floor(rng() * 12)}, 0.96)`;
      ctx.beginPath();
      ctx.ellipse(cx, cy - ry * 0.36, rx * 0.78, ry * 0.48, (rng() - 0.5) * 0.3, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 16;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates a crisp 256x256 alpha-cutout distant snow-capped pine silhouette texture
 * for Tier 3 Classic Rotating Billboards (Y-axis cylindrical facing, 2 tris per far tree).
 */
function createClassicPineTexture(): THREE.CanvasTexture {
  const S = 256;
  const canvas = document.createElement('canvas');
  canvas.width = S;
  canvas.height = S;
  const ctx = canvas.getContext('2d');
  if (!ctx) return new THREE.CanvasTexture(canvas);

  ctx.clearRect(0, 0, S, S);
  const cx = S * 0.5;

  // Trunk
  ctx.fillStyle = '#2d2018';
  ctx.fillRect(cx - 8, S - 46, 16, 46);

  // 4 stacked alpine spruce bough tiers with crisp snow edges
  const tiers: Array<[number, number, number]> = [
    [98, S - 42, 66],
    [82, S - 92, 64],
    [62, S - 140, 62],
    [40, S - 184, 58],
  ];
  for (const [halfW, baseY, h] of tiers) {
    ctx.fillStyle = '#18372d';
    ctx.beginPath();
    ctx.moveTo(cx, baseY - h);
    ctx.lineTo(cx + halfW, baseY);
    ctx.lineTo(cx + halfW * 0.45, baseY - 8);
    ctx.lineTo(cx, baseY + 4);
    ctx.lineTo(cx - halfW * 0.45, baseY - 8);
    ctx.lineTo(cx - halfW, baseY);
    ctx.closePath();
    ctx.fill();

    // Sunlit frosted snow layer along upper slopes
    ctx.fillStyle = '#cddceb';
    ctx.beginPath();
    ctx.moveTo(cx, baseY - h);
    ctx.lineTo(cx + halfW * 0.68, baseY - h * 0.42);
    ctx.lineTo(cx + halfW * 0.25, baseY - h * 0.54);
    ctx.lineTo(cx, baseY - h * 0.34);
    ctx.lineTo(cx - halfW * 0.25, baseY - h * 0.54);
    ctx.lineTo(cx - halfW * 0.68, baseY - h * 0.42);
    ctx.closePath();
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 16;
  tex.needsUpdate = true;
  return tex;
}

/** Generates a soft radial amber/warm-white glow sprite for Classic Light Halo Billboards. */
function createLightHaloTexture(): THREE.CanvasTexture {
  const S = 128;
  const canvas = document.createElement('canvas');
  canvas.width = S;
  canvas.height = S;
  const ctx = canvas.getContext('2d');
  if (!ctx) return new THREE.CanvasTexture(canvas);

  const g = ctx.createRadialGradient(S / 2, S / 2, 2, S / 2, S / 2, S / 2);
  g.addColorStop(0.0, 'rgba(255, 244, 214, 0.95)');
  g.addColorStop(0.18, 'rgba(255, 198, 112, 0.65)');
  g.addColorStop(0.45, 'rgba(255, 146, 56, 0.22)');
  g.addColorStop(1.0, 'rgba(255, 110, 30, 0.0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

const CLASSIC_TREE_VERT = /* glsl */ `
  uniform float uCardWidth;
  uniform float uCardHeight;
  varying vec2 vUv;
  varying vec3 vWorldPos;

  void main() {
    vUv = uv;
    vec3 instPos = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
    float sx = length(vec3(instanceMatrix[0][0], instanceMatrix[0][1], instanceMatrix[0][2]));
    float sy = length(vec3(instanceMatrix[1][0], instanceMatrix[1][1], instanceMatrix[1][2]));

    // Classic Y-axis cylindrical billboard: always faces camera horizontally, stays strictly upright
    vec2 toCamXZ = cameraPosition.xz - instPos.xz;
    vec2 fwdXZ = normalize(length(toCamXZ) > 0.001 ? toCamXZ : vec2(0.0, 1.0));
    vec2 rightXZ = vec2(fwdXZ.y, -fwdXZ.x);

    vec3 wp = instPos
      + vec3(rightXZ.x, 0.0, rightXZ.y) * (position.x * uCardWidth * sx)
      + vec3(0.0, 1.0, 0.0) * (position.y * uCardHeight * sy);
    vWorldPos = wp;
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

const CLASSIC_TREE_FRAG = /* glsl */ `
  uniform sampler2D uMap;
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  uniform float uFadeInStart;
  uniform float uFadeInEnd;
  varying vec2 vUv;
  varying vec3 vWorldPos;

  float bayer4(vec2 p) {
    int x = int(mod(p.x, 4.0));
    int y = int(mod(p.y, 4.0));
    int idx = x + y * 4;
    if (idx == 0) return 0.0625;  if (idx == 1) return 0.5625;
    if (idx == 2) return 0.1875;  if (idx == 3) return 0.6875;
    if (idx == 4) return 0.8125;  if (idx == 5) return 0.3125;
    if (idx == 6) return 0.9375;  if (idx == 7) return 0.4375;
    if (idx == 8) return 0.2500;  if (idx == 9) return 0.7500;
    if (idx == 10) return 0.1250; if (idx == 11) return 0.6250;
    if (idx == 12) return 1.0000; if (idx == 13) return 0.5000;
    if (idx == 14) return 0.8750; return 0.3750;
  }

  void main() {
    vec4 tex = texture2D(uMap, vUv);
    if (tex.a < 0.45) discard;

    float dist = length(cameraPosition - vWorldPos);
    float fadeIn = smoothstep(uFadeInStart, uFadeInEnd, dist);
    if (fadeIn < bayer4(gl_FragCoord.xy)) discard;

    // Gentle twilight ambient + warm sunset rim tint
    vec3 lit = tex.rgb * vec3(0.84, 0.88, 0.96);
    float fogFactor = 1.0 - exp(-pow(dist * uFogDensity, 2.0));
    vec3 col = mix(lit, uFogColor, clamp(fogFactor, 0.0, 1.0));
    gl_FragColor = vec4(col, 1.0);
  }
`;

const HALO_VERT = /* glsl */ `
  uniform float uSize;
  varying vec2 vUv;
  varying float vDist;

  void main() {
    vUv = uv;
    vec3 instPos = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
    vDist = length(cameraPosition - instPos);

    // Classic full camera-facing billboard quad (view-aligned right/up)
    vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    float scale = uSize * clamp(1.0 + vDist * 0.004, 1.0, 2.6);
    vec3 wp = instPos + camRight * (position.x * scale) + camUp * (position.y * scale);
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

const HALO_FRAG = /* glsl */ `
  uniform sampler2D uMap;
  uniform float uTime;
  varying vec2 vUv;
  varying float vDist;

  void main() {
    vec4 tex = texture2D(uMap, vUv);
    float pulse = 0.92 + 0.08 * sin(uTime * 2.5 + vDist * 0.07);
    float fade = smoothstep(8.0, 28.0, vDist) * (1.0 - smoothstep(420.0, 680.0, vDist));
    gl_FragColor = vec4(tex.rgb * pulse * fade * 0.95, tex.a * fade);
  }
`;

/**
 * Combined Tier 2 + Tier 3 Billboard Stack complementing Tier 1 (OctahedralImpostor.ts):
 * - Tier 2 (0–240 m): Crossed-Card / Billboard-Cloud snow-dusted shrubs & saplings
 *   (3 intersecting planes = 6 tris/instance, fixed in world space, zero shimmer, casts/receives light).
 * - Tier 3a (260–750 m): Classic Y-axis rotating single-quad billboards for ultra-far pine trees
 *   (seamless Bayer dither handoff from Tier 1 Octahedral Impostors!).
 * - Tier 3b: Classic camera-facing additive light-halo billboards on hazard beacons & streetlamps.
 */
export function buildBillboardStack(
  scene: THREE.Scene,
  splines: StageSplines,
  sampleTerrain: (x: number, z: number) => TerrainSample,
  fogColor = 0x2f435e,
  fogDensity = 0.000056,
  disableCrossedCards = false,
): BillboardStackSystem {
  const group = new THREE.Group();
  group.name = 'BillboardStack_Tier2_Tier3';
  const disposables: Array<{ dispose(): void }> = [];
  const track = <T extends { dispose(): void }>(d: T): T => {
    disposables.push(d);
    return d;
  };

  // --- TIER 2: Crossed Cards / Billboard Clouds (skipped when real Blender Pine_Small replaces them) ---
  let crossedMesh: THREE.InstancedMesh | null = null;
  let crossedCardsCount = 0;
  const crossedGeo = disableCrossedCards
    ? null
    : (() => {
        const p0 = new THREE.PlaneGeometry(2.6, 2.2);
        p0.translate(0, 1.0, 0);
        const p1 = p0.clone();
        p1.rotateY(Math.PI / 3);
        const p2 = p0.clone();
        p2.rotateY((2 * Math.PI) / 3);
        const merged = mergeGeometries([p0, p1, p2], false);
        p0.dispose();
        p1.dispose();
        p2.dispose();
        return merged;
      })();

  if (crossedGeo) {
    track(crossedGeo);
    const shrubTex = track(createShrubCardTexture());
    const shrubMat = track(
      new THREE.MeshStandardMaterial({
        name: 'Tier2_CrossedCard_Shrubs',
        map: shrubTex,
        alphaTest: 0.45,
        side: THREE.DoubleSide,
        roughness: 0.88,
        metalness: 0.02,
      }),
    );

    const rng = seededRng(2026);
    const matrices: THREE.Matrix4[] = [];
    const dummy = new THREE.Object3D();

    for (let i = 0; i < 900; i++) {
      const s = 0.01 + rng() * 0.96;
      // Skip tunnel bore interiors (0.43..0.57) and middle of frozen lake (0.63..0.75)
      if ((s > 0.425 && s < 0.575) || (s > 0.625 && s < 0.755)) continue;
      const pt = splines.getPointAtS(s);
      const tan = splines.mainCurve.getTangentAt(s);
      const lxz = Math.max(0.001, Math.hypot(tan.x, tan.z));
      const nx = -tan.z / lxz;
      const nz = tan.x / lxz;
      const side = rng() > 0.5 ? 1 : -1;
      const offset = 10.2 + rng() * 34;
      const wx = pt.x + nx * side * offset;
      const wz = pt.z + nz * side * offset;
      const ts = sampleTerrain(wx, wz);
      if (ts.roadDistance < 9.5) continue;

      const scale = 0.65 + rng() * 1.15;
      dummy.position.set(wx, ts.height - 0.12, wz);
      dummy.rotation.set(0, rng() * Math.PI * 2, (rng() - 0.5) * 0.08);
      dummy.scale.set(scale * (0.9 + rng() * 0.35), scale, scale * (0.9 + rng() * 0.35));
      dummy.updateMatrix();
      matrices.push(dummy.matrix.clone());
    }

    if (matrices.length > 0) {
      crossedMesh = new THREE.InstancedMesh(crossedGeo, shrubMat, matrices.length);
      crossedMesh.name = 'Tier2_CrossedCardShrubs';
      for (let i = 0; i < matrices.length; i++) crossedMesh.setMatrixAt(i, matrices[i]);
      crossedMesh.instanceMatrix.needsUpdate = true;
      crossedMesh.castShadow = true;
      crossedMesh.receiveShadow = true;
      crossedMesh.computeBoundingBox();
      crossedMesh.computeBoundingSphere();
      group.add(crossedMesh);
      crossedCardsCount = matrices.length;
    }
  }

  // --- TIER 3a: Classic Single Rotating Y-Billboard Far Pine Trees (260–750 m) ---
  const pinePositions: Float32Array[] = [];
  const pineMatsList: THREE.Matrix4[] = [];
  const tmpM = new THREE.Matrix4();
  const tmpPos = new THREE.Vector3();
  const tmpQuat = new THREE.Quaternion();
  const tmpScale = new THREE.Vector3();

  scene.traverse((obj) => {
    if (!(obj instanceof THREE.InstancedMesh)) return;
    if (obj.name.startsWith('PineHero_') && obj.name.endsWith('_0')) {
      for (let i = 0; i < obj.count; i++) {
        obj.getMatrixAt(i, tmpM);
        tmpM.decompose(tmpPos, tmpQuat, tmpScale);
        tmpPos.y += 5.5 * tmpScale.y;
        tmpM.compose(tmpPos, tmpQuat, tmpScale);
        pineMatsList.push(tmpM.clone());
      }
      return;
    }
    if (obj.name.startsWith('PineCrowns') && !obj.name.includes('LOD1')) {
      for (let i = 0; i < obj.count; i++) {
        obj.getMatrixAt(i, tmpM);
        tmpM.decompose(tmpPos, tmpQuat, tmpScale);
        tmpPos.y -= 1.6 * tmpScale.y;
        tmpM.compose(tmpPos, tmpQuat, tmpScale);
        pineMatsList.push(tmpM.clone());
      }
    }
  });
  void pinePositions;

  let classicTreeMesh: THREE.InstancedMesh | null = null;
  const treeCount = pineMatsList.length;
  const treeSrcMatrices = new Float32Array(treeCount * 16);
  const treeSrcPos = new Float32Array(treeCount * 3);
  for (let i = 0; i < treeCount; i++) {
    treeSrcMatrices.set(pineMatsList[i].elements, i * 16);
    tmpPos.setFromMatrixPosition(pineMatsList[i]);
    treeSrcPos[i * 3] = tmpPos.x;
    treeSrcPos[i * 3 + 1] = tmpPos.y;
    treeSrcPos[i * 3 + 2] = tmpPos.z;
  }

  if (treeCount > 0) {
    const quad = track(new THREE.PlaneGeometry(1, 1));
    const pineTex = track(createClassicPineTexture());
    const treeMat = track(
      new THREE.ShaderMaterial({
        vertexShader: CLASSIC_TREE_VERT,
        fragmentShader: CLASSIC_TREE_FRAG,
        uniforms: {
          uMap: { value: pineTex },
          uCardWidth: { value: 6.2 },
          uCardHeight: { value: 11.2 },
          uFogColor: { value: new THREE.Color(fogColor) },
          uFogDensity: { value: fogDensity },
          uFadeInStart: { value: 1275.0 },
          uFadeInEnd: { value: 1425.0 },
        },
        side: THREE.DoubleSide,
      }),
    );
    classicTreeMesh = new THREE.InstancedMesh(quad, treeMat, treeCount);
    classicTreeMesh.name = 'Tier3_ClassicTreeBillboards';
    classicTreeMesh.frustumCulled = false;
    classicTreeMesh.count = 0;
    group.add(classicTreeMesh);
  }

  // --- TIER 3b: Classic Camera-Facing Additive Light Halo Billboards (Beacons & Streetlamps) ---
  const haloMats: THREE.Matrix4[] = [];
  scene.traverse((obj) => {
    if (!(obj instanceof THREE.InstancedMesh)) return;
    if (
      obj.name.startsWith('HazardBeacons') ||
      obj.name.startsWith('StreetLampHeads') ||
      (obj.name.startsWith('HazardBeacon_') && obj.name.endsWith('_0')) ||
      (obj.name.startsWith('StreetLamp_') && obj.name.endsWith('_0'))
    ) {
      for (let i = 0; i < obj.count; i++) {
        obj.getMatrixAt(i, tmpM);
        haloMats.push(tmpM.clone());
      }
    }
  });

  let haloMesh: THREE.InstancedMesh | null = null;
  if (haloMats.length > 0) {
    const haloQuad = track(new THREE.PlaneGeometry(1, 1));
    const haloTex = track(createLightHaloTexture());
    const haloMat = track(
      new THREE.ShaderMaterial({
        vertexShader: HALO_VERT,
        fragmentShader: HALO_FRAG,
        uniforms: {
          uMap: { value: haloTex },
          uSize: { value: 3.4 },
          uTime: ShaderUniformBus.uTime,
        },
        transparent: true,
        premultipliedAlpha: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    haloMesh = new THREE.InstancedMesh(haloQuad, haloMat, haloMats.length);
    haloMesh.name = 'Tier3_LightHaloBillboards';
    for (let i = 0; i < haloMats.length; i++) haloMesh.setMatrixAt(i, haloMats[i]);
    haloMesh.instanceMatrix.needsUpdate = true;
    haloMesh.frustumCulled = false;
    group.add(haloMesh);
  }

  scene.add(group);

  let crossedOn = true;
  let classicOn = true;
  let classicActive = 0;
  const lastCam = new THREE.Vector3(Infinity, Infinity, Infinity);
  const MIN_SQ = 1250 * 1250;
  const MAX_SQ = 3800 * 3800;

  const update = (cameraPos: THREE.Vector3): void => {
    if (classicTreeMesh) {
      if (!classicOn) {
        classicTreeMesh.count = 0;
        classicActive = 0;
      } else if (lastCam.distanceToSquared(cameraPos) >= 18 * 18) {
        lastCam.copy(cameraPos);
        let outIdx = 0;
        for (let i = 0; i < treeCount; i++) {
          const dx = treeSrcPos[i * 3] - cameraPos.x;
          const dy = treeSrcPos[i * 3 + 1] - cameraPos.y;
          const dz = treeSrcPos[i * 3 + 2] - cameraPos.z;
          const dSq = dx * dx + dy * dy + dz * dz;
          if (dSq >= MIN_SQ && dSq <= MAX_SQ) {
            tmpM.fromArray(treeSrcMatrices, i * 16);
            classicTreeMesh.setMatrixAt(outIdx++, tmpM);
          }
        }
        classicTreeMesh.count = outIdx;
        classicTreeMesh.instanceMatrix.needsUpdate = true;
        classicActive = outIdx;
      }
    }
  };

  return {
    group,
    setCrossedCardsEnabled(on: boolean) {
      crossedOn = on;
      if (crossedMesh) crossedMesh.visible = on;
    },
    setClassicBillboardsEnabled(on: boolean) {
      classicOn = on;
      if (classicTreeMesh) classicTreeMesh.visible = on;
      if (haloMesh) haloMesh.visible = on;
      lastCam.set(Infinity, Infinity, Infinity);
    },
    setMobileMode(on: boolean) {
      if (crossedMesh) crossedMesh.castShadow = !on;
    },
    setFog(colorHex: number, density: number) {
      if (classicTreeMesh) {
        const sm = classicTreeMesh.material as THREE.ShaderMaterial;
        sm.uniforms.uFogColor.value.setHex(colorHex);
        sm.uniforms.uFogDensity.value = density;
      }
    },
    getStats: () => ({
      crossedCardsCount: crossedOn ? crossedCardsCount : 0,
      classicTreesActive: classicOn ? classicActive : 0,
      haloBillboardsCount: classicOn ? haloMats.length : 0,
    }),
    update,
    dispose: () => {
      group.removeFromParent();
      for (const d of disposables) d.dispose();
    },
  };
}
