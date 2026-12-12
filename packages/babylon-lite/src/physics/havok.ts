/**
 * Havok Physics V2 integration for Babylon Lite.
 *
 * Standalone-function API consistent with Lite conventions:
 * ```ts
 *   const world = await createHavokWorld(scene);
 *   setPhysicsGravity(world, { x: 0, y: -9.81, z: 0 });
 *   const agg = createPhysicsAggregate(world, sphere, PhysicsShapeType.SPHERE, { mass: 1 });
 * ```
 *
 * The WASM binary is loaded lazily on first call and cached for subsequent worlds.
 */

import type { Mat4, Vec3, Quat } from "../math/types.js";
import type { SceneNode } from "../scene/scene-node.js";
import type { SceneContext } from "../scene/scene-core.js";
import type { Mesh } from "../mesh/mesh.js";
import type { HavokFloatingOriginContext, WorldRegion } from "./havok-floating-origin.js";
import type { HavokParentContext } from "./havok-parented-bodies.js";
import type { PhysicsCollisionInfo } from "./havok-collision.js";
import { invertMat4 } from "../math/invert-mat4.js";
import { multiplyMat4 } from "../math/multiply-mat4.js";
import { createScalingMat4 } from "../math/create-scaling-mat4.js";
import type { NativeMassProperties } from "./havok-mass-properties.js";
import type { HavokThinInstanceAdvancedContext } from "./havok-thin-instance-advanced.js";
import { decomposeMat4 } from "../math/decompose-mat4.js";
import type { PhysicsConstraintDebug } from "./physics-viewer.js";
import { _rightHanded } from "#coordinate-system";
import { PhysicsMotionType, PhysicsPrestepType } from "./physics-motion-types.js";

// ─── Enums ───────────────────────────────────────────────────────────

export { PhysicsMotionType, PhysicsPrestepType };

/** Geometry type of a physics collision shape. */
export const PhysicsShapeType = {
    SPHERE: 0,
    CAPSULE: 1,
    CYLINDER: 2,
    BOX: 3,
    CONVEX_HULL: 4,
    CONTAINER: 5,
    MESH: 6,
    HEIGHTFIELD: 7,
} as const;
export type PhysicsShapeType = (typeof PhysicsShapeType)[keyof typeof PhysicsShapeType];

/** Type of Havok Physics V2 constraint. */
export const PhysicsConstraintType = {
    BALL_AND_SOCKET: 1,
    DISTANCE: 2,
    HINGE: 3,
    SLIDER: 4,
    LOCK: 5,
    PRISMATIC: 6,
    SIX_DOF: 7,
} as const;
export type PhysicsConstraintType = (typeof PhysicsConstraintType)[keyof typeof PhysicsConstraintType];

/** Axis addressed by a Physics V2 constraint limit. */
export const PhysicsConstraintAxis = {
    LINEAR_X: 0,
    LINEAR_Y: 1,
    LINEAR_Z: 2,
    ANGULAR_X: 3,
    ANGULAR_Y: 4,
    ANGULAR_Z: 5,
    LINEAR_DISTANCE: 6,
} as const;
export type PhysicsConstraintAxis = (typeof PhysicsConstraintAxis)[keyof typeof PhysicsConstraintAxis];

// ─── Option interfaces ───────────────────────────────────────────────

/** Geometry parameters describing a collision shape; which fields apply depends on the shape type. */
export interface PhysicsShapeParameters {
    center?: Vec3;
    radius?: number;
    pointA?: Vec3;
    pointB?: Vec3;
    rotation?: Quat;
    extents?: Vec3;
}

/** Readback of a shape's dynamic friction, static friction, and restitution. */
export interface PhysicsShapeMaterial {
    friction: number;
    staticFriction: number;
    restitution: number;
}

/** Options for `createPhysicsShape`: the shape type plus its geometry parameters. */
export interface PhysicsShapeOptions {
    type: PhysicsShapeType;
    parameters?: PhysicsShapeParameters;
    /** Mesh or transform hierarchy used when `type` is `MESH` or `CONVEX_HULL`. */
    mesh?: SceneNode;
    /** When true, mesh and convex-hull shapes accumulate descendant meshes under `mesh`. */
    includeChildMeshes?: boolean;
}

/** Options for `createPhysicsAggregate`: mass, material (friction/restitution), and optional shape geometry overrides. */
export interface PhysicsAggregateOptions {
    mass: number;
    friction?: number;
    restitution?: number;
    radius?: number;
    pointA?: Vec3;
    pointB?: Vec3;
    extents?: Vec3;
    rotation?: Quat;
    center?: Vec3;
    startAsleep?: boolean;
    isTriggerShape?: boolean;
    /**
     * Optional pre-built shape. When provided, it is used directly and the
     * primitive-shape build path is skipped. This lets callers supply
     * mesh/convex-hull shapes (built via `createPhysicsShape`) without pulling
     * the mesh-shape code into `createPhysicsAggregate` itself.
     */
    shape?: PhysicsShape;
}

/** Mass properties applied to a physics body. Omitted fields keep Havok's shape-derived values. */
export interface PhysicsMassProperties {
    centerOfMass?: Vec3;
    mass?: number;
    inertia?: Vec3;
    inertiaOrientation?: Quat;
}

/** Body-local axis whose angular motion may be locked. */
export type PhysicsRotationAxis = "x" | "y" | "z";

/** Pivot/axis options used to create a physics constraint. */
export interface PhysicsConstraintOptions {
    pivotA?: Vec3;
    pivotB?: Vec3;
    axisA?: Vec3;
    axisB?: Vec3;
    perpAxisA?: Vec3;
    perpAxisB?: Vec3;
    maxDistance?: number;
    collision?: boolean;
}

/** Limit options used by 6DoF constraints. */
export interface PhysicsConstraintLimit {
    axis: PhysicsConstraintAxis;
    minLimit?: number;
    maxLimit?: number;
    stiffness?: number;
    damping?: number;
}

// ─── Opaque handles (pure state — no methods) ────────────────────────

/** Opaque handle to a Havok rigid body, bound to a scene node and a motion type. */
export interface PhysicsBody {
    /** @internal */ readonly _hkBody: any;
    /** @internal */ readonly _world: PhysicsWorld;
    /** @internal */ _shape?: PhysicsShape | null;
    /** @internal */ _rotationLockMask?: number;
    /** @internal */ _rotationLockSource?: NativeMassProperties;
    /** @internal */ _rotationLockSources?: NativeMassProperties[];
    /** @internal */ _massPropertiesTransform?: (massProperties: NativeMassProperties, instanceIndex?: number) => void;
    /** @internal */ _preStep: boolean;
    /** @internal How a moved node is propagated to the body pre-step (TELEPORT by default). */
    _prestepType: PhysicsPrestepType;
    readonly node: SceneNode;
    readonly motionType: PhysicsMotionType;
    /** @internal The floating-origin region this body lives in; set only under floating origin. */
    _region?: WorldRegion;
    /** @internal Set once `removePhysicsBody` has released the native body. */
    _removed?: boolean;
}

/** Opaque handle to a Havok collision shape. */
export interface PhysicsShape {
    /** @internal */ readonly _hkShape: any;
    /** @internal */ readonly _type: PhysicsShapeType;
    /** @internal */ readonly _parameters?: Readonly<PhysicsShapeParameters>;
}

/** A body and its shape wired together, as produced by `createPhysicsAggregate`. */
export interface PhysicsAggregate {
    readonly body: PhysicsBody;
    readonly shape: PhysicsShape;
}

/** Opaque handle to a Havok constraint between two bodies. */
export interface PhysicsConstraint {
    /** @internal */ readonly _hkConstraint: any;
    /** @internal */ _isDisposed: boolean;
    /** @internal Lazily cached viewer mapping. */ _debug?: PhysicsConstraintDebug;
    readonly bodyA: PhysicsBody;
    readonly bodyB: PhysicsBody;
    readonly type: PhysicsConstraintType;
    readonly options: PhysicsConstraintOptions;
    readonly limits?: readonly PhysicsConstraintLimit[];
}

// ─── PhysicsWorld — pure-state handle ────────────────────────────────

/** Pure-state handle to a Havok physics world: the WASM module, the native world, its bodies, and the timestep. */
export interface PhysicsWorld {
    /** @internal */ _hknp: any;
    /** @internal */ readonly _hkWorld: any;
    /** @internal */ readonly _bodies: PhysicsBody[];
    /** @internal Lazily allocated constraint discovery list. */ _constraints?: PhysicsConstraint[];
    /** @internal Owning scene, retained so out-of-step callers (e.g. the character controller) can
     *  read the current per-frame delta (`scene.fixedDeltaMs` / `engine._currentDelta`) when the
     *  world has no fixed step configured. The world already captures the scene in its per-frame
     *  step closure, so this adds no new lifetime coupling. */
    readonly _scene: SceneContext;
    /** @internal Fixed simulation step in **milliseconds**, matching {@link SceneContext.fixedDeltaMs}.
     *  Independent of the scene: defaults to `0` ("no world-level fixed step") and is only set by
     *  {@link setPhysicsTimestep} / {@link setPhysicsTimestepMs}. When `0`, the step resolves the live
     *  per-frame delta the scene feeds it (`scene.fixedDeltaMs` when running fixed, else the engine's
     *  real frame delta), so runtime changes to `scene.fixedDeltaMs` are always respected. */
    _fixedDeltaMs: number;
    /** @internal World-wide gravity `[x, y, z]` set at creation; used to seed floating-origin regions. */
    _gravity: number[];
    /** @internal Floating-origin runtime; present only after `enableHavokFloatingOrigin` is called. */
    _fo?: HavokFloatingOriginContext;
    /** @internal Lazily installed thin-instance body seam. */
    _thin?: HavokThinInstanceContext;
    /** @internal Parent-aware node ⇄ body pose conversion; present only after `enableHavokParentedPhysics`. */
    _parent?: HavokParentContext;
    /** @internal Advanced per-instance shape and mass behavior installed only by opt-in consumers. */
    _thinAdvanced?: HavokThinInstanceAdvancedContext;
    /** @internal Lazily installed body-aware event lifetime seam. */
    _events?: HavokEventContext;
    /** @internal Lazily installed shared collision-event dispatcher. */
    _collision?: HavokCollisionContext;
    /** @internal Set before native disposal so callbacks and stale step closures stop immediately. */
    _disposed?: boolean;
    /** @internal Callbacks run after each physics step (post body→node sync, pre-render). */
    _afterStep?: ((timestep: number) => void)[];
    /** @internal Lazily-created Havok query collector, cached by the standalone `physics/havok-queries.ts` module. */
    _queryCollector?: any;
    /** @internal Removes the per-frame step callback from the scene; called by `disposePhysics` before the native world is released. */
    _stopStep?: () => void;
}

