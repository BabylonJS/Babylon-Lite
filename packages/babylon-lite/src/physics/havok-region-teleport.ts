import type { Vec3 } from "../math/types.js";
import type { RegionTeleport, WorldRegion } from "./havok-floating-origin.js";
import { holdAnimatedBody, isNativePose, nativeSucceeded } from "./havok-native-pose.js";
import { PhysicsMotionType } from "./physics-motion-types.js";
import type { PhysicsBody } from "./havok.js";

let failedRestorations: WeakSet<PhysicsBody> | undefined;

type ReportRejection = (body: PhysicsBody, result: unknown, restored: boolean) => void;

/** Checked region moves are only installed by explicit parented teleports and ACTION. */
export function moveRegionChecked(
    body: PhysicsBody,
    destination: WorldRegion | null,
    origin: Vec3,
    pose: number[][],
    createRegion: Parameters<RegionTeleport>[4],
    moveBody: Parameters<RegionTeleport>[5],
    reject: ReportRejection
): boolean {
    const world = body._world;
    const hknp = world._hknp;
    const handle = body._hkBody;
    const current = body._region!;
    const migrate = destination !== current;
    const previousPose = migrate ? hknp.HP_Body_GetQTransform(handle)[1] : undefined;
    const activation = migrate ? hknp.HP_Body_GetActivationState?.(handle)[1] : undefined;
    const next = destination ?? createRegion(world, origin);
    const result = moveBody(world, body, next, pose);
    if (nativeSucceeded(hknp, result)) {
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
    reject(body, result, restored);
    return false;
}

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

export const submitAnimatedRegionTeleport: RegionTeleport = (body, destination, origin, pose, createRegion, moveBody) => {
    if (body.motionType !== PhysicsMotionType.ANIMATED) {
        return false;
    }
    if (!isNativePose(pose)) {
        holdAnimatedBody(body._world._hknp, body._hkBody);
    } else if (moveRegionChecked(body, destination, origin, pose, createRegion, moveBody, holdAfterRejection)) {
        failedRestorations?.delete(body);
    }
    return true;
};
