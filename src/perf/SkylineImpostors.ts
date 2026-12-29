import * as THREE from 'three';

export interface SkylineImpostorReport {
  originalSkirtTris: number;
  impostorTris: number;
  trisSaved: number;
  billboardCards: number;
  /** Updates GPU Y-axis billboard camera position uniform (zero CPU matrix math / zero allocs). */
  update(cameraPos: THREE.Vector3): void;
  dispose(): void;
}

interface MountainCardSpec {
  x: number;
  y: number;
  z: number;
  width: number;
  height: number;
  flipX: number; // 0 or 1
  layerDepth: number; // 0 = mid foothill ridge, 1 = far towering massif
  exposure: number;
  hazeBias: number;
}

const MOUNTAIN_ASSETS = [
  { key: 'spire', url: '/assets/mountains/peak_spire.webp?v=1' },
  { key: 'massif', url: '/assets/mountains/peak_massif.webp?v=1' },
  { key: 'horns', url: '/assets/mountains/peak_horns.webp?v=1' },
  { key: 'foothill', url: '/assets/mountains/ridge_foothill.webp?v=1' },
] as const;

const ASPECT_16_9 = 1024 / 576;

function seededRand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const MOUNTAIN_BILLBOARD_VERT = /* glsl */ `
  attribute vec3 aCardOrigin;
  attribute vec2 aCardSize;
  attribute vec4 aCardStyle; // x=flipX, y=layerDepth, z=exposure, w=hazeBias

  uniform vec3 uCamPos;

  varying vec2 vUv;
  varying vec3 vCardDirXZ;
  varying vec4 vCardStyle;

  void main() {
    // Cylindrical Y-axis billboard rotation: every mountain rotates smoothly around Y
    // to face the car's camera as you drive, maintaining crisp volume & zero tilt skew.
    vec2 toCam = uCamPos.xz - aCardOrigin.xz;
    float invLen = inversesqrt(max(dot(toCam, toCam), 0.0001));
    vec2 fwdXZ = toCam * invLen;
    vec2 rightXZ = vec2(-fwdXZ.y, fwdXZ.x);

    vec3 worldPos = aCardOrigin
      + vec3(rightXZ.x, 0.0, rightXZ.y) * (position.x * aCardSize.x)
      + vec3(0.0, position.y * aCardSize.y, 0.0);

    vUv = vec2(mix(uv.x, 1.0 - uv.x, aCardStyle.x), uv.y);
    vCardDirXZ = normalize(vec3(aCardOrigin.x - uCamPos.x, 0.0, aCardOrigin.z - uCamPos.z));
    vCardStyle = aCardStyle;

    gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
  }
`;

const MOUNTAIN_BILLBOARD_FRAG = /* glsl */ `
  uniform sampler2D uMap;
  uniform vec3 uHorizonColor; // Linear RGB matching EveningHDRI (#2f435e)
  uniform vec3 uSunDirXZ;
  uniform vec3 uAlpenglowColor;

  varying vec2 vUv;
  varying vec3 vCardDirXZ;
  varying vec4 vCardStyle;

  void main() {
    vec4 tex = texture2D(uMap, vUv);
    // Razor-clean silhouette cutout with true Z-buffer occlusion between overlapping peaks
    if (tex.a < 0.36) discard;

    float layerDepth = vCardStyle.y; // 0 = mid ridge, 1 = far massif
    float exposure = vCardStyle.z;
    float hazeBias = vCardStyle.w;

    // Slight exposure lift so photographic shadows read cleanly under ACES Filmic
    vec3 col = tex.rgb * exposure;

    // Sun-azimuth twilight modulation: peaks facing the low sun catch warm rose-amber glow;
    // peaks opposite cool down into deep arctic cobalt twilight.
    float sunAlign = dot(vCardDirXZ.xz, uSunDirXZ.xz) * 0.5 + 0.5;
    vec3 coolTint = vec3(0.76, 0.87, 1.06);
    vec3 warmTint = mix(vec3(1.0), vec3(1.14, 0.99, 0.93), 0.72);
    col *= mix(coolTint, warmTint, sunAlign);

    // Subtle upper-summit alpenglow highlight on snow ridges facing the sun
    float summitMask = smoothstep(0.48, 0.92, vUv.y) * smoothstep(0.35, 0.90, sunAlign);
    col += uAlpenglowColor * summitMask * (0.08 + layerDepth * 0.09);

    // Smooth vertical valley mist blending base seamlessly into the horizon collar (#2f435e)
    float baseMist = 1.0 - smoothstep(0.0, mix(0.34, 0.44, layerDepth), vUv.y);
    float aerialHaze = clamp(hazeBias + baseMist * 0.82, 0.0, 0.92);
    col = mix(col, uHorizonColor, aerialHaze);

    // Clamp gently below HDR bloom threshold (>1.05) so snow caps stay razor sharp
    gl_FragColor = vec4(min(col, vec3(0.98)), 1.0);
  }
`;

