import initJolt from 'jolt-physics/wasm';
import type JoltNS from 'jolt-physics/wasm';
import joltWasmUrl from 'jolt-physics/jolt-physics.wasm.wasm?url';

export type JoltType = typeof JoltNS;

export const LAYER_NON_MOVING = 0;
export const LAYER_MOVING = 1;
export const LAYER_VEHICLE = 2;
export const LAYER_SENSOR = 3;
export const NUM_OBJECT_LAYERS = 4;

const BP_NON_MOVING = 0;
const BP_MOVING = 1;
const NUM_BP_LAYERS = 2;

export type ImpactMaterial = 'concrete' | 'wood' | 'metal' | 'rock' | 'snow';

export interface RigidBodyHandle {
  bodyId: JoltNS.BodyID;
  body: JoltNS.Body;
}

/**
 * Enforces JoltPhysics.js Emscripten heap lifecycle rules:
 * - Rigid bodies: RemoveBody + DestroyBody via BodyInterface (never Jolt.destroy(body))
 * - RefTarget (Shapes, Settings): AddRef() / Release()
 * - Plain Emscripten heap objects: Jolt.destroy(obj)
 */
export class JoltDisposableRegistry {
  private readonly bodies: JoltNS.BodyID[] = [];
  private readonly refTargets: Array<{ Release(): void }> = [];
  private readonly plainObjects: unknown[] = [];

  constructor(
    private readonly Jolt: JoltType,
    private readonly bodyInterface: JoltNS.BodyInterface,
  ) {}

  trackBody(bodyId: JoltNS.BodyID): JoltNS.BodyID {
    this.bodies.push(bodyId);
    return bodyId;
  }

  trackRefTarget<T extends { AddRef(): void; Release(): void }>(obj: T, addRef = false): T {
    if (addRef) obj.AddRef();
    this.refTargets.push(obj);
    return obj;
  }

  trackPlain<T>(obj: T): T {
    this.plainObjects.push(obj);
    return obj;
  }

  disposeAll(): void {
    for (let i = this.bodies.length - 1; i >= 0; i--) {
      const id = this.bodies[i];
      if (this.bodyInterface.IsAdded(id)) {
        this.bodyInterface.RemoveBody(id);
      }
      this.bodyInterface.DestroyBody(id);
    }
    this.bodies.length = 0;

    for (let i = this.refTargets.length - 1; i >= 0; i--) {
      this.refTargets[i].Release();
    }
    this.refTargets.length = 0;

    for (let i = this.plainObjects.length - 1; i >= 0; i--) {
      this.Jolt.destroy(this.plainObjects[i]);
    }
    this.plainObjects.length = 0;
  }
}

export class JoltManager {
  readonly Jolt: JoltType;
  readonly joltInterface: JoltNS.JoltInterface;
  readonly physicsSystem: JoltNS.PhysicsSystem;
  readonly bodyInterface: JoltNS.BodyInterface;
  readonly registry: JoltDisposableRegistry;
  readonly bpLayerInterface: JoltNS.BroadPhaseLayerInterface;
  readonly objectVsBpFilter: JoltNS.ObjectVsBroadPhaseLayerFilter;
  readonly objectLayerPairFilter: JoltNS.ObjectLayerPairFilter;
  readonly bodyMaterials = new Map<number, ImpactMaterial>();

  private readonly settings: JoltNS.JoltSettings;
  private disposed = false;

  private constructor(Jolt: JoltType) {
    this.Jolt = Jolt;

    const settings = new Jolt.JoltSettings();
    settings.mMaxBodies = 4096;
    settings.mMaxBodyPairs = 4096;
    settings.mMaxContactConstraints = 4096;

    const objectFilter = new Jolt.ObjectLayerPairFilterTable(NUM_OBJECT_LAYERS);
    // NON_MOVING collides with MOVING and VEHICLE
    objectFilter.EnableCollision(LAYER_NON_MOVING, LAYER_MOVING);
    objectFilter.EnableCollision(LAYER_NON_MOVING, LAYER_VEHICLE);
    // MOVING collides with MOVING, VEHICLE, and SENSOR
    objectFilter.EnableCollision(LAYER_MOVING, LAYER_MOVING);
    objectFilter.EnableCollision(LAYER_MOVING, LAYER_VEHICLE);
    objectFilter.EnableCollision(LAYER_MOVING, LAYER_SENSOR);
    // VEHICLE collides with VEHICLE and SENSOR
    objectFilter.EnableCollision(LAYER_VEHICLE, LAYER_VEHICLE);
    objectFilter.EnableCollision(LAYER_VEHICLE, LAYER_SENSOR);

    const bpNonMoving = new Jolt.BroadPhaseLayer(BP_NON_MOVING);
    const bpMoving = new Jolt.BroadPhaseLayer(BP_MOVING);

    const bpInterface = new Jolt.BroadPhaseLayerInterfaceTable(NUM_OBJECT_LAYERS, NUM_BP_LAYERS);
    bpInterface.MapObjectToBroadPhaseLayer(LAYER_NON_MOVING, bpNonMoving);
    bpInterface.MapObjectToBroadPhaseLayer(LAYER_MOVING, bpMoving);
    bpInterface.MapObjectToBroadPhaseLayer(LAYER_VEHICLE, bpMoving);
    bpInterface.MapObjectToBroadPhaseLayer(LAYER_SENSOR, bpMoving);

    Jolt.destroy(bpNonMoving);
    Jolt.destroy(bpMoving);

    const objVsBp = new Jolt.ObjectVsBroadPhaseLayerFilterTable(
      bpInterface,
      NUM_BP_LAYERS,
      objectFilter,
      NUM_OBJECT_LAYERS,
    );

    settings.mObjectLayerPairFilter = objectFilter;
    settings.mBroadPhaseLayerInterface = bpInterface;
    settings.mObjectVsBroadPhaseLayerFilter = objVsBp;

    this.settings = settings;
    this.objectLayerPairFilter = objectFilter;
    this.bpLayerInterface = bpInterface;
    this.objectVsBpFilter = objVsBp;

    this.joltInterface = new Jolt.JoltInterface(settings);
    this.physicsSystem = this.joltInterface.GetPhysicsSystem();
    this.bodyInterface = this.physicsSystem.GetBodyInterface();
    this.registry = new JoltDisposableRegistry(Jolt, this.bodyInterface);

    // Gravity matches real-world meters/s^2 (+Y up)
    const gravity = new Jolt.Vec3(0, -9.81, 0);
    this.physicsSystem.SetGravity(gravity);
    Jolt.destroy(gravity);
  }

