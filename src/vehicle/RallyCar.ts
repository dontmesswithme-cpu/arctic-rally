import * as THREE from 'three';
import type JoltNS from 'jolt-physics/wasm';
import { LAYER_VEHICLE, type ImpactMaterial, type JoltManager } from '@physics/JoltManager';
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
  isSolidHit: boolean;
  material: ImpactMaterial;
  contactPoint: THREE.Vector3; // valid synchronously inside callback (zero GC)
  contactNormal: THREE.Vector3; // outward normal pointing toward car
  relativeSpeed: number; // m/s
}

interface QueuedContact {
  px: number;
  py: number;
  pz: number;
  nx: number;
  ny: number;
  nz: number;
  relSpeed: number;
  approach: number;
  isPersisted: boolean;
  material: ImpactMaterial;
}

const WHEEL_POSITIONS = [
  { x: 0.78, y: 0.36, z: 1.31 }, // FL (+X is left when +Y up, +Z forward; hardpoint at strut top)
  { x: -0.78, y: 0.36, z: 1.31 }, // FR
  { x: 0.78, y: 0.36, z: -1.31 }, // RL
  { x: -0.78, y: 0.36, z: -1.31 }, // RR
] as const;

const GEAR_RATIOS = [3.65, 2.38, 1.68, 1.25, 0.96, 0.78];
const BASE_MAX_TORQUE = 580; // Punchy Asphalt 8 arcade acceleration
const BASE_MAX_RPM = 8200;

// Pre-allocated math scratch objects for zero hot-loop allocations
const tmpPos = new THREE.Vector3();
const tmpVel = new THREE.Vector3();
const tmpFwd = new THREE.Vector3();
const tmpRight = new THREE.Vector3();
const tmpQuat = new THREE.Quaternion();
const WORLD_UP = new THREE.Vector3(0, 1, 0);

