import * as THREE from 'three';
import { Effect, EffectAttribute } from 'postprocessing';
import { ShaderUniformBus } from '@rendering/ShaderUniformBus';

const COLOR_GRADE_FRAG = /* glsl */ `
  uniform float uColorGradeEnabled;

  void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
    if (uColorGradeEnabled < 0.5) {
      outputColor = inputColor;
      return;
    }

    vec3 color = max(inputColor.rgb, vec3(0.0));
    float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));

    // Preserve high-chroma emissives (electric cyan / magenta plasma exhaust & red beacons)
    float maxC = max(color.r, max(color.g, color.b));
    float minC = min(color.r, min(color.g, color.b));
    float sat = maxC - minC;
    float tintWeight = 1.0 - smoothstep(0.32, 0.76, sat) * 0.72;

    // 1. Subtle cool steel-blue lift in snow shadows (#0f1c2e bias)
    float shadowW = pow(1.0 - smoothstep(0.0, 0.54, luma), 1.6);
    vec3 steelShadowTint = vec3(0.86, 0.95, 1.12);
    vec3 steelLift = vec3(0.008, 0.017, 0.036); // #0f1c2e-biased subtle shadow lift
    color = mix(color, color * steelShadowTint + steelLift, shadowW * 0.52 * tintWeight);

    // 2. Warm tungsten/amber punch on evening rim highlights & headlight pools
    float hiW = smoothstep(0.42, 0.94, luma);
    vec3 warmHighlightTint = vec3(1.09, 1.01, 0.90);
    color = mix(color, color * warmHighlightTint, hiW * 0.45 * tintWeight);

    // 3. Punchy cinematic S-curve contrast
    vec3 clamped = clamp(color, 0.0, 1.0);
    vec3 sCurve = clamped * clamped * (3.0 - 2.0 * clamped);
    color = mix(color, sCurve, 0.22);

    // 4. Clean vibrance keeping electric cyan / magenta plasma vivid
    float postLuma = dot(color, vec3(0.2126, 0.7152, 0.0722));
    float vibranceBoost = 0.18 * smoothstep(0.05, 0.45, sat);
    color = max(mix(vec3(postLuma), color, 1.0 + vibranceBoost), vec3(0.0));

    // 5. Subtle cinematic lens vignette framing the stage
    vec2 centered = (uv - 0.5) * vec2(1.16, 1.0);
    float vig = 1.0 - smoothstep(0.36, 0.95, length(centered));
    color *= mix(0.88, 1.0, vig);

    outputColor = vec4(color, inputColor.a);
  }
`;

/**
 * Phase 2 Step 14: Lightweight ACES Split-Tone Color Grade merged into the final EffectPass
 * immediately after ToneMappingEffect(ACES_FILMIC).
 * Cool steel-blue snow shadows (#0f1c2e bias), warm tungsten highlights, vivid cyan/magenta plasma preservation.
 */
export class ColorGradeEffect extends Effect {
  constructor() {
    super('ColorGradeEffect', COLOR_GRADE_FRAG, {
      attributes: EffectAttribute.NONE,
      uniforms: new Map<string, THREE.Uniform<unknown>>([
        ['uColorGradeEnabled', new THREE.Uniform(ShaderUniformBus.uColorGradeEnabled.value)],
      ]),
    });
  }

  syncUniform(): void {
    const u = this.uniforms.get('uColorGradeEnabled');
    if (u) u.value = ShaderUniformBus.uColorGradeEnabled.value;
  }
}
