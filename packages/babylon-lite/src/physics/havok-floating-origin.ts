/**
 * Havok multi-region floating origin (Large World Rendering).
 *
 * This module is **dynamic-imported only when the engine has `useFloatingOrigin: true`**
 * (from `createHavokWorld`), so non-floating-origin physics scenes never pull this code into
 * their bundle.
 *
 * Under floating origin, bodies far apart in world space are simulated in separate regions —
 * each a native Havok world with a fixed `origin`. Bodies are stored in region-local coordinates
 * (`worldPos - origin`, near zero), so the float32 Havok solver keeps full precision at large
 * world coordinates. Node transforms remain true world coordinates; the eye-relative render path
 * is handled independently.
 *
 * Mirrors Babylon.js's `scene.floatingOriginMode` + Havok plugin `floatingOriginWorldRadius`.
 */

import type { Vec3 } from "../math/types.js";
import type { PhysicsBody, PhysicsWorld } from "./havok.js";
import { PhysicsMotionType, PhysicsPrestepType } from "./physics-motion-types.js";
import { holdAnimatedBody, isNativePose, nativeSucceeded, throwNativeTeleportError, validateNativePose } from "./havok-native-pose.js";

type CheckedTeleport = "explicit" | "animated";

/**
 * A simulation region: a native Havok world whose bodies are simulated relative to a fixed
 * `origin`. `_regions[0]` is the default region (origin at the world origin).
 */
export interface WorldRegion {
    /** @internal */ _world: any;
    /** Floating origin (world-space centre) this region's bodies are stored relative to. */
    origin: Vec3;
    /** This region's gravity vector `[x, y, z]`. */
    gravity: number[];
}

/**
 * Floating-origin runtime stored on `PhysicsWorld._fo` (present only when floating origin is on).
 * Holds region state plus the standalone hooks the core physics module calls in place of its
 * single-world fast path.
 */
export interface HavokFloatingOriginContext {
    /** All simulation regions; `regions[0]` is the default (origin-centred) region. */
    regions: WorldRegion[];
    /** Region capture radius (metres). */
    radius: number;
    /** Most recently set world-wide gravity `[x, y, z]`; seeds newly created regions. */
    gravity: number[];
    placeBody(world: PhysicsWorld, body: PhysicsBody, startsAsleep: boolean): void;
    step(world: PhysicsWorld, dt: number): void;
    setGravity(world: PhysicsWorld, gravity: number[], worldPosition?: Vec3): void;
    getRegionGravity(world: PhysicsWorld, worldPosition: Vec3): number[];
    setVelocityLimits(world: PhysicsWorld, maxLinear: number, maxAngular: number): void;
    /** Teleports a body to a world pose, moving it to the region that contains `position` when needed. */
    setTransform(world: PhysicsWorld, body: PhysicsBody, pose: number[][], checked?: CheckedTeleport): void;
    dispose(world: PhysicsWorld): void;
}

/**
 * Builds the floating-origin context, seeding it with the world's default region (the native world
 * already created by `createHavokWorld`, centred at the origin).
 */
export function createHavokFloatingOriginContext(hkWorld: any, gravity: number[], radius: number): HavokFloatingOriginContext {
    const regionPose: number[][] = [
        [0, 0, 0],
        [0, 0, 0, 1],
    ];
    return {
        regions: [{ _world: hkWorld, origin: { x: 0, y: 0, z: 0 }, gravity: [...gravity] }],
        radius,
        gravity: [...gravity],
        placeBody: (world, body, startsAsleep) => _placeBody(world, body, startsAsleep, regionPose),
        step: (world, dt) => _step(world, dt, regionPose),
        setGravity: _setGravity,
        getRegionGravity: _getRegionGravity,
        setVelocityLimits: _setVelocityLimits,
        setTransform: (world, body, pose, checked) => _setTransform(world, body, pose, regionPose, checked),
        dispose: _dispose,
    };
}

// ─── Region lookup / creation ────────────────────────────────────────

/** Returns the region whose origin is within the capture radius of `pos`, or null. */
function _findRegion(fo: HavokFloatingOriginContext, pos: Vec3): WorldRegion | null {
    const r2 = fo.radius * fo.radius;
    for (const region of fo.regions) {
        const dx = pos.x - region.origin.x;
        const dy = pos.y - region.origin.y;
        const dz = pos.z - region.origin.z;
        if (dx * dx + dy * dy + dz * dz <= r2) {
            return region;
        }
    }
    return null;
}

