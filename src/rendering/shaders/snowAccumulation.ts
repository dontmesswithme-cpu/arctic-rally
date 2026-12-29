import * as THREE from 'three';
import { ShaderUniformBus } from '@rendering/ShaderUniformBus';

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

/** Creates a 256x256 seamless tileable grayscale noise texture for snow drift breakup. */
export function createSnowNoiseTexture(size = 256): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const n =
        periodicNoise(u, v, 8, 21) * 0.52 +
        periodicNoise(u, v, 16, 47) * 0.3 +
        periodicNoise(u, v, 32, 89) * 0.18;
      const val = Math.max(0, Math.min(255, Math.round(n * 255)));
      const idx = (y * size + x) * 4;
      data[idx] = val;
      data[idx + 1] = val;
      data[idx + 2] = val;
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

export interface SnowAccumulationUniforms {
  uSnowAccumEnabled: { value: number };
  uSnowDir: { value: THREE.Vector3 };
  uSnowThreshold: { value: number };
  uSnowSoftness: { value: number };
  uSnowNoiseScale: { value: number };
  uSnowNoiseAmp: { value: number };
  uSnowAlbedo: { value: THREE.Color };
  uSnowRoughness: { value: number };
  uSnowNoiseTex: { value: THREE.Texture };
}

export function createSnowAccumulationUniforms(noiseTex: THREE.Texture): SnowAccumulationUniforms {
  return {
    uSnowAccumEnabled: ShaderUniformBus.uSnowAccumEnabled,
    uSnowDir: ShaderUniformBus.uSnowDir,
    uSnowThreshold: { value: 0.58 },
    uSnowSoftness: { value: 0.16 },
    uSnowNoiseScale: { value: 0.35 },
    uSnowNoiseAmp: { value: 0.24 },
    // Strictly within 0.72-0.82 linear HDR safety band so snow never triggers Selective HDR Bloom
    uSnowAlbedo: { value: new THREE.Color().setRGB(0.76, 0.8, 0.85) },
    uSnowRoughness: { value: 0.72 },
    uSnowNoiseTex: { value: noiseTex },
  };
}

/**
 * Shared onBeforeCompile hook for Shader-Driven Upward Snow Accumulation (Phase 2 Step 3 / GDD §6.4.1).
 * - Uses shared customProgramCacheKey = 'pbr_snow_accum_v1' for WebGL program deduplication.
 * - Supports both standard and InstancedMesh props under #ifdef USE_INSTANCING.
 * - Masks accumulation cleanly using per-vertex aSnowExposure (1.0 outdoors, 0.0 inside Sector 3 tunnels).
 * - Live O(1) toggle via ShaderUniformBus.uSnowAccumEnabled with zero shader recompiles.
 */
export function applySnowAccumulationShader(
  mat: THREE.MeshStandardMaterial,
  sharedUniforms: SnowAccumulationUniforms,
): void {
  mat.customProgramCacheKey = () => 'pbr_snow_accum_v1';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSnowAccumEnabled = sharedUniforms.uSnowAccumEnabled;
    shader.uniforms.uSnowDir = sharedUniforms.uSnowDir;
    shader.uniforms.uSnowThreshold = sharedUniforms.uSnowThreshold;
    shader.uniforms.uSnowSoftness = sharedUniforms.uSnowSoftness;
    shader.uniforms.uSnowNoiseScale = sharedUniforms.uSnowNoiseScale;
    shader.uniforms.uSnowNoiseAmp = sharedUniforms.uSnowNoiseAmp;
    shader.uniforms.uSnowAlbedo = sharedUniforms.uSnowAlbedo;
    shader.uniforms.uSnowRoughness = sharedUniforms.uSnowRoughness;
    shader.uniforms.uSnowNoiseTex = sharedUniforms.uSnowNoiseTex;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
         attribute float aSnowExposure;
         varying vec3 vSnowWorldPos;
         varying vec3 vSnowWorldNormal;
         varying float vSnowExposure;`,
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
         vec4 snowLocalPos = vec4(transformed, 1.0);
         vec3 snowLocalNormal = objectNormal;
         #ifdef USE_INSTANCING
           snowLocalPos = instanceMatrix * snowLocalPos;
           snowLocalNormal = mat3(instanceMatrix) * snowLocalNormal;
         #endif
         vSnowWorldPos = (modelMatrix * snowLocalPos).xyz;
         vSnowWorldNormal = normalize(mat3(modelMatrix) * snowLocalNormal);
         vSnowExposure = aSnowExposure;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
         uniform float uSnowAccumEnabled;
         uniform vec3 uSnowDir;
         uniform float uSnowThreshold;
         uniform float uSnowSoftness;
         uniform float uSnowNoiseScale;
         uniform float uSnowNoiseAmp;
         uniform vec3 uSnowAlbedo;
         uniform float uSnowRoughness;
         uniform sampler2D uSnowNoiseTex;
         varying vec3 vSnowWorldPos;
         varying vec3 vSnowWorldNormal;
         varying float vSnowExposure;`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
         float snowMask = 0.0;
         if (uSnowAccumEnabled > 0.5 && vSnowExposure > 0.001) {
           float nXZ = texture2D(uSnowNoiseTex, vSnowWorldPos.xz * uSnowNoiseScale).r;
           float nXY = texture2D(uSnowNoiseTex, vSnowWorldPos.xy * uSnowNoiseScale).r;
           float driftNoise = ((nXZ * 0.65 + nXY * 0.35) * 2.0 - 1.0) * uSnowNoiseAmp;
           float upDot = dot(normalize(vSnowWorldNormal), normalize(uSnowDir));
           snowMask = smoothstep(uSnowThreshold - uSnowSoftness, uSnowThreshold + uSnowSoftness, upDot + driftNoise) * vSnowExposure;
           diffuseColor.rgb = mix(diffuseColor.rgb, uSnowAlbedo, snowMask);
         }`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
         roughnessFactor = mix(roughnessFactor, uSnowRoughness, snowMask);`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
         metalnessFactor = mix(metalnessFactor, 0.0, snowMask);`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
         normal = normalize(mix(normal, nonPerturbedNormal, snowMask * 0.65));`,
      );
  };
  mat.needsUpdate = true;
}
