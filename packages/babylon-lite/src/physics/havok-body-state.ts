import type { SceneNode } from "../scene/scene-node.js";
import type { PhysicsBody, PhysicsWorld } from "./havok.js";
import { PhysicsMotionType, PhysicsPrestepType } from "./physics-motion-types.js";

export function nativeMotionType(hknp: any, motionType: PhysicsMotionType): any {
    const native = hknp.MotionType;
    return motionType === PhysicsMotionType.STATIC ? native.STATIC : motionType === PhysicsMotionType.ANIMATED ? native.KINEMATIC : native.DYNAMIC;
}

export function createHavokBodyState(world: PhysicsWorld, node: SceneNode, motionType: PhysicsMotionType, handle: any): PhysicsBody {
    return {
        _hkBody: handle,
        _shape: null,
        _preStep: false,
        _prestepType: PhysicsPrestepType.TELEPORT,
        _world: world,
        node,
        motionType,
    };
}