/** Returns an existing region containing `pos`, or creates a new one centred at `pos`. */
function _getOrCreateRegion(world: PhysicsWorld, pos: Vec3): WorldRegion {
    return _findRegion(world._fo!, pos) ?? _createRegion(world, pos);
}

function _createRegion(world: PhysicsWorld, pos: Vec3): WorldRegion {
    const fo = world._fo!;
    const hknp = world._hknp;
    const newWorld = hknp.HP_World_Create()[1];
    hknp.HP_World_SetGravity(newWorld, fo.gravity);
    const limits = hknp.HP_World_GetSpeedLimit(world._hkWorld);
    hknp.HP_World_SetSpeedLimit(newWorld, limits[1], limits[2]);
    const region: WorldRegion = {
        _world: newWorld,
        origin: { x: pos.x, y: pos.y, z: pos.z },
        gravity: [...fo.gravity],
    };
    fo.regions.push(region);
    return region;
}

// ─── Hooks ───────────────────────────────────────────────────────────

function _placeBody(world: PhysicsWorld, body: PhysicsBody, startsAsleep: boolean, regionPose: number[][]): void {
    const hknp = world._hknp;
    const pose = _nodeWorldQTransform(world, body.node, regionPose);
    const p = pose[0]!;
    const region = _getOrCreateRegion(world, { x: p[0]!, y: p[1]!, z: p[2]! });
    // Add first, then set the transform: Havok resets a body's transform when it is added.
    hknp.HP_World_AddBody(region._world, body._hkBody, startsAsleep);
    hknp.HP_Body_SetQTransform(body._hkBody, _toRegion(pose, region.origin, regionPose));
    body._region = region;
}

function _inRange(x: number, y: number, z: number, radius: number): boolean {
    return x * x + y * y + z * z <= radius * radius;
}

function _setTransform(world: PhysicsWorld, body: PhysicsBody, pose: number[][], regionPose: number[][], checked?: CheckedTeleport): boolean {
    const fo = world._fo!;
    const current = body._region!;
    const [x, y, z] = pose[0]! as [number, number, number];
    const { origin: previousOrigin } = current;
    const destination = _inRange(x - previousOrigin.x, y - previousOrigin.y, z - previousOrigin.z, fo.radius * 1.2) ? current : _findRegion(fo, { x, y, z });
    const origin = destination?.origin ?? { x, y, z };
    const localPose = _toRegion(pose, origin, regionPose);
    const hknp = world._hknp;
    const handle = body._hkBody;
    if (checked === "explicit") {
        validateNativePose(body, localPose);
    } else if (checked && !isNativePose(localPose)) {
        return false;
    }
    const migrate = checked && destination !== current;
    const previousPose = migrate ? hknp.HP_Body_GetQTransform(handle)[1] : undefined;
    const activation = migrate ? hknp.HP_Body_GetActivationState?.(handle)[1] : undefined;
    const next = destination ?? _createRegion(world, origin);
    const result = _setRegionTransform(world, body, next, localPose);
    if (!checked || nativeSucceeded(hknp, result)) {
        return true;
    }
    let restored = true;
    if (migrate) {
        // Re-adding resets the native pose, even when the write itself is rejected.
        restored = nativeSucceeded(hknp, _setRegionTransform(world, body, current, previousPose));
        if (activation !== undefined) {
            hknp.HP_Body_SetActivationState(handle, activation);
        }
        if (!destination) {
            hknp.HP_World_Release(next._world);
            fo.regions.pop();
        }
    }
    if (checked === "explicit") {
        if (!restored) {
            throw new Error(`Havok rejected the teleport for "${body.node.name}" and could not restore its previous native pose.`);
        }
        throwNativeTeleportError(body, result);
    }
    return false;
}

