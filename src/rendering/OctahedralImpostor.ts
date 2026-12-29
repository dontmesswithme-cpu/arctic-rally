import * as THREE from 'three';

const ATLAS_GRID = 8; // 8 x 8 = 64 baked hemi-octahedral viewing angles
const CELL_PX = 128;   // 128x128 per frame -> 1024x1024 ultra-crisp atlas
const ATLAS_SIZE = ATLAS_GRID * CELL_PX;

export interface OctahedralImpostorSystem {
  group: THREE.Group;
  enabled: boolean;
  setEnabled(on: boolean): void;
  setDistanceRange(minDist: number, maxDist: number): void;
  setFog(colorHex: number, density: number): void;
  setConeCull(enabled: boolean): void;
  getAtlasStats(): { archetypes: number; grid: number; framesPerArchetype: number; activeImpostors: number };
  update(cameraPos: THREE.Vector3, camFwd?: THREE.Vector3): void;
  dispose(): void;
}

/** Converts 2D hemi-octahedral UV [0..1]^2 -> unit direction vector in upper hemisphere (Y >= 0). */
function hemiOctaToDir(u: number, v: number, out: THREE.Vector3): THREE.Vector3 {
  const ox = u * 2 - 1;
  const oz = v * 2 - 1;
  // Standard hemi-octahedron fold back to unit sphere
  const x = (ox + oz) * 0.5;
  const z = (oz - ox) * 0.5;
  const y = 1.0 - Math.abs(x) - Math.abs(z);
  out.set(x, Math.max(0.02, y), z).normalize();
  return out;
}

/** Builds a detailed multi-tier alpine pine prototype for octahedral baking (matches real world trees). */
function createPinePrototype(): { group: THREE.Group; dispose(): void } {
  const g = new THREE.Group();
  const disposables: Array<{ dispose(): void }> = [];

  const trunkGeo = new THREE.CylinderGeometry(0.24, 0.38, 3.0, 7);
  const trunkMat = new THREE.MeshBasicMaterial({ color: 0x3b2a1e });
  const trunk = new THREE.Mesh(trunkGeo, trunkMat);
  trunk.position.y = 1.5;
  g.add(trunk);
  disposables.push(trunkGeo, trunkMat);

  // 3 stacked foliage tiers + snow-dusted upper caps so impostors look rich & snowy from every angle
  const tiers: Array<[number, number, number, number]> = [
    [2.85, 3.6, 3.8, 0x163329],
    [2.25, 3.3, 5.9, 0x1b3d32],
    [1.55, 2.9, 7.8, 0x224a3d],
  ];
  const snowCapMat = new THREE.MeshBasicMaterial({ color: 0xd9e8f5 });
  disposables.push(snowCapMat);

  for (const [r, h, y, hex] of tiers) {
    const cg = new THREE.ConeGeometry(r, h, 8);
    const cm = new THREE.MeshBasicMaterial({ color: hex });
    const mesh = new THREE.Mesh(cg, cm);
    mesh.position.y = y;
    g.add(mesh);
    disposables.push(cg, cm);

    // Subtle snow rim on upper cone tips
    const sg = new THREE.ConeGeometry(r * 0.72, h * 0.42, 8);
    const sm = new THREE.Mesh(sg, snowCapMat);
    sm.position.y = y + h * 0.24;
    g.add(sm);
    disposables.push(sg);
  }

  return {
    group: g,
    dispose: () => {
      for (const d of disposables) d.dispose();
    },
  };
}
void createBoulderPrototype;

/** Builds a faceted alpine boulder prototype with snow-capped top for octahedral baking. */
function createBoulderPrototype(): { group: THREE.Group; dispose(): void } {
  const g = new THREE.Group();
  const rockGeo = new THREE.DodecahedronGeometry(1.5, 1);
  const pos = rockGeo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const bump = 0.85 + Math.sin(x * 3.1 + z * 2.7) * 0.14 + Math.cos(y * 2.3) * 0.08;
    pos.setXYZ(i, x * bump * 1.15, y * bump * 0.78, z * bump);
  }
  rockGeo.computeVertexNormals();
  const rockMat = new THREE.MeshNormalMaterial();
  const mesh = new THREE.Mesh(rockGeo, rockMat);
  mesh.position.y = 0.85;
  g.add(mesh);
  return {
    group: g,
    dispose: () => {
      rockGeo.dispose();
      rockMat.dispose();
    },
  };
}

