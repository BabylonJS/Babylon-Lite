import type { RegionTeleport } from "./havok-floating-origin.js";
import { isNativePose, nativeSucceeded, readNativePose, settleAnimatedPrestep, validateNativePose } from "./havok-native-pose.js";
import { PhysicsMotionType } from "./physics-motion-types.js";
import type { PhysicsBody } from "./havok.js";

type RegionTeleportRejection = (body: PhysicsBody, result: unknown, restored: boolean) => void;
type RegionTeleportArgs = Parameters<RegionTeleport>;

/** Checked region moves are only installed by explicit parented teleports and ACTION. */
export function submitCheckedRegionTeleport(
    body: PhysicsBody,
    destination: RegionTeleportArgs[1],
    origin: RegionTeleportArgs[2],
    pose: RegionTeleportArgs[3],
    createRegion: RegionTeleportArgs[4],
    moveBody: RegionTeleportArgs[5],
    reject?: RegionTeleportRejection
): boolean {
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
            settleAnimatedPrestep(body, false);
            return true;
        }
    }
    const current = body._region!;
    const previousPose = destination !== current ? readNativePose(hknp, handle) : undefined;
    const activation = previousPose && hknp.HP_Body_GetActivationState?.(handle)[1];
    const next = destination ?? createRegion(world, origin);
    const result = moveBody(world, body, next, pose);
    const accepted = nativeSucceeded(hknp, result);
    let restored = true;
    if (!accepted && previousPose) {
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
    if (reject) {
        if (!accepted) {
            reject(body, result, restored);
        }
    } else {
        settleAnimatedPrestep(body, accepted);
        if (accepted) {
            body._warnedRegionRollback = false;
        } else if (!restored && !body._warnedRegionRollback) {
            body._warnedRegionRollback = true;
            console.warn(`Floating-origin TELEPORT for "${body.node.name}" could not restore its previous native pose.`);
        }
    }
    return true;
}