/** @internal A tracked Lite body, native Havok handle, and instance index. */
export type ResolvedPhysicsBodyInstance = [PhysicsBody, any, number];

/** @internal Installed only when body-aware collision or trigger events are enabled. */
export interface HavokEventContext {
    begin(): void;
    end(): void;
    add(body: PhysicsBody): void;
    remove(body: PhysicsBody): boolean;
    resolve(nativeId: unknown): ResolvedPhysicsBodyInstance | null;
    dispose(): void;
}

/** @internal Installed only when collision events are enabled. */
export interface HavokCollisionContext {
    readonly callbacks: ((info: PhysicsCollisionInfo) => void)[];
}

/** @internal Installed only when thin-instance physics is explicitly enabled. */
export interface HavokThinInstanceContext {
    validate(node: SceneNode): void;
    create(node: SceneNode, motionType: PhysicsMotionType, startsAsleep: boolean): PhysicsBody | undefined;
    from(body: PhysicsBody): boolean;
    to(body: PhysicsBody): boolean;
    target(body: PhysicsBody): boolean;
    count(body: PhysicsBody): number | undefined;
    instance(body: PhysicsBody, index: number): any | undefined;
    resolve(nativeId: unknown): ResolvedPhysicsBodyInstance | null;
    com(body: PhysicsBody, nativeBody: any, localCenter: readonly [number, number, number]): Vec3 | undefined;
    matrix(body: PhysicsBody, nativeBody: any): Mat4 | undefined;
    impulse(body: PhysicsBody, impulse: Vec3): boolean;
    mass(body: PhysicsBody, properties: PhysicsMassProperties, fallbackInertia?: number): boolean;
    dispose(): void;
}

// ─── Factory ─────────────────────────────────────────────────────────

/**
 * Create a Havok physics world and register per-frame stepping on the scene.
 *
 * The caller is responsible for loading the WASM binary externally:
 * ```ts
 *   import HavokPhysics from "@babylonjs/havok";
 *   const hknp = await HavokPhysics({ locateFile: () => "/HavokPhysics.wasm" });
 *   const world = createHavokWorld(scene, hknp);
 * ```
 *
 * For Large World Rendering, call {@link enableHavokFloatingOrigin} on the returned world (before
 * creating any bodies) to opt into multi-region floating-origin simulation.
 */
export function createHavokWorld(scene: SceneContext, hknp: any, gravity?: Vec3): PhysicsWorld {
    const hkWorld = hknp.HP_World_Create()[1];

    const g = gravity ?? { x: 0, y: -9.81, z: 0 };
    hknp.HP_World_SetGravity(hkWorld, [g.x, g.y, g.z]);

    const world: PhysicsWorld = {
        _hknp: hknp,
        _hkWorld: hkWorld,
        _bodies: [],
        _scene: scene,
        _fixedDeltaMs: 0,
        _gravity: [g.x, g.y, g.z],
    };

    if (!scene._physicsWorlds) {
        const worlds = (scene._physicsWorlds = []);
        scene._disposables.push(() => {
            worlds.length = 0;
        });
    }
    scene._physicsWorlds.push(world);

    // Register the per-frame physics step directly on the scene (mirror of
    // physics-viewer.ts). Keep a remover so disposePhysics can stop stepping
    // before the native world is released — otherwise a still-running step
    // would step a freed world (use-after-free in Havok WASM).
    const stepCb = (deltaMs: number): void => {
        _stepWorld(world, deltaMs);
    };
    scene._beforeRender.unshift(stepCb);
    world._stopStep = () => {
        const i = scene._beforeRender.indexOf(stepCb);
        if (i >= 0) {
            scene._beforeRender.splice(i, 1);
        }
    };

    return world;
}

/**
 * Worlds created for this scene and not yet disposed, in creation order.
 * Returns a live readonly array; copy for a snapshot. Scene disposal clears the
 * list but does not dispose the worlds. Empty queries do not register anything.
 */
export function getPhysicsWorlds(scene: SceneContext): readonly PhysicsWorld[] {
    return scene._physicsWorlds ?? [];
}

/**
 * Bodies currently simulated by the world, in creation order. Live readonly array;
 * copy for a snapshot. Empty after disposePhysics. Thin bodies appear once;
 * use getPhysicsBodyInstanceCount for their instance count.
 */
export function getPhysicsBodies(world: PhysicsWorld): readonly PhysicsBody[] {
    return world._bodies;
}

/**
 * Constraints created in this world and not released, in creation order.
 * Live readonly array; copy for a snapshot. Empty after disposePhysics.
 * Removing a body does not delist its constraints: hide visuals if either body is unlisted.
 * Thin bodies bind instance 0 only; constraints spanning floating-origin regions are unsupported.
 */
export function getPhysicsConstraints(world: PhysicsWorld): readonly PhysicsConstraint[] {
    return world._constraints ?? [];
}

/**
 * Original owning world, including after body removal or world disposal.
 * This is not a liveness check; re-read the world and body discovery lists before native calls.
 */
export function getPhysicsBodyWorld(body: PhysicsBody): PhysicsWorld {
    return body._world;
}

/** JS prestep behavior used when syncing this body's node before simulation. */
export function getPhysicsBodyPrestepType(body: PhysicsBody): PhysicsPrestepType {
    return body._prestepType;
}

/** Base shape shared by this body's instances, or null; advanced per-instance shapes are not reported. */
export function getPhysicsBodyShape(body: PhysicsBody): PhysicsShape | null {
    return body._shape ?? null;
}

/**
 * Read native body-local mass properties into existing caller storage, returning out.
 * Native post-lock inertia is returned (locked axes read zero); partial mass edits preserve locks.
 * Thin-instance reads default to instance 0; out-of-range indices are undefined behavior.
 * No floating-origin offset applies. Requires a live world and body.
 */
export function getPhysicsBodyMassPropertiesToRef(
    world: PhysicsWorld,
    body: PhysicsBody,
    out: Required<PhysicsMassProperties>,
    instanceIndex = 0
): Required<PhysicsMassProperties> {
    const result = world._hknp.HP_Body_GetMassProperties(world._thin?.instance(body, instanceIndex) ?? body._hkBody);
    if (result[0] !== (world._hknp.Result?.RESULT_OK ?? 0)) {
        throw new Error("Failed to read physics body mass properties.");
    }
    const properties = result[1];
    out.centerOfMass.x = properties[0][0];
    out.centerOfMass.y = properties[0][1];
    out.centerOfMass.z = properties[0][2];
    out.mass = properties[1];
    out.inertia.x = properties[2][0];
    out.inertia.y = properties[2][1];
    out.inertia.z = properties[2][2];
    out.inertiaOrientation.x = properties[3][0];
    out.inertiaOrientation.y = properties[3][1];
    out.inertiaOrientation.z = properties[3][2];
    out.inertiaOrientation.w = properties[3][3];
    return out;
}

/** Read linear damping from a live body; instance 0 by default. Out-of-range indices are undefined behavior. Region-independent. */
export function getPhysicsBodyLinearDamping(world: PhysicsWorld, body: PhysicsBody, instanceIndex = 0): number {
    return world._hknp.HP_Body_GetLinearDamping(world._thin?.instance(body, instanceIndex) ?? body._hkBody)[1];
}

/** Set region-independent linear damping on all instances of a live body. */
export function setPhysicsBodyLinearDamping(world: PhysicsWorld, body: PhysicsBody, value: number): void {
    for (let i = 0; i < (world._thin?.count(body) ?? 1); i++) {
        world._hknp.HP_Body_SetLinearDamping(world._thin?.instance(body, i) ?? body._hkBody, value);
    }
}

/** Read angular damping from a live body; instance 0 by default. Out-of-range indices are undefined behavior. Region-independent. */
export function getPhysicsBodyAngularDamping(world: PhysicsWorld, body: PhysicsBody, instanceIndex = 0): number {
    return world._hknp.HP_Body_GetAngularDamping(world._thin?.instance(body, instanceIndex) ?? body._hkBody)[1];
}

/** Set region-independent angular damping on all instances of a live body. */
export function setPhysicsBodyAngularDamping(world: PhysicsWorld, body: PhysicsBody, value: number): void {
    for (let i = 0; i < (world._thin?.count(body) ?? 1); i++) {
        world._hknp.HP_Body_SetAngularDamping(world._thin?.instance(body, i) ?? body._hkBody, value);
    }
}

/** Read gravity factor from a live body; instance 0 by default. Out-of-range indices are undefined behavior. Region-independent. */
export function getPhysicsBodyGravityFactor(world: PhysicsWorld, body: PhysicsBody, instanceIndex = 0): number {
    return world._hknp.HP_Body_GetGravityFactor(world._thin?.instance(body, instanceIndex) ?? body._hkBody)[1];
}

/** Set the multiplier of regional gravity on all instances of a live body. */
export function setPhysicsBodyGravityFactor(world: PhysicsWorld, body: PhysicsBody, value: number): void {
    for (let i = 0; i < (world._thin?.count(body) ?? 1); i++) {
        world._hknp.HP_Body_SetGravityFactor(world._thin?.instance(body, i) ?? body._hkBody, value);
    }
}

