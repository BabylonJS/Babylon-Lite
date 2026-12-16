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
import { composeMat4IntoBuffer } from "../math/compose-mat4-into-buffer.js";
import { decomposeMat4 } from "../math/decompose-mat4.js";
import { tryInvertConditionedBasis, usesFloat32Basis } from "../math/conditioned-basis.js";
import { allocateMat4 } from "../math/_matrix-allocator.js";
import { mat4Determinant3 } from "../math/mat4-determinant3.js";
import { createParentedTeleport } from "./havok-parented-teleport.js";
import type { submitCheckedRegionTeleport } from "./havok-region-teleport.js";
import { PhysicsMotionType } from "./physics-motion-types.js";
import { writeRigidRotation } from "./rigid-pose.js";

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
    /** Handles checked explicit teleports for ordinary bodies. */
    teleport(world: PhysicsWorld, body: PhysicsBody, position: Vec3, rotation: Quat): true;
    /** Handles post-step sync of dynamic bodies in ancestors-first order. */
    syncDynamicBodies<T>(bodies: PhysicsBody[], sync: (context: T, body: PhysicsBody) => void, context: T): true;
    /** Bodies ordered ancestors-first, so a node's parent pose is final before the node is written. */
    order(bodies: PhysicsBody[]): PhysicsBody[];
    /** Releases body references retained in the ordering scratch after synchronization. */
    releaseOrder(): void;
}

