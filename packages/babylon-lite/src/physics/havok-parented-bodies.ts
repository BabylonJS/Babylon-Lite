/**
 * Havok bodies on parented scene nodes.
 *
 * Havok stores every body as a rigid world pose (position + unit quaternion), while a scene node
 * stores a local TRS relative to its parent. This module converts between the two for nodes whose
 * transform is not already world-space: nodes with a parent, and raw-matrix nodes created by
 * `createSceneNodeFromMatrix` (glTF `matrix` nodes).
 *
 * It is installed on `PhysicsWorld._parent` only by `enableHavokParentedPhysics`, so physics scenes
 * that never parent a body keep their unparented fast path and never bundle this code.
 *
 * Conventions (see docs/lite/architecture/physics-parented-bodies.md):
 * - Position uses the exact inverse of the parent's world matrix.
 * - Rotation uses an orthonormal, scale-free parent orientation `Rp`, so non-uniform parent scale
 *   never shears the extracted rotation: `qWorld = Rp * qLocal` and `qLocal = inverse(Rp) * qWorld`.
 * - A mirrored parent (negative determinant) folds its reflection into a negative Y axis, matching
 *   `decomposeMat4`. Conjugating a rotation by that reflection negates its quaternion X and Z.
 */

import type { Mat4, Quat, Vec3 } from "../math/types.js";
import type { Mesh } from "../mesh/mesh.js";
import type { IWorldMatrixProvider } from "../scene/parentable.js";
import type { SceneNode } from "../scene/scene-node.js";
import type { PhysicsAggregateOptions, PhysicsBody, PhysicsShapeParameters, PhysicsWorld } from "./havok.js";
import { inferPrimitiveShapeParams, type PhysicsShapeType } from "./havok-primitive-shape-params.js";
import { decomposeMat4 } from "../math/decompose-mat4.js";
import { tryInvertConditionedBasis, usesFloat32Basis } from "../math/conditioned-basis.js";
import { mat4Determinant3 } from "../math/mat4-determinant3.js";
import { PhysicsMotionType } from "./physics-motion-types.js";
import { writeRigidRotation } from "./rigid-pose.js";
import { nativeSucceeded, throwNativeTeleportError, validateNativePose } from "./havok-native-pose.js";

/** Havok `[[x, y, z], [x, y, z, w]]` pose. */
export type HavokQTransform = [number[], number[]];

/** @internal Parent-aware node ⇄ body pose conversion installed on `PhysicsWorld._parent`. */
export interface HavokParentContext {
    /** Node world pose, or `null` when the node's local TRS already is its world pose.
     *  The returned arrays are context-owned scratch, valid until the next call. */
    read(node: SceneNode): HavokQTransform | null;
    /** Throws before a body may write `node`: a locked sheared local matrix has no TRS equivalent. */
    validateWritable(node: SceneNode): void;
    /** Completed primitive parameters in the inherited rigid frame, or undefined for a root TRS node. */
    shapeParams(
        world: PhysicsWorld,
        node: Mesh,
        type: PhysicsShapeType,
        options: PhysicsAggregateOptions,
        applyNodeScale: boolean,
        min: readonly [number, number, number],
        max: readonly [number, number, number]
    ): PhysicsShapeParameters | undefined;
    /** Stages the local pose, optionally commits the native pose, then applies the local write. */
    write(node: SceneNode, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, beforeWrite?: () => void): "written" | "unparented" | "singular";
    /** Preflights and commits an explicit ordinary-body teleport. */
    teleport(world: PhysicsWorld, body: PhysicsBody, position: Vec3, rotation: Quat): true;
    /** Handles post-step sync of dynamic bodies in ancestors-first order. */
    syncDynamicBodies<T>(bodies: PhysicsBody[], sync: (context: T, body: PhysicsBody) => void, context: T): true;
    /** Bodies ordered ancestors-first, so a node's parent pose is final before the node is written. */
    order(bodies: PhysicsBody[]): PhysicsBody[];
    /** Releases body references retained in the ordering scratch after synchronization. */
    releaseOrder(): void;
}

