import * as THREE from 'three';
import { SURFACE_IDS } from '@world/SectorTypes';
import type { RallyCar } from './RallyCar';

export type CameraMode = 'chase' | 'hood' | 'bumper';

const MODE_ORDER: readonly CameraMode[] = ['chase', 'hood', 'bumper'];

/** Smooth 1D gradient noise (Perlin-style cubic Hermite lattice) — zero allocations, zero robotic sine repetition. */
function hash1(n: number): number {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return (s - Math.floor(s)) * 2.0 - 1.0;
}

function smoothNoise1D(x: number, seed: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3.0 - 2.0 * f);
  const g0 = hash1(i + seed * 57.0);
  const g1 = hash1(i + 1 + seed * 57.0);
  return g0 + (g1 - g0) * u;
}

function fbmNoise1D(t: number, seed: number): number {
  return smoothNoise1D(t, seed) * 0.65 + smoothNoise1D(t * 2.13 + 11.4, seed + 7.0) * 0.35;
}

/**
 * Analytical damped harmonic oscillator (Ryan Juckett method).
 * Completely frame-rate independent; supports underdamped bounce (zeta < 1) for authentic mass recoil.
 */
interface Spring1D {
  x: number;
  v: number;
}

function stepSpring(s: Spring1D, omega: number, zeta: number, dt: number): void {
  if (dt <= 0) return;
  const f = 1.0 + 2.0 * dt * zeta * omega;
  const oo = omega * omega;
  const hoo = dt * oo;
  const hhoo = dt * hoo;
  const detInv = 1.0 / (f + hhoo);
  const detX = f * s.x + dt * s.v;
  const detV = s.v - hoo * s.x;
  s.x = detX * detInv;
  s.v = detV * detInv;
}

// Zero-allocation scratch math
const carPos = new THREE.Vector3();
const carQuat = new THREE.Quaternion();
const carVel = new THREE.Vector3();
const carFwd = new THREE.Vector3();
const carUp = new THREE.Vector3();
const velDir = new THREE.Vector3();
const desiredPos = new THREE.Vector3();
const lookTarget = new THREE.Vector3();
const localOffset = new THREE.Vector3();
const camRight = new THREE.Vector3();
const camUp = new THREE.Vector3();
const camFwd = new THREE.Vector3();
const recoilWorld = new THREE.Vector3();
const tmpInvQuat = new THREE.Quaternion();
const tmpLocalNormal = new THREE.Vector3();
const shakeRotEuler = new THREE.Euler(0, 0, 0, 'YXZ');
const shakeQuat = new THREE.Quaternion();

/**
 * AAA Rally Camera Rig combining:
 * 1. Squirrel Eiserloh trauma^2 noise shake (GDC 2016) across 6 axes (pos + pitch/yaw/roll)
 * 2. Analytical damped harmonic oscillator springs (Ryan Juckett) for directional impact recoil & chassis roll kick
 * 3. Speed & terrain-surface coupled micro-rumble (smooth ice vs choppy deep snow vs asphalt)
 * 4. Non-accumulating offsets so the camera always returns crisply to center
 */
export class CameraRig {
  private modeIndex = 0;
  private readonly currentPos = new THREE.Vector3(0, 4, -8);
  private readonly currentLook = new THREE.Vector3(0, 1, 0);
  private readonly smoothedDir = new THREE.Vector3(0, 0, 1);

  private trauma = 0;
  private noiseTime = 0;
  private currentFov = 62;
  private initialized = false;
  private lastCarQuat = new THREE.Quaternion();

  // Analytical springs for directional recoil (camera local space: X=right, Y=up, Z=back)
  private readonly posX: Spring1D = { x: 0, v: 0 };
  private readonly posY: Spring1D = { x: 0, v: 0 };
  private readonly posZ: Spring1D = { x: 0, v: 0 };
  // Rotational kick springs (radians)
  private readonly rotPitch: Spring1D = { x: 0, v: 0 };
  private readonly rotYaw: Spring1D = { x: 0, v: 0 };
  private readonly rotRoll: Spring1D = { x: 0, v: 0 };
  // Dynamic FOV punch spring (degrees)
  private readonly fovSpring: Spring1D = { x: 0, v: 0 };

  constructor(private readonly camera: THREE.PerspectiveCamera) {}

  getMode(): CameraMode {
    return MODE_ORDER[this.modeIndex];
  }

