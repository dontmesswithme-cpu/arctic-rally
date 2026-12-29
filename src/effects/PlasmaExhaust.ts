import * as THREE from 'three';
import { Effect } from 'postprocessing';
import { ShaderUniformBus } from '@rendering/ShaderUniformBus';
import type { RallyCar } from '@vehicle/RallyCar';

const PLASMA_VERT = /* glsl */ `
  uniform float uTime;
  uniform float uBaseLength;
  uniform float uBoostIntensity;
  uniform float uHeat;
  uniform float uSeed;
  varying float vAlong;
  varying float vRadialUv;
  varying vec3 vNormalView;
  varying vec3 vViewDir;

  void main() {
    // Local geometry spans z = 0 (nozzle) -> z = -uBaseLength (tail)
    float along = clamp(-position.z / uBaseLength, 0.0, 1.0);
    vAlong = along;
    vRadialUv = uv.x;

    vec3 p = position;
    float lengthScale = mix(0.32, 1.55, uBoostIntensity) + uHeat * 0.42;
    p.z *= lengthScale;

    // Mid-body expansion under thrust + supersonic tail flutter escalating with heat
    float bulge = sin(along * 3.14159265) * (0.14 + 0.34 * uBoostIntensity);
    p.xy *= (1.0 + bulge);

    float flutterAmp = along * along * (0.012 + 0.055 * uHeat + 0.025 * uBoostIntensity);
    p.x += sin(uTime * 54.0 - along * 15.0 + uSeed) * flutterAmp;
    p.y += cos(uTime * 47.0 - along * 12.0 + uSeed * 1.7) * flutterAmp;

    vec4 mvPos = modelViewMatrix * vec4(p, 1.0);
    vNormalView = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const PLASMA_FRAG = /* glsl */ `
  uniform float uTime;
  uniform float uBoostIntensity;
  uniform float uHeat;
  uniform float uIsCore;
  uniform float uPlasmaEnabled;

  varying float vAlong;
  varying float vRadialUv;
  varying vec3 vNormalView;
  varying vec3 vViewDir;

  float hash21(vec2 p) {
    p = fract(p * vec2(127.1, 311.7));
    p += dot(p, p + 34.5);
    return fract(p.x * p.y);
  }

  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }

  void main() {
    if (uPlasmaEnabled < 0.5) discard;

    // Dual-speed scrolling noise simulating turbulent plasma jet shear
    float speed = mix(3.5, 11.0, uBoostIntensity);
    vec2 uvA = vec2(vRadialUv * 7.0, vAlong * 4.5 - uTime * speed);
    vec2 uvB = vec2(vRadialUv * 13.0 + 0.37, vAlong * 8.0 - uTime * (speed * 1.65));
    float nA = vnoise(uvA);
    float nB = vnoise(uvB);
    float turb = nA * 0.6 + nB * 0.4;

    // Supersonic Mach shock-diamond standing waves inside plume
    float diamondFreq = mix(14.0, 22.0, uBoostIntensity);
    float mach = pow(0.5 + 0.5 * cos(vAlong * diamondFreq - uTime * (16.0 + uBoostIntensity * 12.0)), uIsCore > 0.5 ? 2.5 : 4.0);
    float diamondEnv = smoothstep(0.0, 0.12, vAlong) * (1.0 - smoothstep(0.55, 1.0, vAlong));
    float shock = mach * diamondEnv;

    // Cylindrical soft edge Fresnel falloff
    float ndv = abs(dot(normalize(vNormalView), normalize(vViewDir)));
    float edgeSoft = pow(ndv, uIsCore > 0.5 ? 1.25 : 1.85);

    // Longitudinal tip fade
    float tipFade = 1.0 - smoothstep(0.32, 1.0, vAlong + (turb - 0.5) * 0.25);
    float nozzleLock = smoothstep(0.0, 0.06, vAlong);

    // Color ramp: white-hot -> electric cyan -> outer violet (strobing magenta/amber > 75% heat)
    vec3 colWhite = vec3(5.6, 5.4, 6.0);
    vec3 colCyan = vec3(0.45, 3.8, 5.8);
    vec3 colViolet = vec3(2.2, 0.45, 4.6);
    vec3 colMagenta = vec3(5.8, 0.7, 3.8);
    vec3 colAmber = vec3(5.6, 2.2, 0.32);

    vec3 baseRamp = mix(colWhite, colCyan, smoothstep(0.04, 0.38, vAlong));
    baseRamp = mix(baseRamp, colViolet, smoothstep(0.48, 0.96, vAlong));

    float redline = smoothstep(0.75, 0.85, uHeat);
    float strobe = 0.5 + 0.5 * sin(uTime * 38.0);
    vec3 hotColor = mix(colMagenta, colAmber, strobe * 0.65);
    vec3 hdrColor = mix(baseRamp, hotColor, redline * (0.55 + 0.45 * vAlong));

    hdrColor += vec3(2.4, 2.6, 3.2) * shock * (uIsCore > 0.5 ? 1.0 : 0.45);

    float idlePilot = mix(0.28, 1.0, uBoostIntensity);
    float gain = uIsCore > 0.5 ? 1.15 : 0.72;
    float alpha = edgeSoft * tipFade * nozzleLock * (0.65 + 0.55 * turb) * idlePilot * gain;
    if (alpha <= 0.005) discard;

    gl_FragColor = vec4(hdrColor * alpha, alpha);
  }
