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
import { checkNativeTeleport, validateNativePose } from "./havok-native-pose.js";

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
    setTransform(world: PhysicsWorld, body: PhysicsBody, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, checked?: boolean): void;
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
        setTransform: _setTransform,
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
    const pose = _nodeWorldQTransform(world, body.node);
    const p = pose[0]!;
    const region = _getOrCreateRegion(world, { x: p[0]!, y: p[1]!, z: p[2]! });
    // Add first, then set the transform: Havok resets a body's transform when it is added.
    hknp.HP_World_AddBody(region._world, body._hkBody, startsAsleep);
    hknp.HP_Body_SetQTransform(body._hkBody, _toRegion(pose, region, regionPose));
    body._region = region;
}

function _setTransform(world: PhysicsWorld, body: PhysicsBody, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, checked = false): void {
    const hknp = world._hknp;
    const fo = world._fo!;
    const current = body._region!;
    const margin = fo.radius * 1.2;
    const dx = px - current.origin.x;
    const dy = py - current.origin.y;
    const dz = pz - current.origin.z;
    // Select the destination from the requested world pose, never from the pre-teleport position.
    const position = dx * dx + dy * dy + dz * dz <= margin * margin ? null : { x: px, y: py, z: pz };
    const destination = position ? _findRegion(fo, position) : current;
    const o = destination?.origin ?? position!;
    const pose = [
        [px - o.x, py - o.y, pz - o.z],
        [qx, qy, qz, qw],
    ];
    if (checked) {
        validateNativePose(body, pose);
    }
    const next = destination ?? _createRegion(world, position!);
    const handle = body._hkBody;
    if (next !== current) {
        const linVel = hknp.HP_Body_GetLinearVelocity(handle)[1];
        const angVel = hknp.HP_Body_GetAngularVelocity(handle)[1];
        const previousPose = checked ? hknp.HP_Body_GetQTransform(handle)[1] : undefined;
        const activation = checked ? hknp.HP_Body_GetActivationState?.(handle)[1] : undefined;
        hknp.HP_World_RemoveBody(current._world, handle);
        hknp.HP_World_AddBody(next._world, handle, false);
        const result = hknp.HP_Body_SetQTransform(handle, pose);
        const rejected = checked && result !== (hknp.Result?.RESULT_OK ?? 0);
        if (rejected) {
            // Adding a body resets its native pose; undo the migration before reporting failure.
            hknp.HP_World_RemoveBody(next._world, handle);
            hknp.HP_World_AddBody(current._world, handle, false);
            hknp.HP_Body_SetQTransform(handle, previousPose);
            if (!destination) {
                hknp.HP_World_Release(next._world);
                fo.regions.pop();
            }
        } else {
            body._region = next;
        }
        hknp.HP_Body_SetLinearVelocity(handle, linVel);
        hknp.HP_Body_SetAngularVelocity(handle, angVel);
        if (rejected) {
            if (activation !== undefined) {
                hknp.HP_Body_SetActivationState(handle, activation);
            }
            checkNativeTeleport(hknp, body, result);
        }
    } else {
        const result = hknp.HP_Body_SetQTransform(handle, pose);
        if (checked) {
            checkNativeTeleport(hknp, body, result);
        }
    }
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

    const t = hknp.HP_Body_GetQTransform(body._hkBody)[1];
    const localPos = t[0];
    const orientation = t[1];

    // Distance from region origin == magnitude of the local position.
    const margin = fo.radius * 1.2;
    if (localPos[0] * localPos[0] + localPos[1] * localPos[1] + localPos[2] * localPos[2] <= margin * margin) {
        return;
    }

    const wx = localPos[0] + current.origin.x;
    const wy = localPos[1] + current.origin.y;
    const wz = localPos[2] + current.origin.z;

    const linVel = hknp.HP_Body_GetLinearVelocity(body._hkBody)[1];
    const angVel = hknp.HP_Body_GetAngularVelocity(body._hkBody)[1];

    const worldPos: Vec3 = { x: wx, y: wy, z: wz };
    const lookAhead: Vec3 = { x: wx + linVel[0], y: wy + linVel[1], z: wz + linVel[2] };

    let next = _findRegion(fo, lookAhead);
    if (!next || next === current) {
        next = _findRegion(fo, worldPos);
    }
    if (!next || next === current) {
        next = _getOrCreateRegion(world, worldPos);
    }
    if (next === current) {
        return;
    }

    hknp.HP_World_RemoveBody(current._world, body._hkBody);
    const o = next.origin;
    // Add first, then set the transform: Havok resets a body's transform when it is added.
    hknp.HP_World_AddBody(next._world, body._hkBody, false);
    hknp.HP_Body_SetQTransform(body._hkBody, [[wx - o.x, wy - o.y, wz - o.z], orientation]);
    hknp.HP_Body_SetLinearVelocity(body._hkBody, linVel);
    hknp.HP_Body_SetAngularVelocity(body._hkBody, angVel);
    body._region = next;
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
    const pose = _nodeWorldQTransform(body._world, body.node);
    if (!target) {
        const p = pose[0]!;
        const q = pose[1]!;
        body._world._fo!.setTransform(body._world, body, p[0]!, p[1]!, p[2]!, q[0]!, q[1]!, q[2]!, q[3]!);
        return;
    }
    const localPose = _toRegion(pose, body._region!, regionPose);
    const lp = localPose[0]!;
    const margin = body._world._fo!.radius * 1.2;
    // ACTION drives the body toward the target through its current region's world; a target in
    // another region cannot be reached by velocity, so skip it (keeping the frame alive) and point
    // at an explicit teleport instead.
    if (lp[0]! * lp[0]! + lp[1]! * lp[1]! + lp[2]! * lp[2]! > margin * margin) {
        if (body.motionType === PhysicsMotionType.ANIMATED) {
            hknp.HP_Body_SetTargetQTransform(body._hkBody, hknp.HP_Body_GetQTransform(body._hkBody)[1]);
        }
        // Warn once per continuous rejection episode; a later valid target rearms the warning.
        const warned = (_rejectedActionBodies ??= new WeakSet());
        if (!warned.has(body)) {
            warned.add(body);
            console.warn(
                `ACTION target for "${body.node.name}" lies outside its floating-origin region and was ignored; use PhysicsPrestepType.TELEPORT or setPhysicsBodyTransform to move it across regions.`
            );
        }
        return;
    }
    _rejectedActionBodies?.delete(body);
    hknp.HP_Body_SetTargetQTransform(body._hkBody, localPose);
}

let _rejectedActionBodies: WeakSet<PhysicsBody> | null = null;

/** Node world pose; the node's local TRS unless parented physics is enabled. */
function _nodeWorldQTransform(world: PhysicsWorld, node: PhysicsBody["node"]): number[][] {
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

/** Rewrites a world pose (in place) into the region's local coordinates. */
function _toRegion(pose: number[][], region: WorldRegion, out: number[][]): number[][] {
    const p = pose[0]!;
    const q = pose[1]!;
    const o = region.origin;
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
