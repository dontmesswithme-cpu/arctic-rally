import { Vector3 } from 'three';

export type EffectUniformKey =
  | 'uTireTracksEnabled'
  | 'uRoughnessEnabled'
  | 'uSnowAccumEnabled'
  | 'uAOEnabled'
  | 'uHDRIEnabled'
  | 'uCSMEnabled'
  | 'uPlanarReflectEnabled'
  | 'uSnowSSSEnabled'
  | 'uParticlesEnabled'
  | 'uVolumetricLightsEnabled'
  | 'uPlasmaEnabled'
  | 'uBloomEnabled'
  | 'uMotionBlurEnabled'
  | 'uColorGradeEnabled';

export interface EffectToggleDescriptor {
  key: EffectUniformKey;
  label: string;
  phaseNote: string;
}

export const PHASE_2_EFFECT_TOGGLES: readonly EffectToggleDescriptor[] = [
  { key: 'uTireTracksEnabled', label: 'Tire-Track Normal Maps', phaseNote: 'LIVE · Phase 2.1' },
  { key: 'uRoughnessEnabled', label: 'Roughness Maps', phaseNote: 'LIVE · Phase 2.2' },
  { key: 'uSnowAccumEnabled', label: 'Snow Accumulation Mask', phaseNote: 'LIVE · Phase 2.3' },
  { key: 'uAOEnabled', label: 'Ambient Occlusion', phaseNote: 'LIVE · Phase 2.4' },
  { key: 'uHDRIEnabled', label: 'Evening HDRI Sky & IBL', phaseNote: 'LIVE · Phase 2.5' },
  { key: 'uCSMEnabled', label: 'Cascaded Shadow Maps', phaseNote: 'LIVE · Phase 2.6' },
  { key: 'uPlanarReflectEnabled', label: 'Frozen Lake Planar Reflect', phaseNote: 'LIVE · Phase 2.7' },
  { key: 'uSnowSSSEnabled', label: 'Fake Snow SSS', phaseNote: 'LIVE · Phase 2.8' },
  { key: 'uParticlesEnabled', label: 'Snow Particles & Sparks', phaseNote: 'LIVE · Phase 2.9' },
  { key: 'uVolumetricLightsEnabled', label: 'Volumetric Headlight Beams', phaseNote: 'LIVE · Phase 2.10' },
  { key: 'uPlasmaEnabled', label: 'Plasma Exhaust & Rotors', phaseNote: 'LIVE · Phase 2.11' },
  { key: 'uBloomEnabled', label: 'Selective HDR Bloom', phaseNote: 'LIVE · Phase 2.12' },
  { key: 'uMotionBlurEnabled', label: 'Velocity Motion Blur', phaseNote: 'LIVE · Phase 2.13' },
  { key: 'uColorGradeEnabled', label: 'ACES Split-Tone Grade', phaseNote: 'LIVE · Phase 2.14' },
];

/**
 * Shared uniform bus referenced by all materials for O(1) live toggling without recompilation.
 */
export const ShaderUniformBus: Record<'uTime' | EffectUniformKey, { value: number }> & {
  uSnowDir: { value: Vector3 };
} = {
  uTime: { value: 0 },
  uSnowDir: { value: new Vector3(0.18, 1.0, -0.12).normalize() },
  uTireTracksEnabled: { value: 1.0 },
  uRoughnessEnabled: { value: 1.0 },
  uSnowAccumEnabled: { value: 1.0 },
  uAOEnabled: { value: 1.0 },
  uHDRIEnabled: { value: 1.0 },
  uCSMEnabled: { value: 1.0 },
  uPlanarReflectEnabled: { value: 1.0 },
  uSnowSSSEnabled: { value: 1.0 },
  uParticlesEnabled: { value: 1.0 },
  uVolumetricLightsEnabled: { value: 1.0 },
  uPlasmaEnabled: { value: 1.0 },
  uBloomEnabled: { value: 1.0 },
  uMotionBlurEnabled: { value: 1.0 },
  uColorGradeEnabled: { value: 1.0 },
};

export function setEffectToggle(key: EffectUniformKey, enabled: boolean): void {
  ShaderUniformBus[key].value = enabled ? 1.0 : 0.0;
}

export function getEffectToggleSnapshot(): Record<EffectUniformKey, boolean> {
  return {
    uTireTracksEnabled: ShaderUniformBus.uTireTracksEnabled.value >= 0.5,
    uRoughnessEnabled: ShaderUniformBus.uRoughnessEnabled.value >= 0.5,
    uSnowAccumEnabled: ShaderUniformBus.uSnowAccumEnabled.value >= 0.5,
    uAOEnabled: ShaderUniformBus.uAOEnabled.value >= 0.5,
    uHDRIEnabled: ShaderUniformBus.uHDRIEnabled.value >= 0.5,
    uCSMEnabled: ShaderUniformBus.uCSMEnabled.value >= 0.5,
    uPlanarReflectEnabled: ShaderUniformBus.uPlanarReflectEnabled.value >= 0.5,
    uSnowSSSEnabled: ShaderUniformBus.uSnowSSSEnabled.value >= 0.5,
    uParticlesEnabled: ShaderUniformBus.uParticlesEnabled.value >= 0.5,
    uVolumetricLightsEnabled: ShaderUniformBus.uVolumetricLightsEnabled.value >= 0.5,
    uPlasmaEnabled: ShaderUniformBus.uPlasmaEnabled.value >= 0.5,
    uBloomEnabled: ShaderUniformBus.uBloomEnabled.value >= 0.5,
    uMotionBlurEnabled: ShaderUniformBus.uMotionBlurEnabled.value >= 0.5,
    uColorGradeEnabled: ShaderUniformBus.uColorGradeEnabled.value >= 0.5,
  };
}