function createCardGeometry(specs: MountainCardSpec[]): THREE.InstancedBufferGeometry {
  const base = new THREE.PlaneGeometry(1, 1, 1, 1);
  // Anchor card pivot at its bottom center (y goes 0..1)
  base.translate(0, 0.5, 0);

  const geo = new THREE.InstancedBufferGeometry();
  geo.index = base.index;
  geo.setAttribute('position', base.getAttribute('position'));
  geo.setAttribute('uv', base.getAttribute('uv'));
  geo.instanceCount = specs.length;

  const origins = new Float32Array(specs.length * 3);
  const sizes = new Float32Array(specs.length * 2);
  const styles = new Float32Array(specs.length * 4);

  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    origins[i * 3] = s.x;
    origins[i * 3 + 1] = s.y;
    origins[i * 3 + 2] = s.z;
    sizes[i * 2] = s.width;
    sizes[i * 2 + 1] = s.height;
    styles[i * 4] = s.flipX;
    styles[i * 4 + 1] = s.layerDepth;
    styles[i * 4 + 2] = s.exposure;
    styles[i * 4 + 3] = s.hazeBias;
  }

  geo.setAttribute('aCardOrigin', new THREE.InstancedBufferAttribute(origins, 3));
  geo.setAttribute('aCardSize', new THREE.InstancedBufferAttribute(sizes, 2));
  geo.setAttribute('aCardStyle', new THREE.InstancedBufferAttribute(styles, 4));
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 12000);
  base.dispose();
  return geo;
}

/**
 * Photorealistic Rotating 2D Alpine Mountain Impostors:
 * - Replaces the old procedural ridge cylinder with 42 real 1024×576 transparent WebP mountain
 *   photo cutouts arranged in two staggered elliptical rings around the 5.0 km stage:
 *     1) Outer Hero Massifs (22 massive peaks: spire / glaciated massif / twin horns)
 *     2) Mid-Range Foothills & Ridges (20 lower craggy tree-lined ridges for real parallax)
 * - Every mountain rotates smoothly around its vertical Y axis inside the vertex shader to face
 *   the camera as the car drives (zero CPU matrix updates, 4 draw calls total).
 * - Preserves the unlit `#2f435e` horizon collar safety floor underneath.
 */
