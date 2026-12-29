import * as THREE from 'three';

/**
 * Seamless tileable 512x512 multi-layer PBR texture library for snow terrain & rally track.
 *
 * Each layer packs NormalXY + Roughness + Height into a single linear RGBA DataTexture (`nrh`):
 *   R = tangent normal X (0..1 -> -1..1)
 *   G = tangent normal Y (0..1 -> -1..1)
 *   B = roughness (0..1)
 *   A = normalized surface height (0..1) — used for crisp height-based layer blending!
 *
 * Packing cuts VRAM and fragment sampler bindings in half (stays well under WebGL2's 16-unit cap).
 */
export interface LayeredSurfaceSet {
  /** Wind-sculpted sastrugi snow drifts (broad macro troughs & ridges). */
  snowMacroAlbedo: THREE.DataTexture;
  snowMacroNRH: THREE.DataTexture;
  /** Fine powdery granular snow & frost crystal facets. */
  snowMicroNRH: THREE.DataTexture;
  /** Crushed alpine slate/granite gravel & fractured cliff rock. */
  rockAlbedo: THREE.DataTexture;
  rockNRH: THREE.DataTexture;
  /** Fractured glacial ice with wind scratches & trapped frosty bubbles. */
  iceAlbedo: THREE.DataTexture;
  iceNRH: THREE.DataTexture;
  /** Wet cold-mix alpine asphalt aggregate with micro-pebbles & binder sheen. */
  asphaltAlbedo: THREE.DataTexture;
  asphaltNRH: THREE.DataTexture;
  dispose(): void;
}

const SIZE = 512;

function wrapIdx(k: number, period: number): number {
  const m = k % period;
  return m < 0 ? m + period : m;
}

