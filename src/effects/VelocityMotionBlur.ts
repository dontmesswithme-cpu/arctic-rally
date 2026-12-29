import * as THREE from 'three';
import { Effect, EffectAttribute } from 'postprocessing';
import { ShaderUniformBus } from '@rendering/ShaderUniformBus';
import type { RallyCar } from '@vehicle/RallyCar';

/**
 * AAA McGuire (2012) + Guertin/McGuire/Nowrouzezahrai (2013/2014) Motion Blur Reconstruction Filter:
 * - True 3D camera-reprojection screen-space velocity per pixel using hardware DepthTexture
 *   (reconstructs exact world point via inverse ViewProj -> projects into previous frame ViewProj)
 * - Frame-rate-independent physical 180-degree shutter scale (consistent streaks at 30/60/120/144 FPS)
 * - Bilateral soft depth compare + cone/cylinder weighting prevents foreground car & poles from
 *   bleeding or disappearing while letting passing road & trees streak cleanly
 * - Interleaved Gradient Noise (IGN) per-pixel jitter eliminates stepped banding/ghosting
 * - Hero-car sharpness lock (radial chassis footprint + linear depth guard) keeps the chase car razor crisp
 */
const MOTION_BLUR_FRAG = /* glsl */ `
  uniform float uMotionBlurEnabled;
  uniform float uBlurStrength;
  uniform float uShutterScale;
  uniform mat4 uInvCurrViewProj;
  uniform mat4 uPrevViewProj;
  uniform vec2 uCarCenterUv;
  uniform float uCarDist;
  uniform float uCarMaskRadius;
  uniform float uAspect;
  uniform float uCameraNear;
  uniform float uCameraFar;
  uniform float uFrameSeed;

  float mbLinearDepth(float rawDepth) {
    return (uCameraNear * uCameraFar) / max(0.0001, uCameraFar - rawDepth * (uCameraFar - uCameraNear));
  }

  // Jimenez Interleaved Gradient Noise: blue-noise-like jitter with zero banding
  float mbIGN(vec2 fragCoord) {
    vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
    return fract(magic.z * fract(dot(fragCoord, magic.xy)));
  }

  // McGuire 2012 soft depth comparison (prevents background bleeding over crisp foreground edges)
  float mbSoftDepthCompare(float zA, float zB, float softExtent) {
    return clamp(1.0 - (zA - zB) / softExtent, 0.0, 1.0);
  }

  float mbCone(float dist, float speed) {
    return clamp(1.0 - dist / max(speed, 0.0001), 0.0, 1.0);
  }

  float mbCylinder(float dist, float speed) {
    return 1.0 - smoothstep(0.95 * speed, 1.05 * speed, dist);
  }

  // Reconstruct true per-pixel screen-space motion vector via inverse(currVP) -> prevVP
  vec2 mbComputeVelocity(vec2 uv, float rawDepth) {
    vec4 ndcCurr = vec4(uv * 2.0 - 1.0, rawDepth * 2.0 - 1.0, 1.0);
    vec4 worldPos = uInvCurrViewProj * ndcCurr;
    if (abs(worldPos.w) < 0.00001) return vec2(0.0);
    worldPos.xyz /= worldPos.w;
    worldPos.w = 1.0;

    vec4 clipPrev = uPrevViewProj * worldPos;
    if (clipPrev.w <= 0.001) return vec2(0.0);
    vec2 ndcPrev = clipPrev.xy / clipPrev.w;
    vec2 vel = (ndcCurr.xy - ndcPrev) * 0.5 * uShutterScale * uBlurStrength;
    return vel;
  }

  void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
    if (uMotionBlurEnabled < 0.5 || uBlurStrength <= 0.002) {
      outputColor = inputColor;
      return;
    }

    float rawDepthC = readDepth(uv);
    float zC = mbLinearDepth(rawDepthC);

    // Protect hero chase car (follows camera velocity closely) via tight radial + depth band
    vec2 diff = uv - uCarCenterUv;
    float carRadial = length(vec2(diff.x * uAspect, diff.y));
    float isCarDepth = 1.0 - smoothstep(uCarDist + 1.2, uCarDist + 3.2, zC);
    float carKeepSharp = (1.0 - smoothstep(uCarMaskRadius * 0.72, uCarMaskRadius * 1.15, carRadial)) * isCarDepth;
    float worldMask = 1.0 - carKeepSharp * 0.96;

    // Suppress blur on far distant mountain skyline & sky (keeps peaks tack-sharp like real telephoto optics)
    float skyFade = 1.0 - smoothstep(140.0, 520.0, zC);
    float effMask = worldMask * mix(0.08, 1.0, skyFade);
    if (effMask <= 0.01) {
      outputColor = inputColor;
      return;
    }

    vec2 vel = mbComputeVelocity(uv, rawDepthC) * effMask;
    float speed = length(vel);

    // Early out when pixel velocity is sub-pixel (<0.5px @ 1080p)
    if (speed < 0.00045) {
      outputColor = inputColor;
      return;
    }

    // Clamp max UV streak (Valve / McGuire recommendation ~3.8% screen width) so high-speed boost stays readable
    const float maxVel = 0.038;
    if (speed > maxVel) {
      vel *= (maxVel / speed);
      speed = maxVel;
    }

    // Interleaved Gradient Noise jitter along velocity ray (centered [-0.5, +0.5])
    float jitter = mbIGN(gl_FragCoord.xy + vec2(uFrameSeed * 17.0, uFrameSeed * 31.0)) - 0.5;

    // Guertin/McGuire energy-conserving center weight (preserves thin poles, stakes & car spoilers)
    float wSum = 1.0 / max(speed * 18.0, 0.25);
    vec3 colSum = inputColor.rgb * wSum;

    // Soft depth transition scales cleanly with distance (no hard matte rings)
    float softZ = max(0.8, zC * 0.09);

    const int SAMPLES = 24;
    for (int i = 0; i < SAMPLES; i++) {
      if (i == SAMPLES / 2) continue;
      float t = ((float(i) + jitter + 0.5) / float(SAMPLES)) - 0.5;
      vec2 sUv = clamp(uv + vel * t, 0.001, 0.999);

      float rawDepthS = readDepth(sUv);
      float zS = mbLinearDepth(rawDepthS);

      // Protect hero car pixels from bleeding into passing ground streaks
      vec2 sDiff = sUv - uCarCenterUv;
      float sCarRad = length(vec2(sDiff.x * uAspect, sDiff.y));
      float sIsCar = (1.0 - smoothstep(uCarMaskRadius * 0.72, uCarMaskRadius * 1.10, sCarRad))
        * (1.0 - smoothstep(uCarDist + 1.2, uCarDist + 2.8, zS));
      if (sIsCar > 0.65 && carKeepSharp < 0.2) continue;

      vec2 sVel = mbComputeVelocity(sUv, rawDepthS) * skyFade;
      float sSpeed = max(length(sVel), 0.0005);
      float distUV = abs(t) * speed;

      // Bilateral soft depth-aware scatter-as-gather weights (McGuire Eq. 3)
      float f = mbSoftDepthCompare(zC, zS, softZ); // foreground sample blurring over center
      float b = mbSoftDepthCompare(zS, zC, softZ); // center pixel blurring over background

      float w =
        f * mbCone(distUV, sSpeed) +
        b * mbCone(distUV, speed) +
        mbCylinder(distUV, sSpeed) * mbCylinder(distUV, speed) * 2.0;

      colSum += texture2D(inputBuffer, sUv).rgb * w;
      wSum += w;
    }

    outputColor = vec4(colSum / max(wSum, 0.0001), inputColor.a);
  }
`;