/** Creates the parent-aware conversion context. All per-step storage is owned by the context. */
export function createHavokParentContext(): HavokParentContext {
    const pose: HavokQTransform = [
        [0, 0, 0],
        [0, 0, 0, 1],
    ];
    const parentRotation: Quat = { x: 0, y: 0, z: 0, w: 1 };
    const rawRotation: Quat = { x: 0, y: 0, z: 0, w: 1 };
    const inverseParent = new Float64Array(16);
    const sorted: PhysicsBody[] = [];
    const depths: number[] = [];
    const offsets: number[] = [];
    const warned = new WeakSet<SceneNode>();

    function rejectWrite(node: SceneNode, explicit: boolean): "singular" {
        const message = `Cannot write a Havok pose to "${node.name}": the parent transform is singular or the local pose is not representable.`;
        if (explicit) {
            throw new Error(message);
        }
        if (!warned.has(node)) {
            warned.add(node);
            console.warn(message);
        }
        return "singular";
    }

    return {
        read(node) {
            const parent = node.parent;
            // An unlocked matrix (partial TRS seed, `setParent`) stays authoritative until a TRS write clears it.
            const localMatrix = (node._localMatrix as Mat4 | undefined) ?? null;
            if (!parent && !localMatrix) {
                return null;
            }
            const p = pose[0];
            if (parent) {
                const parentMatrix = parent.worldMatrix;
                const lx = localMatrix ? localMatrix[12]! : node.position.x;
                const ly = localMatrix ? localMatrix[13]! : node.position.y;
                const lz = localMatrix ? localMatrix[14]! : node.position.z;
                p[0] = parentMatrix[0]! * lx + parentMatrix[4]! * ly + parentMatrix[8]! * lz + parentMatrix[12]!;
                p[1] = parentMatrix[1]! * lx + parentMatrix[5]! * ly + parentMatrix[9]! * lz + parentMatrix[13]!;
                p[2] = parentMatrix[2]! * lx + parentMatrix[6]! * ly + parentMatrix[10]! * lz + parentMatrix[14]!;
                const mirroredParent = writeRigidRotation(parentMatrix, 0, parentRotation);
                let qx: number, qy: number, qz: number, qw: number;
                if (localMatrix) {
                    // A local reflection stays in the decomposed scale, exactly like the equivalent TRS node.
                    writeRigidRotation(localMatrix, 0, rawRotation);
                    qx = rawRotation.x;
                    qy = rawRotation.y;
                    qz = rawRotation.z;
                    qw = rawRotation.w;
                } else {
                    const q = node.rotationQuaternion;
                    qx = q.x;
                    qy = q.y;
                    qz = q.z;
                    qw = q.w;
                }
                const s = mirroredParent ? -1 : 1;
                multiplyQuat(parentRotation, s * qx, qy, s * qz, qw, pose[1]);
            } else {
                p[0] = localMatrix![12]!;
                p[1] = localMatrix![13]!;
                p[2] = localMatrix![14]!;
                writeRigidRotation(localMatrix!, 0, parentRotation);
                pose[1][0] = parentRotation.x;
                pose[1][1] = parentRotation.y;
                pose[1][2] = parentRotation.z;
                pose[1][3] = parentRotation.w;
            }
            return pose;
        },

        validateWritable(node) {
            if (node._localMatrixLocked && hasShear(node._localMatrix as Mat4)) {
                throw new Error(`Cannot drive matrix-backed node "${node.name}" with a Havok body because its local matrix contains shear.`);
            }
        },

        teleport(world, body, position, rotation) {
            const node = body.node;
            // The arguments can alias the node's TRS, which unlocking a matrix-backed node overwrites.
            const { x: px, y: py, z: pz } = position;
            const { x: qx, y: qy, z: qz, w: qw } = rotation;
            this.validateWritable(node);
            const commit = () => teleportNativeBody(world, body, px, py, pz, qx, qy, qz, qw);
            if (this.write(node, px, py, pz, qx, qy, qz, qw, commit) === "unparented") {
                node.position.set(px, py, pz);
                node.rotationQuaternion.set(qx, qy, qz, qw);
            }
            return true;
        },

        shapeParams(world, node, type, options, applyNodeScale, min, max) {
            const parent = node.parent;
            if (!parent && !node._localMatrix) {
                return undefined;
            }
            let sx = 1,
                sy = 1,
                sz = 1;
            if (applyNodeScale) {
                const m = node.worldMatrix;
                if (!parent || (world._thin && node.thinInstances)) {
                    // Thin-instance poses use a canonical signed-Y scale, not the ordinary carrier pose.
                    sx = Math.hypot(m[0]!, m[1]!, m[2]!);
                    sy = Math.hypot(m[4]!, m[5]!, m[6]!) * (mat4Determinant3(m) < 0 ? -1 : 1);
                    sz = Math.hypot(m[8]!, m[9]!, m[10]!);
                } else {
                    // Sign each basis length in the ordinary body's rigid frame, even when two mirrors cancel the determinant.
                    const [x, y, z, w] = this.read(node)![1] as [number, number, number, number];
                    sx = signedScale(m, 0, 1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y));
                    sy = signedScale(m, 4, 2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x));
                    sz = signedScale(m, 8, 2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y));
                }
            }
            // Reflect and reorder the carrier's bounds before inference. Roots keep ordinary endpoint rules.
            if (parent && sy < 0) {
                const minY = min[1];
                min = [min[0], -max[1], min[2]];
                max = [max[0], -minY, max[2]];
                sy = -sy;
            }
            const endpointX = parent ? (min[0] + max[0]) * 0.5 * sx : 0;
            const endpointZ = parent ? (min[2] + max[2]) * 0.5 * sz : 0;
            return inferPrimitiveShapeParams(type, options, min, max, sx, sy, sz, endpointX, endpointZ);
        },

        write(node, px, py, pz, qx, qy, qz, qw, beforeWrite) {
            if (node._localMatrixLocked && hasShear(node._localMatrix as Mat4)) {
                return rejectWrite(node, Boolean(beforeWrite));
            }
            const parent = node.parent;
            if (!parent) {
                beforeWrite?.();
                unlockMatrixNode(node);
                warned.delete(node);
                return "unparented";
            }
            const parentMatrix = parent.worldMatrix;
            if (!tryInvertConditionedBasis(parentMatrix, inverseParent)) {
                return rejectWrite(node, Boolean(beforeWrite));
            }
            const m = inverseParent;
            const x = m[0]! * px + m[4]! * py + m[8]! * pz + m[12]!;
            const y = m[1]! * px + m[5]! * py + m[9]! * pz + m[13]!;
            const z = m[2]! * px + m[6]! * py + m[10]! * pz + m[14]!;
            const toStorage = usesFloat32Basis(node.worldMatrix) ? Math.fround : Number;
            if (!Number.isFinite(toStorage(x)) || !Number.isFinite(toStorage(y)) || !Number.isFinite(toStorage(z))) {
                return rejectWrite(node, Boolean(beforeWrite));
            }
            const mirrored = writeRigidRotation(parentMatrix, 0, parentRotation);
            const r = parentRotation;
            // Conjugate in place: the next rotation extraction rewrites the scratch.
            r.x = -r.x;
            r.y = -r.y;
            r.z = -r.z;
            const local = pose[1];
            multiplyQuat(r, qx, qy, qz, qw, local);
            const s = mirrored ? -1 : 1;
            const inv = 1 / Math.hypot(local[0]!, local[1]!, local[2]!, local[3]!);
            if (!(inv > 0 && inv < Infinity)) {
                return rejectWrite(node, Boolean(beforeWrite));
            }
            const lx = s * local[0]! * inv;
            const ly = local[1]! * inv;
            const lz = s * local[2]! * inv;
            const lw = local[3]! * inv;
            beforeWrite?.();
            unlockMatrixNode(node);
            node.position.set(x, y, z);
            node.rotationQuaternion.set(lx, ly, lz, lw);
            warned.delete(node);
            return "written";
        },

        syncDynamicBodies(bodies, sync, context) {
            try {
                const ordered = this.order(bodies);
                for (let i = 0; i < ordered.length; i++) {
                    const body = ordered[i]!;
                    if (ordered !== bodies || body.motionType === PhysicsMotionType.DYNAMIC) {
                        sync(context, body);
                    }
                }
            } finally {
                this.releaseOrder();
            }
            return true;
        },

        order(bodies) {
            let maxDepth = 0;
            let hasParentedBody = false;
            let hasCyclicBody = false;
            for (let i = 0; i < bodies.length; i++) {
                const body = bodies[i]!;
                if (body.motionType !== PhysicsMotionType.DYNAMIC) {
                    depths[i] = -1;
                    continue;
                }
                let depth = 0;
                let cyclic = false;
                let p = body.node.parent;
                let slow = p;
                let fast = p;
                while (p) {
                    depth++;
                    p = getParent(p);
                    slow = slow ? getParent(slow) : null;
                    fast = fast ? getParent(fast) : null;
                    fast = fast ? getParent(fast) : null;
                    if (slow && fast && slow === fast) {
                        cyclic = true;
                        break;
                    }
                }
                if (cyclic) {
                    depths[i] = -1;
                    hasCyclicBody = true;
                    continue;
                }
                depths[i] = depth;
                maxDepth = Math.max(maxDepth, depth);
                hasParentedBody ||= depth > 0;
            }
            if (!hasParentedBody && !hasCyclicBody) {
                sorted.length = 0;
                return bodies;
            }
            // Stable counting sort by depth: no comparator closure and no per-step allocation.
            offsets.length = maxDepth + 2;
            offsets.fill(0);
            for (let i = 0; i < bodies.length; i++) {
                if (depths[i]! >= 0) {
                    offsets[depths[i]! + 1]!++;
                }
            }
            for (let d = 1; d <= maxDepth + 1; d++) {
                offsets[d]! += offsets[d - 1]!;
            }
            sorted.length = offsets[maxDepth + 1]!;
            for (let i = 0; i < bodies.length; i++) {
                if (depths[i]! >= 0) {
                    sorted[offsets[depths[i]!]!++] = bodies[i]!;
                }
            }
            return sorted;
        },
        releaseOrder() {
            sorted.length = 0;
            depths.length = 0;
            offsets.length = 0;
        },
    };
}