`;

const DISC_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const DISC_FRAG = /* glsl */ `
  uniform float uBoostIntensity;
  uniform float uHeat;
  uniform float uTime;
  uniform float uPlasmaEnabled;
  varying vec2 vUv;
  void main() {
    if (uPlasmaEnabled < 0.5) discard;
    float r = length(vUv - 0.5) * 2.0;
    float core = 1.0 - smoothstep(0.0, 1.0, r);
    vec3 cyan = vec3(1.8, 4.4, 6.0);
    vec3 hot = mix(vec3(5.8, 0.8, 3.4), vec3(5.8, 2.6, 0.4), 0.5 + 0.5 * sin(uTime * 34.0));
    vec3 c = mix(mix(cyan, vec3(5.6, 5.5, 6.0), core * 0.7), hot, smoothstep(0.75, 0.85, uHeat));
    float intensity = mix(0.35, 1.15, uBoostIntensity) * (0.4 + 0.6 * core);
    gl_FragColor = vec4(c * intensity, core * intensity);
  }
`;

const HEAT_SHIMMER_FRAG = /* glsl */ `
  uniform vec2 uExhaustScreenPos;
  uniform float uBoostIntensity;
  uniform float uPlasmaEnabled;
  uniform float uTime;
  uniform float uExhaustVisible;

  float shimmerNoise(vec2 p) {
    return sin(p.x * 31.0 + uTime * 28.0) * cos(p.y * 43.0 - uTime * 34.0);
  }

  void mainUv(inout vec2 uv) {
    if (uPlasmaEnabled < 0.5 || uExhaustVisible < 0.5 || uBoostIntensity <= 0.05) return;
    vec2 diff = uv - uExhaustScreenPos;
    float dist = length(vec2(diff.x * 1.6, diff.y));
    float mask = 1.0 - smoothstep(0.015, 0.14, dist);
    if (mask <= 0.001) return;
    float strength = mask * uBoostIntensity * 0.0042;
    vec2 offset = vec2(
      shimmerNoise(uv * 12.0),
      shimmerNoise(uv * 14.0 + vec2(3.7, -2.1))
    );
    uv = clamp(uv + offset * strength, vec2(0.001), vec2(0.999));
  }