  cycleMode(): CameraMode {
    this.modeIndex = (this.modeIndex + 1) % MODE_ORDER.length;
    this.initialized = false;
    return this.getMode();
  }

  /** Adds scalar trauma (e.g., breakable hit, blowout, micro-scrape). Squared internally for natural punch & tail. */
  addShake(amount: number): void {
    this.trauma = Math.min(1.0, this.trauma + amount);
  }

  /**
   * Directional AAA impact recoil: kicks positional & rotational damped springs along the true contact normal.
   * Hitting a barrier on your left jolts the camera right + rolls away from the wall + compresses FOV slightly.
   */
  addImpactImpulse(
    strength: number,
    worldNormal: THREE.Vector3,
    isLanding: boolean,
    isSolidHit: boolean,
  ): void {
    const s = THREE.MathUtils.clamp(strength, 0.08, 1.0);
    this.trauma = Math.min(1.0, this.trauma + s * (isSolidHit ? 0.85 : isLanding ? 0.65 : 0.35));

    // Convert outward contact normal into camera-local axes (Right, Up, Forward)
    tmpInvQuat.copy(this.lastCarQuat).invert();
    tmpLocalNormal.copy(worldNormal).applyQuaternion(tmpInvQuat).normalize();

    if (isLanding) {
      // Heavy landing compresses suspension -> camera dips down sharply, nose pitches slightly, recovers smoothly
      this.posY.v -= 4.2 * s;
      this.rotPitch.v -= 0.95 * s;
      this.fovSpring.v -= 14.0 * s;
      return;
    }

    const impulseMag = isSolidHit ? 6.8 * s : 2.8 * s;
    // tmpLocalNormal.x is car-LEFT (+X), while camera local right is screen-RIGHT: negate X so hits deflect away from the wall!
    const rightNormal = -tmpLocalNormal.x;
    this.posX.v += rightNormal * impulseMag;
    this.posY.v += Math.min(2.2, Math.max(-2.6, tmpLocalNormal.y * impulseMag * 0.65 - 1.2 * s));
    this.posZ.v -= tmpLocalNormal.z * impulseMag * 0.85;

    // Rotational kick (roll away from side hit, pitch kick on head-on)
    this.rotRoll.v += rightNormal * 1.45 * s;
    this.rotPitch.v += tmpLocalNormal.z * 0.85 * s;
    this.rotYaw.v -= rightNormal * 0.55 * s;
    if (isSolidHit) {
      this.fovSpring.v -= 18.0 * s;
    }
  }

