import type { PhysicsBody } from "./havok.js";

export function isFiniteFloat32(value: number): boolean {
    return Number.isFinite(Math.fround(value));
}

export function validateNativePose(body: PhysicsBody, pose: number[][]): void {
    if (!pose[0]!.every(isFiniteFloat32) || !pose[1]!.every(isFiniteFloat32)) {
        throw new Error(`Cannot teleport "${body.node.name}": the native pose is not representable in Float32.`);
    }
}

export function checkNativeTeleport(hknp: any, body: PhysicsBody, result: number): void {
    if (result !== (hknp.Result?.RESULT_OK ?? 0)) {
        throw new Error(`Havok rejected the teleport for "${body.node.name}" (result ${result}).`);
    }
}
