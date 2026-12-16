import { isFiniteFloat32, isUnitQuaternion, nativeSucceeded } from "./havok-native-pose.js";
import type { PhysicsBody } from "./havok.js";
import type { ThinInstanceTeleport } from "./havok-thin-instances.js";

/** Stage rendering, move native instances as a batch, and publish only after native success. */
export const teleportThinInstances: ThinInstanceTeleport = (hknp, state, position, rotation, warnOnly, stage, commit, invalidCarrierMessage) => {
    const [body, handles] = state;
    const pose: [number[], number[]] = [
        [position.x, position.y, position.z],
        [rotation.x, rotation.y, rotation.z, rotation.w],
    ];
    if (!validateThinTeleportPose(body, pose, warnOnly)) {
        return;
    }
    if (!stage(state, hknp, pose)) {
        throw new Error(invalidCarrierMessage);
    }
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
            const code = String(result?.value ?? result);
            reportThinTeleportRejection(warnOnly, body.node.name, "native", code);
            return;
        }
    }
    commit(state);
};

function validateThinTeleportPose(body: PhysicsBody, pose: [number[], number[]], warnOnly: boolean): boolean {
    if (!pose.every((part) => part.every(isFiniteFloat32))) {
        return reportThinTeleportRejection(warnOnly, body.node.name, "range");
    }
    return isUnitQuaternion(pose[1]) || reportThinTeleportRejection(warnOnly, body.node.name, "rotation");
}

/** Catch only the diagnostic for an already classified rejection, not the transaction. */
function reportThinTeleportRejection(warnOnly: boolean, name: string, reason: "range" | "rotation" | "native", code?: string): false {
    try {
        if (reason === "range") {
            throw new Error(`Cannot teleport thin instances of "${name}": the native pose is not representable in Float32.`);
        }
        if (reason === "rotation") {
            throw new Error(`Cannot teleport thin instances of "${name}": rotation must be a unit quaternion.`);
        }
        throw new Error(`Havok rejected the teleport for "${name}" (result ${code}); instance poses are unchanged.`);
    } catch (error) {
        if (!warnOnly) {
            throw error;
        }
        console.warn(error);
        return false;
    }
}