  snapToCar(car: RallyCar): void {
    car.getWorldPosition(carPos);
    car.getWorldQuaternion(carQuat);
    this.lastCarQuat.copy(carQuat);
    carFwd.set(0, 0, 1).applyQuaternion(carQuat).normalize();
    this.smoothedDir.copy(carFwd);
    const mode = this.getMode();
    if (mode === 'hood') {
      localOffset.set(0, 0.96, 0.72).applyQuaternion(carQuat);
      this.currentPos.copy(carPos).add(localOffset);
      this.currentLook.copy(carPos).addScaledVector(carFwd, 24);
      this.currentLook.y += 0.55;
    } else if (mode === 'bumper') {
      localOffset.set(0, 0.36, 2.24).applyQuaternion(carQuat);
      this.currentPos.copy(carPos).add(localOffset);
      this.currentLook.copy(carPos).addScaledVector(carFwd, 28);
      this.currentLook.y += 0.25;
    } else {
      this.currentPos.copy(carPos).addScaledVector(carFwd, -4.5);
      this.currentPos.y += 1.72;
      this.currentLook.copy(carPos).addScaledVector(carFwd, 6.2);
      this.currentLook.y += 0.86;
    }
    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLook);
    this.trauma = 0;
    this.posX.x = this.posX.v = 0;
    this.posY.x = this.posY.v = 0;
    this.posZ.x = this.posZ.v = 0;
    this.rotPitch.x = this.rotPitch.v = 0;
    this.rotYaw.x = this.rotYaw.v = 0;
    this.rotRoll.x = this.rotRoll.v = 0;
    this.fovSpring.x = this.fovSpring.v = 0;
    this.initialized = true;
  }

  update(
    dt: number,
    car: RallyCar,
    sampleGroundY?: (x: number, z: number) => number,
  ): void {
    const safeDt = Number.isFinite(dt) ? Math.min(0.05, Math.max(0.0001, dt)) : 1 / 60;
    car.getWorldPosition(carPos);
    car.getWorldQuaternion(carQuat);
    car.getLinearVelocity(carVel);
    this.lastCarQuat.copy(carQuat);
    carFwd.set(0, 0, 1).applyQuaternion(carQuat).normalize();
    carUp.set(0, 1, 0).applyQuaternion(carQuat).normalize();

    const telem = car.getTelemetry();
    const speedT = THREE.MathUtils.clamp(telem.speedKmh / 195, 0, 1);

    // Step damped harmonic oscillator springs (underdamped zeta ~0.58-0.68 gives snappy natural mass feel)
    stepSpring(this.posX, 17.5, 0.56, safeDt);
    stepSpring(this.posY, 15.0, 0.58, safeDt);
    stepSpring(this.posZ, 16.0, 0.62, safeDt);
    stepSpring(this.rotPitch, 18.0, 0.60, safeDt);
    stepSpring(this.rotYaw, 16.0, 0.65, safeDt);
    stepSpring(this.rotRoll, 17.0, 0.54, safeDt);
    stepSpring(this.fovSpring, 14.0, 0.65, safeDt);

    const targetFov = telem.isBoosting ? 85 : THREE.MathUtils.lerp(62, 78, speedT);
    this.currentFov = THREE.MathUtils.damp(this.currentFov, targetFov, 5.5, safeDt);
    const effectiveFov = THREE.MathUtils.clamp(this.currentFov + this.fovSpring.x, 54, 92);
    if (Math.abs(this.camera.fov - effectiveFov) > 0.04) {
      this.camera.fov = effectiveFov;
      this.camera.updateProjectionMatrix();
    }

    // Decay trauma linearly; apply quadratically (trauma^2) so heavy impacts punch & fade smoothly
    this.trauma = Math.max(0, this.trauma - safeDt * 1.95);
    const shakeSq = this.trauma * this.trauma;

    // Continuous subtle surface-coupled vibration (choppy snow vs silky ice vs redline)
    let surfaceRough = 0;
    let grounded = 0;
    for (let i = 0; i < 4; i++) {
      const w = telem.wheels[i];
      if (!w.grounded) continue;
      grounded++;
      if (w.surfaceId === SURFACE_IDS.DEEP_POWDER) surfaceRough += 1.0;
      else if (w.surfaceId === SURFACE_IDS.PACKED_SNOW) surfaceRough += 0.45;
      else if (w.surfaceId === SURFACE_IDS.WET_TARMAC) surfaceRough += 0.22;
      else surfaceRough += 0.08;
    }
    const avgRough = grounded > 0 ? surfaceRough / grounded : 0;
    const roadRumble = avgRough * speedT * speedT * 0.022;
    const boostRumble = telem.isBoosting ? 0.018 + (telem.heat > 0.75 ? (telem.heat - 0.75) * 0.05 : 0) : 0;

    // Advance noise clock faster during high trauma so crashes feel taut & violent, calm while cruising
    this.noiseTime += safeDt * (9.5 + shakeSq * 22.0 + speedT * 6.5);

    const nX = fbmNoise1D(this.noiseTime, 1);
    const nY = fbmNoise1D(this.noiseTime, 2);
    const nZ = fbmNoise1D(this.noiseTime, 3);
    const nPitch = fbmNoise1D(this.noiseTime * 1.07, 4);
    const nYaw = fbmNoise1D(this.noiseTime * 0.93, 5);
    const nRoll = fbmNoise1D(this.noiseTime * 1.15, 6);

    const posAmp = shakeSq * 0.24 + roadRumble + boostRumble;
    const modeScale = this.getMode() === 'chase' ? 1.0 : 0.62;
    const offX = THREE.MathUtils.clamp((nX * posAmp + this.posX.x) * modeScale, -0.45, 0.45);
    const offY = THREE.MathUtils.clamp((nY * posAmp * 0.78 + this.posY.x) * modeScale, -0.38, 0.38);
    const offZ = THREE.MathUtils.clamp((nZ * posAmp * 0.55 + this.posZ.x) * modeScale, -0.42, 0.42);

    const rotAmp = shakeSq * 0.042 + roadRumble * 0.25;
    const pitchKick = THREE.MathUtils.clamp(nPitch * rotAmp + this.rotPitch.x, -0.09, 0.09);
    const yawKick = THREE.MathUtils.clamp(nYaw * rotAmp * 0.8 + this.rotYaw.x, -0.08, 0.08);
    const rollKick = THREE.MathUtils.clamp(nRoll * rotAmp * 1.35 + this.rotRoll.x, -0.11, 0.11);

    const mode = this.getMode();
    if (mode === 'hood') {
      localOffset.set(0, 0.96, 0.72).applyQuaternion(carQuat);
      this.camera.position.copy(carPos).add(localOffset);
      lookTarget.copy(carPos).addScaledVector(carFwd, 24).addScaledVector(carUp, 0.55);
      this.camera.lookAt(lookTarget);
    } else if (mode === 'bumper') {
      localOffset.set(0, 0.36, 2.24).applyQuaternion(carQuat);
      this.camera.position.copy(carPos).add(localOffset);
      lookTarget.copy(carPos).addScaledVector(carFwd, 28).addScaledVector(carUp, 0.25);
      this.camera.lookAt(lookTarget);
    } else {
      // Dynamic Chase camera with drift yaw lag
      const horizontalSpeed = Math.hypot(carVel.x, carVel.z);
      if (horizontalSpeed > 4.0) {
        velDir.set(carVel.x, 0, carVel.z).normalize();
        if (velDir.dot(carFwd) > 0.15) {
          desiredPos.copy(carFwd).multiplyScalar(0.55).addScaledVector(velDir, 0.45).normalize();
        } else {
          desiredPos.copy(carFwd);
        }
      } else {
        desiredPos.copy(carFwd);
      }
      desiredPos.y = 0;
      if (desiredPos.lengthSq() > 0.001) desiredPos.normalize();
      else desiredPos.set(0, 0, 1);

      if (!this.initialized) {
        this.smoothedDir.copy(desiredPos);
      } else {
        this.smoothedDir.lerp(desiredPos, 1 - Math.exp(-5.0 * safeDt));
        if (this.smoothedDir.lengthSq() < 1e-4) {
          this.smoothedDir.copy(desiredPos);
        } else {
          this.smoothedDir.normalize();
        }
      }

      const followDist = telem.isBoosting ? 5.45 : THREE.MathUtils.lerp(4.45, 5.10, speedT);
      const followHeight = THREE.MathUtils.lerp(1.68, 1.92, speedT);

      desiredPos.copy(carPos);
      desiredPos.x -= this.smoothedDir.x * followDist;
      desiredPos.z -= this.smoothedDir.z * followDist;
      desiredPos.y += followHeight;

      if (sampleGroundY) {
        const minY = sampleGroundY(desiredPos.x, desiredPos.z) + 0.65;
        if (desiredPos.y < minY) desiredPos.y = minY;
      }

      lookTarget.copy(carPos);
      lookTarget.x += carFwd.x * 6.2;
      lookTarget.z += carFwd.z * 6.2;
      lookTarget.y += 0.86;

      if (!this.initialized) {
        this.currentPos.copy(desiredPos);
        this.currentLook.copy(lookTarget);
        this.initialized = true;
      } else {
        const k = 1 - Math.exp(-8.5 * safeDt);
        this.currentPos.lerp(desiredPos, k);
        if (sampleGroundY) {
          const minCurY = sampleGroundY(this.currentPos.x, this.currentPos.z) + 0.55;
          if (this.currentPos.y < minCurY) this.currentPos.y = minCurY;
        }
        this.currentLook.lerp(lookTarget, 1 - Math.exp(-12.0 * safeDt));
      }

      this.camera.position.copy(this.currentPos);
      this.camera.lookAt(this.currentLook);
    }

    // Apply non-accumulating local translation recoil + rotational shake in the camera's own basis
    if (Math.abs(offX) + Math.abs(offY) + Math.abs(offZ) > 0.0002) {
      camRight.set(1, 0, 0).applyQuaternion(this.camera.quaternion);
      camUp.set(0, 1, 0).applyQuaternion(this.camera.quaternion);
      camFwd.set(0, 0, 1).applyQuaternion(this.camera.quaternion);
      recoilWorld
        .set(0, 0, 0)
        .addScaledVector(camRight, offX)
        .addScaledVector(camUp, offY)
        .addScaledVector(camFwd, offZ);
      this.camera.position.add(recoilWorld);
    }
    if (Math.abs(pitchKick) + Math.abs(yawKick) + Math.abs(rollKick) > 0.0001) {
      shakeRotEuler.set(pitchKick, yawKick, rollKick, 'YXZ');
      shakeQuat.setFromEuler(shakeRotEuler);
      this.camera.quaternion.multiply(shakeQuat);
    }
  }
}