const tmpCarPos = new THREE.Vector3();
const tmpProj = new THREE.Vector3();
const tmpCurrVP = new THREE.Matrix4();
const tmpInvCurrVP = new THREE.Matrix4();

/**
 * AAA 3D-Reprojection Velocity Motion Blur (McGuire 2012 + Guertin et al. 2013/2014).
 * Merged directly into the single final EffectPass alongside Bloom, ACES ToneMapping & ColorGrade.
 */
export class VelocityMotionBlurEffect extends Effect {
  private smoothStrength = 0;
  private readonly prevViewProj = new THREE.Matrix4();
  private readonly prevCamPos = new THREE.Vector3();
  private hasPrevVP = false;
  private frameCounter = 0;

  constructor() {
    super('VelocityMotionBlurEffect', MOTION_BLUR_FRAG, {
      attributes: EffectAttribute.DEPTH,
      uniforms: new Map<string, THREE.Uniform<unknown>>([
        ['uMotionBlurEnabled', new THREE.Uniform(ShaderUniformBus.uMotionBlurEnabled.value)],
        ['uBlurStrength', new THREE.Uniform(0.0)],
        ['uShutterScale', new THREE.Uniform(0.55)],
        ['uInvCurrViewProj', new THREE.Uniform(new THREE.Matrix4())],
        ['uPrevViewProj', new THREE.Uniform(new THREE.Matrix4())],
        ['uCarCenterUv', new THREE.Uniform(new THREE.Vector2(0.5, 0.42))],
        ['uCarDist', new THREE.Uniform(5.2)],
        ['uCarMaskRadius', new THREE.Uniform(0.18)],
        ['uAspect', new THREE.Uniform(16 / 9)],
        ['uCameraNear', new THREE.Uniform(0.2)],
        ['uCameraFar', new THREE.Uniform(12000)],
        ['uFrameSeed', new THREE.Uniform(0.0)],
      ]),
    });
  }