/**
 * Read linear velocity (m/s) into out and return it. Requires a live world/body.
 * Region-independent; defaults to instance 0. Out-of-range indices are undefined behavior.
 */
export function getPhysicsBodyLinearVelocityToRef(world: PhysicsWorld, body: PhysicsBody, out: Vec3, instanceIndex = 0): Vec3 {
    const v = world._hknp.HP_Body_GetLinearVelocity(world._thin?.instance(body, instanceIndex) ?? body._hkBody)[1];
    out.x = v[0];
    out.y = v[1];
    out.z = v[2];
    return out;
}

/**
 * Read angular velocity (rad/s) into out and return it. Requires a live world/body.
 * Region-independent; defaults to instance 0. Out-of-range indices are undefined behavior.
 */
export function getPhysicsBodyAngularVelocityToRef(world: PhysicsWorld, body: PhysicsBody, out: Vec3, instanceIndex = 0): Vec3 {
    const v = world._hknp.HP_Body_GetAngularVelocity(world._thin?.instance(body, instanceIndex) ?? body._hkBody)[1];
    out.x = v[0];
    out.y = v[1];
    out.z = v[2];
    return out;
}

/** Cached collision geometry type. */
export function getPhysicsShapeType(shape: PhysicsShape): PhysicsShapeType {
    return shape._type;
}

/**
 * Cached primitive parameters by reference; caller mutation does not change native geometry.
 * Null for mesh, convex hull, heightfield and container shapes.
 */
export function getPhysicsShapeParameters(shape: PhysicsShape): Readonly<PhysicsShapeParameters> | null {
    return shape._parameters ?? null;
}

/**
 * Read material into out and return it. Requires a live shape reached through a live body.
 * Shape material is region-independent and shared by every body/instance using the shape.
 */
export function getPhysicsShapeMaterialToRef(world: PhysicsWorld, shape: PhysicsShape, out: PhysicsShapeMaterial): PhysicsShapeMaterial {
    const material = world._hknp.HP_Shape_GetMaterial(shape._hkShape)[1];
    out.friction = material[1];
    out.staticFriction = material[0];
    out.restitution = material[2];
    return out;
}

/** Read a live shape's membership mask. Shared shape edits affect all its bodies/instances, independently of region. */
export function getPhysicsShapeFilterMembershipMask(world: PhysicsWorld, shape: PhysicsShape): number {
    return world._hknp.HP_Shape_GetFilterInfo(shape._hkShape)[1][0];
}

/** Read a live shape's collide mask. Shared shape edits affect all its bodies/instances, independently of region. */
export function getPhysicsShapeFilterCollideMask(world: PhysicsWorld, shape: PhysicsShape): number {
    return world._hknp.HP_Shape_GetFilterInfo(shape._hkShape)[1][1];
}

/** Read the region-independent density of a live shape. */
export function getPhysicsShapeDensity(world: PhysicsWorld, shape: PhysicsShape): number {
    return world._hknp.HP_Shape_GetDensity(shape._hkShape)[1];
}

/** Read a live container shape's child count; zero for other shape types. */
export function getPhysicsShapeChildCount(world: PhysicsWorld, shape: PhysicsShape): number {
    return world._hknp.HP_Shape_GetNumChildren(shape._hkShape)[1];
}

/** Read native enabled state; requires membership in the live world's constraint list. */
export function isPhysicsConstraintEnabled(world: PhysicsWorld, constraint: PhysicsConstraint): boolean {
    return !!world._hknp.HP_Constraint_GetEnabled(constraint._hkConstraint)[1];
}

/** Set native enabled state; requires membership in the live world's constraint list. */
export function setPhysicsConstraintEnabled(world: PhysicsWorld, constraint: PhysicsConstraint, enabled: boolean): void {
    world._hknp.HP_Constraint_SetEnabled(constraint._hkConstraint, enabled);
}

/**
 * Opt a Havok world into multi-region floating-origin simulation (Large World Rendering).
 *
 * Loads the floating-origin runtime on demand (`physics/havok-floating-origin.ts`) so worlds that
 * never call this — i.e. ordinary near-origin physics scenes — never pull that code into their
 * bundle. Once enabled, bodies far apart in world space are simulated in separate regions (each
 * within `floatingOriginWorldRadius` of its origin) so the float32 Havok solver keeps full
 * precision. Node transforms remain true world coordinates; eye-relative rendering is handled
 * independently by the floating-origin render path.
 *
 * Must be called **before** creating any bodies in the world. Pair it with an engine created with
 * `useFloatingOrigin: true` so rendering and physics share the same far-from-origin handling.
 * @param world - The physics world to enable floating origin on.
 * @param floatingOriginWorldRadius - Region capture radius in metres (default 100000, matching Babylon.js).
 */
export async function enableHavokFloatingOrigin(world: PhysicsWorld, floatingOriginWorldRadius = 100000): Promise<void> {
    const fo = await import("./havok-floating-origin.js");
    world._fo = fo.createHavokFloatingOriginContext(world._hkWorld, world._gravity, floatingOriginWorldRadius);
}

/**
 * Enable lazily loaded Havok rigid bodies for meshes with thin-instance matrices.
 * Call before creating those bodies; without this explicit opt-in, a thin-instance mesh creates one ordinary body.
 */
export async function enableHavokThinInstancePhysics(world: PhysicsWorld): Promise<void> {
    if (!world._thin) {
        const thin = await import("./havok-thin-instances.js");
        world._thin ??= thin.createHavokThinInstanceContext(world);
    }
}

/**
 * Enable Havok bodies on parented scene nodes and on raw-matrix nodes (`createSceneNodeFromMatrix`).
 *
 * Without this opt-in, a body treats its node's local `position` / `rotationQuaternion` as its world
 * pose. Once enabled, node poses are converted between the node's local space and Havok world space,
 * bodies are synced parents-first, and `setPhysicsBodyTransform` takes a world-space pose. Node
 * scaling is never modified. Call before creating bodies on parented or raw-matrix nodes.
 */
export async function enableHavokParentedPhysics(world: PhysicsWorld): Promise<void> {
    if (!world._parent) {
        const parented = await import("./havok-parented-bodies.js");
        world._parent ??= parented.createHavokParentContext();
    }
}

// ─── Per-frame stepping ──────────────────────────────────────────────

/** Hard ceiling on a single physics step (100 ms = a 10 fps floor). A long hitch — backgrounded tab,
 *  GC pause, hit breakpoint — otherwise hands Havok a huge dt, which tunnels fast bodies through thin
 *  geometry and can destabilise the constraint solver. Shared by the per-frame step and the
 *  out-of-loop callers (`worldStepSeconds`) so every physics consumer agrees on the effective step. */
const MAX_STEP_MS = 100;

function _stepWorld(world: PhysicsWorld, deltaMs: number): void {
    if (world._disposed) {
        return;
    }
    const { _hknp: hknp, _hkWorld: hkWorld, _bodies: bodies } = world;
    // Step size in ms: the world's own fixed step when set (`> 0`), otherwise the live per-frame delta
    // the scene supplies — which the render loop already resolves as `scene.fixedDeltaMs > 0 ?
    // scene.fixedDeltaMs : engine._currentDelta`, so runtime changes to `scene.fixedDeltaMs` flow
    // through here every frame. Reject non-finite or non-positive steps up front — matching the
    // animation/sprite managers — so a NaN/negative delta can never reach the solver (a NaN dt would
    // poison every body's integration).
    const stepMs = world._fixedDeltaMs > 0 ? world._fixedDeltaMs : deltaMs;
    if (!Number.isFinite(stepMs) || stepMs <= 0) {
        return;
    }
    // Clamp the step (see MAX_STEP_MS): capping degrades a stall into a brief slow-motion rather than
    // an explosion (Babylon.js caps its physics substep the same way).
    const dt = Math.min(stepMs, MAX_STEP_MS) / 1000;

    // Floating-origin worlds run a multi-region step (loaded on demand).
    if (world._fo) {
        world._fo.step(world, dt);
    } else {
        // Pre-step: sync moved nodes into Havok. A body syncs only when its prestep type is not
        // DISABLED and it is either ANIMATED (kinematic) or explicitly pre-stepped. TELEPORT snaps the
        // body to the node; ACTION sets a velocity toward it (so resting bodies are dragged via friction).
        for (let i = 0; i < bodies.length; i++) {
            const b = bodies[i]!;
            if (b._prestepType !== PhysicsPrestepType.DISABLED && (b.motionType === (PhysicsMotionType.ANIMATED as number) || b._preStep)) {
                if (b._prestepType === PhysicsPrestepType.ACTION) {
                    _syncNodeToBodyTarget(hknp, b);
                } else {
                    _syncNodeToBody(hknp, b);
                }
            }
        }

        hknp.HP_World_Step(hkWorld, dt);

        // Post-step: sync DYNAMIC bodies from Havok → node, ancestors first when parenting is enabled.
        const parent = world._parent;
        const ordered = parent?.order(bodies) ?? bodies;
        try {
            for (let i = 0; i < ordered.length; i++) {
                const b = ordered[i]!;
                if (ordered !== bodies || b.motionType === (PhysicsMotionType.DYNAMIC as number)) {
                    _syncBodyToNode(hknp, b);
                }
            }
        } finally {
            parent?.releaseOrder();
        }
    }

    // After-step hooks run once body→node sync is complete, before rendering. This mirrors
    // Babylon.js, where physics is advanced inside `scene.animate()` (before render) and
    // post-step scene logic runs in `onAfterRenderObservable`.
    if (world._afterStep) {
        const cbs = world._afterStep.slice();
        const events = world._events;
        events?.begin();
        try {
            for (let i = 0; i < cbs.length; i++) {
                cbs[i]!(dt);
                if (world._disposed) {
                    break;
                }
            }
        } finally {
            events?.end();
        }
    }
}

