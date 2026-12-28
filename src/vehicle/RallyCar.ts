import * as THREE from 'three';
import type JoltNS from 'jolt-physics/wasm';
import { LAYER_VEHICLE, type JoltManager } from '@physics/JoltManager';
import { SURFACE_TABLE, type SurfaceGrid } from '@physics/SurfaceGrid';
import { SURFACE_IDS, type SurfaceId } from '@world/SectorTypes';
import type { InputSnapshot } from '@core/InputManager';
import type { VehicleInterface, VehicleTelemetry, WheelTelemetry } from './VehicleInterface';
import { BoostController } from './BoostController';
import { buildHeroCarMesh, type HeroCarRig } from './HeroCarMesh';

export interface CollisionImpactEvent {
  strength: number; // normalized 0..1
  isLanding: boolean;
  isWallScrape: boolean;
}

const WHEEL_POSITIONS = [
  { x: 0.82, y: -0.02, z: 1.31 }, // FL (+X is left when +Y up, +Z forward)
  { x: -0.82, y: -0.02, z: 1.31 }, // FR
  { x: 0.82, y: -0.02, z: -1.31 }, // RL
  { x: -0.82, y: -0.02, z: -1.31 }, // RR
] as const;

const GEAR_RATIOS = [3.45, 2.28, 1.62, 1.21, 0.94, 0.76];
const BASE_MAX_TORQUE = 460;
const BASE_MAX_RPM = 7800;

// Pre-allocated math scratch objects for zero hot-loop allocations
const tmpPos = new THREE.Vector3();
const tmpVel = new THREE.Vector3();
const tmpFwd = new THREE.Vector3();
const tmpRight = new THREE.Vector3();
const tmpQuat = new THREE.Quaternion();
const tmpMat = new THREE.Matrix4();
const tmpWheelPos = new THREE.Vector3();
const tmpWheelQuat = new THREE.Quaternion();
const tmpScale = new THREE.Vector3(1, 1, 1);
const WORLD_UP = new THREE.Vector3(0, 1, 0);

/**
 * Heavyweight Jolt WASM Rally Car using WheeledVehicleController (Phase 1 Spec §2.2).
 * Right-handed +Y up, +Z forward, -Z rear.
 */
export class RallyCar implements VehicleInterface {
  readonly rig: HeroCarRig;
  readonly body: JoltNS.Body;
  readonly bodyId: JoltNS.BodyID;
  readonly constraint: JoltNS.VehicleConstraint;
  readonly controller: JoltNS.WheeledVehicleController;
  readonly boost = new BoostController();

  private readonly stepListener: JoltNS.VehicleConstraintStepListener;
  private readonly tireCallbacks: JoltNS.WheeledVehicleControllerCallbacksJS;
  private readonly collisionTester: JoltNS.VehicleCollisionTesterCastCylinder;
  private readonly joltWheelRight: JoltNS.Vec3;
  private readonly joltWheelUp: JoltNS.Vec3;
  private readonly dragForceVec: JoltNS.Vec3;
  private readonly assistTorqueVec: JoltNS.Vec3;
  private readonly wheelSurfaces: [SurfaceId, SurfaceId, SurfaceId, SurfaceId] = [0, 0, 0, 0];
  private readonly wheelTemps = [0, 0, 0, 0];

  private readonly prevPos = new THREE.Vector3();
  private readonly currPos = new THREE.Vector3();
  private readonly prevQuat = new THREE.Quaternion();
  private readonly currQuat = new THREE.Quaternion();

  private steeringAssistEnabled = true;
  private lastInput: InputSnapshot = {
    throttle: 0,
    brake: 0,
    steer: 0,
    handbrake: false,
    boost: false,
    resetPressed: false,
    cameraPressed: false,
  };
  private smoothedSteer = 0;
  private lastGroundedCount = 4;
  private airtimeTimer = 0;
  private lastGear = 1;
  private shiftPopCallback: (() => void) | null = null;
  private impactCallback: ((evt: CollisionImpactEvent) => void) | null = null;

