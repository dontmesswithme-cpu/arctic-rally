import * as THREE from 'three';
import {
  BloomEffect,
  type Effect,
  EffectComposer,
  EffectPass,
  type Pass,
  RenderPass,
  ToneMappingEffect,
  ToneMappingMode,
} from 'postprocessing';
import { ShaderUniformBus } from '@rendering/ShaderUniformBus';
import { ColorGradeEffect } from '@effects/ColorGradeEffect';

const BLOOM_INTENSITY = 0.85;

/**
 * pmndrs/postprocessing EffectComposer pipeline.
 * Runs RenderPass -> optional detached FX passes (VolumetricHeadlights) -> single merged final EffectPass
 * (HeatShimmer -> VelocityMotionBlur -> Selective HDR Bloom -> ACES Filmic ToneMapping -> Split-Tone Color Grade).
 */
export interface PostProcessingOptions {
  multisampling?: number;
  bloomLevels?: number;
}

export class PostProcessingPipeline {
  readonly composer: EffectComposer;
  readonly renderPass: RenderPass;
  readonly bloomEffect: BloomEffect;
  readonly colorGradeEffect: ColorGradeEffect;
  private readonly camera: THREE.Camera;
  private readonly toneMappingEffect: ToneMappingEffect;
  private finalEffectPass: EffectPass;

  constructor(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    options: PostProcessingOptions = {},
  ) {
    this.camera = camera;
    this.composer = new EffectComposer(renderer, {
      multisampling: options.multisampling ?? 8,
      frameBufferType: THREE.HalfFloatType,
    });
    this.renderPass = new RenderPass(scene, camera);
    this.composer.addPass(this.renderPass);

    // Phase 2 Step 12: Selective HDR Bloom (threshold > 1.05 keeps 0.72-0.82 snow razor-clean)
    this.bloomEffect = new BloomEffect({
      mipmapBlur: true,
      luminanceThreshold: 1.08,
      luminanceSmoothing: 0.18,
      intensity: BLOOM_INTENSITY,
      levels: options.bloomLevels ?? 8,
      radius: 0.85,
    });
    const rawBloomUpdate = this.bloomEffect.update.bind(this.bloomEffect);
    this.bloomEffect.update = (r, inputBuffer, dt): void => {
      if (ShaderUniformBus.uBloomEnabled.value < 0.5) return;
      rawBloomUpdate(r, inputBuffer, dt);
    };

    this.toneMappingEffect = new ToneMappingEffect({
      mode: ToneMappingMode.ACES_FILMIC,
    });

    // Phase 2 Step 14: ACES Split-Tone Color Grade after ToneMappingEffect
    this.colorGradeEffect = new ColorGradeEffect();

    this.finalEffectPass = new EffectPass(
      camera,
      this.bloomEffect,
      this.toneMappingEffect,
      this.colorGradeEffect,
    );
    this.composer.addPass(this.finalEffectPass);
  }

  /** Inserts a pass immediately after RenderPass (before final merged EffectPass). */
  insertPassAfterRender(pass: Pass): void {
    this.composer.addPass(pass, 1);
  }

  /** Rebuilds the single merged final EffectPass with extra effects before Bloom, ToneMapping & ColorGrade. */
  setFinalEffects(effects: Effect[]): void {
    this.composer.removePass(this.finalEffectPass);
    // Do NOT call finalEffectPass.dispose() here — it would dispose reused bloom/toneMapping/colorGrade effects!
    this.finalEffectPass = new EffectPass(
      this.camera,
      ...effects,
      this.bloomEffect,
      this.toneMappingEffect,
      this.colorGradeEffect,
    );
    this.composer.addPass(this.finalEffectPass);
  }

  setSize(width: number, height: number): void {
    this.composer.setSize(Math.max(1, width), Math.max(1, height), false);
  }

  render(deltaTime: number): void {
    this.bloomEffect.intensity = ShaderUniformBus.uBloomEnabled.value >= 0.5 ? BLOOM_INTENSITY : 0.0;
    this.colorGradeEffect.syncUniform();
    this.composer.render(deltaTime);
  }

  dispose(): void {
    this.composer.dispose();
  }
}