/**
 * Registers a callback to run after each physics step, once dynamic body transforms have been
 * synced back to their nodes and before the frame is rendered. Use this for per-step logic that
 * must observe (or react to) the freshly-integrated state — e.g. tracking a marker to a body's
 * post-step pose, or applying a force whose effect should integrate on the next step.
 * @param world - The physics world to hook.
 * @param cb - Callback invoked with the world timestep (seconds) after each step.
 */
export function onPhysicsAfterStep(world: PhysicsWorld, cb: (timestep: number) => void): void {
    (world._afterStep ??= []).push(cb);
}

function _syncBodyToNode(hknp: any, body: PhysicsBody): void {
    if (body._world._thin?.from(body)) {
        return;
    }
    const t = hknp.HP_Body_GetQTransform(body._hkBody)[1];
    const pos = t[0]; // [x, y, z]
    const rot = t[1]; // [x, y, z, w]
    const node = body.node;
    const result = body._world._parent?.write(node, pos[0], pos[1], pos[2], rot[0], rot[1], rot[2], rot[3]) ?? "unparented";
    if (result === "unparented") {
        node.position.set(pos[0], pos[1], pos[2]);
        node.rotationQuaternion.set(rot[0], rot[1], rot[2], rot[3]);
    }
}

/** @internal Node pose in Havok world space; equals the node's local TRS unless parenting is enabled. */
export function _nodeWorldQTransform(world: PhysicsWorld, node: SceneNode): number[][] {
    const pose = world._parent?.read(node);
    if (pose) {
        return pose;
    }
    const p = node.position;
    const q = node.rotationQuaternion;
    return [
        [p.x, p.y, p.z],
        [q.x, q.y, q.z, q.w],
    ];
}

function _syncNodeToBody(hknp: any, body: PhysicsBody): void {
    if (body._world._thin?.to(body)) {
        return;
    }
    hknp.HP_Body_SetQTransform(body._hkBody, _nodeWorldQTransform(body._world, body.node));
}

// ACTION prestep: instead of snapping the body, set its target transform so Havok derives a
// velocity that carries the body to the node over the step. Resting bodies stacked on top are then
// dragged along by friction rather than tunneled through.
function _syncNodeToBodyTarget(hknp: any, body: PhysicsBody): void {
    if (body._world._thin?.target(body)) {
        return;
    }
    hknp.HP_Body_SetTargetQTransform(body._hkBody, _nodeWorldQTransform(body._world, body.node));
}

// ─── Gravity ─────────────────────────────────────────────────────────

/**
 * Sets gravity for the world, or for a single region when `worldPosition` is given.
 * Passing a position is useful for planetary scenarios where gravity direction varies by location.
 * @param world - The physics world.
 * @param gravity - Gravity acceleration in m/s².
 * @param worldPosition - Optional world position selecting the region to update; omit to update all regions.
 */
export function setPhysicsGravity(world: PhysicsWorld, gravity: Vec3, worldPosition?: Vec3): void {
    if (world._fo) {
        world._fo.setGravity(world, [gravity.x, gravity.y, gravity.z], worldPosition);
        return;
    }
    world._hknp.HP_World_SetGravity(world._hkWorld, [gravity.x, gravity.y, gravity.z]);
}

/**
 * Returns the world's current gravity vector, or a specific region's when `worldPosition` is given.
 * @param world - The physics world.
 * @param worldPosition - Optional world position selecting the region to read; omit for the world-wide gravity.
 * @returns Gravity acceleration in m/s².
 */
export function getPhysicsGravity(world: PhysicsWorld, worldPosition?: Vec3): Vec3 {
    if (worldPosition && world._fo) {
        const g = world._fo.getRegionGravity(world, worldPosition);
        return { x: g[0]!, y: g[1]!, z: g[2]! };
    }
    const g = world._hknp.HP_World_GetGravity(world._hkWorld)[1];
    return { x: g[0], y: g[1], z: g[2] };
}

// ─── Timestep ────────────────────────────────────────────────────────

/**
 * Sets the fixed simulation timestep used by each world step, in **seconds**.
 *
 * Pass `0` to make the world step at the real per-frame delta instead of a fixed step.
 * See {@link setPhysicsTimestepMs} for the millisecond-based equivalent.
 * @param world - The physics world.
 * @param dt - Fixed step in seconds (e.g. `1 / 60`), or `0` to use the frame delta.
 */
export function setPhysicsTimestep(world: PhysicsWorld, dt: number): void {
    world._fixedDeltaMs = dt * 1000;
}

/**
 * Returns the world's fixed simulation timestep in **seconds** (`0` means the real per-frame delta
 * is used). See {@link getPhysicsTimestepMs} for the millisecond-based equivalent.
 * @param world - The physics world.
 * @returns The fixed step in seconds.
 */
export function getPhysicsTimestep(world: PhysicsWorld): number {
    return world._fixedDeltaMs / 1000;
}

/**
 * Sets the fixed simulation timestep used by each world step, in **milliseconds** (matching
 * {@link SceneContext.fixedDeltaMs}). Pass `0` to make the world step at the real per-frame delta
 * instead of a fixed step. See {@link setPhysicsTimestep} for the seconds-based equivalent.
 * @param world - The physics world.
 * @param fixedDeltaMs - Fixed step in milliseconds (e.g. `1000 / 60`), or `0` to use the frame delta.
 */
export function setPhysicsTimestepMs(world: PhysicsWorld, fixedDeltaMs: number): void {
    world._fixedDeltaMs = fixedDeltaMs;
}

/**
 * Returns the world's fixed simulation timestep in **milliseconds** (`0` means the real per-frame
 * delta is used). See {@link getPhysicsTimestep} for the seconds-based equivalent.
 * @param world - The physics world.
 * @returns The fixed step in milliseconds.
 */
export function getPhysicsTimestepMs(world: PhysicsWorld): number {
    return world._fixedDeltaMs;
}

/**
 * Effective physics step in **seconds** for callers that run outside the per-frame step loop
 * (force→impulse application, the character controller): the world's fixed step when set, otherwise
 * the owning scene's current per-frame delta — its own `fixedDeltaMs`, else the engine's real frame
 * delta — mirroring how `_stepWorld` resolves the delta the scene feeds it. Applies the same
 * finite/positive guard and {@link MAX_STEP_MS} clamp as `_stepWorld`, so every physics caller agrees
 * on the effective step. Returns `0` on a frame with no delta yet (e.g. before the first render);
 * callers guard against that.
 * @internal
 */
export function worldStepSeconds(world: PhysicsWorld): number {
    const scene = world._scene;
    const stepMs = world._fixedDeltaMs > 0 ? world._fixedDeltaMs : scene.fixedDeltaMs > 0 ? scene.fixedDeltaMs : scene.surface.engine._currentDelta;
    if (!Number.isFinite(stepMs) || stepMs <= 0) {
        return 0;
    }
    return Math.min(stepMs, MAX_STEP_MS) / 1000;
}

// ─── Velocity limits ─────────────────────────────────────────────────

/**
 * Clamps the maximum linear and angular speeds of bodies in the world.
 * @param world - The physics world.
 * @param maxLinear - Maximum linear speed.
 * @param maxAngular - Maximum angular speed.
 */
export function setPhysicsVelocityLimits(world: PhysicsWorld, maxLinear: number, maxAngular: number): void {
    if (world._fo) {
        world._fo.setVelocityLimits(world, maxLinear, maxAngular);
        return;
    }
    world._hknp.HP_World_SetSpeedLimit(world._hkWorld, maxLinear, maxAngular);
}

/**
 * Returns the world's current maximum linear and angular speed limits.
 * @param world - The physics world.
 * @returns The `maxLinear` and `maxAngular` speed limits.
 */
export function getPhysicsVelocityLimits(world: PhysicsWorld): { maxLinear: number; maxAngular: number } {
    const limits = world._hknp.HP_World_GetSpeedLimit(world._hkWorld);
    return { maxLinear: limits[1], maxAngular: limits[2] };
}

// ─── Body ────────────────────────────────────────────────────────────

/**
 * Creates a rigid body bound to a scene node, adds it to the world, and seeds it with the node's transform.
 * @param world - The physics world.
 * @param node - The scene node the body follows / drives.
 * @param motionType - Whether the body is static, animated (kinematic), or dynamic.
 * @param startsAsleep - When true, the body is added in a sleeping state.
 * @returns The created physics body handle.
 */
export function createPhysicsBody(world: PhysicsWorld, node: SceneNode, motionType: PhysicsMotionType, startsAsleep = false): PhysicsBody {
    const { _hknp: hknp, _hkWorld: hkWorld } = world;
    const thinBody = world._thin?.create(node, motionType, startsAsleep);
    if (thinBody) {
        world._bodies.push(thinBody);
        world._events?.add(thinBody);
        return thinBody;
    }
    const hkMotion =
        motionType === PhysicsMotionType.STATIC ? hknp.MotionType.STATIC : motionType === PhysicsMotionType.ANIMATED ? hknp.MotionType.KINEMATIC : hknp.MotionType.DYNAMIC;
    // Only DYNAMIC bodies write their pose back to the node; ANIMATED/STATIC bodies just read it.
    if (motionType === PhysicsMotionType.DYNAMIC) {
        world._parent?.validateWritable(node);
    }
    const hkBody = hknp.HP_Body_Create()[1];

    const body: PhysicsBody = {
        _hkBody: hkBody,
        _shape: null,
        _preStep: false,
        _prestepType: PhysicsPrestepType.TELEPORT,
        _world: world,
        node,
        motionType,
    };

    hknp.HP_Body_SetMotionType(hkBody, hkMotion);
    if (world._fo) {
        // Floating origin: place the body in its region, storing it in region-local coordinates.
        world._fo.placeBody(world, body, startsAsleep);
    } else {
        // Add to world first, then set transform (Havok resets transform on add)
        hknp.HP_World_AddBody(hkWorld, hkBody, startsAsleep);
        hknp.HP_Body_SetQTransform(hkBody, _nodeWorldQTransform(world, node));
    }

    world._bodies.push(body);
    world._events?.add(body);
    return body;
}

