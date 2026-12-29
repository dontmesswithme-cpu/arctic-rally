import * as THREE from 'three';

export interface CarSnowAccumController {
  /** Accumulates upward-facing frost/snow over time outdoors; gently blows off at very high speed. */
  update(dt: number, speedKmh: number, deepPowderWheels: number): void;
  setAmount(amount: number): void;
  getAmount(): number;
}

const SKIP_NAME_RE = /glass|windshield|window|light|lamp|led|rotor|disc|brake|emissive|exhaust|chrome|glow/i;

/**
 * RDR2-style Dynamic Snow Accumulation for the Rally Car chassis:
 * Injects an upward-facing (worldNormal.y > 0.34) procedural frost/snow-caking layer
 * onto exterior painted/matte/trim materials without breaking clearcoat or PBR textures.
 */
export function applyCarSnowAccumulation(chassisGroup: THREE.Group): CarSnowAccumController {
  const uCarSnowAmount = { value: 0.24 }; // Start with a realistic light arctic dusting
  const patched = new Set<THREE.Material>();

  chassisGroup.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    if (SKIP_NAME_RE.test(obj.name)) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (!(m instanceof THREE.MeshStandardMaterial)) continue;
      if (patched.has(m)) continue;
      if (m.transparent && m.opacity < 0.9) continue;
      if (SKIP_NAME_RE.test(m.name)) continue;
      patched.add(m);

      const prevCompile = m.onBeforeCompile;
      const prevKey = m.customProgramCacheKey?.bind(m);
      m.customProgramCacheKey = () => `${prevKey ? prevKey() : 'car'}_r2snow_v1`;
      m.onBeforeCompile = (shader, renderer) => {
        if (prevCompile) prevCompile(shader, renderer);
        shader.uniforms.uCarSnowAmount = uCarSnowAmount;

        shader.vertexShader = shader.vertexShader
          .replace(
            '#include <common>',
            `#include <common>
             varying vec3 vCarSnowWorldN;
             varying vec3 vCarSnowLocalP;`,
          )
          .replace(
            '#include <worldpos_vertex>',
            `#include <worldpos_vertex>
             vCarSnowWorldN = normalize(mat3(modelMatrix) * objectNormal);
             vCarSnowLocalP = position;`,
          );

        shader.fragmentShader = shader.fragmentShader
          .replace(
            '#include <common>',
            `#include <common>
             uniform float uCarSnowAmount;
             varying vec3 vCarSnowWorldN;
             varying vec3 vCarSnowLocalP;
             float carSnowHash(vec2 p) {
               p = fract(p * vec2(127.1, 311.7));
               p += dot(p, p + 34.5);
               return fract(p.x * p.y);
             }
             float carSnowNoise(vec2 p) {
               vec2 i = floor(p);
               vec2 f = fract(p);
               f = f * f * (3.0 - 2.0 * f);
               return mix(
                 mix(carSnowHash(i), carSnowHash(i + vec2(1.0, 0.0)), f.x),
                 mix(carSnowHash(i + vec2(0.0, 1.0)), carSnowHash(i + vec2(1.0, 1.0)), f.x),
                 f.y
               );
             }`,
          )
          .replace(
            '#include <color_fragment>',
            `#include <color_fragment>
             float csUp = smoothstep(0.32, 0.88, vCarSnowWorldN.y);
             float csPatch = carSnowNoise(vCarSnowLocalP.xz * 4.8) * 0.65 + carSnowNoise(vCarSnowLocalP.xz * 13.5 + 7.2) * 0.35;
             // Lower sill splash zone catches powder splatter around fenders/rockers
             float csSplash = (1.0 - smoothstep(-0.08, 0.42, vCarSnowLocalP.y)) * 0.55;
             float csCov = clamp(
               (csUp * smoothstep(0.28, 0.78, csPatch + uCarSnowAmount * 0.55) + csSplash * smoothstep(0.45, 0.90, csPatch)) * uCarSnowAmount,
               0.0,
               0.82
             );
             diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.84, 0.90, 0.97), csCov);`,
          )
          .replace(
            '#include <roughnessmap_fragment>',
            `#include <roughnessmap_fragment>
             roughnessFactor = mix(roughnessFactor, 0.86, csCov * 0.85);`,
          );
      };
      m.needsUpdate = true;
    }
  });

  return {
    update: (dt, speedKmh, deepPowderWheels) => {
      // Accumulate slowly outdoors + faster in deep powder; shed slightly above 150 km/h
      const powderBoost = deepPowderWheels > 0 ? 0.025 * deepPowderWheels : 0.008;
      const windShed = speedKmh > 145 ? 0.012 : 0.0;
      uCarSnowAmount.value = THREE.MathUtils.clamp(
        uCarSnowAmount.value + (powderBoost - windShed) * dt,
        0.12,
        0.88,
      );
    },
    setAmount: (amount) => {
      uCarSnowAmount.value = THREE.MathUtils.clamp(amount, 0, 1);
    },
    getAmount: () => uCarSnowAmount.value,
  };
}