function _setRegionTransform(world: PhysicsWorld, body: PhysicsBody, next: WorldRegion, localPose: number[][], linearVelocity?: number[]): unknown {
    const hknp = world._hknp;
    const current = body._region!;
    const handle = body._hkBody;
    if (next === current) {
        return hknp.HP_Body_SetQTransform(handle, localPose);
    }
    const linVel = linearVelocity ?? hknp.HP_Body_GetLinearVelocity(handle)[1];
    const angVel = hknp.HP_Body_GetAngularVelocity(handle)[1];
    hknp.HP_World_RemoveBody(current._world, handle);
    hknp.HP_World_AddBody(next._world, handle, false);
    const result = hknp.HP_Body_SetQTransform(handle, localPose);
    hknp.HP_Body_SetLinearVelocity(handle, linVel);
    hknp.HP_Body_SetAngularVelocity(handle, angVel);
    body._region = next;
    return result;
}

function _step(world: PhysicsWorld, dt: number, regionPose: number[][]): void {
    const hknp = world._hknp;
    const bodies = world._bodies;
    const regions = world._fo!.regions;

    // Re-region bodies that drifted out of their region BEFORE stepping.
    for (let i = 0; i < bodies.length; i++) {
        _reRegionBody(world, bodies[i]!);
    }

    // Pre-step: same node → Havok rules as the single-world step (TELEPORT snaps, ACTION drives).
    for (let i = 0; i < bodies.length; i++) {
        const b = bodies[i]!;
        if (b._prestepType !== PhysicsPrestepType.DISABLED && (b.motionType === (PhysicsMotionType.ANIMATED as number) || b._preStep)) {
            _syncNodeToBody(hknp, b, b._prestepType === PhysicsPrestepType.ACTION, regionPose);
        }
    }

    // Step every region world.
    for (let i = 0; i < regions.length; i++) {
        hknp.HP_World_Step(regions[i]!._world, dt);
    }

    // Post-step: sync DYNAMIC bodies from Havok → node.
    if (!world._parent?.syncDynamicBodies(bodies, _syncBodyToNode, hknp)) {
        for (let i = 0; i < bodies.length; i++) {
            const b = bodies[i]!;
            if (b.motionType === (PhysicsMotionType.DYNAMIC as number)) {
                _syncBodyToNode(hknp, b);
            }
        }
    }

    // Reclaim regions emptied by migration.
    _gcRegions(world);
}

function _setGravity(world: PhysicsWorld, gravity: number[], worldPosition?: Vec3): void {
    const fo = world._fo!;
    const hknp = world._hknp;
    if (worldPosition) {
        const region = _getOrCreateRegion(world, worldPosition);
        region.gravity = gravity;
        hknp.HP_World_SetGravity(region._world, gravity);
        return;
    }
    fo.gravity = gravity;
    for (const region of fo.regions) {
        region.gravity = gravity;
        hknp.HP_World_SetGravity(region._world, gravity);
    }
}

function _getRegionGravity(world: PhysicsWorld, worldPosition: Vec3): number[] {
    return _getOrCreateRegion(world, worldPosition).gravity;
}

function _setVelocityLimits(world: PhysicsWorld, maxLinear: number, maxAngular: number): void {
    for (const region of world._fo!.regions) {
        world._hknp.HP_World_SetSpeedLimit(region._world, maxLinear, maxAngular);
    }
}

function _dispose(world: PhysicsWorld): void {
    const hknp = world._hknp;
    const bodies = world._bodies;
    for (let i = bodies.length - 1; i >= 0; i--) {
        const b = bodies[i]!;
        hknp.HP_World_RemoveBody(b._region!._world, b._hkBody);
        hknp.HP_Body_Release(b._hkBody);
    }
    bodies.length = 0;
    const regions = world._fo!.regions;
    for (const region of regions) {
        hknp.HP_World_Release(region._world);
    }
    regions.length = 0;
}

// ─── Migration & sync ────────────────────────────────────────────────

/**
 * Moves a body to the correct region if it has drifted past `radius * 1.2` (hysteresis) from its
 * current region's origin, preserving linear and angular velocity. Uses a one-second velocity
 * look-ahead to prefer joining an existing target region over spawning a throwaway one.
 */