/** Return the number of native rigid bodies represented by a Lite physics body. */
export function getPhysicsBodyInstanceCount(body: PhysicsBody): number {
    return body._world._thin?.count(body) ?? 1;
}

/**
 * Enable or disable pre-step synchronization from a node transform to its Havok body.
 * @param body - The physics body to update.
 * @param enabled - When true, the node transform is written to Havok before each physics step.
 */
export function setPhysicsBodyPreStep(body: PhysicsBody, enabled: boolean): void {
    body._preStep = enabled;
}

/**
 * Sets how a moved transform node is propagated to its physics body before each step.
 * `TELEPORT` snaps the body to the node, `ACTION` sets a velocity toward it (so resting bodies are
 * dragged along by friction), and `DISABLED` skips the pre-step sync entirely. Setting any type
 * other than `DISABLED` automatically enables prestep syncing for the body (equivalent to
 * {@link setPhysicsBodyPreStep}), so STATIC/DYNAMIC bodies are synced without an extra call.
 * @param body - The physics body to update.
 * @param type - The prestep behaviour to apply.
 */
export function setPhysicsBodyPrestepType(body: PhysicsBody, type: PhysicsPrestepType): void {
    body._prestepType = type;
    if (type !== PhysicsPrestepType.DISABLED) {
        body._preStep = true;
    }
}

/**
 * Applies a world-space impulse to a physics body.
 * @param body - The physics body to update.
 * @param impulse - Impulse vector.
 * @param location - World-space application point.
 */
export function applyPhysicsBodyImpulse(body: PhysicsBody, impulse: Vec3, location: Vec3): void {
    const hknp = body._world._hknp;
    hknp.HP_Body_ApplyImpulse(body._hkBody, [location.x, location.y, location.z], [impulse.x, impulse.y, impulse.z]);
}

/**
 * Applies a force for one fixed physics timestep, matching Babylon.js PhysicsBody.applyForce.
 * @param world - The physics world.
 * @param body - The physics body to update.
 * @param force - Force vector.
 * @param location - World-space application point.
 */
export function applyPhysicsBodyForce(world: PhysicsWorld, body: PhysicsBody, force: Vec3, location: Vec3): void {
    // impulse = force × Δt (seconds). When the world has no fixed step, `worldStepSeconds` falls back
    // to the scene's current per-frame delta (its `fixedDeltaMs`, else the engine's real frame delta).
    const dt = worldStepSeconds(world);
    applyPhysicsBodyImpulse(body, { x: force.x * dt, y: force.y * dt, z: force.z * dt }, location);
}

/**
 * Creates and enables a Havok constraint between two physics bodies.
 * @param world - The physics world.
 * @param bodyA - Parent body.
 * @param bodyB - Child body.
 * @param type - Constraint type.
 * @param options - Pivot and axis options.
 * @param limits - Optional 6DoF limits.
 */
export function createPhysicsConstraint(
    world: PhysicsWorld,
    bodyA: PhysicsBody,
    bodyB: PhysicsBody,
    type: PhysicsConstraintType,
    options: PhysicsConstraintOptions = {},
    limits: readonly PhysicsConstraintLimit[] = []
): PhysicsConstraint {
    const hknp = world._hknp;
    const joint = hknp.HP_Constraint_Create()[1];
    hknp.HP_Constraint_SetParentBody(joint, bodyA._hkBody);
    hknp.HP_Constraint_SetChildBody(joint, bodyB._hkBody);

    const pivotA = options.pivotA ?? ZERO_VEC3;
    const pivotB = options.pivotB ?? ZERO_VEC3;
    const axisA = options.axisA ?? X_AXIS;
    const axisB = options.axisB ?? X_AXIS;
    const perpAxisA = options.perpAxisA ?? normalTo(axisA);
    const perpAxisB = options.perpAxisB ?? normalTo(axisB);
    hknp.HP_Constraint_SetAnchorInParent(joint, vec3Array(pivotA), vec3Array(axisA), vec3Array(perpAxisA));
    hknp.HP_Constraint_SetAnchorInChild(joint, vec3Array(pivotB), vec3Array(axisB), vec3Array(perpAxisB));

    configureConstraintAxes(hknp, joint, type, options, limits);
    hknp.HP_Constraint_SetCollisionsEnabled(joint, !!options.collision);
    hknp.HP_Constraint_SetEnabled(joint, true);

    const constraint = { _hkConstraint: joint, _isDisposed: false, bodyA, bodyB, type, options: { ...options, axisA, axisB, perpAxisA, perpAxisB }, limits };
    (world._constraints ??= []).push(constraint);
    return constraint;
}

/**
 * Sets the Havok filter membership mask for a collision shape.
 * @param world - The physics world.
 * @param shape - The shape to update.
 * @param membershipMask - Bitmask describing which collision group this shape belongs to.
 */
export function setPhysicsShapeFilterMembershipMask(world: PhysicsWorld, shape: PhysicsShape, membershipMask: number): void {
    const info = world._hknp.HP_Shape_GetFilterInfo(shape._hkShape)[1];
    world._hknp.HP_Shape_SetFilterInfo(shape._hkShape, [membershipMask, info[1]]);
}

/**
 * Sets the Havok filter collide mask for a collision shape.
 * @param world - The physics world.
 * @param shape - The shape to update.
 * @param collideMask - Bitmask describing which collision groups this shape collides with.
 */
export function setPhysicsShapeFilterCollideMask(world: PhysicsWorld, shape: PhysicsShape, collideMask: number): void {
    const info = world._hknp.HP_Shape_GetFilterInfo(shape._hkShape)[1];
    world._hknp.HP_Shape_SetFilterInfo(shape._hkShape, [info[0], collideMask]);
}

const ZERO_VEC3: Vec3 = { x: 0, y: 0, z: 0 };
const X_AXIS: Vec3 = { x: 1, y: 0, z: 0 };

function vec3Array(v: Vec3): [number, number, number] {
    return [v.x, v.y, v.z];
}

function normalTo(axis: Vec3): Vec3 {
    const ax = Math.abs(axis.x);
    const ay = Math.abs(axis.y);
    const az = Math.abs(axis.z);
    if (ax <= ay && ax <= az) {
        return normalizeVec3({ x: 0, y: -axis.z, z: axis.y });
    }
    if (ay <= ax && ay <= az) {
        return normalizeVec3({ x: -axis.z, y: 0, z: axis.x });
    }
    return normalizeVec3({ x: -axis.y, y: axis.x, z: 0 });
}

function normalizeVec3(v: Vec3): Vec3 {
    const inv = 1 / Math.max(1e-8, Math.hypot(v.x, v.y, v.z));
    return { x: v.x * inv, y: v.y * inv, z: v.z * inv };
}

function configureConstraintAxes(hknp: any, joint: any, type: PhysicsConstraintType, options: PhysicsConstraintOptions, limits: readonly PhysicsConstraintLimit[]): void {
    const axis = hknp.ConstraintAxis;
    const mode = hknp.ConstraintAxisLimitMode;
    const lock = (a: any): void => hknp.HP_Constraint_SetAxisMode(joint, a, mode.LOCKED);
    const limit = (a: any, min: number, max: number): void => {
        hknp.HP_Constraint_SetAxisMode(joint, a, mode.LIMITED);
        hknp.HP_Constraint_SetAxisMinLimit(joint, a, min);
        hknp.HP_Constraint_SetAxisMaxLimit(joint, a, max);
    };

    switch (type) {
        case PhysicsConstraintType.LOCK:
            lock(axis.LINEAR_X);
            lock(axis.LINEAR_Y);
            lock(axis.LINEAR_Z);
            lock(axis.ANGULAR_X);
            lock(axis.ANGULAR_Y);
            lock(axis.ANGULAR_Z);
            break;
        case PhysicsConstraintType.DISTANCE: {
            const d = options.maxDistance ?? 0;
            limit(axis.LINEAR_DISTANCE, d, d);
            break;
        }
        case PhysicsConstraintType.HINGE:
            lock(axis.LINEAR_X);
            lock(axis.LINEAR_Y);
            lock(axis.LINEAR_Z);
            lock(axis.ANGULAR_Y);
            lock(axis.ANGULAR_Z);
            break;
        case PhysicsConstraintType.PRISMATIC:
            lock(axis.LINEAR_Y);
            lock(axis.LINEAR_Z);
            lock(axis.ANGULAR_X);
            lock(axis.ANGULAR_Y);
            lock(axis.ANGULAR_Z);
            break;
        case PhysicsConstraintType.SLIDER:
            lock(axis.LINEAR_Y);
            lock(axis.LINEAR_Z);
            lock(axis.ANGULAR_Y);
            lock(axis.ANGULAR_Z);
            break;
        case PhysicsConstraintType.BALL_AND_SOCKET:
            lock(axis.LINEAR_X);
            lock(axis.LINEAR_Y);
            lock(axis.LINEAR_Z);
            break;
        case PhysicsConstraintType.SIX_DOF:
            for (const l of limits) {
                const nativeAxis = constraintAxisToNative(axis, l.axis);
                if ((l.minLimit ?? -1) === 0 && (l.maxLimit ?? -1) === 0) {
                    lock(nativeAxis);
                } else {
                    if (l.minLimit !== undefined || l.maxLimit !== undefined) {
                        hknp.HP_Constraint_SetAxisMode(joint, nativeAxis, mode.LIMITED);
                    }
                    if (l.minLimit !== undefined) {
                        hknp.HP_Constraint_SetAxisMinLimit(joint, nativeAxis, l.minLimit);
                    }
                    if (l.maxLimit !== undefined) {
                        hknp.HP_Constraint_SetAxisMaxLimit(joint, nativeAxis, l.maxLimit);
                    }
                }
                if (l.stiffness !== undefined) {
                    hknp.HP_Constraint_SetAxisStiffness(joint, nativeAxis, l.stiffness);
                }
                if (l.damping !== undefined) {
                    hknp.HP_Constraint_SetAxisDamping(joint, nativeAxis, l.damping);
                }
            }
            break;
    }
}