  static async create(): Promise<JoltManager> {
    const Jolt = await initJolt({
      locateFile: () => joltWasmUrl,
    });
    return new JoltManager(Jolt);
  }

  step(deltaTime: number, collisionSteps = 2): void {
    if (this.disposed) return;
    this.joltInterface.Step(deltaTime, collisionSteps);
  }

  getFreeMemoryBytes(): number {
    return this.joltInterface.sGetFreeMemory();
  }

  getTotalMemoryBytes(): number {
    return this.joltInterface.sGetTotalMemory();
  }

  getActiveBodyCount(): number {
    return this.physicsSystem.GetNumActiveBodies(this.Jolt.EBodyType_RigidBody);
  }

  getBodyMaterial(bodyIdKey: number): ImpactMaterial {
    return this.bodyMaterials.get(bodyIdKey) ?? 'snow';
  }

  createStaticBox(
    halfExtents: { x: number; y: number; z: number },
    position: { x: number; y: number; z: number },
    friction = 0.7,
    restitution = 0.0,
    layer = LAYER_NON_MOVING,
    rotation?: { x: number; y: number; z: number; w: number },
    material: ImpactMaterial = 'concrete',
  ): RigidBodyHandle {
    const { Jolt, bodyInterface } = this;
    const he = new Jolt.Vec3(halfExtents.x, halfExtents.y, halfExtents.z);
    const shape = new Jolt.BoxShape(he, 0.02);
    shape.AddRef();
    Jolt.destroy(he);

    const pos = new Jolt.RVec3(position.x, position.y, position.z);
    const rot = rotation
      ? new Jolt.Quat(rotation.x, rotation.y, rotation.z, rotation.w)
      : Jolt.Quat.prototype.sIdentity();

    const bcs = new Jolt.BodyCreationSettings(
      shape,
      pos,
      rot,
      Jolt.EMotionType_Static,
      layer,
    );
    bcs.mFriction = friction;
    bcs.mRestitution = restitution;

    const body = bodyInterface.CreateBody(bcs);
    Jolt.destroy(bcs);
    Jolt.destroy(pos);
    if (rotation) Jolt.destroy(rot);
    if (!body) {
      shape.Release();
      throw new Error('Jolt CreateBody returned null (mMaxBodies exceeded)');
    }
    const bodyId = body.GetID();
    bodyInterface.AddBody(bodyId, Jolt.EActivation_DontActivate);
    this.bodyMaterials.set(bodyId.GetIndexAndSequenceNumber(), material);

    this.registry.trackBody(bodyId);
    this.registry.trackRefTarget(shape, false);

    return { bodyId, body };
  }

  createDynamicBox(
    halfExtents: { x: number; y: number; z: number },
    position: { x: number; y: number; z: number },
    massKg = 100,
    friction = 0.65,
    restitution = 0.12,
    layer = LAYER_MOVING,
    material: ImpactMaterial = 'metal',
  ): RigidBodyHandle {
    const { Jolt, bodyInterface } = this;
    const he = new Jolt.Vec3(halfExtents.x, halfExtents.y, halfExtents.z);
    const shape = new Jolt.BoxShape(he, 0.02);
    shape.AddRef();
    Jolt.destroy(he);

    const pos = new Jolt.RVec3(position.x, position.y, position.z);
    const rot = Jolt.Quat.prototype.sIdentity();

    const bcs = new Jolt.BodyCreationSettings(
      shape,
      pos,
      rot,
      Jolt.EMotionType_Dynamic,
      layer,
    );
    bcs.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
    bcs.mMassPropertiesOverride.mMass = massKg;
    bcs.mFriction = friction;
    bcs.mRestitution = restitution;

    const body = bodyInterface.CreateBody(bcs);
    Jolt.destroy(bcs);
    Jolt.destroy(pos);
    if (!body) {
      shape.Release();
      throw new Error('Jolt CreateBody returned null (mMaxBodies exceeded)');
    }
    const bodyId = body.GetID();
    bodyInterface.AddBody(bodyId, Jolt.EActivation_Activate);
    this.bodyMaterials.set(bodyId.GetIndexAndSequenceNumber(), material);

    this.registry.trackBody(bodyId);
    this.registry.trackRefTarget(shape, false);

    return { bodyId, body };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.registry.disposeAll();
    // JoltInterface destructor already frees objectVsBpFilter, bpLayerInterface, and objectLayerPairFilter.
    this.Jolt.destroy(this.joltInterface);
    this.Jolt.destroy(this.settings);
  }
}