function _reRegionBody(world: PhysicsWorld, body: PhysicsBody): void {
    const hknp = world._hknp;
    const fo = world._fo!;
    const current = body._region!;

    const pose = hknp.HP_Body_GetQTransform(body._hkBody)[1] as number[][];
    const [x, y, z] = pose[0]! as [number, number, number];

    // Distance from region origin == magnitude of the local position.
    if (_inRange(x, y, z, fo.radius * 1.2)) {
        return;
    }

    const linVel = hknp.HP_Body_GetLinearVelocity(body._hkBody)[1];
    const worldPos: Vec3 = { x: x + current.origin.x, y: y + current.origin.y, z: z + current.origin.z };
    const lookAhead: Vec3 = { x: worldPos.x + linVel[0], y: worldPos.y + linVel[1], z: worldPos.z + linVel[2] };

    let next = _findRegion(fo, lookAhead);
    if (!next || next === current) {
        next = _getOrCreateRegion(world, worldPos);
    }
    if (next === current) {
        return;
    }

    const o = next.origin;
    _setRegionTransform(world, body, next, [[worldPos.x - o.x, worldPos.y - o.y, worldPos.z - o.z], pose[1]!], linVel);
}

/** Releases any non-default region that no longer holds any bodies. */
function _gcRegions(world: PhysicsWorld): void {
    const regions = world._fo!.regions;
    if (regions.length <= 1) {
        return;
    }
    const hknp = world._hknp;
    const used = new Set<WorldRegion>();
    for (let i = 0; i < world._bodies.length; i++) {
        used.add(world._bodies[i]!._region!);
    }
    for (let i = regions.length - 1; i >= 1; i--) {
        const region = regions[i]!;
        if (!used.has(region)) {
            hknp.HP_World_Release(region._world);
            regions.splice(i, 1);
        }
    }
}

function _syncBodyToNode(hknp: any, body: PhysicsBody): void {
    const t = hknp.HP_Body_GetQTransform(body._hkBody)[1];
    const pos = t[0]; // [x, y, z] in region-local space
    const rot = t[1]; // [x, y, z, w]
    const o = body._region!.origin;
    const world = body._world;
    const node = body.node;
    const x = pos[0] + o.x;
    const y = pos[1] + o.y;
    const z = pos[2] + o.z;
    const result = world._parent?.write(node, x, y, z, rot[0], rot[1], rot[2], rot[3]) ?? "unparented";
    if (result === "unparented") {
        node.position.set(x, y, z);
        node.rotationQuaternion.set(rot[0], rot[1], rot[2], rot[3]);
    }
}

function _syncNodeToBody(hknp: any, body: PhysicsBody, target: boolean, regionPose: number[][]): void {
    const world = body._world;
    const pose = _nodeWorldQTransform(world, body.node, regionPose);
    if (!target) {
        const checked = body._submitPrestep && body.motionType === PhysicsMotionType.ANIMATED ? "animated" : undefined;
        if (!_setTransform(world, body, pose, regionPose, checked)) {
            holdAnimatedBody(hknp, body._hkBody);
        }
        return;
    }
    const localPose = _toRegion(pose, body._region!.origin, regionPose);
    const [x, y, z] = localPose[0]! as [number, number, number];
    body._submitPrestep?.(
        hknp,
        body,
        localPose,
        _inRange(x, y, z, world._fo!.radius * 1.2)
            ? undefined
            : "lies outside its floating-origin region and was ignored; use PhysicsPrestepType.TELEPORT or setPhysicsBodyTransform to move it across regions"
    );
}

/** Node world pose; the node's local TRS unless parented physics is enabled. */
function _nodeWorldQTransform(world: PhysicsWorld, node: PhysicsBody["node"], out: number[][]): number[][] {
    const pose = world._parent?.read(node);
    if (pose) {
        return pose;
    }
    const p = node.position;
    const q = node.rotationQuaternion;
    const outPosition = out[0]!;
    const outRotation = out[1]!;
    outPosition[0] = p.x;
    outPosition[1] = p.y;
    outPosition[2] = p.z;
    outRotation[0] = q.x;
    outRotation[1] = q.y;
    outRotation[2] = q.z;
    outRotation[3] = q.w;
    return out;
}

/** Rewrites a world pose (in place) into the region's local coordinates. */
function _toRegion(pose: number[][], o: Vec3, out: number[][]): number[][] {
    const p = pose[0]!;
    const q = pose[1]!;
    const outPosition = out[0]!;
    const outRotation = out[1]!;
    outPosition[0] = p[0]! - o.x;
    outPosition[1] = p[1]! - o.y;
    outPosition[2] = p[2]! - o.z;
    outRotation[0] = q[0]!;
    outRotation[1] = q[1]!;
    outRotation[2] = q[2]!;
    outRotation[3] = q[3]!;
    return out;
}
