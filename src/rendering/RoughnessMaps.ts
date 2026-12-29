import * as THREE from 'three';
import { ShaderUniformBus } from './ShaderUniformBus';

function hash2Periodic(x: number, y: number, period: number, seed: number): number {
  const xi = ((x % period) + period) % period;
  const yi = ((y % period) + period) % period;
  let n = xi * 374761393 + yi * 668265263 + seed * 1442695041;
  n = (n ^ (n >> 13)) * 1274126177;
  return ((n ^ (n >> 16)) >>> 0) / 4294967295;
}

function periodicNoise(u: number, v: number, freq: number, seed: number): number {
  const x = u * freq;
  const y = v * freq;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = hash2Periodic(ix, iy, freq, seed);
  const b = hash2Periodic(ix + 1, iy, freq, seed);
  const c = hash2Periodic(ix, iy + 1, freq, seed);
  const d = hash2Periodic(ix + 1, iy + 1, freq, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function periodicFbm(u: number, v: number, baseFreq: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let f = baseFreq;
  for (let i = 0; i < octaves; i++) {
    sum += amp * periodicNoise(u, v, f, seed + i * 17);
    norm += amp;
    amp *= 0.5;
    f *= 2;
  }
  return sum / norm;
}

function makeTileableTexture(
  size: number,
  evalPixel: (u: number, v: number) => [number, number, number],
  repeat = 1,
): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const [r, g, b] = evalPixel(u, v);
      const idx = (y * size + x) * 4;
      data[idx] = Math.max(0, Math.min(255, Math.round(r * 255)));
      data[idx + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
      data[idx + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.repeat.set(repeat, repeat);
  tex.needsUpdate = true;
  return tex;
}

function makeNormalFromHeight(
  size: number,
  heights: Float32Array,
  strength: number,
  repeat = 1,
): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (heights[y * size + xp] - heights[y * size + xm]) * strength;
      const dy = (heights[yp * size + x] - heights[ym * size + x]) * strength;
      const len = Math.hypot(dx, dy, 1);
      const nx = -dx / len;
      const ny = -dy / len;
      const nz = 1 / len;
      const idx = (y * size + x) * 4;
      data[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.repeat.set(repeat, repeat);
  tex.needsUpdate = true;
  return tex;
}

export interface RoughnessMapSet {
  /** World-space detail roughness map (R=snow sparkle, G=ice scratch streaks, B=tarmac puddles). */
  terrainDetailTex: THREE.DataTexture;
  snowRoughnessMap: THREE.DataTexture;
  snowNormalMap: THREE.DataTexture;
  iceRoughnessMap: THREE.DataTexture;
  iceNormalMap: THREE.DataTexture;
  tarmacRoughnessMap: THREE.DataTexture;
  tarmacNormalMap: THREE.DataTexture;
  rubberRoughnessMap: THREE.DataTexture;
  dispose(): void;
}

/**
 * Procedural tileable PBR Roughness & Normal Maps (Phase 2 Step 2).
 * Material Maker stand-in generating crisp zero-dependency seamless textures matching exact spec bands:
 * - Glare / Lake Ice: 0.05 - 0.14
 * - Wet Tarmac / Slush: 0.18 - 0.34
 * - Packed / Deep Snow: 0.65 - 0.82
 * - Rally Tires & Mudflaps: 0.85 - 0.94
 */
export function createRoughnessMapSet(): RoughnessMapSet {
  const SIZE = 512;
  const snowH = new Float32Array(SIZE * SIZE);
  const iceH = new Float32Array(SIZE * SIZE);
  const tarmacH = new Float32Array(SIZE * SIZE);

  const terrainDetailTex = makeTileableTexture(SIZE, (u, v) => {
    const fbmLow = periodicFbm(u, v, 8, 3, 11);
    const sparkle = hash2Periodic(Math.floor(u * SIZE), Math.floor(v * SIZE), SIZE, 73) > 0.93 ? 0.25 : 0.0;
    const snowR = Math.max(0.65, Math.min(0.82, 0.68 + fbmLow * 0.16 - sparkle * 0.45));

    // Directional wind/blade scratches for glare ice
    const streak = periodicFbm(u * 2, v, 16, 2, 31) * 0.6 + periodicNoise(u, v, 32, 41) * 0.4;
    const iceG = 0.05 + streak * 0.09; // 0.05 - 0.14

    // Wet tarmac puddles (glossy low-roughness islands inside rougher asphalt)
    const puddle = periodicFbm(u, v, 6, 4, 53);
    const tarmacB = puddle > 0.52 ? 0.18 + (puddle - 0.52) * 0.12 : 0.24 + (puddle * 0.14); // 0.18 - 0.34

    const idx = Math.floor(v * SIZE) * SIZE + Math.floor(u * SIZE);
    snowH[idx] = fbmLow + sparkle * 0.25;
    iceH[idx] = streak;
    tarmacH[idx] = puddle;

    return [snowR, iceG, tarmacB];
  });

  const snowRoughnessMap = makeTileableTexture(
    SIZE,
    (u, v) => {
      const f = periodicFbm(u, v, 8, 3, 11);
      const sp = hash2Periodic(Math.floor(u * SIZE), Math.floor(v * SIZE), SIZE, 73) > 0.94 ? -0.18 : 0.0;
      const r = Math.max(0.65, Math.min(0.82, 0.72 + (f - 0.5) * 0.18 + sp));
      return [r, r, r];
    },
    18,
  );
  const snowNormalMap = makeNormalFromHeight(SIZE, snowH, 3.4, 18);

  const iceRoughnessMap = makeTileableTexture(
    SIZE,
    (u, v) => {
      const st = periodicFbm(u * 2, v, 16, 2, 31) * 0.6 + periodicNoise(u, v, 32, 41) * 0.4;
      const r = 0.05 + st * 0.09; // 0.05 - 0.14
      return [r, r, r];
    },
    10,
  );
  const iceNormalMap = makeNormalFromHeight(SIZE, iceH, 0.9, 10);

  const tarmacRoughnessMap = makeTileableTexture(
    SIZE,
    (u, v) => {
      const p = periodicFbm(u, v, 6, 4, 53);
      const r = p > 0.52 ? 0.18 + (p - 0.52) * 0.1 : 0.25 + p * 0.12;
      return [r, r, r];
    },
    14,
  );
  const tarmacNormalMap = makeNormalFromHeight(SIZE, tarmacH, 1.6, 14);

  const rubberRoughnessMap = makeTileableTexture(
    128,
    (u, v) => {
      const tread = Math.abs(Math.sin(u * Math.PI * 10) * Math.cos(v * Math.PI * 6));
      const grain = periodicNoise(u, v, 16, 97);
      const r = 0.85 + (tread * 0.05 + grain * 0.04); // 0.85 - 0.94
      return [r, r, r];
    },
    1,
  );

  return {
    terrainDetailTex,
    snowRoughnessMap,
    snowNormalMap,
    iceRoughnessMap,
    iceNormalMap,
    tarmacRoughnessMap,
    tarmacNormalMap,
    rubberRoughnessMap,
    dispose: () => {
      terrainDetailTex.dispose();
      snowRoughnessMap.dispose();
      snowNormalMap.dispose();
      iceRoughnessMap.dispose();
      iceNormalMap.dispose();
      tarmacRoughnessMap.dispose();
      tarmacNormalMap.dispose();
      rubberRoughnessMap.dispose();
    },
  };
}

/**
 * Patches any MeshStandardMaterial/MeshPhysicalMaterial so ShaderUniformBus.uRoughnessEnabled
 * cleanly toggles between authored roughness maps (1.0) and flat neutral 0.5 (0.0) with ZERO recompile.
 */
export function patchMaterialRoughnessToggle(
  mat: THREE.MeshStandardMaterial,
  cacheKeySuffix = 'rough_toggle_v1',
): void {
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey?.bind(mat);
  mat.customProgramCacheKey = () => `${prevKey ? prevKey() : 'std'}_${cacheKeySuffix}`;
  mat.onBeforeCompile = (shader, renderer) => {
    if (prevCompile) prevCompile(shader, renderer);
    shader.uniforms.uRoughnessEnabled = ShaderUniformBus.uRoughnessEnabled;
    if (!shader.fragmentShader.includes('uniform float uRoughnessEnabled;')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <common>',
        `#include <common>\nuniform float uRoughnessEnabled;`,
      );
    }
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <roughnessmap_fragment>',
      `#include <roughnessmap_fragment>
       roughnessFactor = mix(0.5, roughnessFactor, step(0.5, uRoughnessEnabled));`,
    );
  };
  mat.needsUpdate = true;
}
