import * as THREE from 'three';
import type { StageSplines } from './StageSplines';
import type { TerrainSample } from './TerrainGenerator';
import { SectorId, SURFACE_IDS } from './SectorTypes';
import type { LayeredSurfaceSet } from '@rendering/LayeredSurfaceTextures';
import { ShaderUniformBus } from '@rendering/ShaderUniformBus';
import type { TireTrackSystem } from '@rendering/TireTrackSystem';

export interface RoadRibbonResult {
  group: THREE.Group;
  dispose(): void;
}

function hash2(x: number, y: number, seed = 1): number {
  let n = Math.imul(Math.floor(x), 374761393) + Math.imul(Math.floor(y), 668265263) + Math.imul(seed, 1442695041);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function smoothNoise(x: number, y: number, seed = 1): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy, seed);
  const b = hash2(ix + 1, iy, seed);
  const c = hash2(ix, iy + 1, seed);
  const d = hash2(ix + 1, iy + 1, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function tileableFbm(u: number, v: number, baseFreq: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let f = baseFreq;
  for (let i = 0; i < octaves; i++) {
    // Periodic wrap in both u and v
    const x = u * f;
    const y = v * f;
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const p = f;
    const w = (k: number) => ((k % p) + p) % p;
    const a = hash2(w(ix), w(iy), seed + i * 31);
    const b = hash2(w(ix + 1), w(iy), seed + i * 31);
    const c = hash2(w(ix), w(iy + 1), seed + i * 31);
    const d = hash2(w(ix + 1), w(iy + 1), seed + i * 31);
    sum += amp * (a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy);
    norm += amp;
    amp *= 0.5;
    f *= 2;
  }
  return sum / norm;
}

function makeNormalTex(heights: Float32Array, w: number, h: number, strength: number): THREE.DataTexture {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const ym = (y - 1 + h) % h;
    const yp = (y + 1) % h;
    for (let x = 0; x < w; x++) {
      const xm = (x - 1 + w) % w;
      const xp = (x + 1) % w;
      const dx = (heights[y * w + xp] - heights[y * w + xm]) * strength;
      const dy = (heights[yp * w + x] - heights[ym * w + x]) * strength;
      const len = Math.hypot(dx, dy, 1);
      const idx = (y * w + x) * 4;
      data[idx] = Math.round(((-dx / len) * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round(((-dy / len) * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round(((1 / len) * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

interface RoadTextureSet {
  albedo: THREE.DataTexture;
  normal: THREE.DataTexture;
  roughness: THREE.DataTexture;
}

/**
 * Generates crisp 512x512 procedural rally road PBR texture maps:
 * - Twin dark compacted tire-track wheel ruts showing dark wet gravel/slush beneath snow
 * - Plowed snow/gravel dirty shoulders & crisp outer snowbank transition
 * - Raised snowy center crown
 */
function createSnowRallyRoadTextures(anisotropy: number): RoadTextureSet {
  const W = 1024;
  const H = 1024;
  const albedoData = new Uint8Array(W * H * 4);
  const roughData = new Uint8Array(W * H * 4);
  const heights = new Float32Array(W * H);

  for (let y = 0; y < H; y++) {
    const v = y / H;
    for (let x = 0; x < W; x++) {
      const u = x / W; // 0 = left snowbank edge, 0.5 = road center, 1 = right snowbank edge
      const distCenter = Math.abs(u - 0.5) * 2.0; // 0 center .. 1 edge

      // Noise layers for organic plowing, slush, gravel grit, and longitudinal tire drag
      const coarse = tileableFbm(u, v, 4, 4, 11);
      const med = tileableFbm(u, v, 16, 3, 29);
      const grit = hash2(x, y, 71);
      const rutStreak = tileableFbm(u * 3.0, v * 0.5, 8, 3, 47);

      // Twin prominent wheel ruts around u=0.31 and u=0.69 (each ~0.13 wide)
      const rutL = Math.exp(-Math.pow((u - 0.30 + (coarse - 0.5) * 0.03) / 0.085, 2));
      const rutR = Math.exp(-Math.pow((u - 0.70 + (coarse - 0.5) * 0.03) / 0.085, 2));
      const rut = Math.min(1.0, (rutL + rutR) * (0.85 + rutStreak * 0.3));

      // Subtle inner/outer secondary track marks
      const rutL2 = Math.exp(-Math.pow((u - 0.41) / 0.06, 2)) * 0.45;
      const rutR2 = Math.exp(-Math.pow((u - 0.59) / 0.06, 2)) * 0.45;
      const trackWear = Math.min(1.0, rut + rutL2 + rutR2);

      // Edge plowed slush & gravel lip near distCenter = 0.76..0.90
      const shoulderGrit = Math.exp(-Math.pow((distCenter - 0.80) / 0.11, 2)) * (0.55 + coarse * 0.55);
      // Crisp bright plowed snow edge on the very outside (0.88..1.0)
      const snowLip = Math.max(0, Math.min(1, (distCenter - 0.82) / 0.15));

      // Base surface color: dark damp packed gravel/slush in ruts, crisp cold white snow on crown/edges
      // Dark asphalt/gravel core: (0.14, 0.16, 0.19)
      // Dirty brown-slate gravel: (0.28, 0.27, 0.27)
      // Packed dirty snow: (0.56, 0.63, 0.71)
      // Fresh plowed snow shoulder: (0.86, 0.91, 0.96)
      let r = 0.64 + (med - 0.5) * 0.14 + (grit - 0.5) * 0.05;
      let g = 0.70 + (med - 0.5) * 0.14 + (grit - 0.5) * 0.05;
      let b = 0.78 + (med - 0.5) * 0.12 + (grit - 0.5) * 0.04;

      // Dark compacted icy/gravel wheel ruts (high contrast!)
      const rutDark = Math.min(1.0, trackWear * (0.78 + med * 0.25));
      r = r * (1 - rutDark) + (0.17 + med * 0.09 + (grit - 0.5) * 0.04) * rutDark;
      g = g * (1 - rutDark) + (0.19 + med * 0.09 + (grit - 0.5) * 0.04) * rutDark;
      b = b * (1 - rutDark) + (0.23 + med * 0.08 + (grit - 0.5) * 0.04) * rutDark;

      // Subtle dashed amber-orange center rally-track wear indicator / gravel strip? No — keep realistic earthy gravel!
      const gMix = Math.min(0.85, shoulderGrit * 0.72);
      r = r * (1 - gMix) + (0.31 + (grit - 0.5) * 0.08) * gMix;
      g = g * (1 - gMix) + (0.29 + (grit - 0.5) * 0.07) * gMix;
      b = b * (1 - gMix) + (0.28 + (grit - 0.5) * 0.06) * gMix;

      // Clean white snow bank edge fade
      r = r * (1 - snowLip) + (0.86 + (med - 0.5) * 0.08) * snowLip;
      g = g * (1 - snowLip) + (0.91 + (med - 0.5) * 0.06) * snowLip;
      b = b * (1 - snowLip) + (0.96 + (med - 0.5) * 0.04) * snowLip;

      // High-contrast crisp height field for carved ruts + aggregate pebbles
      const height =
        -rut * 0.85 +
        (1 - distCenter) * 0.12 +
        snowLip * 0.55 +
        (med - 0.5) * 0.28 +
        (grit - 0.5) * 0.14;
      heights[y * W + x] = height;

      // Glossy polished ice/wet-gravel in ruts (0.22..0.38) vs matte snow (0.78..0.88)
      const rough = Math.max(
        0.16,
        Math.min(0.92, 0.78 - rutDark * 0.50 + snowLip * 0.10 + (grit - 0.5) * 0.08),
      );

      const idx = (y * W + x) * 4;
      albedoData[idx] = Math.max(0, Math.min(255, Math.round(r * 255)));
      albedoData[idx + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
      albedoData[idx + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
      albedoData[idx + 3] = 255;

      const rv = Math.round(rough * 255);
      roughData[idx] = rv;
      roughData[idx + 1] = rv;
      roughData[idx + 2] = rv;
      roughData[idx + 3] = 255;
    }
  }

  const albedo = new THREE.DataTexture(albedoData, W, H, THREE.RGBAFormat);
  albedo.colorSpace = THREE.SRGBColorSpace;
  albedo.wrapS = THREE.ClampToEdgeWrapping;
  albedo.wrapT = THREE.RepeatWrapping;
  albedo.magFilter = THREE.LinearFilter;
  albedo.minFilter = THREE.LinearMipmapLinearFilter;
  albedo.generateMipmaps = true;
  albedo.anisotropy = anisotropy;
  albedo.needsUpdate = true;

  const roughness = new THREE.DataTexture(roughData, W, H, THREE.RGBAFormat);
  roughness.wrapS = THREE.ClampToEdgeWrapping;
  roughness.wrapT = THREE.RepeatWrapping;
  roughness.magFilter = THREE.LinearFilter;
  roughness.minFilter = THREE.LinearMipmapLinearFilter;
  roughness.generateMipmaps = true;
  roughness.anisotropy = anisotropy;
  roughness.needsUpdate = true;

  const normal = makeNormalTex(heights, W, H, 5.2);
  normal.anisotropy = anisotropy;

  return { albedo, normal, roughness };
}

/** Wet dark asphalt road texture with faded white edge lines & dashed centerline (S3 tunnels, S5 town). */
function createWetTarmacRoadTextures(anisotropy: number): RoadTextureSet {
  const W = 1024;
  const H = 1024;
  const albedoData = new Uint8Array(W * H * 4);
  const roughData = new Uint8Array(W * H * 4);
  const heights = new Float32Array(W * H);

  for (let y = 0; y < H; y++) {
    const v = y / H;
    const isDash = v < 0.48;
    for (let x = 0; x < W; x++) {
      const u = x / W;
      const distCenter = Math.abs(u - 0.5) * 2.0;
      const agg = hash2(x, y, 103);
      const puddle = tileableFbm(u, v, 4, 4, 131);
      const wear = Math.exp(-Math.pow((u - 0.30) / 0.10, 2)) + Math.exp(-Math.pow((u - 0.70) / 0.10, 2));

      // Dark wet asphalt base
      let r = 0.13 + (agg - 0.5) * 0.05 + puddle * 0.04;
      let g = 0.14 + (agg - 0.5) * 0.05 + puddle * 0.04;
      let b = 0.17 + (agg - 0.5) * 0.05 + puddle * 0.05;

      // Painted solid edge lines (worn by snowplows)
      const edgeLine = Math.exp(-Math.pow((distCenter - 0.80) / 0.018, 2));
      const centerLine = isDash ? Math.exp(-Math.pow((u - 0.5) / 0.014, 2)) : 0;
      const lineFade = 0.65 + smoothNoise(u * 24, v * 24, 19) * 0.35;
      const whiteMask = Math.min(1, (edgeLine * 0.88 + centerLine * 0.92) * lineFade);

      r = r * (1 - whiteMask) + 0.86 * whiteMask;
      g = g * (1 - whiteMask) + (centerLine > edgeLine ? 0.74 : 0.87) * whiteMask;
      b = b * (1 - whiteMask) + (centerLine > edgeLine ? 0.32 : 0.89) * whiteMask;

      // Snow crust encroaching on the very outer 10%
      const snowEdge = Math.max(0, Math.min(1, (distCenter - 0.86) / 0.13));
      r = r * (1 - snowEdge) + 0.84 * snowEdge;
      g = g * (1 - snowEdge) + 0.89 * snowEdge;
      b = b * (1 - snowEdge) + 0.95 * snowEdge;

      heights[y * W + x] = (agg - 0.5) * 0.28 + puddle * 0.14 + snowEdge * 0.45 - wear * 0.15;
      const wetSpot = puddle > 0.54 ? 0.14 : 0.32 - Math.min(0.12, wear * 0.08);
      const rough = Math.max(0.12, Math.min(0.9, wetSpot + snowEdge * 0.52 + (agg - 0.5) * 0.06));

      const idx = (y * W + x) * 4;
      albedoData[idx] = Math.max(0, Math.min(255, Math.round(r * 255)));
      albedoData[idx + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
      albedoData[idx + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
      albedoData[idx + 3] = 255;

      const rv = Math.round(rough * 255);
      roughData[idx] = rv;
      roughData[idx + 1] = rv;
      roughData[idx + 2] = rv;
      roughData[idx + 3] = 255;
    }
  }

  const albedo = new THREE.DataTexture(albedoData, W, H, THREE.RGBAFormat);
  albedo.colorSpace = THREE.SRGBColorSpace;
  albedo.wrapS = THREE.ClampToEdgeWrapping;
  albedo.wrapT = THREE.RepeatWrapping;
  albedo.magFilter = THREE.LinearFilter;
  albedo.minFilter = THREE.LinearMipmapLinearFilter;
  albedo.generateMipmaps = true;
  albedo.anisotropy = anisotropy;
  albedo.needsUpdate = true;

  const roughness = new THREE.DataTexture(roughData, W, H, THREE.RGBAFormat);
  roughness.wrapS = THREE.ClampToEdgeWrapping;
  roughness.wrapT = THREE.RepeatWrapping;
  roughness.magFilter = THREE.LinearFilter;
  roughness.minFilter = THREE.LinearMipmapLinearFilter;
  roughness.generateMipmaps = true;
  roughness.anisotropy = anisotropy;
  roughness.needsUpdate = true;

  const normal = makeNormalTex(heights, W, H, 3.8);
  normal.anisotropy = anisotropy;

  return { albedo, normal, roughness };
}

/**
 * 1024x1024 linear RGBA mask for Snow/Gravel Rally Roads:
 *   R = twin wheel ruts + secondary drift grooves (reveals gravel & glazed ice)
 *   G = dirty slush / crushed-gravel shoulder grit
 *   B = outer plowed snowbank lip (blends cleanly into terrain snow)
 *   A = crisp chevron winter-tire tread scars carved into ruts
 */
function createSnowRoadMaskTexture(anisotropy: number): THREE.DataTexture {
  const W = 1024;
  const H = 1024;
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const v = y / H;
    for (let x = 0; x < W; x++) {
      const u = x / W;
      const distCenter = Math.abs(u - 0.5) * 2.0;

      const coarse = tileableFbm(u, v, 4, 4, 11);
      const streak = tileableFbm(u * 3.0, v * 0.5, 8, 3, 47);

      const uL = u - 0.30 + (coarse - 0.5) * 0.032;
      const uR = u - 0.70 + (coarse - 0.5) * 0.032;
      const rutL = Math.exp(-Math.pow(uL / 0.088, 2));
      const rutR = Math.exp(-Math.pow(uR / 0.088, 2));
      const rutL2 = Math.exp(-Math.pow((u - 0.415) / 0.062, 2)) * 0.42;
      const rutR2 = Math.exp(-Math.pow((u - 0.585) / 0.062, 2)) * 0.42;
      const rut = Math.min(1.0, (rutL + rutR) * (0.86 + streak * 0.28) + rutL2 + rutR2);

      const shoulderGrit = Math.min(
        1.0,
        Math.exp(-Math.pow((distCenter - 0.80) / 0.12, 2)) * (0.60 + coarse * 0.52),
      );
      const snowLip = Math.max(0, Math.min(1, (distCenter - 0.82) / 0.16));

      // Directional chevron rally-stud tread marks inside the primary twin wheel ruts
      const chevL = Math.sin((v * 52.0 - Math.abs(uL) * 18.0) * Math.PI * 2.0) * 0.5 + 0.5;
      const chevR = Math.sin((v * 52.0 - Math.abs(uR) * 18.0) * Math.PI * 2.0) * 0.5 + 0.5;
      const ribL = Math.cos(uL * 240.0) * 0.5 + 0.5;
      const ribR = Math.cos(uR * 240.0) * 0.5 + 0.5;
      const treadMask = Math.min(1.0, rutL * (chevL * 0.7 + ribL * 0.3) + rutR * (chevR * 0.7 + ribR * 0.3));

      const idx = (y * W + x) * 4;
      data[idx] = Math.round(rut * 255);
      data[idx + 1] = Math.round(shoulderGrit * 255);
      data[idx + 2] = Math.round(snowLip * 255);
      data[idx + 3] = Math.round(treadMask * 255);
    }
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = anisotropy;
  tex.needsUpdate = true;
  return tex;
}

/**
 * 1024x1024 linear RGBA mask for Wet Tarmac Roads:
 *   R = worn white solid edge lines
 *   G = worn amber/yellow dashed centerline
 *   B = outer plowed snow encroachment
 *   A = damp tire-lane polish / puddle reflection mask
 */
function createTarmacRoadMaskTexture(anisotropy: number): THREE.DataTexture {
  const W = 1024;
  const H = 1024;
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const v = y / H;
    const isDash = v < 0.48;
    for (let x = 0; x < W; x++) {
      const u = x / W;
      const distCenter = Math.abs(u - 0.5) * 2.0;
      const lineWear = 0.62 + smoothNoise(u * 26, v * 26, 19) * 0.38;
      const edgeLine = Math.min(1.0, Math.exp(-Math.pow((distCenter - 0.80) / 0.017, 2)) * lineWear);
      const centerLine = isDash ? Math.min(1.0, Math.exp(-Math.pow((u - 0.5) / 0.013, 2)) * lineWear) : 0;
      const snowEdge = Math.max(0, Math.min(1, (distCenter - 0.85) / 0.14));
      const wear = Math.exp(-Math.pow((u - 0.30) / 0.11, 2)) + Math.exp(-Math.pow((u - 0.70) / 0.11, 2));
      const puddle = tileableFbm(u, v, 4, 4, 131);
      const wetPolish = Math.min(1.0, wear * 0.58 + Math.max(0, puddle - 0.50) * 1.45);

      const idx = (y * W + x) * 4;
      data[idx] = Math.round(edgeLine * 255);
      data[idx + 1] = Math.round(centerLine * 255);
      data[idx + 2] = Math.round(snowEdge * 255);
      data[idx + 3] = Math.round(wetPolish * 255);
    }
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = anisotropy;
  tex.needsUpdate = true;
  return tex;
}

const SHARED_ROAD_GLSL_HELPERS = /* glsl */ `
  const mat2 RD_ROT37 = mat2(0.7986, -0.6018, 0.6018, 0.7986);
  const mat2 RD_ROT_M23 = mat2(0.9205, 0.3907, -0.3907, 0.9205);

  float rdHeightBlend(float hA, float hB, float mask, float sharpness) {
    float a = hA + (1.0 - mask);
    float b = hB + mask;
    float ma = max(a, b) - sharpness;
    float wA = max(a - ma, 0.0);
    float wB = max(b - ma, 0.0);
    return wB / max(wA + wB, 0.0001);
  }

  float rdHash(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }
`;

function patchSnowRoadMaterial(
  mat: THREE.MeshStandardMaterial,
  maskTex: THREE.DataTexture,
  layered: LayeredSurfaceSet,
  tireTracks?: TireTrackSystem,
): void {
  mat.customProgramCacheKey = () => (tireTracks ? 'road_snow_layered_v4_pom' : 'road_snow_layered_v3');
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uRoadMaskTex = { value: maskTex };
    shader.uniforms.uRoughnessEnabled = ShaderUniformBus.uRoughnessEnabled;
    shader.uniforms.uLyrSnowMacroAlb = { value: layered.snowMacroAlbedo };
    shader.uniforms.uLyrSnowMacroNRH = { value: layered.snowMacroNRH };
    shader.uniforms.uLyrSnowMicroNRH = { value: layered.snowMicroNRH };
    shader.uniforms.uLyrRockAlb = { value: layered.rockAlbedo };
    shader.uniforms.uLyrRockNRH = { value: layered.rockNRH };
    shader.uniforms.uLyrIceAlb = { value: layered.iceAlbedo };
    shader.uniforms.uLyrIceNRH = { value: layered.iceNRH };
    if (tireTracks) {
      shader.uniforms.uTireTracksEnabled = tireTracks.uniforms.uTireTracksEnabled;
      shader.uniforms.uTrackTex = tireTracks.uniforms.uTrackTex;
      shader.uniforms.uTrackOrigin = tireTracks.uniforms.uTrackOrigin;
      shader.uniforms.uTrackWorldSpan = tireTracks.uniforms.uTrackWorldSpan;
      shader.uniforms.uTrackTexel = tireTracks.uniforms.uTrackTexel;
      shader.uniforms.uSunDir = tireTracks.uniforms.uSunDir;
    }

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
         varying vec3 vRdWorldPos;
         varying vec2 vRdTrackUv;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
         vRdWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
         vRdTrackUv = uv;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
         uniform sampler2D uRoadMaskTex;
         uniform float uRoughnessEnabled;
         uniform sampler2D uLyrSnowMacroAlb;
         uniform sampler2D uLyrSnowMacroNRH;
         uniform sampler2D uLyrSnowMicroNRH;
         uniform sampler2D uLyrRockAlb;
         uniform sampler2D uLyrRockNRH;
         uniform sampler2D uLyrIceAlb;
         uniform sampler2D uLyrIceNRH;
         ${
           tireTracks
             ? `uniform float uTireTracksEnabled;
                uniform sampler2D uTrackTex;
                uniform vec2 uTrackOrigin;
                uniform float uTrackWorldSpan;
                uniform float uTrackTexel;
                uniform vec3 uSunDir;

                vec2 rdPomUv(vec2 baseUv, vec3 worldPos) {
                  vec3 vDir = normalize(cameraPosition - worldPos);
                  vec2 stepUv = -vDir.xz * (0.0040 / max(0.28, vDir.y + 0.18));
                  float layerDepth = 1.0 / 6.0;
                  float curDepth = 0.0;
                  vec2 curUv = baseUv;
                  for (int i = 0; i < 6; i++) {
                    float rutDepth = texture2D(uTrackTex, clamp(curUv, 0.002, 0.998)).r;
                    if (curDepth >= rutDepth) break;
                    curUv += stepUv;
                    curDepth += layerDepth;
                  }
                  return clamp(curUv, 0.002, 0.998);
                }

                float rdSunShadow(vec2 uv, float centerRut) {
                  vec2 lStep = normalize(uSunDir.xz + vec2(0.0001)) * (uTrackTexel * 2.2);
                  float occ = 0.0;
                  for (int i = 1; i <= 4; i++) {
                    vec2 s = texture2D(uTrackTex, clamp(uv + lStep * float(i), 0.002, 0.998)).rg;
                    float ridge = s.g * 0.72 - s.r;
                    float curH = -centerRut + float(i) * 0.09;
                    occ = max(occ, ridge - curH);
                  }
                  return clamp(1.0 - occ * 0.78, 0.36, 1.0);
                }

                float rdTrackHeight(vec2 uv) {
                  vec2 t = texture2D(uTrackTex, uv).rg;
                  return t.g * 0.65 - t.r;
                }`
             : ''
         }
         varying vec3 vRdWorldPos;
         varying vec2 vRdTrackUv;
         ${SHARED_ROAD_GLSL_HELPERS}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
         vec4 rdMask = texture2D(uRoadMaskTex, vRdTrackUv);
         float mRut = rdMask.r;
         float mShoulder = rdMask.g;
         float mLip = rdMask.b;
         float mTread = rdMask.a;

         vec2 xz = vRdWorldPos.xz;
         vec2 uvSnowMac = xz * 0.055;
         vec2 uvSnowMic = (RD_ROT37 * xz) * 0.28;
         vec2 uvGravel = (RD_ROT_M23 * xz) * 0.34;
         vec2 uvGravelFine = (RD_ROT37 * xz) * 0.85;
         vec2 uvIce = (RD_ROT37 * xz) * 0.14;

         vec3 snowAlb = texture2D(uLyrSnowMacroAlb, uvSnowMac).rgb;
         vec4 snowMacNRH = texture2D(uLyrSnowMacroNRH, uvSnowMac);
         vec4 snowMicNRH = texture2D(uLyrSnowMicroNRH, uvSnowMic);
         vec3 gravAlb = mix(
           texture2D(uLyrRockAlb, uvGravel).rgb,
           texture2D(uLyrRockAlb, uvGravelFine).rgb,
           0.40
         );
         vec4 gravNRH = mix(
           texture2D(uLyrRockNRH, uvGravel),
           texture2D(uLyrRockNRH, uvGravelFine),
           0.42
         );
         vec3 iceAlb = texture2D(uLyrIceAlb, uvIce).rgb;
         vec4 iceNRH = texture2D(uLyrIceNRH, uvIce);

         float snowH = snowMacNRH.a * 0.62 + snowMicNRH.a * 0.38;
         vec3 col = snowAlb * mix(vec3(0.76, 0.82, 0.90), vec3(0.95, 0.98, 1.01), mLip);
         col *= (0.90 + snowMicNRH.a * 0.14);
         float rdRough = mix(snowMacNRH.b, snowMicNRH.b, 0.5) * 0.92;
         vec2 rdNormXY = (snowMacNRH.xy * 2.0 - 1.0) * 0.55 + (snowMicNRH.xy * 2.0 - 1.0) * 0.45;

         float gravMask = clamp(mShoulder * 0.82 + mRut * 0.78, 0.0, 1.0) * (1.0 - mLip * 0.95);
         float gravW = gravMask > 0.01 ? rdHeightBlend(snowH, gravNRH.a, gravMask, 0.15) : 0.0;
         vec3 gravelCol = gravAlb * mix(0.88, 1.12, mShoulder * (1.0 - mRut));
         col = mix(col, gravelCol, gravW);
         rdRough = mix(rdRough, gravNRH.b, gravW);
         rdNormXY = mix(rdNormXY, (gravNRH.xy * 2.0 - 1.0) * 1.25, gravW);

         float iceMask = smoothstep(0.45, 0.95, mRut) * (1.0 - mLip);
         float iceW = iceMask > 0.01 ? rdHeightBlend(gravNRH.a * 0.9, iceNRH.a + 0.15, iceMask * 0.68, 0.18) : 0.0;
         col = mix(col, iceAlb * 0.72, iceW * 0.62);
         rdRough = mix(rdRough, iceNRH.b * 0.88, iceW * 0.78);
         rdNormXY = mix(rdNormXY, (iceNRH.xy * 2.0 - 1.0) * 0.65, iceW * 0.6);

         float treadAO = 1.0 - (mTread * 0.24 + mRut * 0.12);
         col *= mix(treadAO, 1.0, mLip);
         col = mix(col, snowAlb * vec3(0.92, 0.96, 1.00), smoothstep(0.45, 1.0, mLip) * 0.75);

         // Live RDR2 carved wheel ruts directly on the road surface (POM + sun self-shadow!)
         float rdTtRut = 0.0;
         float rdTtStrength = 0.0;
         vec2 rdTtUv = vec2(0.0);
         ${
           tireTracks
             ? `rdTtUv = (xz - uTrackOrigin) / uTrackWorldSpan + 0.5;
                if (uTireTracksEnabled > 0.5 && rdTtUv.x > 0.01 && rdTtUv.x < 0.99 && rdTtUv.y > 0.01 && rdTtUv.y < 0.99) {
                  float edge = max(abs(rdTtUv.x - 0.5), abs(rdTtUv.y - 0.5));
                  float fade = 1.0 - smoothstep(0.42, 0.50, edge);
                  vec2 tRaw = texture2D(uTrackTex, rdTtUv).rg;
                  if (max(tRaw.r, tRaw.g) > 0.01) {
                    vec2 pomUv = rdPomUv(rdTtUv, vRdWorldPos);
                    vec2 tS = texture2D(uTrackTex, pomUv).rg;
                    rdTtRut = tS.r * fade;
                    float rdTtBerm = tS.g * fade;
                    rdTtStrength = max(tS.r, tS.g) * fade;
                    float sh = rdSunShadow(pomUv, rdTtRut);
                    col *= mix(1.0, sh * (1.0 - rdTtRut * 0.44), fade);
                    col = mix(col, vec3(0.18, 0.30, 0.45), rdTtRut * 0.46);
                    col = mix(col, vec3(0.94, 0.97, 1.01), rdTtBerm * 0.25);
                    rdRough = clamp(rdRough - rdTtRut * 0.34, 0.07, 0.95);
                    rdTtUv = pomUv;
                  }
                }`
             : ''
         }

         float sp = step(0.992, rdHash(floor(xz * 12.5))) * (1.0 - gravW * 0.85);
         col += vec3(0.24, 0.30, 0.38) * sp * step(0.5, uRoughnessEnabled);

         diffuseColor.rgb = col;
         float rdFinalRough = clamp(rdRough - sp * 0.35 + mLip * 0.08, 0.07, 0.95);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
         roughnessFactor = mix(0.5, rdFinalRough, step(0.5, uRoughnessEnabled));`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
         float treadGrad = (mTread - 0.5) * 0.42;
         vec3 rdWorldPert = vec3(rdNormXY.x * 0.82 + treadGrad * 0.25, 0.0, rdNormXY.y * 0.82 + treadGrad);
         vec3 rdViewPert = (viewMatrix * vec4(rdWorldPert, 0.0)).xyz;
         normal = normalize(normal + rdViewPert * 0.65);
         ${
           tireTracks
             ? `if (uTireTracksEnabled > 0.5 && rdTtStrength > 0.004) {
                  float hL = rdTrackHeight(rdTtUv - vec2(uTrackTexel, 0.0));
                  float hR = rdTrackHeight(rdTtUv + vec2(uTrackTexel, 0.0));
                  float hD = rdTrackHeight(rdTtUv - vec2(0.0, uTrackTexel));
                  float hU = rdTrackHeight(rdTtUv + vec2(0.0, uTrackTexel));
                  vec3 pertW = normalize(vec3((hL - hR) * 11.0, 1.0, (hD - hU) * 11.0));
                  vec3 pertV = normalize((viewMatrix * vec4(pertW, 0.0)).xyz);
                  normal = normalize(mix(normal, pertV, clamp(rdTtStrength * 0.92, 0.0, 0.92)));
                }`
             : ''
         }`,
      );
  };
  mat.needsUpdate = true;
}

function patchTarmacRoadMaterial(
  mat: THREE.MeshStandardMaterial,
  maskTex: THREE.DataTexture,
  layered: LayeredSurfaceSet,
): void {
  mat.customProgramCacheKey = () => 'road_tarmac_layered_v3';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTarmacMaskTex = { value: maskTex };
    shader.uniforms.uRoughnessEnabled = ShaderUniformBus.uRoughnessEnabled;
    shader.uniforms.uLyrAsphaltAlb = { value: layered.asphaltAlbedo };
    shader.uniforms.uLyrAsphaltNRH = { value: layered.asphaltNRH };
    shader.uniforms.uLyrSnowMacroAlb = { value: layered.snowMacroAlbedo };
    shader.uniforms.uLyrSnowMacroNRH = { value: layered.snowMacroNRH };
    shader.uniforms.uLyrSnowMicroNRH = { value: layered.snowMicroNRH };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
         varying vec3 vRdWorldPos;
         varying vec2 vRdTrackUv;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
         vRdWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
         vRdTrackUv = uv;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
         uniform sampler2D uTarmacMaskTex;
         uniform float uRoughnessEnabled;
         uniform sampler2D uLyrAsphaltAlb;
         uniform sampler2D uLyrAsphaltNRH;
         uniform sampler2D uLyrSnowMacroAlb;
         uniform sampler2D uLyrSnowMacroNRH;
         uniform sampler2D uLyrSnowMicroNRH;
         varying vec3 vRdWorldPos;
         varying vec2 vRdTrackUv;
         ${SHARED_ROAD_GLSL_HELPERS}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
         vec4 tmMask = texture2D(uTarmacMaskTex, vRdTrackUv);
         float mEdgeLine = tmMask.r;
         float mCenterLine = tmMask.g;
         float mSnowEdge = tmMask.b;
         float mWet = tmMask.a;

         vec2 xz = vRdWorldPos.xz;
         vec2 uvAspA = xz * 0.24;
         vec2 uvAspB = (RD_ROT37 * xz) * 0.58;
         vec2 uvSnowMac = xz * 0.065;
         vec2 uvSnowMic = (RD_ROT_M23 * xz) * 0.28;

         // Dual-scale wet alpine asphalt aggregate
         vec3 aspAlb = mix(
           texture2D(uLyrAsphaltAlb, uvAspA).rgb,
           texture2D(uLyrAsphaltAlb, uvAspB).rgb,
           0.40
         );
         vec4 aspNRH = mix(
           texture2D(uLyrAsphaltNRH, uvAspA),
           texture2D(uLyrAsphaltNRH, uvAspB),
           0.42
         );
         vec3 snowAlb = texture2D(uLyrSnowMacroAlb, uvSnowMac).rgb;
         vec4 snowMacNRH = texture2D(uLyrSnowMacroNRH, uvSnowMac);
         vec4 snowMicNRH = texture2D(uLyrSnowMicroNRH, uvSnowMic);

         // Subtle darkening in wet tire-polished lanes & puddles
         vec3 col = aspAlb * (1.0 - mWet * 0.26);
         float rdRough = clamp(aspNRH.b - mWet * 0.28, 0.10, 0.72);
         vec2 rdNormXY = (aspNRH.xy * 2.0 - 1.0) * (1.0 - mWet * 0.35);

         // Worn painted edge & yellow dashed centerline (textured by underlying asphalt grit)
         float paintBreak = smoothstep(0.20, 0.85, aspNRH.a + 0.15);
         float whiteW = clamp(mEdgeLine * paintBreak, 0.0, 0.92);
         float yellowW = clamp(mCenterLine * paintBreak, 0.0, 0.94);
         col = mix(col, vec3(0.76, 0.79, 0.82), whiteW);
         col = mix(col, vec3(0.84, 0.62, 0.16), yellowW);
         rdRough = mix(rdRough, 0.42, max(whiteW, yellowW) * 0.7);

         // Height-blended plowed snow encroaching onto outer shoulders
         float snowH = snowMacNRH.a * 0.6 + snowMicNRH.a * 0.4;
         float sW = mSnowEdge > 0.01 ? rdHeightBlend(aspNRH.a * 0.75, snowH, mSnowEdge, 0.16) : 0.0;
         col = mix(col, snowAlb * vec3(0.90, 0.94, 0.99), sW);
         rdRough = mix(rdRough, mix(snowMacNRH.b, snowMicNRH.b, 0.5), sW);
         rdNormXY = mix(rdNormXY, (snowMacNRH.xy * 2.0 - 1.0) * 0.6 + (snowMicNRH.xy * 2.0 - 1.0) * 0.4, sW);

         diffuseColor.rgb = col;
         float rdFinalRough = clamp(rdRough, 0.08, 0.95);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
         roughnessFactor = mix(0.5, rdFinalRough, step(0.5, uRoughnessEnabled));`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
         vec3 rdWorldPert = vec3(rdNormXY.x * 0.72, 0.0, rdNormXY.y * 0.72);
         vec3 rdViewPert = (viewMatrix * vec4(rdWorldPert, 0.0)).xyz;
         normal = normalize(normal + rdViewPert * 0.58);`,
      );
  };
  mat.needsUpdate = true;
}

function patchIceRoadMaterial(
  mat: THREE.MeshStandardMaterial,
  layered: LayeredSurfaceSet,
): void {
  mat.customProgramCacheKey = () => 'road_ice_layered_v3';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uRoughnessEnabled = ShaderUniformBus.uRoughnessEnabled;
    shader.uniforms.uLyrIceAlb = { value: layered.iceAlbedo };
    shader.uniforms.uLyrIceNRH = { value: layered.iceNRH };
    shader.uniforms.uLyrSnowMacroAlb = { value: layered.snowMacroAlbedo };
    shader.uniforms.uLyrSnowMacroNRH = { value: layered.snowMacroNRH };
    shader.uniforms.uLyrSnowMicroNRH = { value: layered.snowMicroNRH };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
         varying vec3 vRdWorldPos;
         varying vec2 vRdTrackUv;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
         vRdWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
         vRdTrackUv = uv;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
         uniform float uRoughnessEnabled;
         uniform sampler2D uLyrIceAlb;
         uniform sampler2D uLyrIceNRH;
         uniform sampler2D uLyrSnowMacroAlb;
         uniform sampler2D uLyrSnowMacroNRH;
         uniform sampler2D uLyrSnowMicroNRH;
         varying vec3 vRdWorldPos;
         varying vec2 vRdTrackUv;
         ${SHARED_ROAD_GLSL_HELPERS}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
         vec2 xz = vRdWorldPos.xz;
         vec2 uvIceA = xz * 0.065;
         vec2 uvIceB = (RD_ROT37 * xz) * 0.16;
         vec2 uvSnowMac = (RD_ROT_M23 * xz) * 0.048;
         vec2 uvSnowMic = (RD_ROT37 * xz) * 0.25;

         vec3 iceAlb = mix(
           texture2D(uLyrIceAlb, uvIceA).rgb,
           texture2D(uLyrIceAlb, uvIceB).rgb,
           0.42
         );
         vec4 iceNRH = mix(
           texture2D(uLyrIceNRH, uvIceA),
           texture2D(uLyrIceNRH, uvIceB),
           0.45
         );
         vec3 snowAlb = texture2D(uLyrSnowMacroAlb, uvSnowMac).rgb;
         vec4 snowMacNRH = texture2D(uLyrSnowMacroNRH, uvSnowMac);
         vec4 snowMicNRH = texture2D(uLyrSnowMicroNRH, uvSnowMic);

         // Drifted wind-blown snow patches stronger along edges of the frozen lake track
         float edgeBias = smoothstep(0.55, 1.0, abs(vRdTrackUv.x - 0.5) * 2.0);
         float driftMask = clamp(smoothstep(0.54, 0.86, snowMacNRH.a) * 0.55 + edgeBias * 0.85, 0.0, 1.0);
         float sW = rdHeightBlend(iceNRH.a, snowMacNRH.a * 0.7 + snowMicNRH.a * 0.3, driftMask, 0.18);

         vec3 col = mix(iceAlb * 0.92, snowAlb * vec3(0.92, 0.96, 1.01), sW * 0.88);
         float rdFinalRough = mix(iceNRH.b, mix(snowMacNRH.b, snowMicNRH.b, 0.5), sW * 0.85);
         vec2 rdNormXY = mix((iceNRH.xy * 2.0 - 1.0) * 0.8, (snowMacNRH.xy * 2.0 - 1.0) * 0.55 + (snowMicNRH.xy * 2.0 - 1.0) * 0.45, sW);

         // Frost glints along fractures & snow patches
         float sp = step(0.993, rdHash(floor(xz * 14.0))) * (0.35 + sW * 0.65);
         col += vec3(0.28, 0.36, 0.46) * sp * step(0.5, uRoughnessEnabled);

         diffuseColor.rgb = col;
         rdFinalRough = clamp(rdFinalRough - sp * 0.32, 0.05, 0.94);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
         roughnessFactor = mix(0.5, rdFinalRough, step(0.5, uRoughnessEnabled));`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
         vec3 rdWorldPert = vec3(rdNormXY.x * 0.7, 0.0, rdNormXY.y * 0.7);
         vec3 rdViewPert = (viewMatrix * vec4(rdWorldPert, 0.0)).xyz;
         normal = normalize(normal + rdViewPert * 0.52);`,
      );
  };
  mat.needsUpdate = true;
}

/**
 * Builds crisp, continuous, shadow-receiving roadbed ribbons along the main 5 km spline
 * and all 5 multi-route branch splits, plus reflective arctic orange rally marker stakes
 * lining both shoulders so corners read clearly 150+ m ahead.
 */
export function buildRoadRibbon(
  splines: StageSplines,
  sampleTerrain: (x: number, z: number) => TerrainSample,
  maxAnisotropy = 8,
  layered?: LayeredSurfaceSet,
  tireTracks?: TireTrackSystem,
): RoadRibbonResult {
  const group = new THREE.Group();
  group.name = 'RallyRoadRibbon';
  const disposables: Array<{ dispose(): void }> = [];
  const track = <T extends { dispose(): void }>(d: T): T => {
    disposables.push(d);
    return d;
  };

  const anisotropy = Math.max(1, maxAnisotropy);

  let snowRoadMat: THREE.MeshStandardMaterial;
  let tarmacRoadMat: THREE.MeshStandardMaterial;
  let iceRoadMat: THREE.MeshStandardMaterial;

  if (layered) {
    const snowMask = track(createSnowRoadMaskTexture(anisotropy));
    const tarmacMask = track(createTarmacRoadMaskTexture(anisotropy));

    snowRoadMat = track(
      new THREE.MeshStandardMaterial({
        name: 'Road_SnowGravel',
        color: 0xffffff,
        roughness: 1.0,
        metalness: 0.05,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      }),
    );
    patchSnowRoadMaterial(snowRoadMat, snowMask, layered, tireTracks);

    tarmacRoadMat = track(
      new THREE.MeshStandardMaterial({
        name: 'Road_WetTarmac',
        color: 0xffffff,
        roughness: 1.0,
        metalness: 0.08,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      }),
    );
    patchTarmacRoadMaterial(tarmacRoadMat, tarmacMask, layered);

    iceRoadMat = track(
      new THREE.MeshStandardMaterial({
        name: 'Road_GlareIce',
        color: 0xffffff,
        roughness: 1.0,
        metalness: 0.16,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      }),
    );
    patchIceRoadMaterial(iceRoadMat, layered);
  } else {
    const snowTex = createSnowRallyRoadTextures(anisotropy);
    const tarmacTex = createWetTarmacRoadTextures(anisotropy);
    track(snowTex.albedo); track(snowTex.normal); track(snowTex.roughness);
    track(tarmacTex.albedo); track(tarmacTex.normal); track(tarmacTex.roughness);

    snowRoadMat = track(
      new THREE.MeshStandardMaterial({
        name: 'Road_SnowGravel',
        map: snowTex.albedo,
        normalMap: snowTex.normal,
        normalScale: new THREE.Vector2(1.85, 1.85),
        roughnessMap: snowTex.roughness,
        roughness: 1.0,
        metalness: 0.06,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      }),
    );

    tarmacRoadMat = track(
      new THREE.MeshStandardMaterial({
        name: 'Road_WetTarmac',
        map: tarmacTex.albedo,
        normalMap: tarmacTex.normal,
        normalScale: new THREE.Vector2(1.4, 1.4),
        roughnessMap: tarmacTex.roughness,
        roughness: 1.0,
        metalness: 0.1,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      }),
    );

    iceRoadMat = track(
      new THREE.MeshStandardMaterial({
        name: 'Road_GlareIce',
        color: 0x3b76a8,
        normalMap: snowTex.normal,
        normalScale: new THREE.Vector2(0.5, 0.5),
        roughness: 0.14,
        metalness: 0.18,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      }),
    );
  }

  const CROSS_SEGS = 8; // 9 verts across width (smooth feathered snow shoulders tucked cleanly outside flat roadbed)
  const CROSS_OFFSETS = [-1.14, -1.00, -0.84, -0.44, 0.0, 0.44, 0.84, 1.00, 1.14];
  const CROSS_Y_BIAS = [-0.06, 0.028, 0.032, 0.038, 0.052, 0.038, 0.032, 0.028, -0.06];
  const CROSS_UV_U = [0.0, 0.06, 0.14, 0.32, 0.5, 0.68, 0.86, 0.94, 1.0];
  const UV_TILE_M = 12.0; // 12 m per V tile repeat

  // Partition main curve segments by material so snow/tarmac/ice get dedicated PBR maps
  interface Station {
    x: number;
    z: number;
    nx: number;
    nz: number;
    halfW: number;
    distM: number;
    surfaceId: number;
  }

  const buildStrip = (stations: Station[], mat: THREE.Material, name: string): void => {
    if (stations.length < 2) return;
    const positions = new Float32Array(stations.length * (CROSS_SEGS + 1) * 3);
    const uvs = new Float32Array(stations.length * (CROSS_SEGS + 1) * 2);
    const indices: number[] = [];

    for (let i = 0; i < stations.length; i++) {
      const st = stations[i];
      const vCoord = st.distM / UV_TILE_M;
      for (let j = 0; j <= CROSS_SEGS; j++) {
        const vi = i * (CROSS_SEGS + 1) + j;
        const lat = CROSS_OFFSETS[j] * st.halfW;
        const wx = st.x + st.nx * lat;
        const wz = st.z + st.nz * lat;
        const wy = sampleTerrain(wx, wz).height + CROSS_Y_BIAS[j];
        positions[vi * 3] = wx;
        positions[vi * 3 + 1] = wy;
        positions[vi * 3 + 2] = wz;
        uvs[vi * 2] = CROSS_UV_U[j];
        uvs[vi * 2 + 1] = vCoord;
      }
      if (i < stations.length - 1) {
        const rowA = i * (CROSS_SEGS + 1);
        const rowB = (i + 1) * (CROSS_SEGS + 1);
        for (let j = 0; j < CROSS_SEGS; j++) {
          const a = rowA + j;
          const b = a + 1;
          const c = rowB + j;
          const d = c + 1;
          indices.push(a, b, c, b, d, c);
        }
      }
    }

    const geo = track(new THREE.BufferGeometry());
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    geo.computeBoundingBox();
    geo.computeBoundingSphere();

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = name;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    group.add(mesh);
  };

  const sampleCurveToStations = (
    curve: THREE.CatmullRomCurve3,
    stepM: number,
    widthFn: (u: number) => number,
    surfaceFn: (u: number) => number,
  ): Station[] => {
    const len = curve.getLength();
    const count = Math.max(8, Math.ceil(len / stepM));
    const list: Station[] = [];
    for (let i = 0; i <= count; i++) {
      const u = i / count;
      const p = curve.getPointAt(u);
      const t = curve.getTangentAt(u);
      const lxz = Math.max(0.001, Math.hypot(t.x, t.z));
      list.push({
        x: p.x,
        z: p.z,
        nx: -t.z / lxz,
        nz: t.x / lxz,
        halfW: widthFn(u),
        distM: u * len,
        surfaceId: surfaceFn(u),
      });
    }
    return list;
  };

  const matForSurface = (sid: number): { mat: THREE.Material; key: string } => {
    if (sid === SURFACE_IDS.WET_TARMAC) return { mat: tarmacRoadMat, key: 'tarmac' };
    if (sid === SURFACE_IDS.GLARE_ICE) return { mat: iceRoadMat, key: 'ice' };
    return { mat: snowRoadMat, key: 'snow' };
  };

  const emitPartitioned = (stations: Station[], prefix: string, yLift = 0): void => {
    let start = 0;
    let partIdx = 0;
    while (start < stations.length - 1) {
      const { mat, key } = matForSurface(stations[start].surfaceId);
      let end = start + 1;
      while (end < stations.length - 1 && matForSurface(stations[end].surfaceId).key === key) {
        end++;
      }
      // Overlap 1 station with next segment to prevent seam cracks; skip zero-length degenerate slices
      const slice = stations.slice(start, Math.min(stations.length, end + 1));
      if (slice.length > 2 || (slice.length === 2 && Math.hypot(slice[1].x - slice[0].x, slice[1].z - slice[0].z) > 0.25)) {
        buildStrip(slice, mat, `${prefix}_${key}_${partIdx++}`);
        if (yLift !== 0) {
          const added = group.children[group.children.length - 1];
          if (added) added.position.y += yLift;
        }
      }
      start = end;
    }
  };

  // Main closed-loop circuit ribbon (every 4.0 m), widths matching StageSplines identically
  const mainStations = sampleCurveToStations(
    splines.mainCurve,
    4.0,
    (u) => {
      const s = splines.getSectorAtS(u);
      return s.id === SectorId.FrozenLake
        ? 12.0
        : s.id === SectorId.RockTunnels
          ? 5.6
          : s.id === SectorId.AlpineTown
            ? 6.4
            : 7.0;
    },
    (u) => {
      const sid = splines.getSectorAtS(u).id;
      return sid === SectorId.RockTunnels || sid === SectorId.AlpineTown
        ? SURFACE_IDS.WET_TARMAC
        : sid === SectorId.FrozenLake
          ? SURFACE_IDS.GLARE_ICE
          : SURFACE_IDS.PACKED_SNOW;
    },
  );
  if (splines.isClosed && mainStations.length > 1) {
    const first = mainStations[0];
    const last = mainStations[mainStations.length - 1];
    if (Math.hypot(first.x - last.x, first.z - last.z) > 0.5) {
      mainStations.push({ ...first, distM: splines.totalLengthM });
    }
  }
  emitPartitioned(mainStations, 'RoadRibbon_Main');

  // All 5 branch splits (+0.015 m vertical bias prevents Z-fighting at all 10 junctions)
  for (const br of splines.branches) {
    const brStations = sampleCurveToStations(
      br.curve,
      5.0,
      () => br.halfWidth,
      () => br.surfaceId,
    );
    emitPartitioned(brStations, `RoadRibbon_Branch_${br.id}`, 0.015);
  }

  // Reflective Arctic Rally Marker Stakes lining BOTH edges of the road for crisp corner sightlines!
  const stakePositions: Array<{ x: number; y: number; z: number; nx: number; nz: number; side: number }> = [];
  let accumM = 0;
  for (let i = 1; i < mainStations.length; i++) {
    const prev = mainStations[i - 1];
    const curr = mainStations[i];
    const segLen = Math.hypot(curr.x - prev.x, curr.z - prev.z);
    accumM += segLen;
    // Detect curvature to place stakes tighter on corners
    const dot = prev.nx * curr.nx + prev.nz * curr.nz;
    const spacing = dot < 0.999 ? 14 : 24;
    if (accumM >= spacing) {
      accumM = 0;
      const offset = curr.halfW + 0.95;
      for (const side of [-1, 1]) {
        const wx = curr.x + curr.nx * side * offset;
        const wz = curr.z + curr.nz * side * offset;
        const ts = sampleTerrain(wx, wz);
        // Skip outdoor marker stakes inside the enclosed Sector 3 rock tunnel bore
        if (ts.progressS >= 0.44 && ts.progressS <= 0.525) continue;
        // Skip stakes sitting inside any overlapping branch road junction
        if (ts.roadDistance < curr.halfW + 0.45) continue;
        stakePositions.push({ x: wx, y: ts.height, z: wz, nx: curr.nx, nz: curr.nz, side });
      }
    }
  }

  if (stakePositions.length > 0) {
    const poleGeo = track(new THREE.CylinderGeometry(0.045, 0.055, 1.45, 6));
    const poleMat = track(
      new THREE.MeshStandardMaterial({
        name: 'RallyStake_Orange',
        color: 0xff5a1f,
        roughness: 0.45,
        metalness: 0.1,
      }),
    );
    const collarGeo = track(new THREE.CylinderGeometry(0.052, 0.052, 0.28, 6));
    const collarMat = track(
      new THREE.MeshStandardMaterial({
        name: 'RallyStake_Reflector',
        color: 0xffffff,
        emissive: 0xffd199,
        emissiveIntensity: 0.85,
        roughness: 0.2,
      }),
    );

    const poles = new THREE.InstancedMesh(poleGeo, poleMat, stakePositions.length);
    poles.name = 'RallyRoadStakes';
    poles.castShadow = true;
    poles.receiveShadow = false;

    const collars = new THREE.InstancedMesh(collarGeo, collarMat, stakePositions.length);
    collars.name = 'RallyRoadStakeReflectors';

    const dummy = new THREE.Object3D();
    for (let i = 0; i < stakePositions.length; i++) {
      const sp = stakePositions[i];
      dummy.position.set(sp.x, sp.y + 0.65, sp.z);
      dummy.rotation.set(0, Math.atan2(sp.nx, sp.nz), sp.side * 0.07);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      poles.setMatrixAt(i, dummy.matrix);

      dummy.position.set(sp.x, sp.y + 1.18, sp.z);
      dummy.updateMatrix();
      collars.setMatrixAt(i, dummy.matrix);
    }
    poles.instanceMatrix.needsUpdate = true;
    collars.instanceMatrix.needsUpdate = true;
    group.add(poles, collars);
  }

  return {
    group,
    dispose: () => {
      group.removeFromParent();
      for (const d of disposables) d.dispose();
    },
  };
}
