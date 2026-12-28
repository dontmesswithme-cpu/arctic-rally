import * as THREE from 'three';
import { Effect, EffectAttribute } from 'postprocessing';
import { ShaderUniformBus } from '@rendering/ShaderUniformBus';
import type { RallyCar } from '@vehicle/RallyCar';

const MOTION_BLUR_FRAG = /* glsl */ `
  uniform float uMotionBlurEnabled;
  uniform float uBlurStrength;
  uniform vec2 uCarCenterUv;
  uniform vec2 uLateralOffset;
  uniform float uAspect;
  uniform float uCameraNear;
  uniform float uCameraFar;
  uniform float uCarMaskRadius;

  void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
    if (uMotionBlurEnabled < 0.5 || uBlurStrength <= 0.002) {
      outputColor = inputColor;
      return;
    }

    // Aspect-corrected radial distance from car chassis screen position
    vec2 diff = uv - uCarCenterUv;
    vec2 diffAspect = vec2(diff.x * uAspect, diff.y);
    float radialDist = length(diffAspect);

    // Dual protection mask: keep rally car chassis razor-sharp via radial + depth masking
    float radialMask = smoothstep(uCarMaskRadius, uCarMaskRadius + 0.28, radialDist);

    float rawD = readDepth(uv);
    float linearDepth = (uCameraNear * uCameraFar) / max(0.0001, uCameraFar - rawD * (uCameraFar - uCameraNear));
    float depthMask = smoothstep(6.2, 14.0, linearDepth);

    float mask = radialMask * mix(0.25, 1.0, depthMask);
    if (mask <= 0.004) {
      outputColor = inputColor;
      return;
    }

    // Radial zoom velocity vector + subtle drift yaw shear
    vec2 vel = (diff * 0.048 + uLateralOffset) * (uBlurStrength * mask);
    float velLen = length(vel);
    if (velLen < 0.0002) {
      outputColor = inputColor;
      return;
    }

    // Clamp max UV streak to keep high-speed boost legible
    const float maxVel = 0.036;
    if (velLen > maxVel) {
      vel *= (maxVel / velLen);
    }

    // 7-tap centered directional velocity blur reading inputBuffer (zero extra pass)
    vec3 accum = inputColor.rgb * 0.22;
    accum += texture2D(inputBuffer, clamp(uv - vel * 0.95, 0.001, 0.999)).rgb * 0.11;
    accum += texture2D(inputBuffer, clamp(uv - vel * 0.58, 0.001, 0.999)).rgb * 0.14;
    accum += texture2D(inputBuffer, clamp(uv - vel * 0.25, 0.001, 0.999)).rgb * 0.14;
    accum += texture2D(inputBuffer, clamp(uv + vel * 0.25, 0.001, 0.999)).rgb * 0.14;
    accum += texture2D(inputBuffer, clamp(uv + vel * 0.58, 0.001, 0.999)).rgb * 0.14;
    accum += texture2D(inputBuffer, clamp(uv + vel * 0.95, 0.001, 0.999)).rgb * 0.11;

    outputColor = vec4(accum, inputColor.a);
  }
`;

const tmpCarPos = new THREE.Vector3();
const tmpProj = new THREE.Vector3();

/**
 * Phase 2 Step 13: Velocity-Based Motion Blur merged directly into EffectPass.
 * Scales blur smoothly: 0.0 (<60 km/h) -> 0.45 (190 km/h) -> 0.70 (active Boost),
 * protecting the rally car chassis via radial + depth masking.
 */
export class VelocityMotionBlurEffect extends Effect {
  private smoothStrength = 0;
  private prevYaw = 0;
  private hasPrevYaw = false;
  private smoothLatOffset = 0;
  private readonly forwardTmp = new THREE.Vector3();