function hash2P(x: number, y: number, period: number, seed: number): number {
  const xi = wrapIdx(x, period);
  const yi = wrapIdx(y, period);
  let n = Math.imul(xi, 374761393) + Math.imul(yi, 668265263) + Math.imul(seed, 1442695041);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function periodicValueNoise(u: number, v: number, freq: number, seed: number): number {
  const x = u * freq;
  const y = v * freq;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);

  const a = hash2P(ix, iy, freq, seed);
  const b = hash2P(ix + 1, iy, freq, seed);
  const c = hash2P(ix, iy + 1, freq, seed);
  const d = hash2P(ix + 1, iy + 1, freq, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function periodicFbm(u: number, v: number, baseFreq: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let f = baseFreq;
  for (let i = 0; i < octaves; i++) {
    sum += amp * periodicValueNoise(u, v, f, seed + i * 31);
    norm += amp;
    amp *= 0.5;
    f *= 2;
  }
  return sum / norm;
}

function periodicRidged(u: number, v: number, baseFreq: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.55;
  let norm = 0;
  let f = baseFreq;
  for (let i = 0; i < octaves; i++) {
    const n = periodicValueNoise(u, v, f, seed + i * 53) * 2 - 1;
    const r = 1 - Math.abs(n);
    sum += amp * r * r;
    norm += amp;
    amp *= 0.48;
    f *= 2;
  }
  return sum / norm;
}

interface VoronoiSample {
  f1: number;
  f2: number;
  edge: number;
  cellHash: number;
}

/** Fast tileable 3x3 Voronoi cell noise returning F1, F2, edge distance (F2-F1), and cell hash. */
function periodicVoronoi(u: number, v: number, freq: number, seed: number): VoronoiSample {
  const x = u * freq;
  const y = v * freq;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;

  let f1 = 10.0;
  let f2 = 10.0;
  let cellHash = 0.5;

  for (let oy = -1; oy <= 1; oy++) {
    const cy = iy + oy;
    for (let ox = -1; ox <= 1; ox++) {
      const cx = ix + ox;
      const px = ox + hash2P(cx, cy, freq, seed) * 0.88 + 0.06;
      const py = oy + hash2P(cx, cy, freq, seed + 101) * 0.88 + 0.06;
      const dx = px - fx;
      const dy = py - fy;
      const d = Math.hypot(dx, dy);
      if (d < f1) {
        f2 = f1;
        f1 = d;
        cellHash = hash2P(cx, cy, freq, seed + 211);
      } else if (d < f2) {
        f2 = d;
      }
    }
  }
  return { f1, f2, edge: f2 - f1, cellHash };
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

function finalizeTexture(data: Uint8Array, size: number, srgb: boolean, anisotropy: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = anisotropy;
  tex.needsUpdate = true;
  return tex;
}

function buildNRHTexture(
  heights: Float32Array,
  roughs: Float32Array,
  size: number,
  normalStrength: number,
  anisotropy: number,
): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (heights[y * size + xp] - heights[y * size + xm]) * normalStrength;
      const dy = (heights[yp * size + x] - heights[ym * size + x]) * normalStrength;
      const len = Math.hypot(dx, dy, 1.0);
      const nx = -dx / len;
      const ny = -dy / len;
      const idx = (y * size + x) * 4;
      data[idx] = Math.round(clamp01(nx * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round(clamp01(ny * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round(clamp01(roughs[y * size + x]) * 255);
      data[idx + 3] = Math.round(clamp01(heights[y * size + x]) * 255);
    }
  }
  return finalizeTexture(data, size, false, anisotropy);
}

/** 1. Snow Macro: Wind-sculpted sastrugi drifts (broad sculpted ridges + cool troughs). */
function generateSnowMacro(anisotropy: number): { albedo: THREE.DataTexture; nrh: THREE.DataTexture } {
  const albedo = new Uint8Array(SIZE * SIZE * 4);
  const heights = new Float32Array(SIZE * SIZE);
  const roughs = new Float32Array(SIZE * SIZE);

  for (let y = 0; y < SIZE; y++) {
    const v = y / SIZE;
    for (let x = 0; x < SIZE; x++) {
      const u = x / SIZE;
      // Domain-warped directional wind ripples (anisotropic tiling stays periodic)
      const warpU = periodicFbm(u, v, 2, 3, 17) * 0.14;
      const warpV = periodicFbm(u, v, 2, 3, 41) * 0.08;
      const drift = periodicFbm(u + warpU, v + warpV, 4, 4, 67);
      const crest = periodicRidged(u + warpU * 0.6, v * 2.0 + warpV, 4, 3, 97);
      const fine = periodicFbm(u, v, 16, 2, 131);

      const h = clamp01(drift * 0.52 + crest * 0.34 + fine * 0.14);
      const i = y * SIZE + x;
      heights[i] = h;

      // Wind-scoured crests slightly shinier (0.62) than soft powdery hollows (0.88)
      roughs[i] = clamp01(0.88 - smoothstep(0.50, 0.90, h) * 0.24 + (fine - 0.5) * 0.08);

      // Subtle cool glacial blue in troughs, crisp sunlit snow white on crests
      const t = smoothstep(0.18, 0.85, h);
      const idx = i * 4;
      albedo[idx] = Math.round((0.77 + t * 0.22) * 255);
      albedo[idx + 1] = Math.round((0.84 + t * 0.16) * 255);
      albedo[idx + 2] = Math.round((0.93 + t * 0.07) * 255);
      albedo[idx + 3] = 255;
    }
  }

  return {
    albedo: finalizeTexture(albedo, SIZE, true, anisotropy),
    nrh: buildNRHTexture(heights, roughs, SIZE, 8.5, anisotropy),
  };
}

/** 2. Snow Micro: Crisp powdery granules + tiny crystalline specular facets. */
function generateSnowMicro(anisotropy: number): THREE.DataTexture {
  const heights = new Float32Array(SIZE * SIZE);
  const roughs = new Float32Array(SIZE * SIZE);

  for (let y = 0; y < SIZE; y++) {
    const v = y / SIZE;
    for (let x = 0; x < SIZE; x++) {
      const u = x / SIZE;
      const clump = periodicFbm(u, v, 16, 3, 211);
      const grainA = periodicValueNoise(u, v, 64, 241);
      const grainB = periodicValueNoise(u, v, 128, 277);
      const vor = periodicVoronoi(u, v, 24, 307);

      // Tiny sharp snow crystal glint facets
      const sparkle = hash2P(x, y, SIZE, 331) > 0.986 ? 1.0 : 0.0;
      const h = clamp01(clump * 0.36 + grainA * 0.26 + grainB * 0.18 + (1 - Math.min(1, vor.f1)) * 0.20);
      const i = y * SIZE + x;
      heights[i] = h;
      roughs[i] = sparkle > 0.5 ? 0.14 : clamp01(0.70 + (grainA - 0.5) * 0.20 + (1 - h) * 0.12);
    }
  }

  return buildNRHTexture(heights, roughs, SIZE, 6.2, anisotropy);
}

/** 3. Rock / Crushed Alpine Gravel: Angular Voronoi stones + dark wet fractures. */
function generateRockGravel(anisotropy: number): { albedo: THREE.DataTexture; nrh: THREE.DataTexture } {
  const albedo = new Uint8Array(SIZE * SIZE * 4);
  const heights = new Float32Array(SIZE * SIZE);
  const roughs = new Float32Array(SIZE * SIZE);

  for (let y = 0; y < SIZE; y++) {
    const v = y / SIZE;
    for (let x = 0; x < SIZE; x++) {
      const u = x / SIZE;
      const macro = periodicFbm(u, v, 4, 4, 401);
      const vorCoarse = periodicVoronoi(u, v, 12, 433);
      const vorFine = periodicVoronoi(u, v, 28, 467);
      const grit = periodicValueNoise(u, v, 96, 499);

      // Angular fractured rock faces + recessed mortar cracks
      const crackC = smoothstep(0.0, 0.12, vorCoarse.edge);
      const crackF = smoothstep(0.0, 0.14, vorFine.edge);
      const stoneShape = crackC * 0.65 + crackF * 0.35;

      const h = clamp01(stoneShape * 0.58 + macro * 0.24 + grit * 0.18);
      const i = y * SIZE + x;
      heights[i] = h;

      // Wet alpine slate crevices stay damp/darker & shinier than dry stone faces
      const wetCrevice = 1.0 - crackC;
      roughs[i] = clamp01(0.78 - wetCrevice * 0.42 + (vorCoarse.cellHash - 0.5) * 0.18 + (grit - 0.5) * 0.08);

      // Rich realistic slate / granite / iron-oxide stone palette (NOT flat grey!)
      const tone = 0.20 + vorCoarse.cellHash * 0.16 + vorFine.cellHash * 0.06 + (grit - 0.5) * 0.08;
      const warmShift = vorCoarse.cellHash > 0.62 ? 0.05 : vorCoarse.cellHash < 0.28 ? -0.03 : 0.0;
      const ao = 0.42 + stoneShape * 0.58;

      const idx = i * 4;
      albedo[idx] = Math.round(clamp01((tone + warmShift) * ao) * 255);
      albedo[idx + 1] = Math.round(clamp01((tone + warmShift * 0.4) * ao) * 255);
      albedo[idx + 2] = Math.round(clamp01((tone + 0.035 - warmShift * 0.3) * ao) * 255);
      albedo[idx + 3] = 255;
    }
  }

  return {
    albedo: finalizeTexture(albedo, SIZE, true, anisotropy),
    nrh: buildNRHTexture(heights, roughs, SIZE, 10.5, anisotropy),
  };
}

/** 4. Glacial Ice Crust: Voronoi pressure cracks + directional skate/wind scratches. */
function generateIceCrust(anisotropy: number): { albedo: THREE.DataTexture; nrh: THREE.DataTexture } {
  const albedo = new Uint8Array(SIZE * SIZE * 4);
  const heights = new Float32Array(SIZE * SIZE);
  const roughs = new Float32Array(SIZE * SIZE);

  for (let y = 0; y < SIZE; y++) {
    const v = y / SIZE;
    for (let x = 0; x < SIZE; x++) {
      const u = x / SIZE;
      const vorA = periodicVoronoi(u, v, 6, 541);
      const vorB = periodicVoronoi(u, v, 14, 577);
      const scratch = periodicValueNoise(u * 2.0, v * 0.5, 32, 607);
      const cloud = periodicFbm(u, v, 8, 3, 641);

      const crackA = 1.0 - smoothstep(0.0, 0.035, vorA.edge);
      const crackB = (1.0 - smoothstep(0.0, 0.025, vorB.edge)) * 0.55;
      const crack = Math.max(crackA, crackB);
      const scrape = smoothstep(0.68, 0.96, scratch) * 0.35;

      const h = clamp01(0.76 - crack * 0.55 - scrape * 0.16 + (cloud - 0.5) * 0.18);
      const i = y * SIZE + x;
      heights[i] = h;

      // Mirror-like dark blue ice (0.07..0.18) with frosty bright fractures (0.58..0.76)
      roughs[i] = clamp01(0.11 + cloud * 0.12 + crack * 0.55 + scrape * 0.35);

      const frost = clamp01(crack * 0.95 + scrape * 0.60 + Math.max(0, cloud - 0.55) * 0.35);
      const idx = i * 4;
      albedo[idx] = Math.round(clamp01(0.19 + frost * 0.66) * 255);
      albedo[idx + 1] = Math.round(clamp01(0.41 + frost * 0.49) * 255);
      albedo[idx + 2] = Math.round(clamp01(0.62 + frost * 0.34) * 255);
      albedo[idx + 3] = 255;
    }
  }

  return {
    albedo: finalizeTexture(albedo, SIZE, true, anisotropy),
    nrh: buildNRHTexture(heights, roughs, SIZE, 8.0, anisotropy),
  };
}

/** 5. Wet Alpine Asphalt: Dense angular stone aggregate + subtle wet tar binder sheen. */
function generateAsphalt(anisotropy: number): { albedo: THREE.DataTexture; nrh: THREE.DataTexture } {
  const albedo = new Uint8Array(SIZE * SIZE * 4);
  const heights = new Float32Array(SIZE * SIZE);
  const roughs = new Float32Array(SIZE * SIZE);

  for (let y = 0; y < SIZE; y++) {
    const v = y / SIZE;
    for (let x = 0; x < SIZE; x++) {
      const u = x / SIZE;
      const vor = periodicVoronoi(u, v, 48, 701);
      const patch = periodicFbm(u, v, 4, 4, 733);
      const fine = periodicValueNoise(u, v, 128, 761);
      const microCrack = 1.0 - smoothstep(0.0, 0.025, periodicVoronoi(u, v, 4, 797).edge);

      const stone = smoothstep(0.0, 0.16, vor.edge);
      const h = clamp01(stone * 0.48 + fine * 0.30 + patch * 0.22 - microCrack * 0.35);
      const i = y * SIZE + x;
      heights[i] = h;

      // Damp binder patches reflect sky light (0.14..0.28); dry aggregate tops rougher (0.48..0.68)
      const damp = smoothstep(0.45, 0.72, patch);
      roughs[i] = clamp01(0.62 - damp * 0.42 - microCrack * 0.18 + (vor.cellHash - 0.5) * 0.12);

      const base = 0.09 + (vor.cellHash - 0.3) * 0.09 + fine * 0.04;
      const wetDark = 1.0 - damp * 0.28;
      const crackDark = 1.0 - microCrack * 0.55;
      const idx = i * 4;
      albedo[idx] = Math.round(clamp01(base * wetDark * crackDark) * 255);
      albedo[idx + 1] = Math.round(clamp01((base + 0.008) * wetDark * crackDark) * 255);
      albedo[idx + 2] = Math.round(clamp01((base + 0.020) * wetDark * crackDark) * 255);
      albedo[idx + 3] = 255;
    }
  }

  return {
    albedo: finalizeTexture(albedo, SIZE, true, anisotropy),
    nrh: buildNRHTexture(heights, roughs, SIZE, 7.5, anisotropy),
  };
}

/** Creates the complete seamless 512x512 multi-layer PBR surface texture library. */
export function createLayeredSurfaceSet(maxAnisotropy = 8): LayeredSurfaceSet {
  const anisotropy = Math.max(1, maxAnisotropy);
  const snowMacro = generateSnowMacro(anisotropy);
  const snowMicroNRH = generateSnowMicro(anisotropy);
  const rock = generateRockGravel(anisotropy);
  const ice = generateIceCrust(anisotropy);
  const asphalt = generateAsphalt(anisotropy);

  return {
    snowMacroAlbedo: snowMacro.albedo,
    snowMacroNRH: snowMacro.nrh,
    snowMicroNRH,
    rockAlbedo: rock.albedo,
    rockNRH: rock.nrh,
    iceAlbedo: ice.albedo,
    iceNRH: ice.nrh,
    asphaltAlbedo: asphalt.albedo,
    asphaltNRH: asphalt.nrh,
    dispose: () => {
      snowMacro.albedo.dispose();
      snowMacro.nrh.dispose();
      snowMicroNRH.dispose();
      rock.albedo.dispose();
      rock.nrh.dispose();
      ice.albedo.dispose();
      ice.nrh.dispose();
      asphalt.albedo.dispose();
      asphalt.nrh.dispose();
    },
  };
}