export function buildSkylineImpostors(
  populatedGroup: THREE.Group | null,
  sunDirection?: THREE.Vector3,
): SkylineImpostorReport {
  const disposables: Array<{ dispose(): void }> = [];
  const uCamPos = { value: new THREE.Vector3(0, 0, 0) };
  const sunDirXZ = new THREE.Vector3(sunDirection?.x ?? 0.58, 0, sunDirection?.z ?? -0.78).normalize();
  const horizonColor = new THREE.Color(0x2f435e);
  const alpenglowColor = new THREE.Color().setRGB(0.86, 0.54, 0.42);

  let disposed = false;

  const report: SkylineImpostorReport = {
    originalSkirtTris: 0,
    impostorTris: 0,
    trisSaved: 0,
    billboardCards: 0,
    update: (cameraPos: THREE.Vector3) => {
      uCamPos.value.copy(cameraPos);
    },
    dispose: () => {
      disposed = true;
      for (const d of disposables) d.dispose();
    },
  };

  if (!populatedGroup) return report;

  const oldSkirt = populatedGroup.getObjectByName('OuterMountainSkirt');
  if (oldSkirt instanceof THREE.Mesh) {
    const idx = oldSkirt.geometry.index;
    report.originalSkirtTris = idx
      ? idx.count / 3
      : (oldSkirt.geometry.attributes.position?.count ?? 0) / 3;
    oldSkirt.removeFromParent();
  }

  // 1. Minimal unlit horizon safety floor collar (96 tris, matches EveningHDRI #2f435e)
  const collarSegs = 48;
  const collarVerts: number[] = [];
  const collarIdx: number[] = [];
  for (let ir = 0; ir <= 1; ir++) {
    const rt = ir;
    const rxScale = THREE.MathUtils.lerp(2400, 31000, rt);
    const rzScale = THREE.MathUtils.lerp(2050, 28000, rt);
    for (let ia = 0; ia <= collarSegs; ia++) {
      const a = ia === collarSegs ? 0 : (ia / collarSegs) * Math.PI * 2;
      const rx = Math.cos(a) * rxScale;
      const rz = Math.sin(a) * rzScale;
      const baseMacro = -40 - (1 - rt) * 60;
      collarVerts.push(rx, baseMacro, rz);
    }
  }
  const stride = collarSegs + 1;
  for (let ia = 0; ia < collarSegs; ia++) {
    const a = ia;
    const b = a + 1;
    const c = a + stride;
    const d = c + 1;
    collarIdx.push(a, b, c, b, d, c);
  }
  const collarGeo = new THREE.BufferGeometry();
  collarGeo.setAttribute('position', new THREE.Float32BufferAttribute(collarVerts, 3));
  collarGeo.setIndex(collarIdx);
  collarGeo.computeBoundingBox();
  collarGeo.computeBoundingSphere();
  disposables.push(collarGeo);

  const collarMat = new THREE.MeshBasicMaterial({
    color: 0x2f435e,
    side: THREE.DoubleSide,
    fog: true,
  });
  disposables.push(collarMat);

  const collarMesh = new THREE.Mesh(collarGeo, collarMat);
  collarMesh.name = 'OuterMountainSkirt'; // Preserves always-visible PVS rule in SectorOcclusion
  collarMesh.frustumCulled = false;
  populatedGroup.add(collarMesh);

  // 2. Partition 42 staggered Y-rotating photorealistic mountain billboard cards around (0, 0)
  const rand = seededRand(20261228);
  const buckets: Record<string, MountainCardSpec[]> = {
    spire: [],
    massif: [],
    horns: [],
    foothill: [],
  };

  const centerX = -40;
  const centerZ = 0;

  // Ring A: 22 towering outer hero alpine peaks wrapping evenly around the circuit valley
  const outerCount = 22;
  const outerPool = ['spire', 'massif', 'horns'] as const;
  for (let i = 0; i < outerCount; i++) {
    const baseAngle = (i / outerCount) * Math.PI * 2;
    const angle = baseAngle + (rand() - 0.5) * 0.11;
    const rx = 2550 + rand() * 680;
    const rz = 2150 + rand() * 620;
    const height = 1120 + rand() * 540;
    const width = height * ASPECT_16_9 * (0.98 + rand() * 0.24);
    const kind = outerPool[(i + Math.floor(rand() * 2)) % outerPool.length];
    buckets[kind].push({
      x: centerX + Math.cos(angle) * rx,
      y: -115 - rand() * 45,
      z: centerZ + Math.sin(angle) * rz,
      width,
      height,
      flipX: rand() > 0.5 ? 1 : 0,
      layerDepth: 1.0,
      exposure: 0.78 + rand() * 0.18,
      hazeBias: 0.20 + rand() * 0.18,
    });
  }

  // Ring B: 20 closer mid-range foothills & secondary ridges (real parallax around the loop!)
  const midCount = 20;
  for (let i = 0; i < midCount; i++) {
    const baseAngle = ((i + 0.5) / midCount) * Math.PI * 2;
    const angle = baseAngle + (rand() - 0.5) * 0.14;
    const rx = 1750 + rand() * 460;
    const rz = 1480 + rand() * 380;
    const height = 620 + rand() * 300;
    const width = height * ASPECT_16_9 * (1.02 + rand() * 0.26);
    const kind = i % 4 === 2 ? 'massif' : 'foothill';
    buckets[kind].push({
      x: centerX + Math.cos(angle) * rx,
      y: -75 - rand() * 35,
      z: centerZ + Math.sin(angle) * rz,
      width,
      height,
      flipX: rand() > 0.5 ? 1 : 0,
      layerDepth: 0.0,
      exposure: 0.68 + rand() * 0.14,
      hazeBias: 0.10 + rand() * 0.14,
    });
  }

  // Group container preserving SectorOcclusion always-visible naming rule
  const impostorGroup = new THREE.Group();
  impostorGroup.name = 'OuterMountainSkirt_Impostors';
  populatedGroup.add(impostorGroup);

  const loader = new THREE.TextureLoader();
  let totalCards = 0;

  for (const asset of MOUNTAIN_ASSETS) {
    const specs = buckets[asset.key];
    if (!specs || specs.length === 0) continue;
    totalCards += specs.length;

    const geo = createCardGeometry(specs);
    disposables.push(geo);

    // 1x1 twilight placeholder until async WebP finishes decoding
    const placeholder = new THREE.DataTexture(new Uint8Array([47, 67, 94, 0]), 1, 1, THREE.RGBAFormat);
    placeholder.needsUpdate = true;
    disposables.push(placeholder);

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: placeholder },
        uCamPos,
        uHorizonColor: { value: horizonColor },
        uSunDirXZ: { value: sunDirXZ },
        uAlpenglowColor: { value: alpenglowColor },
      },
      vertexShader: MOUNTAIN_BILLBOARD_VERT,
      fragmentShader: MOUNTAIN_BILLBOARD_FRAG,
      side: THREE.DoubleSide,
      depthWrite: true,
      depthTest: true,
      transparent: false,
    });
    disposables.push(mat);

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = `OuterMountainSkirt_Impostor_${asset.key}`;
    mesh.frustumCulled = false;
    mesh.renderOrder = -10;
    impostorGroup.add(mesh);

    loader.load(
      asset.url,
      (tex) => {
        if (disposed) {
          tex.dispose();
          return;
        }
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.magFilter = THREE.LinearFilter;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.generateMipmaps = true;
        tex.anisotropy = 16;
        tex.needsUpdate = true;
        mat.uniforms.uMap.value = tex;
        disposables.push(tex);
        placeholder.dispose();
      },
      undefined,
      (err) => {
        console.warn(`[SkylineImpostors] Failed to load ${asset.url}:`, err);
      },
    );
  }

  const collarTris = collarIdx.length / 3;
  const cardTris = totalCards * 2;
  report.billboardCards = totalCards;
  report.impostorTris = collarTris + cardTris;
  report.trisSaved = Math.max(0, report.originalSkirtTris - report.impostorTris);

  console.log('[SkylineImpostors] Photorealistic Y-rotating mountain billboards:', {
    originalSkirtTris: report.originalSkirtTris,
    impostorTris: report.impostorTris,
    billboardCards: report.billboardCards,
    drawCalls: MOUNTAIN_ASSETS.length + 1,
  });

  return report;
}