/** Creates the parent-aware conversion context. All per-step storage is owned by the context. */
export function createHavokParentContext(getRegionTeleport?: () => typeof submitCheckedRegionTeleport): HavokParentContext {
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
            if (localMatrix) {
                // A local reflection stays in the decomposed scale, exactly like the equivalent TRS node.
                writeRigidRotation(localMatrix, 0, rawRotation);
            }
            const p = pose[0];
            const q = localMatrix ? rawRotation : node.rotationQuaternion;
            const lp = node.position;
            const lx = localMatrix ? localMatrix[12]! : lp.x;
            const ly = localMatrix ? localMatrix[13]! : lp.y;
            const lz = localMatrix ? localMatrix[14]! : lp.z;
            if (parent) {
                const parentMatrix = parent.worldMatrix;
                for (let i = 0; i < 3; i++) {
                    p[i] = transformLinear(parentMatrix, i, lx, ly, lz) + parentMatrix[12 + i]!;
                }
                const s = writeRigidRotation(parentMatrix, 0, parentRotation) ? -1 : 1;
                multiplyQuat(parentRotation, s * q.x, q.y, s * q.z, q.w, pose[1]);
            } else {
                p[0] = lx;
                p[1] = ly;
                p[2] = lz;
                pose[1][0] = q.x;
                pose[1][1] = q.y;
                pose[1][2] = q.z;
                pose[1][3] = q.w;
            }
            return pose;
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
                    sx = basisColumnLength(m, 0);
                    sy = basisColumnLength(m, 4) * (mat4Determinant3(m) < 0 ? -1 : 1);
                    sz = basisColumnLength(m, 8);
                } else {
                    // Sign each basis length in the ordinary body's rigid frame, even when two mirrors cancel the determinant.
                    const q = this.read(node)![1] as [number, number, number, number];
                    composeMat4IntoBuffer(inverseParent, 0, 0, 0, 0, ...q, 1, 1, 1);
                    sx = signedScale(m, inverseParent, 0);
                    sy = signedScale(m, inverseParent, 4);
                    sz = signedScale(m, inverseParent, 8);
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
            const requested = pose[0];
            requested[0] = px;
            requested[1] = py;
            requested[2] = pz;
            const tx = parentMatrix[12]!;
            const ty = parentMatrix[13]!;
            const tz = parentMatrix[14]!;
            const dx = px - tx;
            const dy = py - ty;
            const dz = pz - tz;
            const x = transformLinear(inverseParent, 0, dx, dy, dz);
            const y = transformLinear(inverseParent, 1, dx, dy, dz);
            const z = transformLinear(inverseParent, 2, dx, dy, dz);
            const localFloat32 = usesFloat32Basis((node._trsMatrix ??= allocateMat4()));
            const worldFloat32 = usesFloat32Basis(node.worldMatrix);
            const roundLocal = localFloat32 ? Math.fround : Number;
            const rx = roundLocal(x);
            const ry = roundLocal(y);
            const rz = roundLocal(z);
            // Use the coarser storage epsilon to cover both roundings and the three-term products.
            // Use the world-space scale: large cancelling local coordinates must not relax the budget.
            const epsilon = localFloat32 || worldFloat32 ? 2 ** -23 : Number.EPSILON;
            const tolerance = 8 * epsilon * Math.max(Math.abs(tx), Math.abs(ty), Math.abs(tz), Math.abs(dx), Math.abs(dy), Math.abs(dz));
            if (!Number.isFinite(tolerance)) {
                return rejectWrite(node, Boolean(beforeWrite));
            }
            for (let i = 0; i < 3; i++) {
                const reconstructed = transformLinear(parentMatrix, i, rx, ry, rz) + parentMatrix[12 + i]!;
                const actual = worldFloat32 ? Math.fround(reconstructed) : reconstructed;
                if (!(Math.abs(actual - requested[i]!) <= tolerance)) {
                    return rejectWrite(node, Boolean(beforeWrite));
                }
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
            const [lx, ly, lz, lw] = local as [number, number, number, number];
            const inv = 1 / Math.sqrt(lx * lx + ly * ly + lz * lz + lw * lw);
            if (!(inv > 0 && inv < Infinity)) {
                return rejectWrite(node, Boolean(beforeWrite));
            }
            beforeWrite?.();
            unlockMatrixNode(node);
            node.position.set(x, y, z);
            node.rotationQuaternion.set(s * lx * inv, ly * inv, s * lz * inv, lw * inv);
            warned.delete(node);
            return "written";
        },

        teleport: createParentedTeleport(getRegionTeleport),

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
            let hasCyclicBody = false;
            for (let i = 0; i < bodies.length; i++) {
                const body = bodies[i]!;
                if (body.motionType !== PhysicsMotionType.DYNAMIC) {
                    depths[i] = -1;
                    continue;
                }
                let depth = 0;
                let p = body.node.parent;
                let fast = p;
                // The depth walker also serves as Floyd's slow pointer.
                while (p) {
                    depth++;
                    p = getParent(p);
                    fast = fast ? getParent(fast) : null;
                    fast = fast ? getParent(fast) : null;
                    if (p && p === fast) {
                        hasCyclicBody = true;
                        depth = -1;
                        break;
                    }
                }
                depths[i] = depth;
                maxDepth = Math.max(maxDepth, depth);
            }
            if (maxDepth === 0 && !hasCyclicBody) {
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

function transformLinear(matrix: ArrayLike<number>, row: number, x: number, y: number, z: number): number {
    return matrix[row]! * x + matrix[4 + row]! * y + matrix[8 + row]! * z;
}

function basisColumnLength(matrix: Mat4, column: number): number {
    return Math.hypot(Math.hypot(matrix[column]!, matrix[column + 1]!), matrix[column + 2]!);
}

function signedScale(matrix: Mat4, rotation: Float64Array, column: number): number {
    const a = matrix[column]!,
        b = matrix[column + 1]!,
        c = matrix[column + 2]!;
    const length = basisColumnLength(matrix, column);
    return a * rotation[column]! + b * rotation[column + 1]! + c * rotation[column + 2]! < 0 ? -length : length;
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
    for (let a = 0; a < 8; a += 4) {
        const x = m[a]!;
        const y = m[a + 1]!;
        const z = m[a + 2]!;
        const length = basisColumnLength(m, a);
        for (let b = a + 4; b < 12; b += 4) {
            const other = basisColumnLength(m, b);
            const dot = x * m[b]! + y * m[b + 1]! + z * m[b + 2]!;
            if (length > 1e-8 && other > 1e-8 && Math.abs(dot) > length * other * 1e-4) {
                return true;
            }
        }
    }
    return false;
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
