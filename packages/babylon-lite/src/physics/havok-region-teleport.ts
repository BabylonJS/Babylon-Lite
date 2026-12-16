import type { RegionTeleport } from "./havok-floating-origin.js";
import { holdAnimatedBody, isNativePose, nativeSucceeded, validateNativePose } from "./havok-native-pose.js";
import { PhysicsMotionType } from "./physics-motion-types.js";
import type { PhysicsBody } from "./havok.js";

type RegionTeleportRejection = (body: PhysicsBody, result: unknown, restored: boolean) => void;

/** Checked region moves are only installed by explicit parented teleports and ACTION. */
export const submitCheckedRegionTeleport: (...args: [...Parameters<RegionTeleport>, reject?: RegionTeleportRejection]) => boolean = (
    body,
    destination,
    origin,
    pose,
    createRegion,
    moveBody,
    reject
) => {
    const world = body._world;
    const hknp = world._hknp;
    const handle = body._hkBody;
    if (reject) {
        validateNativePose(body, pose);
    } else {
        if (body.motionType !== PhysicsMotionType.ANIMATED) {
            return false;
        }
        if (!isNativePose(pose)) {
            holdAnimatedBody(hknp, handle);
            return true;
        }
    }
    const current = body._region!;
    const migrate = destination !== current;
    const previousPose = migrate ? hknp.HP_Body_GetQTransform(handle)[1] : undefined;
    const activation = migrate ? hknp.HP_Body_GetActivationState?.(handle)[1] : undefined;
    const next = destination ?? createRegion(world, origin);
    const result = moveBody(world, body, next, pose);
    if (nativeSucceeded(hknp, result)) {
        if (!reject && body._warnedRegionRollback) {
            body._warnedRegionRollback = false;
        }
        return true;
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
    return true;
};

function holdAfterRejection(body: PhysicsBody, _result: unknown, restored: boolean): void {
    holdAnimatedBody(body._world._hknp, body._hkBody);
    if (!restored && !body._warnedRegionRollback) {
        body._warnedRegionRollback = true;
        console.warn(`Floating-origin TELEPORT for "${body.node.name}" could not restore its previous native pose.`);
    }
}