function teleportNativeBody(world: PhysicsWorld, body: PhysicsBody, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number): void {
    const hknp = world._hknp;
    const handle = body._hkBody;
    const fo = world._fo;
    const position = { x: px, y: py, z: pz };
    const destination = fo?.findTransformRegion(body, px, py, pz);
    const origin = destination?.origin ?? (fo ? position : { x: 0, y: 0, z: 0 });
    const pose = [
        [px - origin.x, py - origin.y, pz - origin.z],
        [qx, qy, qz, qw],
    ];
    validateNativePose(body, pose);

    let result;
    if (fo && destination !== body._region) {
        const current = body._region!;
        const previousPose = hknp.HP_Body_GetQTransform(handle)[1];
        const activation = hknp.HP_Body_GetActivationState?.(handle)[1];
        const next = destination ?? fo.createRegion(world, position);
        result = fo.setRegionTransform(world, body, next, pose);
        if (!nativeSucceeded(hknp, result)) {
            // Re-adding the body resets its native pose; repair it before reporting failure.
            fo.setRegionTransform(world, body, current, previousPose);
            if (activation !== undefined) {
                hknp.HP_Body_SetActivationState(handle, activation);
            }
            if (!destination) {
                hknp.HP_World_Release(next._world);
                fo.regions.pop();
            }
            throwNativeTeleportError(body, result);
        }
    } else {
        result = hknp.HP_Body_SetQTransform(handle, pose);
        if (!nativeSucceeded(hknp, result)) {
            throwNativeTeleportError(body, result);
        }
    }
}