  updateFromCar(dt: number, car: RallyCar, camera: THREE.PerspectiveCamera): void {
    const enabledU = this.uniforms.get('uMotionBlurEnabled');
    if (enabledU) enabledU.value = ShaderUniformBus.uMotionBlurEnabled.value;

    const vt = car.getTelemetry();
    const speedKmh = Math.abs(vt.speedKmh);

    // Subtle filmic ramp: 0.0 below 38 km/h -> 0.72 at 185 km/h -> 1.0 during active Boost
    const speedT = THREE.MathUtils.clamp((speedKmh - 38) / (185 - 38), 0, 1);
    let targetStrength = speedT * 0.72;
    if (vt.isBoosting) {
      targetStrength = Math.max(targetStrength, 0.85 + speedT * 0.15);
    }

    const rate = 1.0 - Math.exp(-9.0 * Math.max(0.001, dt));
    this.smoothStrength += (targetStrength - this.smoothStrength) * rate;
    const strengthU = this.uniforms.get('uBlurStrength');
    if (strengthU) strengthU.value = this.smoothStrength;

    // Frame-rate-independent 180-deg shutter (normalized against 60 Hz frame time)
    const shutterU = this.uniforms.get('uShutterScale');
    if (shutterU) {
      const safeDt = Math.max(0.004, Math.min(0.08, dt));
      shutterU.value = THREE.MathUtils.clamp(0.01667 / safeDt, 0.30, 1.0) * 0.75;
    }

    // Update exact 3D camera ViewProj matrices for real per-pixel reprojection velocity
    camera.updateMatrixWorld();
    tmpCurrVP.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    tmpInvCurrVP.copy(tmpCurrVP).invert();

    const jumped = this.hasPrevVP && camera.position.distanceToSquared(this.prevCamPos) > 100.0;
    if (!this.hasPrevVP || jumped) {
      this.prevViewProj.copy(tmpCurrVP);
      this.hasPrevVP = true;
    }
    this.prevCamPos.copy(camera.position);

    const invU = this.uniforms.get('uInvCurrViewProj')?.value as THREE.Matrix4 | undefined;
    if (invU) invU.copy(tmpInvCurrVP);
    const prevU = this.uniforms.get('uPrevViewProj')?.value as THREE.Matrix4 | undefined;
    if (prevU) prevU.copy(this.prevViewProj);

    // Save current VP for next frame
    this.prevViewProj.copy(tmpCurrVP);

    // Track hero rally car screen footprint & distance so chassis stays tack-sharp
    car.getWorldPosition(tmpCarPos);
    tmpCarPos.y += 0.42;
    const carDist = camera.position.distanceTo(tmpCarPos);
    const distU = this.uniforms.get('uCarDist');
    if (distU) distU.value = carDist;
    // Scale radial footprint inversely with camera distance (matches closer chase cam & hood/bumper)
    const radU = this.uniforms.get('uCarMaskRadius');
    if (radU) radU.value = THREE.MathUtils.clamp(0.95 / Math.max(2.2, carDist), 0.12, 0.24);

    tmpProj.copy(tmpCarPos).project(camera);
    const inFront = tmpProj.z >= -1.0 && tmpProj.z <= 1.0;
    const centerUv = this.uniforms.get('uCarCenterUv')?.value as THREE.Vector2 | undefined;
    if (centerUv) {
      if (inFront) {
        centerUv.set(
          THREE.MathUtils.clamp(tmpProj.x * 0.5 + 0.5, 0.12, 0.88),
          THREE.MathUtils.clamp(tmpProj.y * 0.5 + 0.5, 0.12, 0.88),
        );
      } else {
        centerUv.set(0.5, 0.42);
      }
    }

    const aspectU = this.uniforms.get('uAspect');
    if (aspectU) aspectU.value = camera.aspect || 16 / 9;
    const nearU = this.uniforms.get('uCameraNear');
    if (nearU) nearU.value = camera.near;
    const farU = this.uniforms.get('uCameraFar');
    if (farU) farU.value = camera.far;

    this.frameCounter = (this.frameCounter + 1) % 64;
    const seedU = this.uniforms.get('uFrameSeed');
    if (seedU) seedU.value = this.frameCounter;
  }
}