/**
 * Heavyweight Jolt WASM Rally Car tuned with Asphalt 8: Airborne style arcade-drift handling:
 * - High straight-line stability + ultra-snappy steering response
 * - Tap brake (S) or handbrake (Space) while steering -> controllable speed-carrying drift
 * - Auto counter-steer/yaw limiter prevents spinouts; boost or straightening snaps cleanly out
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
  private readonly contactListener: JoltNS.ContactListenerJS;
  private readonly collisionTester: JoltNS.VehicleCollisionTesterCastCylinder;
  private readonly joltWheelRight: JoltNS.Vec3;
  private readonly joltWheelUp: JoltNS.Vec3;
  private readonly dragForceVec: JoltNS.Vec3;
  private readonly assistTorqueVec: JoltNS.Vec3;
  private readonly knockImpulseVec: JoltNS.Vec3;
  private readonly knockPointVec: JoltNS.RVec3;
  private readonly myBodyIdKey: number;
  private readonly contactQueue: QueuedContact[] = Array.from({ length: 16 }, () => ({
    px: 0, py: 0, pz: 0,
    nx: 0, ny: 0, nz: 0,
    relSpeed: 0,
    approach: 0,
    isPersisted: false,
    material: 'concrete' as ImpactMaterial,
  }));
  private contactQueueCount = 0;
  private lastSolidImpactMs = 0;
  private lastScrapeFxMs = 0;
  private readonly evtContactPoint = new THREE.Vector3();
  private readonly evtContactNormal = new THREE.Vector3();
  private readonly evtPayload: CollisionImpactEvent = {
    strength: 0,
    isLanding: false,
    isWallScrape: false,
    isSolidHit: false,
    material: 'concrete',
    contactPoint: this.evtContactPoint,
    contactNormal: this.evtContactNormal,
    relativeSpeed: 0,
  };
  private readonly wheelSurfaces: [SurfaceId, SurfaceId, SurfaceId, SurfaceId] = [0, 0, 0, 0];
  private readonly wheelTemps = [0, 0, 0, 0];

  private readonly prevPos = new THREE.Vector3();
  private readonly currPos = new THREE.Vector3();
  private readonly prevQuat = new THREE.Quaternion();
  private readonly currQuat = new THREE.Quaternion();
  private readonly prevSusLen = [0.38, 0.38, 0.38, 0.38];
  private readonly currSusLen = [0.38, 0.38, 0.38, 0.38];
  private readonly prevSteer = [0, 0, 0, 0];
  private readonly currSteer = [0, 0, 0, 0];
  private readonly prevSpin = [0, 0, 0, 0];
  private readonly currSpin = [0, 0, 0, 0];
  private readonly wheelSpinAccum = [0, 0, 0, 0];
  private readonly tmpWheelLocal = new THREE.Vector3();
  private readonly tmpSteerQuat = new THREE.Quaternion();
  private readonly tmpSpinQuat = new THREE.Quaternion();
  private readonly WHEEL_X_AXIS = new THREE.Vector3(1, 0, 0);

  private steeringAssistEnabled = true;
  private isDrifting = false;
  private driftDir = 0; // -1 = right, +1 = left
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
    customRig?: HeroCarRig,
  ) {
    const { Jolt, physicsSystem, bodyInterface } = jolt;
    this.spawnPos.set(spawnPos.x, spawnPos.y, spawnPos.z);
    this.spawnYaw = spawnYaw;

    this.rig = customRig ?? buildHeroCarMesh();
    scene.add(this.rig.root);

    // Build chassis shape: 4.30 (L) x 0.88 (H) x 1.88 (W) shifted +0.30 m Y so bottom sits at -0.19 m
    // (matching the -0.215 m rocker panels so wheels tuck cleanly inside the fender arches)
    const hullHalf = new Jolt.Vec3(0.94, 0.44, 2.15);
    const hullBoxSettings = new Jolt.BoxShapeSettings(hullHalf, 0.05);
    Jolt.destroy(hullHalf);

    const hullShift = new Jolt.Vec3(0.0, 0.30, 0.0);
    const idQuat = Jolt.Quat.prototype.sIdentity();
    const rtSettings = new Jolt.RotatedTranslatedShapeSettings(hullShift, idQuat, hullBoxSettings);
    const rtResult = rtSettings.Create();
    const shiftedHull = rtResult.Get();
    shiftedHull.AddRef();
    rtResult.Clear();
    Jolt.destroy(rtSettings); // Owns RefConst to hullBoxSettings and frees it automatically (refCount 1 -> 0)
    Jolt.destroy(hullShift);

    const comOffset = new Jolt.Vec3(0.0, -0.35, 0.08);
    const chassisShape = new Jolt.OffsetCenterOfMassShape(shiftedHull, comOffset);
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
    jolt.registry.trackRefTarget(shiftedHull, false);

    // Build VehicleConstraintSettings (use .Set on embedded Vec3s to avoid 22 WASM heap leaks!)
    const vcSettings = new Jolt.VehicleConstraintSettings();
    vcSettings.mUp.Set(0, 1, 0);
    vcSettings.mForward.Set(0, 0, 1);
    vcSettings.mMaxPitchRollAngle = Math.PI * 0.42;

    const wheelArray = vcSettings.mWheels;
    for (let i = 0; i < 4; i++) {
      const wp = WHEEL_POSITIONS[i];
      const isFront = i < 2;
      const ws = new Jolt.WheelSettingsWV();
      ws.mPosition.Set(wp.x, wp.y, wp.z);
      ws.mSuspensionDirection.Set(0, -1, 0);
      ws.mSteeringAxis.Set(0, 1, 0);
      ws.mWheelUp.Set(0, 1, 0);
      ws.mWheelForward.Set(0, 0, 1);

      ws.mRadius = 0.34;
      ws.mWidth = 0.24;
      ws.mSuspensionMinLength = 0.18;
      ws.mSuspensionMaxLength = 0.48; // 0.30 m travel (resting ~0.41 m -> hub Y≈-0.05 m inside arch)
      ws.mSuspensionPreloadLength = 0.0;

      // Spring F 1.75 Hz / R 1.65 Hz, damping 0.58 (calibrated for 1,380 kg WRC stance)
      ws.mSuspensionSpring.mFrequency = isFront ? 1.75 : 1.65;
      ws.mSuspensionSpring.mDamping = 0.58;

      ws.mInertia = 0.9;
      ws.mAngularDamping = 0.2;
      ws.mMaxSteerAngle = isFront ? (34 * Math.PI) / 180 : 0;

      // Normalized slip curves (scaled dynamically per surface in OnTireMaxImpulseCallback)
      ws.mLongitudinalFriction.Clear();
      ws.mLongitudinalFriction.AddPoint(0.0, 0.0);
      ws.mLongitudinalFriction.AddPoint(0.08, 1.0);
      ws.mLongitudinalFriction.AddPoint(0.25, 0.98);
      ws.mLongitudinalFriction.AddPoint(1.0, 0.90);

      ws.mLateralFriction.Clear();
      ws.mLateralFriction.AddPoint(0.0, 0.0);
      ws.mLateralFriction.AddPoint(4.0, 1.0);
      ws.mLateralFriction.AddPoint(12.0, 1.0);
      ws.mLateralFriction.AddPoint(25.0, 0.96);
      ws.mLateralFriction.AddPoint(45.0, 0.88);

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
    // Jolt expects normalized RPM in [0, 1] (rpm / mMaxRPM), NOT raw RPM!
    eng.mNormalizedTorque.Clear();
    eng.mNormalizedTorque.AddPoint(0.0, 0.65);
    eng.mNormalizedTorque.AddPoint(0.32, 0.86);
    eng.mNormalizedTorque.AddPoint(0.58, 1.0);
    eng.mNormalizedTorque.AddPoint(0.83, 0.92);
    eng.mNormalizedTorque.AddPoint(0.95, 0.72);
    eng.mNormalizedTorque.AddPoint(1.0, 0.62);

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
    // (-1, 0, 0) aligns Jolt's wheel-local frame to identity with +Y up / +Z forward and outward-facing rims
    this.joltWheelRight = new Jolt.Vec3(-1, 0, 0);
    this.joltWheelUp = new Jolt.Vec3(0, 1, 0);
    this.dragForceVec = new Jolt.Vec3(0, 0, 0);
    this.assistTorqueVec = new Jolt.Vec3(0, 0, 0);
    this.knockImpulseVec = new Jolt.Vec3(0, 0, 0);
    this.knockPointVec = new Jolt.RVec3(0, 0, 0);
    this.myBodyIdKey = this.bodyId.GetIndexAndSequenceNumber();

    // Wire Jolt ContactListenerJS to capture exact world-space manifold points, normals & materials.
    // All body impulses & callbacks are queued here and drained safely in snapshotPostStep() outside Jolt.Step().
    const enqueueContact = (
      inBody1: number,
      inBody2: number,
      inManifold: number,
      isPersisted: boolean,
    ): void => {
      if (this.contactQueueCount >= this.contactQueue.length) return;
      const b1 = Jolt.wrapPointer(inBody1, Jolt.Body);
      const b2 = Jolt.wrapPointer(inBody2, Jolt.Body);
      const k1 = b1.GetID().GetIndexAndSequenceNumber();
      const k2 = b2.GetID().GetIndexAndSequenceNumber();
      const isCar1 = k1 === this.myBodyIdKey;
      const isCar2 = k2 === this.myBodyIdKey;
      if (!isCar1 && !isCar2) return;

      const manifold = Jolt.wrapPointer(inManifold, Jolt.ContactManifold);
      const wn = manifold.get_mWorldSpaceNormal();
      // Jolt mWorldSpaceNormal points from Body1 toward Body2; flip if car is Body1 so normal points outward toward car
      const sign = isCar1 ? -1 : 1;
      const nx = wn.GetX() * sign;
      const ny = wn.GetY() * sign;
      const nz = wn.GetZ() * sign;

      // Ignore flat road / ground floor contacts so driving over bumps never triggers crash juice
      if (Math.abs(ny) > 0.72) return;

      const cp = isCar1
        ? manifold.GetWorldSpaceContactPointOn2(0)
        : manifold.GetWorldSpaceContactPointOn1(0);

      const carBody = isCar1 ? b1 : b2;
      const cv = carBody.GetLinearVelocity();
      const vx = cv.GetX();
      const vy = cv.GetY();
      const vz = cv.GetZ();
      const approach = -(vx * nx + vy * ny + vz * nz);
      const tangentSq = Math.max(0, vx * vx + vy * vy + vz * vz - approach * approach);
      const tangentSpeed = Math.sqrt(tangentSq);

      const otherKey = isCar1 ? k2 : k1;
      const material = this.jolt.getBodyMaterial(otherKey);
      const relSpeed = isPersisted ? Math.max(approach, tangentSpeed) : Math.max(approach, tangentSpeed * 0.6);
      if (relSpeed < (isPersisted ? 3.0 : 1.6)) return;

      const slot = this.contactQueue[this.contactQueueCount++];
      slot.px = cp.GetX();
      slot.py = cp.GetY();
      slot.pz = cp.GetZ();
      slot.nx = nx;
      slot.ny = ny;
      slot.nz = nz;
      slot.relSpeed = relSpeed;
      slot.approach = Math.max(0, approach);
      slot.isPersisted = isPersisted;
      slot.material = material;
    };

    const contactListener = new Jolt.ContactListenerJS();
    contactListener.OnContactValidate = () => Jolt.ValidateResult_AcceptAllContactsForThisBodyPair;
    contactListener.OnContactAdded = (inBody1, inBody2, inManifold) => {
      enqueueContact(inBody1, inBody2, inManifold, false);
    };
    contactListener.OnContactPersisted = (inBody1, inBody2, inManifold) => {
      enqueueContact(inBody1, inBody2, inManifold, true);
    };
    contactListener.OnContactRemoved = () => {};
    this.contactListener = contactListener;
    physicsSystem.SetContactListener(contactListener);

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
      this.prevSusLen[i] = 0.38;
      this.currSusLen[i] = 0.38;
      this.prevSteer[i] = 0;
      this.currSteer[i] = 0;
      this.prevSpin[i] = 0;
      this.currSpin[i] = 0;
      this.wheelSpinAccum[i] = 0;
    }

    this.boost.reset();
    const eng = this.controller.GetEngine();
    eng.mMaxTorque = BASE_MAX_TORQUE;
    eng.mMaxRPM = BASE_MAX_RPM;
    eng.SetCurrentRPM(eng.mMinRPM);
    this.controller.GetTransmission().Set(0, 0);
    this.controller.SetDriverInput(0, 0, 0, 0);
    this.lastGear = 1;
    this.contactQueueCount = 0;
    this.lastInput.throttle = 0;
    this.lastInput.brake = 0;
    this.lastInput.steer = 0;
    this.lastInput.handbrake = false;
    this.lastInput.boost = false;
    this.telemetry.speedKmh = 0;
    this.telemetry.rpm = eng.mMinRPM;
    this.telemetry.gear = 1;
    this.telemetry.driftAngleDeg = 0;
    this.telemetry.heat = 0;
    this.telemetry.isBoosting = false;
    this.telemetry.isOverheated = false;
    this.telemetry.airborne = false;
    this.smoothedSteer = 0;
    this.isDrifting = false;
    this.driftDir = 0;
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

    // Cache previous physics pose & wheel state for smooth render interpolation
    this.prevPos.copy(this.currPos);
    this.prevQuat.copy(this.currQuat);
    for (let i = 0; i < 4; i++) {
      this.prevSusLen[i] = this.currSusLen[i];
      this.prevSteer[i] = this.currSteer[i];
      this.prevSpin[i] = this.currSpin[i];
      const w = this.constraint.GetWheel(i);
      // Integrate spin monotonically so wheels never snap backwards across +/- PI
      this.wheelSpinAccum[i] += w.GetAngularVelocity() * dt;
    }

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
        this.evtContactPoint.copy(tmpPos);
        this.evtContactPoint.y -= 0.42;
        this.evtContactNormal.set(0, 1, 0);
        this.evtPayload.strength = strength;
        this.evtPayload.isLanding = true;
        this.evtPayload.isWallScrape = false;
        this.evtPayload.isSolidHit = false;
        this.evtPayload.material = 'snow';
        this.evtPayload.relativeSpeed = Math.abs(tmpVel.y);
        this.impactCallback(this.evtPayload);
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
      this.evtContactPoint.copy(tmpPos).addScaledVector(tmpFwd, -2.0);
      this.evtContactNormal.copy(tmpFwd).negate();
      this.evtPayload.strength = 0.9;
      this.evtPayload.isLanding = false;
      this.evtPayload.isWallScrape = true;
      this.evtPayload.isSolidHit = false;
      this.evtPayload.material = 'metal';
      this.evtPayload.relativeSpeed = 12;
      this.impactCallback(this.evtPayload);
    }

    // Apply boost torque & RPM ceiling dynamically
    const engine = this.controller.GetEngine();
    engine.mMaxTorque = BASE_MAX_TORQUE * boostState.torqueMultiplier;
    engine.mMaxRPM = BASE_MAX_RPM * boostState.rpmCeilingMultiplier;

    // Speed-sensitive steer curve: snappy 36 deg low speed -> tight 14 deg at 180+ km/h
    const speedT = THREE.MathUtils.clamp(speedKmh / 180, 0, 1);
    const maxSteerFactor = THREE.MathUtils.lerp(1.0, 14 / 36, speedT);
    const rawSteer = this.lastInput.steer; // +1 = left, -1 = right
    const targetSteer = -rawSteer * maxSteerFactor; // Jolt right is +1

    // Asphalt 8 snappy keyboard steering ramp (instant response & crisp self-center, zero floaty lag)
    const steerDelta = targetSteer - this.smoothedSteer;
    const isReturning =
      Math.abs(targetSteer) < Math.abs(this.smoothedSteer) ||
      Math.sign(targetSteer) !== Math.sign(this.smoothedSteer);
    const maxStep = (isReturning ? 11.0 : 8.5) * dt;
    this.smoothedSteer += Math.max(-maxStep, Math.min(maxStep, steerDelta));

    // Asphalt 8 Brake-to-Drift / Handbrake-to-Drift state machine (FORWARD motion only — never triggers in reverse!)
    const forwardKmh = forwardSpeed * 3.6;
    const brakeHeld = this.lastInput.brake > 0.25;
    const handbrakeHeld = this.lastInput.handbrake;
    const boostCancels = boostState.isBoosting && Math.abs(rawSteer) < 0.25;
    if (
      !this.isDrifting &&
      groundedCount >= 2 &&
      Math.abs(rawSteer) > 0.25 &&
      ((brakeHeld && forwardKmh > 42) || (handbrakeHeld && forwardKmh > 28))
    ) {
      this.isDrifting = true;
      this.driftDir = Math.sign(rawSteer);
    } else if (
      this.isDrifting &&
      (forwardKmh < 22 ||
        groundedCount === 0 ||
        boostCancels ||
        (!brakeHeld && !handbrakeHeld && Math.abs(rawSteer) < 0.15) ||
        (Math.abs(rawSteer) < 0.1 && this.lastInput.throttle < 0.1))
    ) {
      this.isDrifting = false;
      this.driftDir = 0;
    } else if (this.isDrifting && Math.abs(rawSteer) > 0.5 && Math.sign(rawSteer) !== this.driftDir) {
      // Allow crisp drift direction transitions in S-curves
      this.driftDir = Math.sign(rawSteer);
    }

    let driftAngleDeg = 0;
    const slipRad = forwardKmh > 12 ? Math.atan2(lateralSpeed, Math.max(2, forwardSpeed)) : 0;
    driftAngleDeg = THREE.MathUtils.radToDeg(slipRad);

    // Counter-steer stabilization: tmpRight (+X) is car-LEFT, yawing left gives slipRad < 0,
    // Jolt SetDriverInput uses +1 = RIGHT, so counter-steer sign is -slipRad!
    let assistSteer = 0;
    if (this.steeringAssistEnabled && groundedCount >= 2 && forwardKmh > 18) {
      if (this.isDrifting) {
        assistSteer = THREE.MathUtils.clamp(-slipRad * 0.16, -0.18, 0.18);
      } else if (Math.abs(slipRad) > 0.08) {
        assistSteer = THREE.MathUtils.clamp(-slipRad * 0.42, -0.34, 0.34);
      }
    }

    const finalRight = THREE.MathUtils.clamp(this.smoothedSteer + assistSteer, -1, 1);

    // Handle forward / reverse with clean speed-gated hysteresis on W / S (no dead-band!)
    let fwdInput = this.lastInput.throttle * boostState.throttleCap;
    let brakeInput = this.lastInput.brake;
    if (this.isDrifting) {
      if (this.lastInput.throttle > 0.1 && !boostState.isOverheated) {
        fwdInput = Math.max(fwdInput, 0.85 * boostState.throttleCap);
        brakeInput = 0;
      } else {
        // Respect braking/coasting intent during drift instead of forcing full throttle!
        brakeInput = brakeInput * 0.55;
      }
    } else if (brakeInput > 0.1) {
      if (forwardSpeed > 0.8) {
        fwdInput = 0; // Service brake while moving forward
      } else {
        fwdInput = -brakeInput; // Engage Reverse once stopped / rolling slowly
        brakeInput = 0;
      }
    } else if (fwdInput > 0.1 && forwardSpeed < -1.2) {
      brakeInput = fwdInput; // Brake before shifting forward
      fwdInput = 0;
    }

    this.controller.SetDriverInput(
      fwdInput,
      finalRight,
      brakeInput,
      this.isDrifting ? 0.0 : handbrakeHeld ? 1.0 : 0.0,
    );

    // Aerodynamic drag, downforce, and Asphalt 8 arcade grip / drift-assist forces
    if (speedMs > 0.2) {
      const aeroDrag = 0.32 * speedMs * speedMs;
      const rollingDrag = groundedCount > 0 ? 120 * avgDrag * Math.min(speedMs, 10) * 0.25 : 0;
      const totalDrag = aeroDrag + rollingDrag;
      const invSpeed = -totalDrag / speedMs;
      // Progressive downforce keeps tires planted over crests & high-speed sweeps
      const downforce = groundedCount > 0 ? -Math.min(18000, 1.35 * speedMs * speedMs) : 0;
      this.dragForceVec.Set(tmpVel.x * invSpeed, tmpVel.y * invSpeed * 0.2 + downforce, tmpVel.z * invSpeed);
      bodyInterface.AddForce(this.bodyId, this.dragForceVec, Jolt.EActivation_Activate);
    }

    if (groundedCount >= 2 && speedKmh > 14) {
      if (this.isDrifting) {
        // Carry speed cleanly through the bend & nudge car smoothly into a controlled tail-out drift
        const desiredYawRate = this.driftDir * THREE.MathUtils.lerp(1.45, 0.98, speedT);
        const yawErr = desiredYawRate - bav.GetY();
        this.assistTorqueVec.Set(0, yawErr * 4200, 0);
        bodyInterface.AddTorque(this.bodyId, this.assistTorqueVec, Jolt.EActivation_Activate);

        // Mild forward drift-retention thrust only while player is on throttle & not overheated
        if (this.lastInput.throttle > 0.1 && !boostState.isOverheated) {
          const holdThrust = 2100 * (1 - speedT * 0.25);
          this.dragForceVec.Set(tmpFwd.x * holdThrust, 0, tmpFwd.z * holdThrust);
          bodyInterface.AddForce(this.bodyId, this.dragForceVec, Jolt.EActivation_Activate);
        }
      } else {
        // High-grip rail-like lateral damping on straights & non-drift corners (eliminates mushy snow sliding)
        const latKill = -lateralSpeed * 3800 * (this.steeringAssistEnabled ? 1.0 : 0.45);
        this.dragForceVec.Set(tmpRight.x * latKill, 0, tmpRight.z * latKill);
        bodyInterface.AddForce(this.bodyId, this.dragForceVec, Jolt.EActivation_Activate);

        // Crisp turn-in assist & anti-spin yaw damping when steering normally
        const yawTarget = rawSteer * THREE.MathUtils.lerp(1.55, 0.88, speedT);
        const yawErr = yawTarget - bav.GetY();
        this.assistTorqueVec.Set(0, yawErr * 2800, 0);
        bodyInterface.AddTorque(this.bodyId, this.assistTorqueVec, Jolt.EActivation_Activate);
      }
    }

    // Keep body awake & add mild anti-flip damping on violent wall glances
    if (Math.abs(bav.GetX()) > 1.8 || Math.abs(bav.GetZ()) > 1.8) {
      this.assistTorqueVec.Set(-bav.GetX() * 1400, 0, -bav.GetZ() * 1400);
      bodyInterface.AddTorque(this.bodyId, this.assistTorqueVec, Jolt.EActivation_Activate);
    }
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
    const { bodyInterface } = this.jolt;
    const bp = this.body.GetPosition(); // Shape origin (already accounts for OffsetCenterOfMassShape)
    const bq = this.body.GetRotation();
    this.currPos.set(bp.GetX(), bp.GetY(), bp.GetZ());
    this.currQuat.set(bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW());
    for (let i = 0; i < 4; i++) {
      const w = this.constraint.GetWheel(i);
      this.currSusLen[i] = w.GetSuspensionLength();
      this.currSteer[i] = w.GetSteerAngle();
      this.currSpin[i] = this.wheelSpinAccum[i];
    }

    // Drain Jolt ContactListenerJS ring buffer safely outside solver step
    if (this.contactQueueCount > 0) {
      const nowMs = performance.now();
      let strongestIdx = -1;
      let strongestSpeed = 0;
      let scrapeIdx = -1;
      let scrapeSpeed = 0;

      for (let i = 0; i < this.contactQueueCount; i++) {
        const c = this.contactQueue[i];
        if (!c.isPersisted && c.relSpeed > strongestSpeed) {
          strongestSpeed = c.relSpeed;
          strongestIdx = i;
        } else if (c.isPersisted && c.relSpeed > scrapeSpeed) {
          scrapeSpeed = c.relSpeed;
          scrapeIdx = i;
        }
      }

      if (strongestIdx >= 0 && nowMs - this.lastSolidImpactMs > 110) {
        const c = this.contactQueue[strongestIdx];
        this.lastSolidImpactMs = nowMs;

        // AAA collision knockback: real lever-arm impulse (r x J) using Jolt AddImpulse(J, point)
        // Gives authentic nose deflection & chassis roll away from the obstacle without flipping or dead-stopping.
        const mass = 1380; // Match chassis mMass
        const stiffness =
          c.material === 'metal' || c.material === 'concrete'
            ? 0.34
            : c.material === 'rock'
              ? 0.30
              : c.material === 'wood'
                ? 0.24
                : 0.14;
        const reboundDeltaV = Math.min(10.5, Math.max(0, c.approach * stiffness));
        if (reboundDeltaV > 0.65) {
          const nyClamped = THREE.MathUtils.clamp(c.ny, -0.05, 0.12);
          const nLen = Math.max(0.001, Math.hypot(c.nx, nyClamped, c.nz));
          const ix = (c.nx / nLen) * reboundDeltaV * mass;
          const iy = (nyClamped / nLen) * reboundDeltaV * mass * 0.4;
          const iz = (c.nz / nLen) * reboundDeltaV * mass;
          this.knockImpulseVec.Set(ix, iy, iz);
          // Shift vertical lever arm toward CoM so glancing hits deflect in yaw/roll, not wild pitch flips
          const comY = this.body.GetCenterOfMassPosition().GetY();
          this.knockPointVec.Set(c.px, THREE.MathUtils.lerp(comY, c.py, 0.35), c.pz);
          bodyInterface.AddImpulse(this.bodyId, this.knockImpulseVec, this.knockPointVec);
        }

        if (this.impactCallback) {
          const strength = THREE.MathUtils.clamp(c.relSpeed / 26, 0.12, 1.0);
          this.evtContactPoint.set(c.px, c.py, c.pz);
          this.evtContactNormal.set(c.nx, c.ny, c.nz);
          this.evtPayload.strength = strength;
          this.evtPayload.isLanding = false;
          this.evtPayload.isWallScrape = false;
          this.evtPayload.isSolidHit = true;
          this.evtPayload.material = c.material;
          this.evtPayload.relativeSpeed = c.relSpeed;
          this.impactCallback(this.evtPayload);
        }
      } else if (scrapeIdx >= 0 && nowMs - this.lastScrapeFxMs > 65) {
        const c = this.contactQueue[scrapeIdx];
        this.lastScrapeFxMs = nowMs;
        if (this.impactCallback) {
          const strength = THREE.MathUtils.clamp(c.relSpeed / 38, 0.08, 0.65);
          this.evtContactPoint.set(c.px, c.py, c.pz);
          this.evtContactNormal.set(c.nx, c.ny, c.nz);
          this.evtPayload.strength = strength;
          this.evtPayload.isLanding = false;
          this.evtPayload.isWallScrape = true;
          this.evtPayload.isSolidHit = false;
          this.evtPayload.material = c.material;
          this.evtPayload.relativeSpeed = c.relSpeed;
          this.impactCallback(this.evtPayload);
        }
      }

      this.contactQueueCount = 0;
    }
  }

  /** Applies a continuous world-space force at a world point (e.g., water buoyancy & bow wave drag). */
  applyForceAtPoint(
    fx: number,
    fy: number,
    fz: number,
    px: number,
    py: number,
    pz: number,
  ): void {
    if (this.disposed) return;
    this.knockImpulseVec.Set(fx, fy, fz);
    this.knockPointVec.Set(px, py, pz);
    this.jolt.bodyInterface.AddForce(
      this.bodyId,
      this.knockImpulseVec,
      this.knockPointVec,
      this.jolt.Jolt.EActivation_Activate,
    );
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

    // Smoothly interpolate all 4 wheel hubs in the SAME interpolated chassis frame as the body:
    // - zero un-interpolated wheel jitter/snapping against fenders on 60/120/144 Hz screens
    // - Brake_Caliper stays fixed on the knuckle (`wheels[i]`), never spins with the tire
    // - Tire/Rim/Rotor rotate monotonically inside `wheelSpins[i]` around local +X (zero +/-PI wrap snap)
    for (let i = 0; i < 4; i++) {
      const wp = WHEEL_POSITIONS[i];
      const susLen = this.prevSusLen[i] + (this.currSusLen[i] - this.prevSusLen[i]) * alpha;
      const steerAngle = this.prevSteer[i] + (this.currSteer[i] - this.prevSteer[i]) * alpha;
      const spinAngle = this.prevSpin[i] + (this.currSpin[i] - this.prevSpin[i]) * alpha;

      this.tmpWheelLocal.set(wp.x, wp.y - susLen, wp.z).applyQuaternion(tmpQuat).add(tmpPos);
      this.tmpSteerQuat.setFromAxisAngle(WORLD_UP, steerAngle);

      const knuckle = this.rig.wheels[i];
      knuckle.position.copy(this.tmpWheelLocal);
      knuckle.quaternion.copy(tmpQuat).multiply(this.tmpSteerQuat);

      const spinGroup = this.rig.wheelSpins?.[i];
      if (spinGroup) {
        this.tmpSpinQuat.setFromAxisAngle(this.WHEEL_X_AXIS, spinAngle);
        spinGroup.quaternion.copy(this.tmpSpinQuat);
      } else {
        this.tmpSpinQuat.setFromAxisAngle(this.WHEEL_X_AXIS, spinAngle);
        knuckle.quaternion.multiply(this.tmpSpinQuat);
      }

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

  /** Live physics body position (use inside fixedUpdate / lap / respawn queries). */
  getPhysicsPosition(out: THREE.Vector3): THREE.Vector3 {
    const p = this.body.GetPosition();
    return out.set(p.GetX(), p.GetY(), p.GetZ());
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
    physicsSystem.SetContactListener(null as unknown as JoltNS.ContactListener);
    this.constraint.Release();
    this.collisionTester.Release();
    Jolt.destroy(this.contactListener);
    Jolt.destroy(this.stepListener);
    Jolt.destroy(this.tireCallbacks);
    Jolt.destroy(this.joltWheelRight);
    Jolt.destroy(this.joltWheelUp);
    Jolt.destroy(this.dragForceVec);
    Jolt.destroy(this.assistTorqueVec);
    Jolt.destroy(this.knockImpulseVec);
    Jolt.destroy(this.knockPointVec);
    this.rig.root.removeFromParent();
    this.rig.dispose();
  }
}
