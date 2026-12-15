import type { PhysicsBody } from "./havok.js";
import { PhysicsMotionType } from "./physics-motion-types.js";

export function isFiniteFloat32(value: number): boolean {
    return Number.isFinite(Math.fround(value));
}

export function isUnitQuaternion(q: number[]): boolean {
    const [x, y, z, w] = q as [number, number, number, number];
    return Math.abs(x * x + y * y + z * z + w * w - 1) <= 1e-3;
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

/** Rejection must supersede the prior target's velocity for an animated body, not a dynamic one. */
export function submitActionTarget(hknp: any, body: PhysicsBody, pose: number[][], rejectionReason?: string): void {
    const handle = body._hkBody;
    if (!rejectionReason && pose[0]!.every(isFiniteFloat32) && isUnitQuaternion(pose[1]!) && nativeSucceeded(hknp, hknp.HP_Body_SetTargetQTransform(handle, pose))) {
        rejectedActionBodies?.delete(body);
        return;
    }
    if (body.motionType === PhysicsMotionType.ANIMATED) {
        hknp.HP_Body_SetTargetQTransform(handle, hknp.HP_Body_GetQTransform(handle)[1]);
    }
    const warned = (rejectedActionBodies ??= new WeakSet());
    if (!warned.has(body)) {
        warned.add(body);
        const reason = rejectionReason ?? "was rejected; Havok requires a Float32-representable position and a unit quaternion";
        console.warn(`ACTION target for "${body.node.name}" ${reason}.`);
    }
}