function constraintAxisToNative(axis: any, value: PhysicsConstraintAxis): any {
    switch (value) {
        case PhysicsConstraintAxis.LINEAR_X:
            return axis.LINEAR_X;
        case PhysicsConstraintAxis.LINEAR_Y:
            return axis.LINEAR_Y;
        case PhysicsConstraintAxis.LINEAR_Z:
            return axis.LINEAR_Z;
        case PhysicsConstraintAxis.ANGULAR_X:
            return axis.ANGULAR_X;
        case PhysicsConstraintAxis.ANGULAR_Y:
            return axis.ANGULAR_Y;
        case PhysicsConstraintAxis.ANGULAR_Z:
            return axis.ANGULAR_Z;
        case PhysicsConstraintAxis.LINEAR_DISTANCE:
            return axis.LINEAR_DISTANCE;
    }
}

// ─── Shape ───────────────────────────────────────────────────────────

interface HavokBuffer {
    offset: number;
    numObjects: number;
}

class MeshAccumulator {
    private readonly _vertices: number[] = [];
    private readonly _indices: number[] = [];
    private readonly _collectIndices: boolean;

    public constructor(collectIndices: boolean) {
        this._collectIndices = collectIndices;
    }

    public addNodeMeshes(root: SceneNode, includeChildren: boolean): void {
        const invRoot = invertMat4(root.worldMatrix as Mat4);
        if (!invRoot) {
            throw new Error("Cannot create physics mesh shape from a singular root transform.");
        }

        const rootScale = createScalingMat4(root.scaling.x, root.scaling.y, root.scaling.z);
        const rootToBody = multiplyMat4(rootScale, invRoot);
        this._addNodeMesh(root, rootToBody);

        if (includeChildren) {
            for (const child of root.children) {
                this._addDescendantMeshes(child, rootToBody);
            }
        }

        if (this._vertices.length === 0) {
            throw new Error("Cannot create physics mesh shape without vertex positions.");
        }
        if (this._collectIndices && this._indices.length === 0) {
            throw new Error("Cannot create physics mesh shape without triangle indices.");
        }
    }

    public getVertices(hknp: any): HavokBuffer {
        const numObjects = this._vertices.length;
        const offset = hknp._malloc(numObjects * 4);
        new Float32Array(hknp.HEAPU8.buffer, offset, numObjects).set(this._vertices);
        return { offset, numObjects };
    }

    public getTriangles(hknp: any): HavokBuffer {
        const numObjects = this._indices.length;
        const offset = hknp._malloc(numObjects * 4);
        new Int32Array(hknp.HEAPU8.buffer, offset, numObjects).set(this._indices);
        return { offset, numObjects };
    }

    public freeBuffer(hknp: any, buffer: HavokBuffer): void {
        hknp._free(buffer.offset);
    }

    private _addDescendantMeshes(node: SceneNode, rootToBody: Mat4): void {
        this._addNodeMesh(node, rootToBody);
        for (const child of node.children) {
            this._addDescendantMeshes(child, rootToBody);
        }
    }

    private _addNodeMesh(node: SceneNode, rootToBody: Mat4): void {
        if (!isMesh(node)) {
            return;
        }
        const positions = node._cpuPositions;
        if (!positions || positions.length === 0) {
            return;
        }

        const meshToBody = multiplyMat4(rootToBody, node.worldMatrix as Mat4);
        const indexOffset = this._vertices.length / 3;
        for (let i = 0; i < positions.length; i += 3) {
            transformPositionInto(this._vertices, meshToBody, positions[i]!, positions[i + 1]!, positions[i + 2]!);
        }

        if (!this._collectIndices) {
            return;
        }

        const indices = node._cpuIndices;
        if (!indices) {
            return;
        }
        for (let i = 0; i < indices.length; i += 3) {
            const a = indices[i]! + indexOffset;
            const b = indices[i + 1]! + indexOffset;
            const c = indices[i + 2]! + indexOffset;
            // Havok's mesh-shape interior optimization wants right-handed winding: like Babylon.js, a
            // left-handed engine reverses the triangle order and a right-handed one keeps it.
            if (_rightHanded) {
                this._indices.push(a, b, c);
            } else {
                this._indices.push(c, b, a);
            }
        }
    }
}

function isMesh(node: SceneNode): node is Mesh {
    return "_gpu" in node && "_cpuPositions" in node;
}

function transformPositionInto(dst: number[], m: Mat4, x: number, y: number, z: number): void {
    dst.push(m[0]! * x + m[4]! * y + m[8]! * z + m[12]!, m[1]! * x + m[5]! * y + m[9]! * z + m[13]!, m[2]! * x + m[6]! * y + m[10]! * z + m[14]!);
}

/**
 * Creates a collision shape from the given options.
 * @param world - The physics world.
 * @param options - The shape type and its geometry parameters.
 * @returns The created shape handle.
 */
export function createPhysicsShape(world: PhysicsWorld, options: PhysicsShapeOptions): PhysicsShape {
    const { _hknp: hknp } = world;
    const params = options.parameters ?? {};

    let hkShape: any;
    const primitiveShape = createPrimitivePhysicsShapeHandle(hknp, options.type, params);
    if (primitiveShape !== null) {
        return { _hkShape: primitiveShape, _type: options.type, _parameters: params };
    }

    switch (options.type) {
        case PhysicsShapeType.CONTAINER: {
            hkShape = hknp.HP_Shape_CreateContainer()[1];
            break;
        }
        case PhysicsShapeType.CONVEX_HULL:
        case PhysicsShapeType.MESH: {
            if (!options.mesh) {
                throw new Error("Physics mesh shapes require a mesh or transform hierarchy.");
            }
            const collectIndices = options.type === PhysicsShapeType.MESH;
            const accum = new MeshAccumulator(collectIndices);
            accum.addNodeMeshes(options.mesh, options.includeChildMeshes ?? false);
            const positions = accum.getVertices(hknp);
            const numVec3s = positions.numObjects / 3;
            if (options.type === PhysicsShapeType.CONVEX_HULL) {
                hkShape = hknp.HP_Shape_CreateConvexHull(positions.offset, numVec3s)[1];
            } else {
                const triangles = accum.getTriangles(hknp);
                const numTriangles = triangles.numObjects / 3;
                hkShape = hknp.HP_Shape_CreateMesh(positions.offset, numVec3s, triangles.offset, numTriangles)[1];
                accum.freeBuffer(hknp, triangles);
            }
            accum.freeBuffer(hknp, positions);
            break;
        }
        default:
            throw new Error(`Unsupported shape type: ${options.type}`);
    }

    return { _hkShape: hkShape, _type: options.type };
}

function createPrimitivePhysicsShapeHandle(hknp: any, type: PhysicsShapeType, params: PhysicsShapeParameters): any | null {
    switch (type) {
        case PhysicsShapeType.SPHERE: {
            const c = params.center ?? { x: 0, y: 0, z: 0 };
            const r = params.radius ?? 0.5;
            return hknp.HP_Shape_CreateSphere([c.x, c.y, c.z], r)[1];
        }
        case PhysicsShapeType.BOX: {
            const c = params.center ?? { x: 0, y: 0, z: 0 };
            const q = params.rotation ?? { x: 0, y: 0, z: 0, w: 1 };
            const e = params.extents ?? { x: 1, y: 1, z: 1 };
            return hknp.HP_Shape_CreateBox([c.x, c.y, c.z], [q.x, q.y, q.z, q.w], [e.x, e.y, e.z])[1];
        }
        case PhysicsShapeType.CAPSULE: {
            const a = params.pointA ?? { x: 0, y: 0, z: 0 };
            const b = params.pointB ?? { x: 0, y: 1, z: 0 };
            const r = params.radius ?? 0.5;
            return hknp.HP_Shape_CreateCapsule([a.x, a.y, a.z], [b.x, b.y, b.z], r)[1];
        }
        case PhysicsShapeType.CYLINDER: {
            const a = params.pointA ?? { x: 0, y: 0, z: 0 };
            const b = params.pointB ?? { x: 0, y: 1, z: 0 };
            const r = params.radius ?? 0.5;
            return hknp.HP_Shape_CreateCylinder([a.x, a.y, a.z], [b.x, b.y, b.z], r)[1];
        }
        default:
            return null;
    }
}

// ─── Shape ↔ Body wiring ─────────────────────────────────────────────

/**
 * Assigns a collision shape to a body.
 * @param world - The physics world.
 * @param body - The body to attach the shape to.
 * @param shape - The collision shape.
 */
export function setPhysicsBodyShape(world: PhysicsWorld, body: PhysicsBody, shape: PhysicsShape): void {
    world._hknp.HP_Body_SetShape(body._hkBody, shape._hkShape);
    body._shape = shape;
}

/**
 * Adds a child shape to a container shape with an explicit local transform.
 * @param world - The physics world.
 * @param container - Parent container shape.
 * @param child - Child shape to append.
 * @param translation - Child translation in container space.
 * @param rotation - Child rotation in container space.
 * @param scale - Child scale in container space.
 */
export function addPhysicsShapeChild(world: PhysicsWorld, container: PhysicsShape, child: PhysicsShape, translation?: Vec3, rotation?: Quat, scale?: Vec3): void {
    const t = translation ?? { x: 0, y: 0, z: 0 };
    const r = rotation ?? { x: 0, y: 0, z: 0, w: 1 };
    const s = scale ?? { x: 1, y: 1, z: 1 };
    world._hknp.HP_Shape_AddChild(container._hkShape, child._hkShape, [
        [t.x, t.y, t.z],
        [r.x, r.y, r.z, r.w],
        [s.x, s.y, s.z],
    ]);
}

