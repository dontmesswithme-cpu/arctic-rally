import * as THREE from 'three';
import type { RallyCar } from './RallyCar';

export type CameraMode = 'chase' | 'hood' | 'bumper';

const MODE_ORDER: readonly CameraMode[] = ['chase', 'hood', 'bumper'];

// Zero-allocation scratch vectors
const carPos = new THREE.Vector3();
const carQuat = new THREE.Quaternion();
const carVel = new THREE.Vector3();
const carFwd = new THREE.Vector3();
const velDir = new THREE.Vector3();
const desiredPos = new THREE.Vector3();
const lookTarget = new THREE.Vector3();
const localOffset = new THREE.Vector3();
const shakeOffset = new THREE.Vector3();

/**
 * Dynamic Rally Camera Rig (Phase 1 Spec §2.5):
 * - 3 modes toggled via C: Chase (default), Hood, Bumper
 * - Spring-damper follow with subtle drift yaw lag
 * - Dynamic FOV: 62 deg standstill -> 78 deg top speed -> 85 deg active boost
 * - Impulse-driven micro-shake on hard landings, scrapes, and redline heat
 */
export class CameraRig {
  private modeIndex = 0;
  private readonly currentPos = new THREE.Vector3(0, 4, -8);
  private readonly currentLook = new THREE.Vector3(0, 1, 0);
  private readonly smoothedDir = new THREE.Vector3(0, 0, 1);
  private shakeIntensity = 0;
  private currentFov = 62;
  private initialized = false;

  constructor(private readonly camera: THREE.PerspectiveCamera) {}

  getMode(): CameraMode {
    return MODE_ORDER[this.modeIndex];
  }

  cycleMode(): CameraMode {
    this.modeIndex = (this.modeIndex + 1) % MODE_ORDER.length;
    this.initialized = false;
    return this.getMode();
  }

  addShake(amount: number): void {
    this.shakeIntensity = Math.min(1.0, this.shakeIntensity + amount);
  }

  snapToCar(car: RallyCar): void {
    car.getWorldPosition(carPos);
    car.getWorldQuaternion(carQuat);
    carFwd.set(0, 0, 1).applyQuaternion(carQuat).normalize();
    this.smoothedDir.copy(carFwd);
    this.currentPos.copy(carPos).addScaledVector(carFwd, -6.8);
    this.currentPos.y += 2.75;
    this.currentLook.copy(carPos).addScaledVector(carFwd, 5.0);
    this.currentLook.y += 0.7;
    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLook);
    this.initialized = true;
  }

  update(dt: number, car: RallyCar): void {
    car.getWorldPosition(carPos);
    car.getWorldQuaternion(carQuat);
    car.getLinearVelocity(carVel);
    carFwd.set(0, 0, 1).applyQuaternion(carQuat).normalize();

    const telem = car.getTelemetry();
    const speedT = THREE.MathUtils.clamp(telem.speedKmh / 195, 0, 1);
    const targetFov = telem.isBoosting ? 85 : THREE.MathUtils.lerp(62, 78, speedT);
    this.currentFov = THREE.MathUtils.damp(this.currentFov, targetFov, 5.5, dt);
    if (Math.abs(this.camera.fov - this.currentFov) > 0.05) {
      this.camera.fov = this.currentFov;
      this.camera.updateProjectionMatrix();
    }

    // Decay impact shake and add subtle redline vibration
    this.shakeIntensity = Math.max(0, this.shakeIntensity - dt * 2.8);
    const redlineJitter = telem.heat >= 0.8 ? (telem.heat - 0.8) * 0.25 : 0;
    const totalShake = this.shakeIntensity + redlineJitter;
    if (totalShake > 0.001) {
      const mag = totalShake * 0.14;
      const t = performance.now() * 0.04;
      shakeOffset.set(Math.sin(t * 1.7) * mag, Math.cos(t * 2.3) * mag * 0.7, 0);
    } else {
      shakeOffset.set(0, 0, 0);
    }

    const mode = this.getMode();
    if (mode === 'hood') {
      localOffset.set(0, 0.96, 0.72).applyQuaternion(carQuat);
      this.camera.position.copy(carPos).add(localOffset).add(shakeOffset);
      lookTarget.copy(carPos).addScaledVector(carFwd, 24);
      lookTarget.y += 0.55;
      this.camera.lookAt(lookTarget);
      return;
    }

    if (mode === 'bumper') {
      localOffset.set(0, 0.36, 2.24).applyQuaternion(carQuat);
      this.camera.position.copy(carPos).add(localOffset).add(shakeOffset);
      lookTarget.copy(carPos).addScaledVector(carFwd, 28);
      lookTarget.y += 0.25;
      this.camera.lookAt(lookTarget);
      return;
    }

    // Dynamic Chase camera with subtle drift yaw lag
    const horizontalSpeed = Math.hypot(carVel.x, carVel.z);
    if (horizontalSpeed > 4.0) {
      velDir.set(carVel.x, 0, carVel.z).normalize();
      if (velDir.dot(carFwd) > 0.15) {
        // Blend 55% chassis heading + 45% velocity direction for juicy drift angles
        desiredPos.copy(carFwd).multiplyScalar(0.55).addScaledVector(velDir, 0.45).normalize();
      } else {
        desiredPos.copy(carFwd);
      }
    } else {
      desiredPos.copy(carFwd);
    }
    desiredPos.y = 0;
    if (desiredPos.lengthSq() > 0.001) desiredPos.normalize();

    if (!this.initialized) {
      this.smoothedDir.copy(desiredPos);
    } else {
      this.smoothedDir.lerp(desiredPos, 1 - Math.exp(-5.0 * dt)).normalize();
    }

    const followDist = telem.isBoosting ? 7.4 : THREE.MathUtils.lerp(6.4, 7.0, speedT);
    const followHeight = THREE.MathUtils.lerp(2.45, 2.85, speedT);

    desiredPos.copy(carPos);
    desiredPos.x -= this.smoothedDir.x * followDist;
    desiredPos.z -= this.smoothedDir.z * followDist;
    desiredPos.y += followHeight;

    lookTarget.copy(carPos);
    lookTarget.x += carFwd.x * 4.5;
    lookTarget.z += carFwd.z * 4.5;
    lookTarget.y += 0.72;

    if (!this.initialized) {
      this.currentPos.copy(desiredPos);
      this.currentLook.copy(lookTarget);
      this.initialized = true;
    } else {
      const k = 1 - Math.exp(-8.5 * dt);
      this.currentPos.lerp(desiredPos, k);
      this.currentLook.lerp(lookTarget, 1 - Math.exp(-12.0 * dt));
    }

    this.camera.position.copy(this.currentPos).add(shakeOffset);
    this.camera.lookAt(this.currentLook);
  }
}
