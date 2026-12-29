import * as THREE from 'three';
import { ShaderUniformBus } from './ShaderUniformBus';

export interface EveningHDRIController {
  skyTexture: THREE.DataTexture;
  envRenderTarget: THREE.WebGLRenderTarget;
  /** Low evening sun direction matching the sky disc (12 deg elevation). */
  sunDirection: THREE.Vector3;
  applyToggle(scene: THREE.Scene, enabled: boolean): void;
  setFogDensityOverride(density: number | null): void;
  dispose(): void;
}

const FALLBACK_BG = new THREE.Color(0x162436);
const TWILIGHT_HORIZON_HEX = 0x2f435e;

/**
 * Generates a procedural HDR equirectangular alpine twilight sky (512 x 256 FloatType)
 * processed via THREE.PMREMGenerator for physically based IBL reflections on clearcoat
 * car paint, glass, and glossy ice (Phase 2 Step 5).
 *
 * Keeps scene.environment bound permanently and drives scene.environmentIntensity (0.78 / 0.0)
 * on toggle so toggling uHDRIEnabled never triggers WebGL2 shader recompilation.
 */
export function createEveningHDRI(renderer: THREE.WebGLRenderer): EveningHDRIController {
  const width = 1024;
  const height = 512;
  const data = new Uint16Array(width * height * 4);
  const toHalf = THREE.DataUtils.toHalfFloat;
  const halfOne = toHalf(1.0);

  // Low evening sun direction (~12.5 deg elevation, front-left of Stage Sector 1 descent)
  const sunDirection = new THREE.Vector3(0.58, 0.22, -0.78).normalize();

  for (let y = 0; y < height; y++) {
    // v = 1 at zenith (+Y), v = 0 at nadir (-Y)
    const v = (y + 0.5) / height;
    const theta = (1 - v) * Math.PI; // 0 = zenith, PI = nadir
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta); // dy

    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const phi = (u - 0.5) * Math.PI * 2;
      const dx = sinT * Math.cos(phi);
      const dy = cosT;
      const dz = sinT * Math.sin(phi);

      const sunDot = Math.max(0, dx * sunDirection.x + dy * sunDirection.y + dz * sunDirection.z);

      let r: number;
      let g: number;
      let b: number;

      if (dy >= 0) {
        // Sky hemisphere: deep cold indigo zenith -> slate-blue mid -> muted rose/amber horizon
        const hT = Math.pow(1 - dy, 2.4);
        const midT = Math.pow(1 - dy, 1.15);

        r = THREE.MathUtils.lerp(0.025, 0.14, midT) + hT * 0.28;
        g = THREE.MathUtils.lerp(0.055, 0.22, midT) + hT * 0.18;
        b = THREE.MathUtils.lerp(0.16, 0.42, midT) + hT * 0.08;

        // Subtle warm sunset glow hugging the horizon around the sun azimuth
        const azimuthBand = Math.exp(-dy * 6.5);
        const sunGlow = Math.pow(sunDot, 5.0) * 1.15 + Math.pow(sunDot, 2.0) * 0.45 * azimuthBand;
        r += sunGlow * 1.1;
        g += sunGlow * 0.52;
        b += sunGlow * 0.24;

        // Crisp HDR evening sun disc (drives strong clearcoat/ice specular highlights)
        const sunDisc = Math.pow(sunDot, 420.0) * 6.5;
        r += sunDisc * 1.0;
        g += sunDisc * 0.82;
        b += sunDisc * 0.6;

        // Subtle arctic twilight aurora ribbon high in the northern sky
        const auroraMask =
          Math.exp(-Math.pow((dy - 0.42) / 0.16, 2)) *
          Math.max(0, Math.sin(phi * 3.0 + dy * 8.0) * 0.5 + 0.5);
        const curtain = Math.sin(phi * 11.0 + 0.8) * 0.5 + 0.5;
        const aStrength = auroraMask * curtain * 0.16;
        r += aStrength * 0.15;
        g += aStrength * 0.85;
        b += aStrength * 0.68;

        // Soft wispy evening cloud streaks near horizon
        const cloud =
          Math.max(0, Math.sin(phi * 7.0 + dy * 18.0) * Math.cos(phi * 4.0 - dy * 11.0)) *
          Math.exp(-Math.pow((dy - 0.14) / 0.11, 2));
        const lit = 0.25 + Math.pow(sunDot, 3.0) * 0.9;
        r += cloud * lit * 0.22;
        g += cloud * lit * 0.13;
        b += cloud * lit * 0.11;
      } else {
        // Lower hemisphere: cool snow bounce fill for realistic clearcoat undersides
        const groundT = Math.min(1, -dy * 1.8);
        r = THREE.MathUtils.lerp(0.24, 0.14, groundT);
        g = THREE.MathUtils.lerp(0.3, 0.2, groundT);
        b = THREE.MathUtils.lerp(0.42, 0.3, groundT);
      }

      const idx = (y * width + x) * 4;
      data[idx] = toHalf(r);
      data[idx + 1] = toHalf(g);
      data[idx + 2] = toHalf(b);
      data[idx + 3] = halfOne;
    }
  }

  const skyTexture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  skyTexture.mapping = THREE.EquirectangularReflectionMapping;
  skyTexture.colorSpace = THREE.LinearSRGBColorSpace;
  skyTexture.magFilter = THREE.LinearFilter;
  skyTexture.minFilter = THREE.LinearFilter;
  skyTexture.needsUpdate = true;

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const envRenderTarget = pmrem.fromEquirectangular(skyTexture);
  pmrem.dispose();

  // Keep a single FogExp2 instance bound permanently so toggling never recompiles shaders
  const sharedFog = new THREE.FogExp2(TWILIGHT_HORIZON_HEX, 0.000056);
  const twilightColor = new THREE.Color(TWILIGHT_HORIZON_HEX);
  const flatFogColor = new THREE.Color(0x20324a);

  let fogDensityOverride: number | null = null;
  let lastEnabled = true;

  const applyToggle = (scene: THREE.Scene, enabled: boolean): void => {
    lastEnabled = enabled;
    if (scene.environment !== envRenderTarget.texture) {
      scene.environment = envRenderTarget.texture;
    }
    if (scene.fog !== sharedFog) {
      scene.fog = sharedFog;
    }
    scene.environmentIntensity = enabled ? 0.85 : 0.0;
    scene.background = enabled ? skyTexture : FALLBACK_BG;
    sharedFog.color.copy(enabled ? twilightColor : flatFogColor);
    sharedFog.density = fogDensityOverride ?? (enabled ? 0.000056 : 0.000036);
  };

  const setFogDensityOverride = (density: number | null): void => {
    fogDensityOverride = density;
    sharedFog.density = density ?? (lastEnabled ? 0.000056 : 0.000036);
  };

  // Ensure initial state reflects shared bus
  void ShaderUniformBus.uHDRIEnabled;

  return {
    skyTexture,
    envRenderTarget,
    sunDirection,
    applyToggle,
    setFogDensityOverride,
    dispose: () => {
      skyTexture.dispose();
      envRenderTarget.dispose();
    },
  };
}
