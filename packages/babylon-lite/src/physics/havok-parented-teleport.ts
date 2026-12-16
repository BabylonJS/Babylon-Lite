import type { Quat, Vec3 } from "../math/types.js";
import type { RegionTeleport } from "./havok-floating-origin.js";
import { nativeSucceeded, throwNativeTeleportError, validateNativePose } from "./havok-native-pose.js";
import type { HavokParentContext } from "./havok-parented-bodies.js";
import { moveRegionChecked } from "./havok-region-teleport.js";
import type { PhysicsBody, PhysicsWorld } from "./havok.js";

function rejectRegionTeleport(body: PhysicsBody, result: unknown, restored: boolean): never {
    if (!restored) {
        throw new Error(`Havok rejected the teleport for "${body.node.name}" and could not restore its previous native pose.`);
    }
    throwNativeTeleportError(body, result);
}

const submitExplicitRegionTeleport: RegionTeleport = (body, destination, origin, pose, createRegion, moveBody) => {
    validateNativePose(body, pose);
    return moveRegionChecked(body, destination, origin, pose, createRegion, moveBody, rejectRegionTeleport);
};

/** Preflights and commits an explicit ordinary-body teleport before writing its local pose. */
export function teleportParentedBody(parent: HavokParentContext, world: PhysicsWorld, body: PhysicsBody, position: Vec3, rotation: Quat): void {
    const node = body.node;
    // The arguments can alias the node's TRS, which unlocking a matrix-backed node overwrites.
    const { x: px, y: py, z: pz } = position;
    const { x: qx, y: qy, z: qz, w: qw } = rotation;
    parent.validateWritable(node);
    const pose = [
        [px, py, pz],
        [qx, qy, qz, qw],
    ];
    const fo = world._fo;
    if (!fo) {
        validateNativePose(body, pose);
    }
    const commit = () => {
        if (fo) {
            fo.setTransform(world, body, pose, submitExplicitRegionTeleport);
        } else {
            const hknp = world._hknp;
            const result = hknp.HP_Body_SetQTransform(body._hkBody, pose);
            if (!nativeSucceeded(hknp, result)) {
                throwNativeTeleportError(body, result);
            }
        }
    };
    if (parent.write(node, px, py, pz, qx, qy, qz, qw, commit) === "unparented") {
        node.position.set(px, py, pz);
        node.rotationQuaternion.set(qx, qy, qz, qw);
    }
}