function signedScale(matrix: Mat4, column: number, x: number, y: number, z: number): number {
    const a = matrix[column]!,
        b = matrix[column + 1]!,
        c = matrix[column + 2]!;
    const length = Math.hypot(a, b, c);
    return a * x + b * y + c * z < 0 ? -length : length;
}

/** A raw-matrix node ignores (locked) or is overridden by (unlocked) its TRS. Seed its TRS from the
 *  validated matrix once so physics can drive it, mirroring what `setParent` does for the same nodes.
 *  An unlocked matrix already accepts TRS writes, which drop any shear it carried. */
function unlockMatrixNode(node: SceneNode): void {
    const matrix = node._localMatrix as Mat4 | undefined;
    if (!matrix) {
        return;
    }
    const { translation: t, rotation: r, scale: s } = decomposeMat4(matrix);
    node._localMatrix = undefined;
    node._localMatrixLocked = undefined;
    node.position.set(t.x, t.y, t.z);
    node.rotationQuaternion.set(r.x, r.y, r.z, r.w);
    node.scaling.set(s.x, s.y, s.z);
}

function hasShear(m: Mat4): boolean {
    const x = Math.hypot(m[0]!, m[1]!, m[2]!);
    const y = Math.hypot(m[4]!, m[5]!, m[6]!);
    const z = Math.hypot(m[8]!, m[9]!, m[10]!);
    const xy = m[0]! * m[4]! + m[1]! * m[5]! + m[2]! * m[6]!;
    const xz = m[0]! * m[8]! + m[1]! * m[9]! + m[2]! * m[10]!;
    const yz = m[4]! * m[8]! + m[5]! * m[9]! + m[6]! * m[10]!;
    return (x > 1e-8 && y > 1e-8 && Math.abs(xy) > x * y * 1e-4) || (x > 1e-8 && z > 1e-8 && Math.abs(xz) > x * z * 1e-4) || (y > 1e-8 && z > 1e-8 && Math.abs(yz) > y * z * 1e-4);
}

function getParent(parent: IWorldMatrixProvider): IWorldMatrixProvider | null {
    return (parent as IWorldMatrixProvider & { parent?: IWorldMatrixProvider | null }).parent ?? null;
}

function multiplyQuat(a: Quat, bx: number, by: number, bz: number, bw: number, out: number[]): void {
    out[0] = a.w * bx + a.x * bw + a.y * bz - a.z * by;
    out[1] = a.w * by - a.x * bz + a.y * bw + a.z * bx;
    out[2] = a.w * bz + a.x * by - a.y * bx + a.z * bw;
    out[3] = a.w * bw - a.x * bx - a.y * by - a.z * bz;
}