/**
 * Adds a child shape to a container, deriving its local transform from two scene nodes.
 * @param world - The physics world.
 * @param container - Parent container shape.
 * @param parentNode - Scene node associated with the container shape.
 * @param child - Child shape to append.
 * @param childNode - Scene node associated with the child shape.
 */
export function addPhysicsShapeChildFromParent(world: PhysicsWorld, container: PhysicsShape, parentNode: SceneNode, child: PhysicsShape, childNode: SceneNode): void {
    const invParent = invertMat4(parentNode.worldMatrix as Mat4);
    if (!invParent) {
        throw new Error("Cannot add physics child shape from a singular parent transform.");
    }
    const childToParent = multiplyMat4(invParent, childNode.worldMatrix as Mat4);
    const transform = decomposeMat4(childToParent);
    addPhysicsShapeChild(world, container, child, transform.translation, transform.rotation, transform.scale);
}

/**
 * Sets a shape's surface material properties.
 * @param world - The physics world.
 * @param shape - The collision shape.
 * @param friction - Dynamic friction coefficient.
 * @param restitution - Bounciness in `[0, 1]`.
 * @param staticFriction - Static friction coefficient. Defaults to `friction`.
 */
export function setPhysicsShapeMaterial(world: PhysicsWorld, shape: PhysicsShape, friction: number, restitution: number, staticFriction = friction): void {
    // Material array: [staticFriction, dynamicFriction, restitution, frictionCombine, restitutionCombine].
    // Havok's combine modes are embind enum objects, not raw numbers.
    const combines = world._hknp.MaterialCombine;
    const material = [staticFriction, friction, restitution, combines.MINIMUM, combines.MAXIMUM];
    world._hknp.HP_Shape_SetMaterial(shape._hkShape, material);
}

// ─── Mass ────────────────────────────────────────────────────────────

/**
 * Sets a body's mass, preserving the shape-derived inertia tensor, centre of mass, inertia
 * orientation, and active rotation-axis locks (matching Babylon.js `HavokPlugin` — only the mass
 * scalar is overridden). A body with no shape attached yet has no inertia tensor to derive, so it
 * falls back to an isotropic inertia proportional to the mass until a shape is set.
 * @param world - The physics world.
 * @param body - The body to update.
 * @param mass - Mass in kilograms.
 * @param centerOfMass - Optional body-local centre of mass override. When omitted, the shape-derived
 *   centre of mass is preserved. Use this when the collision shape is offset from the body's reference
 *   frame (e.g. a prop whose body origin sits at its base but whose shape is centred on its middle)
 *   so it tumbles around its real centre.
 */
export function setPhysicsBodyMass(world: PhysicsWorld, body: PhysicsBody, mass: number, centerOfMass?: Vec3): void {
    if (world._thin?.mass(body, { mass, centerOfMass }, mass)) {
        return;
    }
    const raw = world._hknp;
    const ok = raw.Result?.RESULT_OK ?? 0;
    const shape = raw.HP_Body_GetShape(body._hkBody);
    const shapeMass = shape[0] === ok ? raw.HP_Shape_BuildMassProperties(shape[1]) : null;
    const massProperties: NativeMassProperties = shapeMass?.[0] === ok ? shapeMass[1] : [[0, 0, 0], mass, [mass, mass, mass], [0, 0, 0, 1]];
    massProperties[1] = mass;
    if (centerOfMass) {
        massProperties[0] = [centerOfMass.x, centerOfMass.y, centerOfMass.z];
    }
    body._massPropertiesTransform?.(massProperties);
    raw.HP_Body_SetMassProperties(body._hkBody, massProperties);
}

// ─── Body control (impulse / velocity / motion type / transform) ─────
// Runtime body controls used by gameplay: shoot/throw (impulse + velocity), grab (switch a body to
// ANIMATED/kinematic while held, then back to DYNAMIC on release), and teleport (restore/load/undo).

/**
 * Apply a one-shot linear impulse (kg·m/s) to a body at a world `point` (defaults to the body's
 * current position / centre of mass), waking it if asleep. Used to shoot, throw, or shove a prop.
 * @param world - The physics world.
 * @param body - The body to push.
 * @param impulse - World-space impulse vector (kg·m/s).
 * @param point - World point of application; defaults to the body's current position.
 */
export function applyPhysicsImpulse(world: PhysicsWorld, body: PhysicsBody, impulse: Vec3, point?: Vec3): void {
    const hknp = world._hknp;
    if (!point && world._thin?.impulse(body, impulse)) {
        return;
    }
    let loc = point;
    if (!loc) {
        const t = hknp.HP_Body_GetQTransform(body._hkBody)[1];
        loc = { x: t[0][0], y: t[0][1], z: t[0][2] };
    }
    hknp.HP_Body_ApplyImpulse(body._hkBody, [loc.x, loc.y, loc.z], [impulse.x, impulse.y, impulse.z]);
}

/**
 * Set a body's linear velocity (m/s) directly — e.g. to impart a throw velocity on release.
 */
export function setPhysicsBodyLinearVelocity(world: PhysicsWorld, body: PhysicsBody, velocity: Vec3): void {
    world._hknp.HP_Body_SetLinearVelocity(body._hkBody, [velocity.x, velocity.y, velocity.z]);
}

/**
 * Get a body's current linear velocity (m/s).
 */
export function getPhysicsBodyLinearVelocity(world: PhysicsWorld, body: PhysicsBody): Vec3 {
    const v = world._hknp.HP_Body_GetLinearVelocity(body._hkBody)[1];
    return { x: v[0], y: v[1], z: v[2] };
}

/**
 * Get a body's current angular velocity (rad/s).
 */
export function getPhysicsBodyAngularVelocity(world: PhysicsWorld, body: PhysicsBody): Vec3 {
    const v = world._hknp.HP_Body_GetAngularVelocity(body._hkBody)[1];
    return { x: v[0], y: v[1], z: v[2] };
}

/**
 * Set a body's angular velocity (rad/s).
 */
export function setPhysicsBodyAngularVelocity(world: PhysicsWorld, body: PhysicsBody, velocity: Vec3): void {
    world._hknp.HP_Body_SetAngularVelocity(body._hkBody, [velocity.x, velocity.y, velocity.z]);
}

/**
 * Switch a body's motion type at runtime (e.g. ANIMATED/kinematic while a prop is grabbed, then
 * DYNAMIC on release). Mutates `body.motionType` so the per-frame step syncs it the right way
 * (ANIMATED: node → body before the step; DYNAMIC: body → node after).
 */
export function setPhysicsBodyMotionType(world: PhysicsWorld, body: PhysicsBody, motionType: PhysicsMotionType): void {
    const hknp = world._hknp;
    const hkMotion =
        motionType === PhysicsMotionType.STATIC ? hknp.MotionType.STATIC : motionType === PhysicsMotionType.ANIMATED ? hknp.MotionType.KINEMATIC : hknp.MotionType.DYNAMIC;
    if (motionType === PhysicsMotionType.DYNAMIC && world._thin?.count(body) === undefined) {
        world._parent?.validateWritable(body.node);
    }
    hknp.HP_Body_SetMotionType(body._hkBody, hkMotion);
    (body as { motionType: PhysicsMotionType }).motionType = motionType;
}

/**
 * Teleport a body to a world position + orientation (a pure transform set — velocities are left
 * unchanged). For grab-follow, save-restore, and undo. Also updates the bound node so a render that
 * reads the node before the next physics step stays consistent. `position` and `rotation` are world
 * space; with {@link enableHavokParentedPhysics}, a parented node receives the equivalent local pose.
 */
export function setPhysicsBodyTransform(world: PhysicsWorld, body: PhysicsBody, position: Vec3, rotation: Quat): void {
    if (world._thin?.count(body) !== undefined) {
        world._hknp.HP_Body_SetQTransform(body._hkBody, [
            [position.x, position.y, position.z],
            [rotation.x, rotation.y, rotation.z, rotation.w],
        ]);
        return;
    }
    const node = body.node;
    // Reject before Havok moves: the node write below must not fail after the native pose changed.
    world._parent?.validateWritable(node);
    if (world._fo) {
        // The floating-origin runtime selects the destination from the requested world pose.
        world._fo.setTransform(world, body, position.x, position.y, position.z, rotation.x, rotation.y, rotation.z, rotation.w);
    } else {
        world._hknp.HP_Body_SetQTransform(body._hkBody, [
            [position.x, position.y, position.z],
            [rotation.x, rotation.y, rotation.z, rotation.w],
        ]);
    }
    const result = world._parent?.write(node, position.x, position.y, position.z, rotation.x, rotation.y, rotation.z, rotation.w) ?? "unparented";
    if (result === "unparented") {
        node.position.set(position.x, position.y, position.z);
        node.rotationQuaternion.set(rotation.x, rotation.y, rotation.z, rotation.w);
    }
}

// ─── Removal ─────────────────────────────────────────────────────────

/**
 * Remove a single body from the world and release its native handle (the per-frame step skips it from
 * now on). After this the body must not be reused. A body that isn't in the world is ignored, so this is
 * safe to call once per body. Does NOT release the body's collision shape — release that separately with
 * {@link releasePhysicsShape} if it isn't shared.
 * @param world - The physics world.
 * @param body - The body to remove.
 */
export function removePhysicsBody(world: PhysicsWorld, body: PhysicsBody): void {
    const { _hknp: hknp, _hkWorld: hkWorld, _bodies: bodies } = world;
    const i = bodies.indexOf(body);
    if (i < 0) {
        return; // already removed / not part of this world
    }
    bodies.splice(i, 1);
    body._removed = true;
    // Under floating origin the body lives in its current region's native world, not the default one.
    hknp.HP_World_RemoveBody(body._region?._world ?? hkWorld, body._hkBody);
    if (!world._events?.remove(body)) {
        hknp.HP_Body_Release(body._hkBody);
    }
}

