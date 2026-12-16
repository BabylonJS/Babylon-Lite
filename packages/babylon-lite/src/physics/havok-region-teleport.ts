import type { RegionTeleport } from "./havok-floating-origin.js";
import { holdAnimatedBody, isNativePose, nativeSucceeded, validateNativePose } from "./havok-native-pose.js";
import type { PhysicsBody } from "./havok.js";

let failedRestorations: WeakSet<PhysicsBody> | undefined;

export type RegionTeleportRejection = (body: PhysicsBody, result: unknown, restored: boolean) => void;

/** Checked region moves are only installed by explicit parented teleports and ACTION. */
export const submitCheckedRegionTeleport: RegionTeleport = (body, destination, origin, pose, createRegion, moveBody, reject) => {
    const world = body._world;
    const hknp = world._hknp;
    const handle = body._hkBody;
    if (reject) {
        validateNativePose(body, pose);
    } else if (!isNativePose(pose)) {
        holdAnimatedBody(hknp, handle);
        return;
    }
    const current = body._region!;
    const migrate = destination !== current;
    const previousPose = migrate ? hknp.HP_Body_GetQTransform(handle)[1] : undefined;
    const activation = migrate ? hknp.HP_Body_GetActivationState?.(handle)[1] : undefined;
    const next = destination ?? createRegion(world, origin);
    const result = moveBody(world, body, next, pose);
    if (nativeSucceeded(hknp, result)) {
        if (!reject) {
            failedRestorations?.delete(body);
        }
        return;
    }

    let restored = true;
    if (migrate) {
        // Adding to either region resets the transform even if Havok rejects the write.
        restored = nativeSucceeded(hknp, moveBody(world, body, current, previousPose));
        if (activation !== undefined) {
            hknp.HP_Body_SetActivationState(handle, activation);
        }
        if (!destination) {
            hknp.HP_World_Release(next._world);
            world._fo!.regions.pop();
        }
    }
    (reject ?? holdAfterRejection)(body, result, restored);
};

function holdAfterRejection(body: PhysicsBody, _result: unknown, restored: boolean): void {
    holdAnimatedBody(body._world._hknp, body._hkBody);
    if (!restored) {
        const warned = (failedRestorations ??= new WeakSet());
        if (!warned.has(body)) {
            warned.add(body);
            console.warn(`Floating-origin TELEPORT for "${body.node.name}" could not restore its previous native pose.`);
        }
    }
}
