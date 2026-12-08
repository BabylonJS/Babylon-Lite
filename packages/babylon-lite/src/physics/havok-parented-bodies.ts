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
import type { IWorldMatrixProvider } from "../scene/parentable.js";
import type { SceneNode } from "../scene/scene-node.js";
import type { PhysicsBody } from "./havok.js";
import { _quatFromRotationBasis } from "../math/create-quat-from-rotation-mat4.js";
import { decomposeMat4 } from "../math/decompose-mat4.js";
import { tryInvertMat4ToRef } from "../math/invert-mat4-to-ref.js";

/** Havok `[[x, y, z], [x, y, z, w]]` pose. */
export type HavokQTransform = [number[], number[]];

/** @internal Parent-aware node ⇄ body pose conversion installed on `PhysicsWorld._parent`. */
export interface HavokParentContext {
    /** Node world pose, or `null` when the node's local TRS already is its world pose.
     *  The returned arrays are context-owned scratch, valid until the next call. */
    read(node: SceneNode): HavokQTransform | null;
    /** Writes a world pose into the node's local TRS. Returns `false` when the node's local TRS
     *  is its world pose (or the parent is singular), leaving the plain write to the caller. */
    write(node: SceneNode, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number): boolean;
    /** Bodies ordered ancestors-first, so a node's parent pose is final before the node is written. */
    order(bodies: PhysicsBody[]): PhysicsBody[];
}

/** Creates the parent-aware conversion context. All per-step storage is owned by the context. */
export function createHavokParentContext(): HavokParentContext {
    const pose: HavokQTransform = [
        [0, 0, 0],
        [0, 0, 0, 1],
    ];
    const parentRotation: Quat = { x: 0, y: 0, z: 0, w: 1 };
    const inverseParent = new Float64Array(16);
    const sorted: PhysicsBody[] = [];
    const depths: number[] = [];
    const offsets: number[] = [];

    return {
        read(node) {
            unlockMatrixNode(node);
            const parent = node.parent;
            if (!parent) {
                return null;
            }
            const world = node.worldMatrix;
            const mirrored = writeParentRotation(parent, parentRotation);
            const q = node.rotationQuaternion;
            const s = mirrored ? -1 : 1;
            const p = pose[0];
            p[0] = world[12]!;
            p[1] = world[13]!;
            p[2] = world[14]!;
            multiplyQuat(parentRotation, s * q.x, q.y, s * q.z, q.w, pose[1]);
            return pose;
        },

        write(node, px, py, pz, qx, qy, qz, qw) {
            unlockMatrixNode(node);
            const parent = node.parent;
            if (!parent || !tryInvertMat4ToRef(parent.worldMatrix as unknown as Mat4Storage, inverseParent)) {
                return false;
            }
            const m = inverseParent;
            node.position.set(m[0]! * px + m[4]! * py + m[8]! * pz + m[12]!, m[1]! * px + m[5]! * py + m[9]! * pz + m[13]!, m[2]! * px + m[6]! * py + m[10]! * pz + m[14]!);
            const mirrored = writeParentRotation(parent, parentRotation);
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
            return true;
        },

        order(bodies) {
            let maxDepth = 0;
            for (let i = 0; i < bodies.length; i++) {
                let depth = 0;
                for (let p = bodies[i]!.node.parent; p; p = (p as Partial<SceneNode>).parent ?? null) {
                    depth++;
                }
                depths[i] = depth;
                maxDepth = Math.max(maxDepth, depth);
            }
            if (maxDepth === 0) {
                return bodies;
            }
            // Stable counting sort by depth: no comparator closure and no per-step allocation.
            offsets.length = maxDepth + 1;
            offsets.fill(0);
            for (let i = 0; i < bodies.length; i++) {
                if (depths[i]! < maxDepth) {
                    offsets[depths[i]! + 1]!++;
                }
            }
            for (let d = 1; d <= maxDepth; d++) {
                offsets[d]! += offsets[d - 1]!;
            }
            sorted.length = bodies.length;
            for (let i = 0; i < bodies.length; i++) {
                sorted[offsets[depths[i]!]!++] = bodies[i]!;
            }
            return sorted;
        },
    };
}

/** A locked raw-matrix node ignores TRS writes. Seed its TRS from the matrix once so physics can
 *  drive it, mirroring what `setParent` does for the same nodes. */
function unlockMatrixNode(node: SceneNode): void {
    if (!node._localMatrixLocked) {
        return;
    }
    const { translation: t, rotation: r, scale: s } = decomposeMat4(node._localMatrix as Mat4);
    node._localMatrix = undefined;
    node._localMatrixLocked = undefined;
    node.position.set(t.x, t.y, t.z);
    node.rotationQuaternion.set(r.x, r.y, r.z, r.w);
    node.scaling.set(s.x, s.y, s.z);
}

/** Writes the parent's orthonormal world orientation and returns whether the parent is mirrored.
 *  Gram–Schmidt on the X and Y basis columns removes scale and shear. */
function writeParentRotation(parent: IWorldMatrixProvider, out: Quat): boolean {
    const m = parent.worldMatrix;
    let x0 = m[0]!,
        x1 = m[1]!,
        x2 = m[2]!;
    let y0 = m[4]!,
        y1 = m[5]!,
        y2 = m[6]!;
    const mirrored = (x1 * y2 - x2 * y1) * m[8]! + (x2 * y0 - x0 * y2) * m[9]! + (x0 * y1 - x1 * y0) * m[10]! < 0;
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
