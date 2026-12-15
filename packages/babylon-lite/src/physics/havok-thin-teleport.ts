import { nativeSucceeded, throwNativeTeleportError } from "./havok-native-pose.js";
import type { PhysicsBody } from "./havok.js";

/** Move native instances as a batch, restoring earlier writes if Havok rejects one. */
export function teleportThinInstances(hknp: any, body: PhysicsBody, handles: any[], pose: [number[], number[]]): void {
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
}
