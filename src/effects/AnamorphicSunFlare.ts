import * as THREE from 'three';
import { Effect, EffectAttribute } from 'postprocessing';

const SUN_FLARE_FRAG = /* glsl */ `
  uniform float uSunFlareEnabled;
  uniform vec2 uSunUv;
  uniform float uSunVisibility;
  uniform float uAspect;
  uniform float uCameraNear;
  uniform float uCameraFar;

  float sfIsSky(vec2 sampleUv) {
    if (sampleUv.x < 0.0 || sampleUv.x > 1.0 || sampleUv.y < 0.0 || sampleUv.y > 1.0) return 0.0;
    float d = readDepth(sampleUv);
    float lin = (uCameraNear * uCameraFar) / max(0.0001, uCameraFar - d * (uCameraFar - uCameraNear));
    // Distant alpine peaks & sky keep sun flare visible when clear of tunnels/buildings/terrain
    return smoothstep(900.0, 3200.0, lin);
  }

  void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
    if (uSunFlareEnabled < 0.5 || uSunVisibility <= 0.005) {
      outputColor = inputColor;
      return;
    }

    // 5-tap depth visibility occlusion check around the live projected sun disc
    float occ = sfIsSky(uSunUv) * 0.40
      + sfIsSky(uSunUv + vec2(0.008, 0.0)) * 0.15
      + sfIsSky(uSunUv - vec2(0.008, 0.0)) * 0.15
      + sfIsSky(uSunUv + vec2(0.0, 0.012)) * 0.15
      + sfIsSky(uSunUv - vec2(0.0, 0.012)) * 0.15;

    float strength = occ * uSunVisibility;
    if (strength <= 0.004) {
      outputColor = inputColor;
      return;
    }

    vec2 delta = uv - uSunUv;
    vec2 deltaAspect = vec2(delta.x * uAspect, delta.y);

    // 1. Subtle warm evening halo glow centered on sun disc
    float halo = exp(-dot(deltaAspect, deltaAspect) * 26.0) * 0.22;

    // 2. Classic horizontal anamorphic lens streak (tight vertical band, wide subtle horizontal tail)
    float streakY = exp(-abs(delta.y) * 95.0);
    float streakX = exp(-abs(deltaAspect.x) * 3.1);
    float streak = streakY * streakX * 0.36;

    // 3. Secondary ultra-thin crisp cyan-tinted core streak
    float coreY = exp(-abs(delta.y) * 240.0);
    float coreX = exp(-abs(deltaAspect.x) * 5.2);
    float coreStreak = coreY * coreX * 0.20;

    // 4. Dual restrained chromatic lens ghost orbs mirrored across screen center
    vec2 axis = vec2(0.5, 0.5) - uSunUv;
    vec2 g1 = (uv - (vec2(0.5, 0.5) + axis * 0.42)) * vec2(uAspect, 1.0);
    vec2 g2 = (uv - (vec2(0.5, 0.5) + axis * 0.88)) * vec2(uAspect, 1.0);
    float ghost1 = (1.0 - smoothstep(0.0, 0.09, length(g1))) * 0.055;
    float ghost2 = (1.0 - smoothstep(0.0, 0.055, length(g2))) * 0.045;

    vec3 flare =
      vec3(1.00, 0.72, 0.44) * (halo + streak) +
      vec3(0.62, 0.84, 1.00) * coreStreak +
      vec3(0.38, 0.78, 1.00) * ghost1 +
      vec3(1.00, 0.56, 0.34) * ghost2;

    // Keep additive glare strictly clamped so bright snow never blows out
    vec3 add = min(flare * strength, vec3(0.52));
    outputColor = vec4(inputColor.rgb + add, inputColor.a);
  }
`;

const tmpSunWorld = new THREE.Vector3();
const tmpSunProj = new THREE.Vector3();

/**
 * Merged-Pass Anamorphic Sun Lens Flare (Asphalt 8 / Forza Horizon style):
 * - Zero extra render passes (runs inside the single final EffectPass)
 * - Depth-occluded by mountains, tunnels, buildings & trees via 5-tap DepthTexture check
 */
export class AnamorphicSunFlareEffect extends Effect {
  private enabled = true;
  private smoothVis = 0;

  constructor() {
    super('AnamorphicSunFlareEffect', SUN_FLARE_FRAG, {
      attributes: EffectAttribute.DEPTH,
      uniforms: new Map<string, THREE.Uniform<unknown>>([
        ['uSunFlareEnabled', new THREE.Uniform(1.0)],
        ['uSunUv', new THREE.Uniform(new THREE.Vector2(0.5, 0.5))],
        ['uSunVisibility', new THREE.Uniform(0.0)],
        ['uAspect', new THREE.Uniform(16 / 9)],
        ['uCameraNear', new THREE.Uniform(0.2)],
        ['uCameraFar', new THREE.Uniform(12000)],
      ]),
    });
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    const u = this.uniforms.get('uSunFlareEnabled');
    if (u) u.value = enabled ? 1.0 : 0.0;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  updateFromSun(dt: number, sunDirection: THREE.Vector3, camera: THREE.PerspectiveCamera): void {
    if (!this.enabled) {
      this.smoothVis = 0;
      const visU = this.uniforms.get('uSunVisibility');
      if (visU) visU.value = 0;
      return;
    }

    // Place virtual sun point far along sunDirection relative to camera so parallax is pure direction
    tmpSunWorld.copy(camera.position).addScaledVector(sunDirection, 8000);
    tmpSunProj.copy(tmpSunWorld).project(camera);

    const sx = tmpSunProj.x * 0.5 + 0.5;
    const sy = tmpSunProj.y * 0.5 + 0.5;
    const finiteUv = Number.isFinite(sx) && Number.isFinite(sy);
    const inFront = finiteUv && tmpSunProj.z >= -1.0 && tmpSunProj.z <= 1.0;

    // Fade smoothly when sun approaches/leaves screen edges
    const edgeX = finiteUv ? 1.0 - THREE.MathUtils.smoothstep(Math.abs(sx - 0.5), 0.36, 0.62) : 0.0;
    const edgeY = finiteUv ? 1.0 - THREE.MathUtils.smoothstep(Math.abs(sy - 0.5), 0.36, 0.62) : 0.0;
    const targetVis = inFront ? edgeX * edgeY : 0.0;

    const k = 1.0 - Math.exp(-10.0 * Math.max(0.001, dt));
    this.smoothVis += (targetVis - this.smoothVis) * k;

    const uvU = this.uniforms.get('uSunUv')?.value as THREE.Vector2 | undefined;
    if (uvU && finiteUv) uvU.set(sx, sy);
    const visU = this.uniforms.get('uSunVisibility');
    if (visU) visU.value = this.smoothVis;
    const aspectU = this.uniforms.get('uAspect');
    if (aspectU) aspectU.value = camera.aspect || 16 / 9;
    const nearU = this.uniforms.get('uCameraNear');
    if (nearU) nearU.value = camera.near;
    const farU = this.uniforms.get('uCameraFar');
    if (farU) farU.value = camera.far;
  }
}
