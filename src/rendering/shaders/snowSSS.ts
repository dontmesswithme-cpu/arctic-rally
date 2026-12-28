import * as THREE from 'three';
import { ShaderUniformBus } from '@rendering/ShaderUniformBus';

export interface SnowSSSUniforms {
  uSnowSSSEnabled: { value: number };
  uSSSWrap: { value: number };
  uSSSDistortion: { value: number };
  uSSSPower: { value: number };
  uSSSScale: { value: number };
  uSSSScatterColor: { value: THREE.Color };
  uSSSBacklitColor: { value: THREE.Color };
}

export function createSnowSSSUniforms(): SnowSSSUniforms {
  return {
    uSnowSSSEnabled: ShaderUniformBus.uSnowSSSEnabled,
    uSSSWrap: { value: 0.42 },
    uSSSDistortion: { value: 0.35 },
    uSSSPower: { value: 3.5 },
    uSSSScale: { value: 0.48 },
    // Glacial cyan-blue grazing shadow terminator wrap
    uSSSScatterColor: { value: new THREE.Color().setRGB(0.28, 0.56, 0.88) },
    // Warm evening sunset backlit snow crest translucency
    uSSSBacklitColor: { value: new THREE.Color().setRGB(0.95, 0.72, 0.58) },
  };
}

const TARGET_ANCHOR = 'reflectedLight.directDiffuse += irradiance * diffuseBRDF * ( 1.0 - F );';

/**
 * Composes dual-component Fake Snow Subsurface Scattering directly into RE_Direct_Physical
 * (Phase 2 Step 8 / GDD §6.4.2):
 * - ~14 ALU ops, zero extra texture lookups, CSM shadow-compatible
 * - Lateral wrap scatter (glacial cyan-blue shadow terminators)
 * - Backlit crest translucency (warm sunset tint modulated by vSnowCrestMask * snowWeight)
 * - Strictly clamped at vec3(0.42) to protect >1.05 Selective HDR Bloom threshold
 */
export function applySnowSSSShader(
  mat: THREE.MeshStandardMaterial,
  uniforms: SnowSSSUniforms,
  hasTerrainAttrs = true,
): void {
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey?.bind(mat);
  mat.customProgramCacheKey = () =>
    `${prevKey ? prevKey() : 'std'}_snowsss_v1_${hasTerrainAttrs ? 'attr' : 'flat'}`;

  mat.onBeforeCompile = (shader, renderer) => {
    if (prevCompile) prevCompile(shader, renderer);

    shader.uniforms.uSnowSSSEnabled = uniforms.uSnowSSSEnabled;
    shader.uniforms.uSSSWrap = uniforms.uSSSWrap;
    shader.uniforms.uSSSDistortion = uniforms.uSSSDistortion;
    shader.uniforms.uSSSPower = uniforms.uSSSPower;
    shader.uniforms.uSSSScale = uniforms.uSSSScale;
    shader.uniforms.uSSSScatterColor = uniforms.uSSSScatterColor;
    shader.uniforms.uSSSBacklitColor = uniforms.uSSSBacklitColor;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
         ${hasTerrainAttrs ? 'attribute float aCrestMask;' : ''}
         varying float vSnowCrestMask;
         varying float vSnowSSSWeight;`,
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
         ${
           hasTerrainAttrs
             ? `vSnowCrestMask = aCrestMask;
                vSnowSSSWeight = clamp(1.0 - step(0.5, aSurfaceKind), 0.0, 1.0);`
             : `vSnowCrestMask = 0.35;
                vSnowSSSWeight = 1.0;`
         }`,
      );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <common>',
      `#include <common>
       uniform float uSnowSSSEnabled;
       uniform float uSSSWrap;
       uniform float uSSSDistortion;
       uniform float uSSSPower;
       uniform float uSSSScale;
       uniform vec3 uSSSScatterColor;
       uniform vec3 uSSSBacklitColor;
       varying float vSnowCrestMask;
       varying float vSnowSSSWeight;`,
    );

    const physChunk = THREE.ShaderChunk.lights_physical_pars_fragment;
    const sssInjection = `${TARGET_ANCHOR}
	if ( uSnowSSSEnabled > 0.5 && vSnowSSSWeight > 0.01 ) {
		// Component 1: Lateral wrap scatter past NdotL = 0 (glacial cyan-blue shadow band)
		float sssRawNL = dot( geometryNormal, directLight.direction );
		float sssWrap = max( 0.0, ( sssRawNL + uSSSWrap ) / ( 1.0 + uSSSWrap ) );
		float sssTerminator = max( 0.0, sssWrap - dotNL );
		vec3 sssLateral = uSSSScatterColor * sssTerminator * 0.55;

		// Component 2: Backlit snow crest translucency (warm evening sunset rim)
		vec3 sssBackDir = normalize( directLight.direction + geometryNormal * uSSSDistortion );
		float sssBackDot = pow( max( 0.0, dot( geometryViewDir, -sssBackDir ) ), uSSSPower );
		float sssRim = pow( 1.0 - saturate( dot( geometryNormal, geometryViewDir ) ), 1.6 );
		vec3 sssBacklit = uSSSBacklitColor * sssBackDot * ( 0.35 + sssRim * 0.85 ) * vSnowCrestMask * uSSSScale;

		// Strict HDR safety clamp protecting >1.05 Selective HDR Bloom threshold
		vec3 sssAdd = min( ( sssLateral + sssBacklit ) * directLight.color * vSnowSSSWeight, vec3( 0.42 ) );
		reflectedLight.directDiffuse += sssAdd;
	}`;

    const patchedChunk = physChunk.replace(TARGET_ANCHOR, sssInjection);
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <lights_physical_pars_fragment>',
      patchedChunk,
    );
  };
  mat.needsUpdate = true;
}