  private readonly wheelsTelemetry: WheelTelemetry[] = [
    { grounded: true, surfaceId: 0, slipRatio: 0, suspensionCompression: 0, brakeTorque: 0 },
    { grounded: true, surfaceId: 0, slipRatio: 0, suspensionCompression: 0, brakeTorque: 0 },
    { grounded: true, surfaceId: 0, slipRatio: 0, suspensionCompression: 0, brakeTorque: 0 },
    { grounded: true, surfaceId: 0, slipRatio: 0, suspensionCompression: 0, brakeTorque: 0 },
  ];

  private readonly telemetry: VehicleTelemetry = {
    speedKmh: 0,
    rpm: 1000,
    gear: 1,
    throttle: 0,
    brake: 0,
    steer: 0,
    heat: 0,
    isBoosting: false,
    isOverheated: false,
    airborne: false,
    driftAngleDeg: 0,
    wheels: this.wheelsTelemetry,
  };

  private spawnPos = new THREE.Vector3(0, 1.5, 0);
  private spawnYaw = 0;
  private disposed = false;

  constructor(
    private readonly jolt: JoltManager,
    private readonly surfaceGrid: SurfaceGrid,
    scene: THREE.Scene,
    spawnPos: { x: number; y: number; z: number } = { x: 0, y: 1.5, z: 0 },
    spawnYaw = 0,
  ) {
    const { Jolt, physicsSystem, bodyInterface } = jolt;
    this.spawnPos.set(spawnPos.x, spawnPos.y, spawnPos.z);
    this.spawnYaw = spawnYaw;

    this.rig = buildHeroCarMesh();
    scene.add(this.rig.root);

    // Build chassis shape: 4.35 (L) x 1.88 (W) x 1.28 (H) with lowered CoM offset (0, -0.32, +0.08)
    const hullHalf = new Jolt.Vec3(0.94, 0.56, 2.175);
    const hullBox = new Jolt.BoxShape(hullHalf, 0.08);
    hullBox.AddRef();
    Jolt.destroy(hullHalf);

    const comOffset = new Jolt.Vec3(0.0, -0.32, 0.08);
    const chassisShape = new Jolt.OffsetCenterOfMassShape(hullBox, comOffset);
    chassisShape.AddRef();
    Jolt.destroy(comOffset);

    const pos = new Jolt.RVec3(spawnPos.x, spawnPos.y, spawnPos.z);
    tmpQuat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), spawnYaw);
    const rot = new Jolt.Quat(tmpQuat.x, tmpQuat.y, tmpQuat.z, tmpQuat.w);

    const bcs = new Jolt.BodyCreationSettings(
      chassisShape,
      pos,
      rot,
      Jolt.EMotionType_Dynamic,
      LAYER_VEHICLE,
    );
    bcs.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
    bcs.mMassPropertiesOverride.mMass = 1380; // 1,380 kg curb weight
    bcs.mFriction = 0.45;
    bcs.mRestitution = 0.08;
    bcs.mLinearDamping = 0.04;
    bcs.mAngularDamping = 0.12;
    bcs.mAllowSleeping = false;

    this.body = bodyInterface.CreateBody(bcs);
    this.bodyId = this.body.GetID();
    bodyInterface.AddBody(this.bodyId, Jolt.EActivation_Activate);

    Jolt.destroy(bcs);
    Jolt.destroy(pos);
    Jolt.destroy(rot);

    // Track chassis allocations
    jolt.registry.trackBody(this.bodyId);
    jolt.registry.trackRefTarget(chassisShape, false);
    jolt.registry.trackRefTarget(hullBox, false);

    // Build VehicleConstraintSettings
    const vcSettings = new Jolt.VehicleConstraintSettings();
    vcSettings.mUp = new Jolt.Vec3(0, 1, 0);
    vcSettings.mForward = new Jolt.Vec3(0, 0, 1);
    vcSettings.mMaxPitchRollAngle = Math.PI * 0.42;

    const wheelArray = vcSettings.mWheels;
    for (let i = 0; i < 4; i++) {
      const wp = WHEEL_POSITIONS[i];
      const isFront = i < 2;
      const ws = new Jolt.WheelSettingsWV();
      ws.mPosition = new Jolt.Vec3(wp.x, wp.y, wp.z);
      ws.mSuspensionDirection = new Jolt.Vec3(0, -1, 0);
      ws.mSteeringAxis = new Jolt.Vec3(0, 1, 0);
      ws.mWheelUp = new Jolt.Vec3(0, 1, 0);
      ws.mWheelForward = new Jolt.Vec3(0, 0, 1);

      ws.mRadius = 0.34;
      ws.mWidth = 0.24;
      ws.mSuspensionMinLength = 0.18;
      ws.mSuspensionMaxLength = 0.53; // 0.35 m travel
      ws.mSuspensionPreloadLength = 0.06;

      // Spring F 2.10 Hz / R 1.95 Hz, damping 0.58
      ws.mSuspensionSpring.mFrequency = isFront ? 2.1 : 1.95;
      ws.mSuspensionSpring.mDamping = 0.58;

      ws.mInertia = 0.9;
      ws.mAngularDamping = 0.2;
      ws.mMaxSteerAngle = isFront ? (34 * Math.PI) / 180 : 0;

      // Normalized slip curves (scaled dynamically per surface in OnTireMaxImpulseCallback)
      ws.mLongitudinalFriction.Clear();
      ws.mLongitudinalFriction.AddPoint(0.0, 0.0);
      ws.mLongitudinalFriction.AddPoint(0.08, 1.0);
      ws.mLongitudinalFriction.AddPoint(0.25, 0.96);
      ws.mLongitudinalFriction.AddPoint(1.0, 0.84);

      ws.mLateralFriction.Clear();
      ws.mLateralFriction.AddPoint(0.0, 0.0);
      ws.mLateralFriction.AddPoint(5.0, 1.0);
      ws.mLateralFriction.AddPoint(18.0, 0.94);
      ws.mLateralFriction.AddPoint(45.0, 0.78);

      // Brake 2,600 Nm (65% F / 35% R), Handbrake 3,400 Nm (Rear)
      ws.mMaxBrakeTorque = isFront ? 2600 * 0.65 : 2600 * 0.35;
      ws.mMaxHandBrakeTorque = isFront ? 0 : 3400;

      wheelArray.push_back(ws);
    }

    // Anti-roll bars: Front 1,800 N/m, Rear 1,500 N/m
    const arbFront = new Jolt.VehicleAntiRollBar();
    arbFront.mLeftWheel = 0;
    arbFront.mRightWheel = 1;
    arbFront.mStiffness = 1800;
    vcSettings.mAntiRollBars.push_back(arbFront);

    const arbRear = new Jolt.VehicleAntiRollBar();
    arbRear.mLeftWheel = 2;
    arbRear.mRightWheel = 3;
    arbRear.mStiffness = 1500;
    vcSettings.mAntiRollBars.push_back(arbRear);

    // WheeledVehicleController settings
    const ctrlSettings = new Jolt.WheeledVehicleControllerSettings();
    const eng = ctrlSettings.mEngine;
    eng.mMinRPM = 1000;
    eng.mMaxRPM = BASE_MAX_RPM;
    eng.mMaxTorque = BASE_MAX_TORQUE;
    eng.mInertia = 0.25;
    eng.mAngularDamping = 0.32;
    eng.mNormalizedTorque.Clear();
    eng.mNormalizedTorque.AddPoint(1000, 0.65);
    eng.mNormalizedTorque.AddPoint(2600, 0.86);
    eng.mNormalizedTorque.AddPoint(4800, 1.0);
    eng.mNormalizedTorque.AddPoint(6800, 0.92);
    eng.mNormalizedTorque.AddPoint(7800, 0.72);
    eng.mNormalizedTorque.AddPoint(8800, 0.62);

    const trans = ctrlSettings.mTransmission;
    trans.mMode = Jolt.ETransmissionMode_Auto;
    trans.mGearRatios.clear();
    for (const r of GEAR_RATIOS) trans.mGearRatios.push_back(r);
    trans.mReverseGearRatios.clear();
    trans.mReverseGearRatios.push_back(-3.2);
    trans.mSwitchTime = 0.12;
    trans.mSwitchLatency = 0.12;
    trans.mClutchReleaseTime = 0.1;
    trans.mShiftUpRPM = 7000;
    trans.mShiftDownRPM = 3200;
    trans.mClutchStrength = 12.0;

    // AWD 40% Front / 60% Rear with limitedSlipRatio = 1.4
    ctrlSettings.mDifferentialLimitedSlipRatio = 1.4;
    ctrlSettings.mDifferentials.clear();

    const diffFront = new Jolt.VehicleDifferentialSettings();
    diffFront.mLeftWheel = 0;
    diffFront.mRightWheel = 1;
    diffFront.mDifferentialRatio = 4.1;
    diffFront.mLeftRightSplit = 0.5;
    diffFront.mLimitedSlipRatio = 1.4;
    diffFront.mEngineTorqueRatio = 0.4;
    ctrlSettings.mDifferentials.push_back(diffFront);

    const diffRear = new Jolt.VehicleDifferentialSettings();
    diffRear.mLeftWheel = 2;
    diffRear.mRightWheel = 3;
    diffRear.mDifferentialRatio = 4.1;
    diffRear.mLeftRightSplit = 0.5;
    diffRear.mLimitedSlipRatio = 1.4;
    diffRear.mEngineTorqueRatio = 0.6;
    ctrlSettings.mDifferentials.push_back(diffRear);

    vcSettings.mController = ctrlSettings;

    // Instantiate constraint
    this.constraint = new Jolt.VehicleConstraint(this.body, vcSettings);
    this.constraint.AddRef();

    this.collisionTester = new Jolt.VehicleCollisionTesterCastCylinder(LAYER_VEHICLE, 0.1);
    this.collisionTester.AddRef();
    this.constraint.SetVehicleCollisionTester(this.collisionTester);

    physicsSystem.AddConstraint(this.constraint);
    this.stepListener = new Jolt.VehicleConstraintStepListener(this.constraint);
    physicsSystem.AddStepListener(this.stepListener);

    this.controller = Jolt.castObject(this.constraint.GetController(), Jolt.WheeledVehicleController);

    // Per-wheel dynamic surface friction callback
    this.tireCallbacks = new Jolt.WheeledVehicleControllerCallbacksJS();
    this.tireCallbacks.OnTireMaxImpulseCallback = (
      inWheelIndex,
      outResultPtr,
      inSuspensionImpulse,
      inLongitudinalFriction,
      inLateralFriction,
      _inLongitudinalSlip,
      _inLateralSlip,
      _inDeltaTime,
    ) => {
      const out = Jolt.wrapPointer(outResultPtr, Jolt.TireMaxImpulseCallbackResult);
      const surf = SURFACE_TABLE[this.wheelSurfaces[inWheelIndex] ?? 0];
      out.mLongitudinalImpulse = surf.longGrip * inLongitudinalFriction * inSuspensionImpulse;
      out.mLateralImpulse = surf.latGrip * inLateralFriction * inSuspensionImpulse;
    };
    this.tireCallbacks.SetWheeledVehicleController(this.controller);

    // Pre-allocated Jolt scratch vectors
    this.joltWheelRight = new Jolt.Vec3(1, 0, 0);
    this.joltWheelUp = new Jolt.Vec3(0, 1, 0);
    this.dragForceVec = new Jolt.Vec3(0, 0, 0);
    this.assistTorqueVec = new Jolt.Vec3(0, 0, 0);

    // Cleanup settings wrapper (retained by constraint internally)
    Jolt.destroy(vcSettings);
    Jolt.destroy(arbFront);
    Jolt.destroy(arbRear);
    Jolt.destroy(diffFront);
    Jolt.destroy(diffRear);

    this.prevPos.copy(this.spawnPos);
    this.currPos.copy(this.spawnPos);
    this.prevQuat.copy(tmpQuat);
    this.currQuat.copy(tmpQuat);
    this.syncVisuals(1);
  }

  setInput(input: Readonly<InputSnapshot>): void {
    this.lastInput.throttle = input.throttle;
    this.lastInput.brake = input.brake;
    this.lastInput.steer = input.steer;
    this.lastInput.handbrake = input.handbrake;
    this.lastInput.boost = input.boost;
    this.lastInput.resetPressed = input.resetPressed;
    this.lastInput.cameraPressed = input.cameraPressed;
  }

  setSteeringAssist(enabled: boolean): void {
    this.steeringAssistEnabled = enabled;
  }

  isSteeringAssistEnabled(): boolean {
    return this.steeringAssistEnabled;
  }

  onShiftPop(cb: () => void): void {
    this.shiftPopCallback = cb;
  }

  onImpact(cb: (evt: CollisionImpactEvent) => void): void {
    this.impactCallback = cb;
  }

  setSpawn(pos: { x: number; y: number; z: number }, yaw: number): void {
    this.spawnPos.set(pos.x, pos.y, pos.z);
    this.spawnYaw = yaw;
  }

  teleport(pos: { x: number; y: number; z: number }, yaw: number): void {
    const { Jolt, bodyInterface } = this.jolt;
    const p = new Jolt.RVec3(pos.x, pos.y, pos.z);
    tmpQuat.setFromAxisAngle(WORLD_UP, yaw);
    const q = new Jolt.Quat(tmpQuat.x, tmpQuat.y, tmpQuat.z, tmpQuat.w);
    const zero = new Jolt.Vec3(0, 0, 0);

    bodyInterface.SetPositionAndRotation(this.bodyId, p, q, Jolt.EActivation_Activate);
    bodyInterface.SetLinearVelocity(this.bodyId, zero);
    bodyInterface.SetAngularVelocity(this.bodyId, zero);

    Jolt.destroy(p);
    Jolt.destroy(q);
    Jolt.destroy(zero);

    for (let i = 0; i < 4; i++) {
      const w = this.constraint.GetWheel(i);
      w.SetAngularVelocity(0);
      w.SetSteerAngle(0);
      this.wheelTemps[i] = 0;
    }

    this.boost.reset();
    this.smoothedSteer = 0;
    this.airtimeTimer = 0;
    this.lastGroundedCount = 4;
    this.prevPos.set(pos.x, pos.y, pos.z);
    this.currPos.set(pos.x, pos.y, pos.z);
    this.prevQuat.copy(tmpQuat);
    this.currQuat.copy(tmpQuat);
    this.syncVisuals(1);
  }

  reset(): void {
    this.teleport(this.spawnPos, this.spawnYaw);
  }

  fixedUpdate(dt: number): void {
    if (this.disposed) return;
    const { Jolt, bodyInterface } = this.jolt;

    // Cache previous physics pose for interpolation
    this.prevPos.copy(this.currPos);
    this.prevQuat.copy(this.currQuat);

    const bp = this.body.GetCenterOfMassPosition();
    const bq = this.body.GetRotation();
    const bv = this.body.GetLinearVelocity();
    const bav = this.body.GetAngularVelocity();

    tmpPos.set(bp.GetX(), bp.GetY(), bp.GetZ());
    tmpQuat.set(bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW());
    tmpVel.set(bv.GetX(), bv.GetY(), bv.GetZ());
    tmpFwd.set(0, 0, 1).applyQuaternion(tmpQuat);
    tmpRight.set(1, 0, 0).applyQuaternion(tmpQuat);

    const speedMs = tmpVel.length();
    const speedKmh = speedMs * 3.6;
    const forwardSpeed = tmpVel.dot(tmpFwd);
    const lateralSpeed = tmpVel.dot(tmpRight);

    // Sample per-wheel surface IDs and accumulate cooling / drag multipliers
    let coolingSum = 0;
    let dragSum = 0;
    let groundedCount = 0;
    let deepPowderWheels = 0;

    for (let i = 0; i < 4; i++) {
      const wheel = this.constraint.GetWheel(i);
      const hasContact = wheel.HasContact();
      const wt = this.wheelsTelemetry[i];
      wt.grounded = hasContact;

      if (hasContact) {
        groundedCount++;
        const cp = wheel.GetContactPosition();
        const sid = this.surfaceGrid.sampleSurfaceId(cp.GetX(), cp.GetZ());
        this.wheelSurfaces[i] = sid;
        wt.surfaceId = sid;
        const surf = SURFACE_TABLE[sid];
        coolingSum += surf.coolingMult;
        dragSum += surf.rollingDrag;
        if (sid === SURFACE_IDS.DEEP_POWDER) deepPowderWheels++;

        const wv = Jolt.castObject(wheel, Jolt.WheelWV);
        wt.slipRatio = Math.min(2.0, Math.hypot(wv.mLongitudinalSlip, wv.mLateralSlip * 0.1));
        wt.brakeTorque = wv.mBrakeImpulse;
      } else {
        const sid = this.surfaceGrid.sampleSurfaceId(tmpPos.x, tmpPos.z);
        this.wheelSurfaces[i] = sid;
        wt.surfaceId = sid;
        wt.slipRatio = 0;
        wt.brakeTorque = 0;
      }

      const suspLen = wheel.GetSuspensionLength();
      wt.suspensionCompression = THREE.MathUtils.clamp((0.53 - suspLen) / 0.35, 0, 1);

      // Update thermal brake rotor glow integrator
      const targetHeat = this.lastInput.brake > 0.1 && hasContact && speedKmh > 15 ? 1.0 : 0.0;
      const heatRate = targetHeat > this.wheelTemps[i] ? 0.9 : 0.35;
      this.wheelTemps[i] = THREE.MathUtils.clamp(
        this.wheelTemps[i] + (targetHeat > this.wheelTemps[i] ? heatRate : -heatRate) * dt,
        0,
        1,
      );
    }

    // Detect landing impacts
    if (this.lastGroundedCount === 0 && groundedCount > 0 && this.airtimeTimer > 0.25) {
      const strength = THREE.MathUtils.clamp(this.airtimeTimer * 0.85, 0.2, 1.0);
      if (this.impactCallback) {
        this.impactCallback({ strength, isLanding: true, isWallScrape: false });
      }
      this.airtimeTimer = 0;
    } else if (groundedCount === 0) {
      this.airtimeTimer += dt;
    } else {
      this.airtimeTimer = 0;
    }
    this.lastGroundedCount = groundedCount;

    const avgCooling = groundedCount > 0 ? coolingSum / groundedCount : 1.0;
    const avgDrag = groundedCount > 0 ? dragSum / groundedCount : 1.0;

    // Update Boost & Heat controller
    const boostState = this.boost.update(
      dt,
      this.lastInput.boost,
      this.lastInput.throttle,
      avgCooling,
      deepPowderWheels,
    );

    if (boostState.blowoutJustTriggered && this.impactCallback) {
      this.impactCallback({ strength: 0.9, isLanding: false, isWallScrape: true });
    }

    // Apply boost torque & RPM ceiling dynamically
    const engine = this.controller.GetEngine();
    engine.mMaxTorque = BASE_MAX_TORQUE * boostState.torqueMultiplier;
    engine.mMaxRPM = BASE_MAX_RPM * boostState.rpmCeilingMultiplier;

    // Speed-sensitive steer curve: 34 deg at low speed -> 11 deg at 180 km/h
    const speedT = THREE.MathUtils.clamp(speedKmh / 180, 0, 1);
    const maxSteerFactor = THREE.MathUtils.lerp(1.0, 11 / 34, speedT);
    const targetSteer = -this.lastInput.steer * maxSteerFactor; // Jolt right is +1

    // Linear keyboard steering ramp: 3.5 / s ramp-in, 5.0 / s self-centering
    const steerDelta = targetSteer - this.smoothedSteer;
    const isReturning = Math.abs(targetSteer) < Math.abs(this.smoothedSteer) || Math.sign(targetSteer) !== Math.sign(this.smoothedSteer);
    const maxStep = (isReturning ? 5.0 : 3.5) * dt;
    this.smoothedSteer += Math.max(-maxStep, Math.min(maxStep, steerDelta));

    // Subtle counter-steer assist when drifting cleanly on snow/ice
    let assistSteer = 0;
    let driftAngleDeg = 0;
    if (speedKmh > 18) {
      const slipRad = Math.atan2(lateralSpeed, Math.max(2, Math.abs(forwardSpeed)));
      driftAngleDeg = THREE.MathUtils.radToDeg(slipRad);
      if (this.steeringAssistEnabled && groundedCount >= 2 && Math.abs(slipRad) > 0.14) {
        assistSteer = THREE.MathUtils.clamp(slipRad * 0.28, -0.28, 0.28);
      }
    }

    const finalRight = THREE.MathUtils.clamp(this.smoothedSteer + assistSteer, -1, 1);

    // Handle forward / reverse with clean speed-gated hysteresis on W / S
    let fwdInput = this.lastInput.throttle * boostState.throttleCap;
    let brakeInput = this.lastInput.brake;
    if (brakeInput > 0.1) {
      if (forwardSpeed > 1.5) {
        fwdInput = 0; // Service brake while moving forward
      } else if (forwardSpeed < 0.5) {
        fwdInput = -brakeInput; // Engage Reverse once stopped / rolling slowly
        brakeInput = 0;
      }
    } else if (fwdInput > 0.1 && forwardSpeed < -1.5) {
      brakeInput = fwdInput; // Brake before shifting forward
      fwdInput = 0;
    }

    this.controller.SetDriverInput(
      fwdInput,
      finalRight,
      brakeInput,
      this.lastInput.handbrake ? 1.0 : 0.0,
    );

    // Rolling resistance + aerodynamic drag (zero-allocation AddForce)
    if (speedMs > 0.2) {
      const aeroDrag = 0.42 * speedMs * speedMs;
      const rollingDrag = groundedCount > 0 ? 185 * avgDrag * Math.min(speedMs, 10) * 0.28 : 0;
      const totalDrag = aeroDrag + rollingDrag;
      const invSpeed = -totalDrag / speedMs;
      this.dragForceVec.Set(tmpVel.x * invSpeed, tmpVel.y * invSpeed * 0.2, tmpVel.z * invSpeed);
      bodyInterface.AddForce(this.bodyId, this.dragForceVec, Jolt.EActivation_Activate);
    }

    // Subtle yaw damping assist at high slip angles to stop keyboard spinouts
    if (this.steeringAssistEnabled && groundedCount >= 2 && Math.abs(bav.GetY()) > 1.2) {
      const excessYaw = bav.GetY() - Math.sign(bav.GetY()) * 1.2;
      this.assistTorqueVec.Set(0, -excessYaw * 950, 0);
      bodyInterface.AddTorque(this.bodyId, this.assistTorqueVec, Jolt.EActivation_Activate);
    }

    // Keep body awake
    if (Math.abs(fwdInput) > 0.01) {
      bodyInterface.ActivateBody(this.bodyId);
    }

    // Update telemetry & detect gear shifts for anti-lag pops
    const trans = this.controller.GetTransmission();
    const rawGear = trans.GetCurrentGear();
    const displayGear =
      rawGear === 0 && forwardSpeed > 1.5 ? Math.max(1, this.lastGear) : rawGear;
    if (displayGear !== this.lastGear && displayGear > 1 && this.lastGear > 0 && fwdInput > 0.2) {
      if (this.shiftPopCallback) this.shiftPopCallback();
    }
    this.lastGear = displayGear;

    const t = this.telemetry;
    t.speedKmh = speedKmh;
    t.rpm = engine.GetCurrentRPM();
    t.gear = displayGear;
    t.throttle = this.lastInput.throttle * boostState.throttleCap;
    t.brake = this.lastInput.brake;
    t.steer = this.lastInput.steer;
    t.heat = boostState.heat;
    t.isBoosting = boostState.isBoosting;
    t.isOverheated = boostState.isOverheated;
    t.airborne = groundedCount === 0;
    t.driftAngleDeg = driftAngleDeg;
  }

  /** Called strictly after Jolt.Step() so render interpolation matches exact physics poses. */
  snapshotPostStep(): void {
    if (this.disposed) return;
    const bp = this.body.GetPosition(); // Shape origin (already accounts for OffsetCenterOfMassShape)
    const bq = this.body.GetRotation();
    this.currPos.set(bp.GetX(), bp.GetY(), bp.GetZ());
    this.currQuat.set(bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW());
  }

  syncVisuals(alpha: number): void {
    if (this.disposed) return;

    tmpPos.lerpVectors(this.prevPos, this.currPos, alpha);
    tmpQuat.slerpQuaternions(this.prevQuat, this.currQuat, alpha);

    // Visual chassis body transform aligned directly with Jolt shape origin
    this.rig.root.position.set(0, 0, 0);
    this.rig.root.quaternion.identity();
    this.rig.chassisBody.position.copy(tmpPos);
    this.rig.chassisBody.quaternion.copy(tmpQuat);

    // Sync all 4 wheel hub transforms from Jolt
    for (let i = 0; i < 4; i++) {
      const m = this.constraint.GetWheelWorldTransform(i, this.joltWheelRight, this.joltWheelUp);
      const c0 = m.GetColumn4(0);
      const c1 = m.GetColumn4(1);
      const c2 = m.GetColumn4(2);
      const c3 = m.GetColumn4(3);
      tmpMat.set(
        c0.GetX(), c1.GetX(), c2.GetX(), c3.GetX(),
        c0.GetY(), c1.GetY(), c2.GetY(), c3.GetY(),
        c0.GetZ(), c1.GetZ(), c2.GetZ(), c3.GetZ(),
        0, 0, 0, 1,
      );
      tmpMat.decompose(tmpWheelPos, tmpWheelQuat, tmpScale);
      const wg = this.rig.wheels[i];
      wg.position.copy(tmpWheelPos);
      wg.quaternion.copy(tmpWheelQuat);

      // Update brake rotor glow intensity
      this.rig.brakeRotors[i].emissiveIntensity = this.wheelTemps[i] * 3.8;
    }

    // Update taillight brake intensity
    this.rig.taillightMat.emissiveIntensity = this.lastInput.brake > 0.1 || this.lastInput.handbrake ? 3.2 : 0.8;

    // Update Phase 1 boost exhaust preview cones
    const boostOn = this.boost.state.isBoosting;
    const heat = this.boost.state.heat;
    for (const flame of this.rig.boostGlowMeshes) {
      const mat = flame.material as THREE.MeshBasicMaterial;
      if (boostOn) {
        mat.opacity = 0.72 + Math.sin(performance.now() * 0.05) * 0.18;
        mat.color.setHex(heat > 0.8 ? 0xff4fd8 : 0x38d9ff);
        flame.scale.set(1 + heat * 0.5, 1 + heat * 0.5, 0.8 + heat * 1.1);
      } else {
        mat.opacity = 0.0;
      }
    }
  }

  getWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.rig.chassisBody.position);
  }

  getWorldQuaternion(out: THREE.Quaternion): THREE.Quaternion {
    return out.copy(this.rig.chassisBody.quaternion);
  }

  getLinearVelocity(out: THREE.Vector3): THREE.Vector3 {
    const v = this.body.GetLinearVelocity();
    return out.set(v.GetX(), v.GetY(), v.GetZ());
  }

  getTelemetry(): VehicleTelemetry {
    return this.telemetry;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const { Jolt, physicsSystem } = this.jolt;
    physicsSystem.RemoveStepListener(this.stepListener);
    physicsSystem.RemoveConstraint(this.constraint);
    this.constraint.Release();
    this.collisionTester.Release();
    Jolt.destroy(this.stepListener);
    Jolt.destroy(this.tireCallbacks);
    Jolt.destroy(this.joltWheelRight);
    Jolt.destroy(this.joltWheelUp);
    Jolt.destroy(this.dragForceVec);
    Jolt.destroy(this.assistTorqueVec);
    this.rig.root.removeFromParent();
    this.rig.dispose();
  }
}