function bakeOctahedralAtlases(
  renderer: THREE.WebGLRenderer,
  prototype: THREE.Object3D,
  boundRadius: number,
  centerY: number,
): { albedoTex: THREE.Texture; normalTex: THREE.Texture; dispose(): void } {
  const albedoRT = new THREE.WebGLRenderTarget(ATLAS_SIZE, ATLAS_SIZE, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    format: THREE.RGBAFormat,
    depthBuffer: true,
    stencilBuffer: false,
  });
  const normalRT = new THREE.WebGLRenderTarget(ATLAS_SIZE, ATLAS_SIZE, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    format: THREE.RGBAFormat,
    depthBuffer: true,
    stencilBuffer: false,
  });

  const bakeScene = new THREE.Scene();
  bakeScene.add(prototype);

  const cam = new THREE.OrthographicCamera(
    -boundRadius, boundRadius,
    boundRadius, -boundRadius,
    0.1, boundRadius * 6,
  );
  const dir = new THREE.Vector3();
  const savedMaterials = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  const tempMats: THREE.Material[] = [];
  const makeCutoutNormalMat = (map: THREE.Texture, alphaTest: number): THREE.ShaderMaterial => {
    const sm = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: map },
        uAlphaTest: { value: alphaTest },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        varying vec3 vWorldNorm;
        void main() {
          vUv = uv;
          vWorldNorm = normalize(mat3(modelMatrix) * normal);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        uniform float uAlphaTest;
        varying vec2 vUv;
        varying vec3 vWorldNorm;
        void main() {
          if (texture2D(uMap, vUv).a < uAlphaTest) discard;
          vec3 wn = normalize(vWorldNorm) * (gl_FrontFacing ? 1.0 : -1.0);
          gl_FragColor = vec4(wn * 0.5 + 0.5, 1.0);
        }
      `,
      side: THREE.DoubleSide,
    });
    tempMats.push(sm);
    return sm;
  };
  // Solid world-space normal material matching makeCutoutNormalMat (no camera-glued view-space normals!)
  const normalMat = new THREE.ShaderMaterial({
    vertexShader: /* glsl */ `
      varying vec3 vWorldNorm;
      void main() {
        vWorldNorm = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec3 vWorldNorm;
      void main() {
        vec3 wn = normalize(vWorldNorm) * (gl_FrontFacing ? 1.0 : -1.0);
        gl_FragColor = vec4(wn * 0.5 + 0.5, 1.0);
      }
    `,
    side: THREE.DoubleSide,
  });
  tempMats.push(normalMat);

  // Pass 1 setup: convert MeshStandardMaterial -> unlit MeshBasicMaterial so pure albedo bakes without double-lighting
  prototype.traverse((o) => {
    if (!(o instanceof THREE.Mesh)) return;
    savedMaterials.set(o, o.material);
    const m = Array.isArray(o.material) ? o.material[0] : o.material;
    if (m instanceof THREE.MeshStandardMaterial) {
      const bm = new THREE.MeshBasicMaterial({
        color: m.color,
        map: m.map,
        alphaTest: m.alphaTest,
        side: m.side,
        transparent: false,
        depthWrite: true,
      });
      o.material = bm;
      tempMats.push(bm);
    }
  });

  const prevTarget = renderer.getRenderTarget();
  const prevViewport = new THREE.Vector4();
  const prevScissor = new THREE.Vector4();
  renderer.getViewport(prevViewport);
  renderer.getScissor(prevScissor);
  const prevClearColor = new THREE.Color();
  renderer.getClearColor(prevClearColor);
  const prevClearAlpha = renderer.getClearAlpha();
  const prevAutoClear = renderer.autoClear;
  const prevScissorTest = renderer.getScissorTest();
  const prevShadowAuto = renderer.shadowMap.autoUpdate;

  renderer.shadowMap.autoUpdate = false;
  renderer.autoClear = false;
  renderer.setClearColor(0x000000, 0.0);
  renderer.setScissorTest(true);

  const renderGrid = (target: THREE.WebGLRenderTarget): void => {
    renderer.setRenderTarget(target);
    renderer.setScissor(0, 0, ATLAS_SIZE, ATLAS_SIZE);
    renderer.setViewport(0, 0, ATLAS_SIZE, ATLAS_SIZE);
    renderer.clear(true, true, false);

    for (let gy = 0; gy < ATLAS_GRID; gy++) {
      for (let gx = 0; gx < ATLAS_GRID; gx++) {
        const u = (gx + 0.5) / ATLAS_GRID;
        const v = (gy + 0.5) / ATLAS_GRID;
        hemiOctaToDir(u, v, dir);
        cam.position.set(
          dir.x * boundRadius * 2.5,
          centerY + dir.y * boundRadius * 2.5,
          dir.z * boundRadius * 2.5,
        );
        cam.up.set(0, 1, 0);
        if (Math.abs(dir.y) > 0.98) cam.up.set(0, 0, -1);
        cam.lookAt(0, centerY, 0);
        cam.updateMatrixWorld(true);

        const vx = gx * CELL_PX;
        const vy = gy * CELL_PX;
        renderer.setViewport(vx, vy, CELL_PX, CELL_PX);
        renderer.setScissor(vx, vy, CELL_PX, CELL_PX);
        renderer.clear(false, true, false);
        renderer.render(bakeScene, cam);
      }
    }
  };

  // Pass 1: Pure Albedo + Alpha
  renderGrid(albedoRT);

  // Pass 2: View Normal Atlas (alpha-masked for pine needle cards so no square cards bleed in!)
  for (const [mesh, orig] of savedMaterials.entries()) {
    const m = Array.isArray(orig) ? orig[0] : orig;
    if (m instanceof THREE.MeshStandardMaterial && m.alphaTest > 0.05 && m.map) {
      mesh.material = makeCutoutNormalMat(m.map, m.alphaTest);
    } else {
      mesh.material = normalMat;
    }
  }
  renderGrid(normalRT);
  for (const [m, orig] of savedMaterials.entries()) m.material = orig;

  // Restore renderer state completely (target first, then viewport & scissor!)
  renderer.setRenderTarget(prevTarget);
  renderer.setViewport(prevViewport);
  renderer.setScissor(prevScissor);
  renderer.setScissorTest(prevScissorTest);
  renderer.setClearColor(prevClearColor, prevClearAlpha);
  renderer.autoClear = prevAutoClear;
  renderer.shadowMap.autoUpdate = prevShadowAuto;

  bakeScene.remove(prototype);
  normalMat.dispose();
  for (const tm of tempMats) tm.dispose();

  return {
    albedoTex: albedoRT.texture,
    normalTex: normalRT.texture,
    dispose: () => {
      albedoRT.dispose();
      normalRT.dispose();
    },
  };
}

const IMPOSTOR_VERT = /* glsl */ `
  uniform float uGridSize;
  uniform float uCardScale;
  varying vec2 vCellUvA;
  varying vec2 vCellUvB;
  varying float vBlend;
  varying vec3 vWorldPos;

  // Map unit hemisphere direction (Y>=0) to [0..1]^2 hemi-octahedral UV
  vec2 dirToHemiOcta(vec3 d) {
    d = normalize(vec3(d.x, max(0.01, d.y), d.z));
    float l1 = abs(d.x) + abs(d.y) + abs(d.z);
    vec2 p = d.xz / l1;
    // Inverse fold matching hemiOctaToDir
    float ox = p.x - p.y;
    float oz = p.x + p.y;
    return clamp(vec2(ox, oz) * 0.5 + 0.5, 0.0, 1.0);
  }

  void main() {
    // Extract instance world origin & approximate scale from instanceMatrix
    vec3 instPos = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
    float sx = length(vec3(instanceMatrix[0][0], instanceMatrix[0][1], instanceMatrix[0][2]));
    float sy = length(vec3(instanceMatrix[1][0], instanceMatrix[1][1], instanceMatrix[1][2]));
    float scale = (sx + sy) * 0.5 * uCardScale;

    vec3 toCam = cameraPosition - instPos;
    vec3 fwd = normalize(toCam);
    vec3 upRef = abs(fwd.y) > 0.96 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
    vec3 right = normalize(cross(upRef, fwd));
    vec3 up = normalize(cross(fwd, right));

    // Billboard vertex in world space
    vec3 worldOffset = right * (position.x * scale) + up * (position.y * scale);
    vec3 wp = instPos + worldOffset;
    vWorldPos = wp;

    // Pick 2 nearest octahedral cells along dominant horizontal axis for smooth card-flip blending
    vec2 octUv = dirToHemiOcta(fwd);
    vec2 gridF = octUv * (uGridSize - 1.0);
    vec2 cellA = floor(gridF);
    vec2 frac = gridF - cellA;
    vec2 cellB = frac.x > frac.y
      ? min(cellA + vec2(1.0, 0.0), vec2(uGridSize - 1.0))
      : min(cellA + vec2(0.0, 1.0), vec2(uGridSize - 1.0));
    vBlend = max(frac.x, frac.y);

    float invGrid = 1.0 / uGridSize;
    vCellUvA = (cellA + clamp(uv, 0.02, 0.98)) * invGrid;
    vCellUvB = (cellB + clamp(uv, 0.02, 0.98)) * invGrid;

    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

const IMPOSTOR_FRAG = /* glsl */ `
  uniform sampler2D uAlbedoAtlas;
  uniform sampler2D uNormalAtlas;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uAmbientColor;
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  uniform float uFadeInStart;
  uniform float uFadeInEnd;
  uniform float uFadeOutStart;
  uniform float uFadeOutEnd;

  varying vec2 vCellUvA;
  varying vec2 vCellUvB;
  varying float vBlend;
  varying vec3 vWorldPos;

  // Compact 4x4 Bayer screen-door threshold (opaque cutout cross-fade, zero transparency sorting bugs)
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
    vec4 albA = texture2D(uAlbedoAtlas, vCellUvA);
    vec4 albB = texture2D(uAlbedoAtlas, vCellUvB);
    vec4 alb = mix(albA, albB, vBlend);
    if (alb.a < 0.45) discard;

    float dist = length(cameraPosition - vWorldPos);
    float fadeIn = smoothstep(uFadeInStart, uFadeInEnd, dist);
    float fadeOut = 1.0 - smoothstep(uFadeOutStart, uFadeOutEnd, dist);
    float vis = fadeIn * fadeOut;
    if (vis < bayer4(gl_FragCoord.xy)) discard;

    vec3 nA = texture2D(uNormalAtlas, vCellUvA).rgb * 2.0 - 1.0;
    vec3 nB = texture2D(uNormalAtlas, vCellUvB).rgb * 2.0 - 1.0;
    vec3 n = normalize(mix(nA, nB, vBlend));

    float ndl = max(0.0, dot(n, uSunDir));
    vec3 lit = alb.rgb * (uAmbientColor + uSunColor * ndl * 0.95);

    // Match EveningHDRI FogExp2 smoothly
    float fogFactor = 1.0 - exp(-pow(dist * uFogDensity, 2.0));
    vec3 col = mix(lit, uFogColor, clamp(fogFactor, 0.0, 1.0));

    gl_FragColor = vec4(col, 1.0);
  }
`;

/**
 * Phase 4 Step 7: True Hemi-Octahedral Impostor System.
 * Bakes an 8x8 (64-angle) albedo + normal atlas for alpine pine trees and renders every distant
 * tree (> 70 m) as a single 2-triangle lit billboard quad with smooth angle blending & fog matching.
 */
export function buildOctahedralImpostors(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  sunDirection: THREE.Vector3,
  fogColor = 0x2f435e,
  fogDensity = 0.000056,
  realPineProto?: THREE.Object3D | null,
  realBoulderProto?: THREE.Object3D | null,
): OctahedralImpostorSystem {
  const group = new THREE.Group();
  group.name = 'OctahedralImpostors_Layer';
  const disposables: Array<{ dispose(): void }> = [];

  // Collect world-space transforms of all PineCrowns / PineHero_* (primary primitive _0) from scene
  const pineMatrices: THREE.Matrix4[] = [];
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
        // Shift up to mid-canopy height for billboard quad center
        tmpPos.y += 5.5 * tmpScale.y;
        tmpM.compose(tmpPos, tmpQuat, tmpScale);
        pineMatrices.push(tmpM.clone());
      }
      return;
    }
    if (obj.name.startsWith('PineCrowns') && !obj.name.includes('LOD1')) {
      for (let i = 0; i < obj.count; i++) {
        obj.getMatrixAt(i, tmpM);
        tmpM.decompose(tmpPos, tmpQuat, tmpScale);
        tmpPos.y -= 1.6 * tmpScale.y;
        tmpM.compose(tmpPos, tmpQuat, tmpScale);
        pineMatrices.push(tmpM.clone());
      }
    }
  });

  let activeImpostors = 0;
  let impostorMesh: THREE.InstancedMesh | null = null;
  let srcPositions = new Float32Array(0);
  let srcMatrices = new Float32Array(0);
  let srcCount = 0;
  let isEnabled = true;

  let atlas: { albedoTex: THREE.Texture; normalTex: THREE.Texture; dispose(): void };
  if (realPineProto) {
    atlas = bakeOctahedralAtlases(renderer, realPineProto, 6.8, 5.6);
  } else {
    const proto = createPinePrototype();
    atlas = bakeOctahedralAtlases(renderer, proto.group, 5.4, 4.7);
    proto.dispose();
  }
  disposables.push(atlas);

  // Unused boulderAtlas removed (saves 128 full render passes + 2x1024x1024 RTs on boot!)
  void realBoulderProto;

  let impostorMat: THREE.ShaderMaterial | null = null;
  if (pineMatrices.length > 0) {
    srcCount = pineMatrices.length;
    srcPositions = new Float32Array(srcCount * 3);
    srcMatrices = new Float32Array(srcCount * 16);
    for (let i = 0; i < srcCount; i++) {
      srcMatrices.set(pineMatrices[i].elements, i * 16);
      tmpPos.setFromMatrixPosition(pineMatrices[i]);
      srcPositions[i * 3] = tmpPos.x;
      srcPositions[i * 3 + 1] = tmpPos.y;
      srcPositions[i * 3 + 2] = tmpPos.z;
    }

    const cardGeo = new THREE.PlaneGeometry(1, 1);
    const mat = new THREE.ShaderMaterial({
      vertexShader: IMPOSTOR_VERT,
      fragmentShader: IMPOSTOR_FRAG,
      uniforms: {
        uAlbedoAtlas: { value: atlas.albedoTex },
        uNormalAtlas: { value: atlas.normalTex },
        uGridSize: { value: ATLAS_GRID },
        uCardScale: { value: 11.2 },
        uSunDir: { value: sunDirection.clone().normalize() },
        uSunColor: { value: new THREE.Color(0xffcb99) },
        uAmbientColor: { value: new THREE.Color(0x526b8c) },
        uFogColor: { value: new THREE.Color(fogColor) },
        uFogDensity: { value: fogDensity },
        uFadeInStart: { value: 350.0 },
        uFadeInEnd: { value: 420.0 },
        uFadeOutStart: { value: 1280.0 },
        uFadeOutEnd: { value: 1450.0 },
      },
      side: THREE.DoubleSide,
    });
    impostorMat = mat;
    disposables.push(cardGeo, mat);

    impostorMesh = new THREE.InstancedMesh(cardGeo, mat, srcCount);
    impostorMesh.name = 'PineOctahedralImpostors';
    impostorMesh.frustumCulled = false;
    impostorMesh.castShadow = false;
    impostorMesh.receiveShadow = false;
    impostorMesh.count = 0;
    group.add(impostorMesh);
  }

  scene.add(group);

  const lastCam = new THREE.Vector3(Infinity, Infinity, Infinity);
  let lastFwdX = 0;
  let lastFwdZ = 1;
  let minDistSq = 350 * 350;
  let maxDistSq = 1450 * 1450;
  let coneCullEnabled = false;

  const update = (cameraPos: THREE.Vector3, camFwd?: THREE.Vector3): void => {
    if (!impostorMesh || !isEnabled) {
      if (impostorMesh) impostorMesh.count = 0;
      activeImpostors = 0;
      return;
    }

    let fwdX = lastFwdX;
    let fwdZ = lastFwdZ;
    let useCone = false;
    if (coneCullEnabled && camFwd) {
      const fLen = Math.hypot(camFwd.x, camFwd.z);
      if (fLen > 0.05) {
        fwdX = camFwd.x / fLen;
        fwdZ = camFwd.z / fLen;
        useCone = true;
      }
    }

    const yawTurned = useCone && fwdX * lastFwdX + fwdZ * lastFwdZ < 0.927;
    // Re-compact only after >12 m movement or >22 deg yaw to keep frame time ~0 ms
    if (!yawTurned && lastCam.distanceToSquared(cameraPos) < 12 * 12) return;
    lastCam.copy(cameraPos);
    if (useCone) {
      lastFwdX = fwdX;
      lastFwdZ = fwdZ;
    }

    const dst = impostorMesh.instanceMatrix.array as Float32Array;
    const camX = cameraPos.x;
    const camY = cameraPos.y;
    const camZ = cameraPos.z;
    let outIdx = 0;
    for (let i = 0; i < srcCount; i++) {
      const dx = srcPositions[i * 3] - camX;
      const dy = srcPositions[i * 3 + 1] - camY;
      const dz = srcPositions[i * 3 + 2] - camZ;
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq < minDistSq || dSq > maxDistSq) continue;
      if (useCone) {
        const dot = dx * fwdX + dz * fwdZ;
        if (dot < 0 || dot * dot < (dx * dx + dz * dz) * 0.015) continue;
      }
      dst.set(srcMatrices.subarray(i * 16, i * 16 + 16), outIdx * 16);
      outIdx++;
    }
    impostorMesh.count = outIdx;
    impostorMesh.instanceMatrix.clearUpdateRanges();
    if (outIdx > 0) {
      impostorMesh.instanceMatrix.addUpdateRange(0, outIdx * 16);
      impostorMesh.instanceMatrix.needsUpdate = true;
    }
    activeImpostors = outIdx;
  };

  return {
    group,
    get enabled() {
      return isEnabled;
    },
    setEnabled(on: boolean) {
      isEnabled = on;
      group.visible = on;
      lastCam.set(Infinity, Infinity, Infinity);
    },
    setDistanceRange(minDist: number, maxDist: number) {
      const safeMin = Math.max(0, minDist);
      const safeMax = Math.max(safeMin + 20, maxDist);
      minDistSq = safeMin * safeMin;
      maxDistSq = safeMax * safeMax;
      if (impostorMat) {
        const span = safeMax - safeMin;
        const fadeInSpan = Math.min(70, Math.max(12, span * 0.14));
        const fadeOutSpan = Math.min(170, Math.max(30, span * 0.22));
        impostorMat.uniforms.uFadeInStart.value = safeMin;
        impostorMat.uniforms.uFadeInEnd.value = safeMin + fadeInSpan;
        impostorMat.uniforms.uFadeOutStart.value = Math.max(safeMin + fadeInSpan, safeMax - fadeOutSpan);
        impostorMat.uniforms.uFadeOutEnd.value = safeMax;
      }
      lastCam.set(Infinity, Infinity, Infinity);
    },
    setFog(colorHex: number, density: number) {
      if (!impostorMat) return;
      impostorMat.uniforms.uFogColor.value.setHex(colorHex);
      impostorMat.uniforms.uFogDensity.value = density;
    },
    setConeCull(enabled: boolean) {
      coneCullEnabled = enabled;
      lastCam.set(Infinity, Infinity, Infinity);
    },
    getAtlasStats: () => ({
      archetypes: 1,
      grid: ATLAS_GRID,
      framesPerArchetype: ATLAS_GRID * ATLAS_GRID,
      activeImpostors,
    }),
    update,
    dispose: () => {
      group.removeFromParent();
      for (const d of disposables) d.dispose();
    },
  };
}