/**
 * Release a collision shape's native handle, freeing its WASM memory. Only call once no body still
 * references the shape (e.g. after {@link removePhysicsBody}). Useful when rebuilding a changing set of
 * static colliders so their shapes don't accumulate.
 * @param world - The physics world.
 * @param shape - The shape to release.
 */
export function releasePhysicsShape(world: PhysicsWorld, shape: PhysicsShape): void {
    world._hknp.HP_Shape_Release(shape._hkShape);
}

/**
 * Disable and release a constraint's native handle. Repeated calls are ignored.
 * @param world - The physics world that owns the constraint.
 * @param constraint - The constraint to release.
 */
export function releasePhysicsConstraint(world: PhysicsWorld, constraint: PhysicsConstraint): void {
    if (constraint._isDisposed) {
        return;
    }
    world._hknp.HP_Constraint_SetEnabled(constraint._hkConstraint, false);
    world._hknp.HP_Constraint_Release(constraint._hkConstraint);
    constraint._isDisposed = true;
    const index = world._constraints?.indexOf(constraint) ?? -1;
    if (index >= 0) {
        world._constraints!.splice(index, 1);
    }
}

// ─── Aggregate (convenience) ─────────────────────────────────────────

/**
 * Create a physics aggregate: body + shape + material wired together.
 * `mass === 0` → STATIC, `mass > 0` → DYNAMIC.
 * Primitive shape geometry is auto-sized from the mesh bounding box when not specified.
 */
export function createPhysicsAggregate(world: PhysicsWorld, node: Mesh, type: PhysicsShapeType, options: PhysicsAggregateOptions): PhysicsAggregate {
    const motionType = options.mass === 0 ? PhysicsMotionType.STATIC : PhysicsMotionType.DYNAMIC;
    world._thin?.validate(node);

    // Use a caller-supplied pre-built shape if present (e.g. a mesh/convex-hull
    // shape built via createPhysicsShape); otherwise build a primitive shape.
    // Reading options.shape adds no mesh code to this function.
    let shape = options.shape;
    if (!shape) {
        // Build shape parameters, auto-sizing from bounding box if needed
        const shapeParams = _buildShapeParams(world, node, type, options, !(world._thin && world._thinAdvanced && node.thinInstances));
        const hkShape = createPrimitivePhysicsShapeHandle(world._hknp, type, shapeParams);
        if (hkShape === null) {
            throw new Error("createPhysicsAggregate supports only primitive physics shapes.");
        }
        shape = { _hkShape: hkShape, _type: type, _parameters: shapeParams };
    }

    // Create body; an implicit shape is released if the node cannot host the body.
    let body: PhysicsBody;
    try {
        body = createPhysicsBody(world, node, motionType, options.startAsleep);
    } catch (error) {
        if (!options.shape) {
            releasePhysicsShape(world, shape);
        }
        throw error;
    }
    setPhysicsBodyShape(world, body, shape);

    // Set material (friction + restitution) after assigning the shape, matching
    // Babylon.js PhysicsAggregate/HavokPlugin ordering.
    const friction = options.friction ?? 0.2;
    const restitution = options.restitution ?? 0.2;
    setPhysicsShapeMaterial(world, shape, friction, restitution);

    // Set mass for dynamic bodies
    if (options.mass > 0) {
        setPhysicsBodyMass(world, body, options.mass);
    }

    return { body, shape };
}

function _buildShapeParams(world: PhysicsWorld, node: Mesh, type: PhysicsShapeType, options: PhysicsAggregateOptions, applyNodeScale: boolean): PhysicsShapeParameters {
    const params: PhysicsShapeParameters = {};
    let { x: scaleX, y: scaleY, z: scaleZ } = node.scaling;
    // A parented or matrix-backed node is rendered with its inherited world scale; size the rigid
    // primitive from it, already signed in the body's rigid frame (shear has no rigid-primitive
    // equivalent and is dropped).
    const inherited: number[] = [];
    const parented = world._parent?.worldScale(node, inherited);
    if (parented) {
        [scaleX, scaleY, scaleZ] = inherited as [number, number, number];
    }
    if (!applyNodeScale) {
        scaleX = scaleY = scaleZ = 1;
    }
    if (!parented) {
        scaleY = scaleX * scaleY * scaleZ < 0 ? -Math.abs(scaleY) : Math.abs(scaleY);
        scaleX = Math.abs(scaleX);
        scaleZ = Math.abs(scaleZ);
    }
    const min = node.boundMin ?? [-0.5, -0.5, -0.5];
    const max = node.boundMax ?? [0.5, 0.5, 0.5];
    const extents = {
        x: (max[0] - min[0]) * Math.abs(scaleX),
        y: (max[1] - min[1]) * Math.abs(scaleY),
        z: (max[2] - min[2]) * Math.abs(scaleZ),
    };

    params.center = options.center;
    params.rotation = options.rotation;
    // Inherited mirroring can flip the signed Y scale; endpoints grow from the reflected lower bound.
    const lowY = parented ? Math.min(min[1] * scaleY, max[1] * scaleY) : min[1] * scaleY;

    switch (type) {
        case PhysicsShapeType.SPHERE: {
            params.radius = options.radius ?? Math.max(extents.x, extents.y, extents.z) * 0.5;
            params.center = params.center ?? {
                x: (min[0] + max[0]) * 0.5 * scaleX,
                y: (min[1] + max[1]) * 0.5 * scaleY,
                z: (min[2] + max[2]) * 0.5 * scaleZ,
            };
            break;
        }
        case PhysicsShapeType.BOX: {
            params.extents = options.extents ?? extents;
            params.center = params.center ?? {
                x: (min[0] + max[0]) * 0.5 * scaleX,
                y: (min[1] + max[1]) * 0.5 * scaleY,
                z: (min[2] + max[2]) * 0.5 * scaleZ,
            };
            break;
        }
        case PhysicsShapeType.CAPSULE: {
            const radius = extents.x * 0.5;
            params.radius = options.radius ?? radius;
            params.pointA = options.pointA ?? { x: 0, y: lowY + radius, z: 0 };
            params.pointB = options.pointB ?? { x: 0, y: lowY + extents.y - radius, z: 0 };
            break;
        }
        case PhysicsShapeType.CYLINDER: {
            params.radius = options.radius ?? extents.x * 0.5;
            params.pointA = options.pointA ?? { x: 0, y: lowY, z: 0 };
            params.pointB = options.pointB ?? { x: 0, y: lowY + extents.y, z: 0 };
            break;
        }
    }
    return params;
}

interface PhysicsDebugGeometry {
    positions: Float32Array;
    indices: Uint32Array;
}

/** @internal */
export function getPhysicsBodyDebugGeometry(world: PhysicsWorld, body: PhysicsBody): PhysicsDebugGeometry {
    const hknp = world._hknp;
    const shapeResult = hknp.HP_Body_GetShape(body._hkBody);
    const ok = hknp.Result?.RESULT_OK ?? 0;
    if (shapeResult[0] !== ok || !shapeResult[1]) {
        return { positions: new Float32Array(0), indices: new Uint32Array(0) };
    }
    const geometryResult = hknp.HP_Shape_CreateDebugDisplayGeometry(shapeResult[1]);
    if (geometryResult[0] !== ok) {
        return { positions: new Float32Array(0), indices: new Uint32Array(0) };
    }
    const geometryInfo = hknp.HP_DebugGeometry_GetInfo(geometryResult[1])[1];
    const positionsInPlugin = new Float32Array(hknp.HEAPU8.buffer, geometryInfo[0], geometryInfo[1] * 3);
    const indicesInPlugin = new Uint32Array(hknp.HEAPU8.buffer, geometryInfo[2], geometryInfo[3] * 3);
    const positions = positionsInPlugin.slice(0);
    const indices = indicesInPlugin.slice(0);
    hknp.HP_DebugGeometry_Release(geometryResult[1]);
    return { positions, indices };
}

// ─── Dispose ─────────────────────────────────────────────────────────

/**
 * Releases tracked constraints and all bodies, unregisters discovery, then releases the native world.
 * Repeated calls are ignored.
 * @param world - The physics world to dispose.
 */
export function disposePhysics(world: PhysicsWorld): void {
    if (world._disposed) {
        return;
    }
    world._disposed = true;
    const index = world._scene._physicsWorlds?.indexOf(world) ?? -1;
    if (index >= 0) {
        world._scene._physicsWorlds!.splice(index, 1);
    }
    // Stop per-frame stepping before any native world is released so a still-queued
    // _beforeRender callback can't step a freed world (use-after-free in Havok WASM).
    world._stopStep?.();
    world._stopStep = undefined;

    // Drop after-step hooks (e.g. the collision-event drain registered by
    // onPhysicsCollision). They read the native world via HP_World_GetCollisionEvents,
    // so they must not survive it — clear them alongside the step callback.
    world._afterStep = undefined;
    world._collision = undefined;
    world._parent?.dispose();
    world._parent = undefined;

    if (world._constraints) {
        for (const constraint of world._constraints) {
            if (!constraint._isDisposed) {
                world._hknp.HP_Constraint_Release(constraint._hkConstraint);
                constraint._isDisposed = true;
            }
        }
        world._constraints.length = 0;
    }

    if (world._fo) {
        world._events?.dispose();
        world._fo.dispose(world);
        return;
    }

    const { _hknp: hknp, _hkWorld: hkWorld, _bodies: bodies } = world;

    // Remove and release all bodies
    for (let i = bodies.length - 1; i >= 0; i--) {
        const b = bodies[i]!;
        hknp.HP_World_RemoveBody(hkWorld, b._hkBody);
        hknp.HP_Body_Release(b._hkBody);
    }
    bodies.length = 0;
    world._events?.dispose();
    world._thin?.dispose();

    // Release world
    hknp.HP_World_Release(hkWorld);
}