`;

/**
 * Zero-copy-pass localized heat shimmer integrated directly into pmndrs/postprocessing's merged EffectPass.
 */
export class HeatShimmerEffect extends Effect {
  readonly screenPos = new THREE.Vector2(0.5, 0.5);

  constructor() {
    super('HeatShimmerEffect', HEAT_SHIMMER_FRAG, {
      uniforms: new Map<string, THREE.Uniform<unknown>>([
        ['uExhaustScreenPos', new THREE.Uniform(new THREE.Vector2(0.5, 0.5))],
        ['uBoostIntensity', new THREE.Uniform(0.0)],
        ['uPlasmaEnabled', new THREE.Uniform(ShaderUniformBus.uPlasmaEnabled.value)],
        ['uTime', new THREE.Uniform(ShaderUniformBus.uTime.value)],
        ['uExhaustVisible', new THREE.Uniform(1.0)],
      ]),
    });
  }

  setState(screenX: number, screenY: number, visible: boolean, boostIntensity: number): void {
    const pos = this.uniforms.get('uExhaustScreenPos')?.value as THREE.Vector2;
    if (pos) pos.set(screenX, screenY);
    const vis = this.uniforms.get('uExhaustVisible');
    if (vis) vis.value = visible ? 1.0 : 0.0;
    const boost = this.uniforms.get('uBoostIntensity');
    if (boost) boost.value = boostIntensity;
    const enabled = this.uniforms.get('uPlasmaEnabled');
    if (enabled) enabled.value = ShaderUniformBus.uPlasmaEnabled.value;
    const time = this.uniforms.get('uTime');
    if (time) time.value = ShaderUniformBus.uTime.value;
  }
}

function createPlumeConeGeo(rNozzle: number, rTail: number, length: number, radSegs: number, heightSegs: number): THREE.CylinderGeometry {
  // Orient open-ended cone from z = 0 (nozzle) -> z = -length (tail)
  const geo = new THREE.CylinderGeometry(rNozzle, rTail, length, radSegs, heightSegs, true);
  geo.translate(0, -length * 0.5, 0);
  geo.rotateX(Math.PI * 0.5);
  return geo;
}

const tmpMidWorld = new THREE.Vector3();
const tmpProj = new THREE.Vector3();
const tmpTipL = new THREE.Vector3();
const tmpTipR = new THREE.Vector3();
const tmpPlasmaColor = new THREE.Color();
const tmpCyanLight = new THREE.Color(0x38d9ff);
const tmpMagentaLight = new THREE.Color(0xff2ec4);
const tmpAmberLight = new THREE.Color(0xff7b1a);

/**
 * Phase 2 Step 11: Multi-Shell Plasma Boost Exhaust (~476 tris across twin pipes),
 * Companion Dynamic Rear PointLight, HDR Glowing Brake Rotors (0.0 -> 4.5),
 * and Localized Heat Shimmer inside the merged EffectPass.
 */
export class PlasmaExhaust {
  readonly heatShimmerEffect: HeatShimmerEffect;
  readonly rearLight: THREE.PointLight;
  private readonly meshes: THREE.Mesh[] = [];
  private readonly disposables: Array<{ dispose(): void }> = [];
  private readonly sharedUniforms = {
    uBoostIntensity: { value: 0.0 },
    uHeat: { value: 0.0 },
  };
  private smoothBoost = 0;

  constructor(car: RallyCar) {
    this.heatShimmerEffect = new HeatShimmerEffect();

    // Hide Phase 1 preview boost glow cones so the multi-shell plasma rig takes over cleanly
    for (const preview of car.rig.boostGlowMeshes) {
      preview.visible = false;
    }

    const outerLen = 1.32;
    const innerLen = 0.92;
    const outerGeo = createPlumeConeGeo(0.068, 0.145, outerLen, 20, 4); // 160 tris/pipe -> 320
    const innerGeo = createPlumeConeGeo(0.044, 0.072, innerLen, 16, 2); // 64 tris/pipe -> 128
    const discGeo = new THREE.CircleGeometry(0.064, 14); // 14 tris/pipe -> 28
    discGeo.rotateY(Math.PI); // face rear (-Z)
    this.disposables.push(outerGeo, innerGeo, discGeo);

    const makePlumeMat = (baseLen: number, isCore: boolean, seed: number): THREE.ShaderMaterial => {
      const mat = new THREE.ShaderMaterial({
        vertexShader: PLASMA_VERT,
        fragmentShader: PLASMA_FRAG,
        uniforms: {
          uTime: ShaderUniformBus.uTime,
          uBaseLength: { value: baseLen },
          uBoostIntensity: this.sharedUniforms.uBoostIntensity,
          uHeat: this.sharedUniforms.uHeat,
          uIsCore: { value: isCore ? 1.0 : 0.0 },
          uSeed: { value: seed },
          uPlasmaEnabled: ShaderUniformBus.uPlasmaEnabled,
        },
        transparent: true,
        premultipliedAlpha: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      this.disposables.push(mat);
      return mat;
    };

    const outerMatL = makePlumeMat(outerLen, false, 0.0);
    const outerMatR = makePlumeMat(outerLen, false, 2.3);
    const innerMatL = makePlumeMat(innerLen, true, 1.1);
    const innerMatR = makePlumeMat(innerLen, true, 3.7);

    const discMat = new THREE.ShaderMaterial({
      vertexShader: DISC_VERT,
      fragmentShader: DISC_FRAG,
      uniforms: {
        uBoostIntensity: this.sharedUniforms.uBoostIntensity,
        uHeat: this.sharedUniforms.uHeat,
        uTime: ShaderUniformBus.uTime,
        uPlasmaEnabled: ShaderUniformBus.uPlasmaEnabled,
      },
      transparent: true,
      premultipliedAlpha: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    });
    this.disposables.push(discMat);

    const tips = car.rig.exhaustTips;
    const outerMats = [outerMatL, outerMatR];
    const innerMats = [innerMatL, innerMatR];
    for (let i = 0; i < 2; i++) {
      const outer = new THREE.Mesh(outerGeo, outerMats[i]);
      outer.name = `Plasma_Outer_${i === 0 ? 'L' : 'R'}`;
      outer.renderOrder = 6;
      outer.frustumCulled = false;

      const inner = new THREE.Mesh(innerGeo, innerMats[i]);
      inner.name = `Plasma_Core_${i === 0 ? 'L' : 'R'}`;
      inner.renderOrder = 7;
      inner.frustumCulled = false;

      const disc = new THREE.Mesh(discGeo, discMat);
      disc.name = `Plasma_NozzleDisc_${i === 0 ? 'L' : 'R'}`;
      disc.position.set(0, 0, 0.01);
      disc.renderOrder = 7;

      tips[i].add(outer, inner, disc);
      this.meshes.push(outer, inner, disc);
    }

    // Companion non-shadow-casting rear PointLight splashing live plasma light on snow ruts & wheel spray
    this.rearLight = new THREE.PointLight(0x38d9ff, 0, 12, 2);
    this.rearLight.name = 'Plasma_Rear_PointLight';
    this.rearLight.castShadow = false;
    this.rearLight.position.set(0, 0.35, -2.6);
    car.rig.chassisBody.add(this.rearLight);
  }

  update(dt: number, car: RallyCar, camera: THREE.PerspectiveCamera): void {
    const enabled = ShaderUniformBus.uPlasmaEnabled.value >= 0.5;
    for (let i = 0; i < this.meshes.length; i++) {
      this.meshes[i].visible = enabled;
    }

    const vt = car.getTelemetry();
    const targetBoost = vt.isBoosting ? 1.0 : Math.max(0.0, (vt.throttle - 0.55) * 0.45);
    const lerpRate = 1.0 - Math.exp(-12.0 * Math.max(0.001, dt));
    this.smoothBoost += (targetBoost - this.smoothBoost) * lerpRate;

    this.sharedUniforms.uBoostIntensity.value = this.smoothBoost;
    this.sharedUniforms.uHeat.value = vt.heat;

    // Upgrade Brake_Rotor HDR emissive ceiling to 0.0 -> 4.5 (gated cleanly by uPlasmaEnabled)
    for (let i = 0; i < 4; i++) {
      const mat = car.rig.brakeRotors[i];
      if (!enabled) {
        mat.emissiveIntensity = 0.0;
      } else {
        // RallyCar sets wheelTemps * 3.8; rescale cleanly up to 4.5 HDR
        mat.emissiveIntensity = Math.min(4.5, (mat.emissiveIntensity / 3.8) * 4.5);
      }
    }

    // Update companion rear PointLight (kept in scene permanently for zero shader recompiles)
    if (!enabled) {
      this.rearLight.intensity = 0;
    } else {
      const t = ShaderUniformBus.uTime.value;
      const flicker = 0.85 + 0.15 * Math.sin(t * 44.0) * Math.cos(t * 29.0);
      const hotMix = THREE.MathUtils.smoothstep(vt.heat, 0.72, 0.88);
      const strobe = 0.5 + 0.5 * Math.sin(t * 36.0);
      tmpPlasmaColor.copy(tmpCyanLight).lerp(tmpMagentaLight, hotMix * 0.75).lerp(tmpAmberLight, hotMix * strobe * 0.35);
      this.rearLight.color.copy(tmpPlasmaColor);
      this.rearLight.intensity = (0.65 + this.smoothBoost * 8.2 + vt.heat * 2.1) * flicker;
    }

    // Project exhaust midpoint into screen UV for localized heat shimmer
    car.rig.exhaustTips[0].getWorldPosition(tmpTipL);
    car.rig.exhaustTips[1].getWorldPosition(tmpTipR);
    tmpMidWorld.copy(tmpTipL).add(tmpTipR).multiplyScalar(0.5);
    tmpProj.copy(tmpMidWorld).project(camera);
    const inFront = tmpProj.z >= -1.0 && tmpProj.z <= 1.0;
    this.heatShimmerEffect.setState(
      tmpProj.x * 0.5 + 0.5,
      tmpProj.y * 0.5 + 0.5,
      inFront,
      enabled ? this.smoothBoost : 0.0,
    );
  }

  dispose(): void {
    for (const m of this.meshes) m.removeFromParent();
    this.rearLight.removeFromParent();
    for (const d of this.disposables) d.dispose();
  }
}
