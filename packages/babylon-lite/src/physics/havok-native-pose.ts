import type { PhysicsBody } from "./havok.js";
import { PhysicsMotionType, PhysicsPrestepType } from "./physics-motion-types.js";

export function isFiniteFloat32(value: number): boolean {
    return Number.isFinite(Math.fround(value));
}

export function isUnitQuaternion(q: number[]): boolean {
    const [x, y, z, w] = q as [number, number, number, number];
    return Math.abs(x * x + y * y + z * z + w * w - 1) <= 1e-3;
}

export function isNativePose(pose: number[][]): boolean {
    return pose[0]!.every(isFiniteFloat32) && isUnitQuaternion(pose[1]!);
}

export function validateNativePose(body: PhysicsBody, pose: number[][]): void {
    if (!pose[0]!.every(isFiniteFloat32) || !pose[1]!.every(isFiniteFloat32)) {
        throw new Error(`Cannot teleport "${body.node.name}": the native pose is not representable in Float32.`);
    }
    if (!isUnitQuaternion(pose[1]!)) {
        throw new Error(`Cannot teleport "${body.node.name}": rotation must be a unit quaternion.`);
    }
}

export function nativeSucceeded(hknp: any, result: unknown): boolean {
    return result === (hknp.Result?.RESULT_OK ?? 0);
}

export function throwNativeTeleportError(body: PhysicsBody, result: unknown): never {
    const code = (result as { value?: number } | undefined)?.value ?? result;
    throw new Error(`Havok rejected the teleport for "${body.node.name}" (result ${code}).`);
}

let rejectedActionBodies: WeakSet<PhysicsBody> | undefined;

export function readNativePose(hknp: any, handle: any): [[number, number, number], [number, number, number, number]] {
    return hknp.HP_Body_GetQTransform(handle)[1];
}

/** Supersedes the prior target's linear and angular velocity without moving the animated body. */
export function holdAnimatedBody(hknp: any, handle: any): void {
    hknp.HP_Body_SetTargetQTransform(handle, readNativePose(hknp, handle));
}

/** Holds on rejection or on the TELEPORT that retires a pending ACTION drive. */
export function settleAnimatedPrestep(body: PhysicsBody, accepted: boolean): void {
    if (!accepted || body._actionVelocityPending) {
        body._actionVelocityPending = false;
        holdAnimatedBody(body._world._hknp, body._hkBody);
    }
}

/** Submits a checked ACTION and retires its velocity on the next TELEPORT. */
export function submitPrestep(hknp: any, body: PhysicsBody, pose: number[][], regionLimit?: number): void {
    const handle = body._hkBody;
    const animated = body.motionType === PhysicsMotionType.ANIMATED;
    if (body._prestepType === PhysicsPrestepType.TELEPORT) {
        const accepted = nativeSucceeded(hknp, hknp.HP_Body_SetQTransform(handle, pose));
        if (animated) {
            settleAnimatedPrestep(body, accepted);
        }
        return;
    }
    const p = pose[0]!;
    const x = p[0]!;
    const y = p[1]!;
    const z = p[2]!;
    const outsideRegion = regionLimit !== undefined && x * x + y * y + z * z > regionLimit * regionLimit;
    if (!outsideRegion && isNativePose(pose) && nativeSucceeded(hknp, hknp.HP_Body_SetTargetQTransform(handle, pose))) {
        body._actionVelocityPending = animated;
        rejectedActionBodies?.delete(body);
        return;
    }
    if (animated) {
        settleAnimatedPrestep(body, false);
    }
    const warned = (rejectedActionBodies ??= new WeakSet());
    if (!warned.has(body)) {
        warned.add(body);
        const reason = outsideRegion
            ? "lies outside its floating-origin region and was ignored; use PhysicsPrestepType.TELEPORT or setPhysicsBodyTransform to move it across regions"
            : "was rejected; Havok requires a Float32-representable position and a unit quaternion";
        console.warn(`ACTION target for "${body.node.name}" ${reason}.`);
    }
}