  constructor() {
    super('VelocityMotionBlurEffect', MOTION_BLUR_FRAG, {
      attributes: EffectAttribute.DEPTH,
      uniforms: new Map<string, THREE.Uniform<unknown>>([
        ['uMotionBlurEnabled', new THREE.Uniform(ShaderUniformBus.uMotionBlurEnabled.value)],
        ['uBlurStrength', new THREE.Uniform(0.0)],
        ['uCarCenterUv', new THREE.Uniform(new THREE.Vector2(0.5, 0.42))],
        ['uLateralOffset', new THREE.Uniform(new THREE.Vector2(0.0, 0.0))],
        ['uAspect', new THREE.Uniform(16 / 9)],
        ['uCameraNear', new THREE.Uniform(0.2)],
        ['uCameraFar', new THREE.Uniform(7500)],
        ['uCarMaskRadius', new THREE.Uniform(0.14)],
      ]),
    });
  }

  updateFromCar(dt: number, car: RallyCar, camera: THREE.PerspectiveCamera): void {
    const enabledU = this.uniforms.get('uMotionBlurEnabled');
    if (enabledU) enabledU.value = ShaderUniformBus.uMotionBlurEnabled.value;

    const vt = car.getTelemetry();
    const speedKmh = Math.abs(vt.speedKmh);

    // Spec ramp: 0.0 below 60 km/h -> 0.45 at 190 km/h -> 0.70 during active Boost
    const speedT = THREE.MathUtils.clamp((speedKmh - 60) / (190 - 60), 0, 1);
    let targetStrength = speedT * 0.45;
    if (vt.isBoosting) {
      targetStrength = Math.max(targetStrength, 0.55 + speedT * 0.15);
    }

    const rate = 1.0 - Math.exp(-8.0 * Math.max(0.001, dt));
    this.smoothStrength += (targetStrength - this.smoothStrength) * rate;

    const strengthU = this.uniforms.get('uBlurStrength');
    if (strengthU) strengthU.value = this.smoothStrength;

    // Project car center to screen UV to keep car chassis sharp
    car.getWorldPosition(tmpCarPos);
    tmpCarPos.y += 0.35;
    tmpProj.copy(tmpCarPos).project(camera);
    const inFront = tmpProj.z >= -1.0 && tmpProj.z <= 1.0;
    const centerUv = this.uniforms.get('uCarCenterUv')?.value as THREE.Vector2 | undefined;
    if (centerUv) {
      if (inFront) {
        centerUv.set(
          THREE.MathUtils.clamp(tmpProj.x * 0.5 + 0.5, 0.15, 0.85),
          THREE.MathUtils.clamp(tmpProj.y * 0.5 + 0.5, 0.15, 0.85),
        );
      } else {
        centerUv.set(0.5, 0.42);
      }
    }

    // Subtle lateral shear driven by camera yaw angular rate during drifts
    camera.getWorldDirection(this.forwardTmp);
    const yaw = Math.atan2(this.forwardTmp.x, this.forwardTmp.z);
    let yawVel = 0;
    if (this.hasPrevYaw && dt > 0.001) {
      let dy = yaw - this.prevYaw;
      if (dy > Math.PI) dy -= Math.PI * 2;
      if (dy < -Math.PI) dy += Math.PI * 2;
      yawVel = THREE.MathUtils.clamp(dy / dt, -3.0, 3.0);
    }
    this.prevYaw = yaw;
    this.hasPrevYaw = true;
    this.smoothLatOffset += (yawVel * 0.006 - this.smoothLatOffset) * rate;

    const latU = this.uniforms.get('uLateralOffset')?.value as THREE.Vector2 | undefined;
    if (latU) latU.set(this.smoothLatOffset, 0.0);

    const aspectU = this.uniforms.get('uAspect');
    if (aspectU) aspectU.value = camera.aspect || 16 / 9;
    const nearU = this.uniforms.get('uCameraNear');
    if (nearU) nearU.value = camera.near;
    const farU = this.uniforms.get('uCameraFar');
    if (farU) farU.value = camera.far;
  }
}
