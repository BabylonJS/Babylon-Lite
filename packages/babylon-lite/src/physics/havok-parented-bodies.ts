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

import type { Mat4, Mat4Storage, Quat } from "../math/types.js";
import type { Mesh } from "../mesh/mesh.js";
import type { IWorldMatrixProvider } from "../scene/parentable.js";
import type { SceneNode } from "../scene/scene-node.js";
import type { PhysicsAggregateOptions, PhysicsBody, PhysicsShapeParameters, PhysicsWorld } from "./havok.js";
import { inferPrimitiveShapeParams, type PhysicsShapeType } from "./havok-primitive-shape-params.js";
import { _quatFromRotationBasis } from "../math/create-quat-from-rotation-mat4.js";
import { decomposeMat4 } from "../math/decompose-mat4.js";
import { tryInvertMat4ToRef } from "../math/invert-mat4-to-ref.js";
import { mat4Determinant3 } from "../math/mat4-determinant3.js";
import { PhysicsMotionType } from "./physics-motion-types.js";

/** Havok `[[x, y, z], [x, y, z, w]]` pose. */
export type HavokQTransform = [number[], number[]];

/** @internal Parent-aware node ⇄ body pose conversion installed on `PhysicsWorld._parent`. */
export interface HavokParentContext {
    /** Node world pose, or `null` when the node's local TRS already is its world pose.
     *  The returned arrays are context-owned scratch, valid until the next call. */
    read(node: SceneNode): HavokQTransform | null;
    /** Shared thin ACTION world pose in context scratch, or undefined for a root TRS carrier. */
    thinActionTarget(mesh: Mesh, writeThinPose: (source: Mat4, offset: number, rotation: Quat, transform: HavokQTransform) => HavokQTransform): HavokQTransform | undefined;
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
    /** Writes a world pose to local TRS, or reports an unparented or singular-parent node. */
    write(node: SceneNode, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number): "written" | "unparented" | "singular";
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
                const mirroredParent = writeBasisRotation(parentMatrix, parentRotation);
                let qx: number, qy: number, qz: number, qw: number;
                if (localMatrix) {
                    // A local reflection stays in the decomposed scale, exactly like the equivalent TRS node.
                    writeBasisRotation(localMatrix, rawRotation);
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
                writeBasisRotation(localMatrix!, parentRotation);
                pose[1][0] = parentRotation.x;
                pose[1][1] = parentRotation.y;
                pose[1][2] = parentRotation.z;
                pose[1][3] = parentRotation.w;
            }
            return pose;
        },

        thinActionTarget(mesh, writeThinPose) {
            return mesh.parent || mesh._localMatrix ? writeThinPose(mesh.worldMatrix, 0, rawRotation, pose) : undefined;
        },

        validateWritable(node) {
            if (node._localMatrixLocked && hasShear(node._localMatrix as Mat4)) {
                throw new Error(`Cannot drive matrix-backed node "${node.name}" with a Havok body because its local matrix contains shear.`);
            }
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
                    const { scale } = decomposeMat4(m);
                    sx = scale.x;
                    sy = scale.y;
                    sz = scale.z;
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

        write(node, px, py, pz, qx, qy, qz, qw) {
            const parent = node.parent;
            if (!parent) {
                unlockMatrixNode(node);
                return "unparented";
            }
            if (!tryInvertMat4ToRef(parent.worldMatrix as unknown as Mat4Storage, inverseParent)) {
                return "singular";
            }
            unlockMatrixNode(node);
            const m = inverseParent;
            node.position.set(m[0]! * px + m[4]! * py + m[8]! * pz + m[12]!, m[1]! * px + m[5]! * py + m[9]! * pz + m[13]!, m[2]! * px + m[6]! * py + m[10]! * pz + m[14]!);
            const mirrored = writeBasisRotation(parent.worldMatrix, parentRotation);
            const r = parentRotation;
            // Conjugate in place: the scratch is rewritten by the next writeParentRotation call.
            r.x = -r.x;
            r.y = -r.y;
            r.z = -r.z;
            const local = pose[1];
            multiplyQuat(r, qx, qy, qz, qw, local);
            const s = mirrored ? -1 : 1;
            const inv = 1 / Math.hypot(local[0]!, local[1]!, local[2]!, local[3]!);
            node.rotationQuaternion.set(s * local[0]! * inv, local[1]! * inv, s * local[2]! * inv, local[3]! * inv);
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

function signedScale(matrix: Mat4, column: number, x: number, y: number, z: number): number {
    const a = matrix[column]!,
        b = matrix[column + 1]!,
        c = matrix[column + 2]!;
    const length = Math.hypot(a, b, c);
    return a * x + b * y + c * z < 0 ? -length : length;
}

/** A raw-matrix node ignores (locked) or is overridden by (unlocked) its TRS. Seed its TRS from the
 *  matrix once so physics can drive it, mirroring what `setParent` does for the same nodes. Body APIs
 *  call `validateWritable` before mutating Havok; the shear check here is the backstop for any other
 *  writer. An unlocked matrix already accepts TRS writes, which drop any shear it carried. */
function unlockMatrixNode(node: SceneNode): void {
    const matrix = node._localMatrix as Mat4 | undefined;
    if (!matrix) {
        return;
    }
    if (node._localMatrixLocked && hasShear(matrix)) {
        throw new Error(`Cannot write a Havok pose to matrix-backed node "${node.name}" because its local matrix contains shear.`);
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

/** Writes the parent's orthonormal world orientation and returns whether the parent is mirrored.
 *  Gram–Schmidt on the X and Y basis columns removes scale and shear. */
function getParent(parent: IWorldMatrixProvider): IWorldMatrixProvider | null {
    return (parent as IWorldMatrixProvider & { parent?: IWorldMatrixProvider | null }).parent ?? null;
}

function writeBasisRotation(m: Mat4, out: Quat): boolean {
    let x0 = m[0]!,
        x1 = m[1]!,
        x2 = m[2]!;
    let y0 = m[4]!,
        y1 = m[5]!,
        y2 = m[6]!;
    const mirrored = mat4Determinant3(m) < 0;
    const xl = Math.hypot(x0, x1, x2);
    x0 /= xl;
    x1 /= xl;
    x2 /= xl;
    const d = x0 * y0 + x1 * y1 + x2 * y2;
    y0 -= d * x0;
    y1 -= d * x1;
    y2 -= d * x2;
    const yl = (mirrored ? -1 : 1) / Math.hypot(y0, y1, y2);
    y0 *= yl;
    y1 *= yl;
    y2 *= yl;
    if (!Number.isFinite(x0 + y0 + x1 + y1 + x2 + y2)) {
        out.x = out.y = out.z = 0;
        out.w = 1;
        return false;
    }
    _quatFromRotationBasis(x0, y0, x1 * y2 - x2 * y1, x1, y1, x2 * y0 - x0 * y2, x2, y2, x0 * y1 - x1 * y0, out);
    const inv = 1 / Math.hypot(out.x, out.y, out.z, out.w);
    out.x *= inv;
    out.y *= inv;
    out.z *= inv;
    out.w *= inv;
    return mirrored;
}

function multiplyQuat(a: Quat, bx: number, by: number, bz: number, bw: number, out: number[]): void {
    out[0] = a.w * bx + a.x * bw + a.y * bz - a.z * by;
    out[1] = a.w * by - a.x * bz + a.y * bw + a.z * bx;
    out[2] = a.w * bz + a.x * by - a.y * bx + a.z * bw;
    out[3] = a.w * bw - a.x * bx - a.y * by - a.z * bz;
}
