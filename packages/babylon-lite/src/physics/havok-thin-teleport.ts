import type { Quat, Vec3 } from "../math/types.js";
import type { Mesh } from "../mesh/mesh.js";
import { flushThinInstances } from "../mesh/thin-instance.js";
import { nativeSucceeded, throwNativeTeleportError, validateNativePose } from "./havok-native-pose.js";
import type { PhysicsBody, PhysicsWorld } from "./havok.js";

/** Explicit-only transaction; the thin stepping module only stages local matrices. */
export function teleportThinInstances(world: PhysicsWorld, body: PhysicsBody, position: Vec3, rotation: Quat): boolean {
    const thin = world._thin;
    if (thin?.count(body) === undefined) {
        return false;
    }
    const pose: [number[], number[]] = [
        [position.x, position.y, position.z],
        [rotation.x, rotation.y, rotation.z, rotation.w],
    ];
    validateNativePose(body, pose);
    const [handles, matrices] = thin.stageTeleport(body, pose);
    const hknp = world._hknp;
    const previous = handles.map((handle) => hknp.HP_Body_GetQTransform(handle)[1]);
    for (let i = 0; i < handles.length; i++) {
        const result = hknp.HP_Body_SetQTransform(handles[i], pose);
        if (!nativeSucceeded(hknp, result)) {
            let rollbackFailed = false;
            for (let j = i - 1; j >= 0; j--) {
                if (!nativeSucceeded(hknp, hknp.HP_Body_SetQTransform(handles[j], previous[j]))) {
                    rollbackFailed = true;
                }
            }
            if (rollbackFailed) {
                throw new Error(`Havok rejected the teleport for "${body.node.name}" and could not restore all instances.`);
            }
            throwNativeTeleportError(body, result);
        }
    }
    const mesh = body.node as Mesh;
    mesh.thinInstances!.matrices.set(matrices);
    flushThinInstances(mesh);
    return true;
}
