/** TransformNode — alias for SceneNode. A scene graph node with TRS, parent, and children.
 *
 *  TransformNode is now a pure type alias for SceneNode, giving all scene entities
 *  a common base. createTransformNode delegates to createSceneNode. */

import type { Mesh } from "../mesh/mesh.js";
import { initMeshTransform } from "../mesh/mesh.js";
import type { Mat4, Mat4Storage } from "../math/types.js";
import { retain } from "../resource/ref-count.js";
import { copyLightBase } from "../light/light-clone.js";
import type { SceneNode } from "./scene-node.js";
import { createSceneNode, createSceneNodeFromMatrix } from "./scene-node.js";

export type { SceneNode } from "./scene-node.js";

/** TransformNode is a SceneNode — pure type alias, no extra fields. */
export type TransformNode = SceneNode;

/** Create a TransformNode (SceneNode) with TRS values and lazy world matrix.
 *  Parameters: name, position (px,py,pz), rotation quaternion (qx,qy,qz,qw), scaling (sx,sy,sz).
 *  Omitted values default to the identity transform (applied once, in `initSceneNodeTransform`). */
export function createTransformNode(
    name: string,
    px?: number,
    py?: number,
    pz?: number,
    qx?: number,
    qy?: number,
    qz?: number,
    qw?: number,
    sx?: number,
    sy?: number,
    sz?: number
): TransformNode {
    return createSceneNode(name, px, py, pz, qx, qy, qz, qw, sx, sy, sz);
}

/** Deep-clone a SceneNode tree. Meshes share ref-counted GPU buffers; specialized
 *  SceneNodes such as lights provide their own independent clone constructor. */
export function cloneTransformNode(src: SceneNode): SceneNode {
    if ("_gpu" in src) {
        return cloneMeshNode(src as unknown as Mesh);
    }

    const clone =
        src._cloneNode?.(copyLightBase) ??
        (src._localMatrix
            ? src._localMatrixLocked
                ? createSceneNodeFromMatrix(src.name + "_clone", (src._localMatrix as unknown as Mat4Storage).slice() as unknown as Mat4)
                : createSceneNodeFromMatrix(
                      src.name + "_clone",
                      (src._localMatrix as unknown as Mat4Storage).slice() as unknown as Mat4,
                      src.position,
                      src.rotationQuaternion,
                      src.scaling
                  )
            : createTransformNode(
                  src.name + "_clone",
                  src.position.x,
                  src.position.y,
                  src.position.z,
                  src.rotationQuaternion.x,
                  src.rotationQuaternion.y,
                  src.rotationQuaternion.z,
                  src.rotationQuaternion.w,
                  src.scaling.x,
                  src.scaling.y,
                  src.scaling.z
              ));
    for (const child of src.children) {
        const childClone = cloneTransformNode(child);
        childClone.parent = clone;
        clone.children.push(childClone);
    }
    return clone;
}

function cloneMeshNode(mesh: Mesh): Mesh {
    if (mesh._clone) {
        throw Error(mesh._clone);
    }
    // A disposed mesh already released its claims and may hold destroyed handles. Cloning it
    // would retain claims the clone can never release (it cannot enter a scene, so nothing
    // ever disposes it), pinning the buffers forever — reject it here instead.
    if (mesh._disposed) {
        throw Error(`Mesh "${mesh.name}" cannot be cloned: it was disposed when it left its last scene.`);
    }
    const meshClone = initMeshTransform(
        {
            ...mesh,
            name: mesh.name + "_clone",
            children: [],
            // Share the SAME `_gpu` object (not a copy) — the wrapper's identity is the ref-count
            // key in resource/ref-count.ts, so both meshes must point at the exact same instance
            // for `disposeMeshGpu` to know they're co-owners of the underlying GPUBuffers.
            _gpu: mesh._gpu,
            _localMatrix: undefined,
            _localMatrixLocked: undefined,
            _trsMatrix: undefined,
        },
        mesh.position.x,
        mesh.position.y,
        mesh.position.z,
        0,
        0,
        0,
        mesh.scaling.x,
        mesh.scaling.y,
        mesh.scaling.z
    );
    // `skeleton`/`vat`/`morphTargets`/`thinInstances` are already shared by reference via the `...mesh`
    // spread above. Register the extra ownership for all shared GPU resources so `disposeMeshGpu`
    // only destroys their buffers once the LAST owning mesh (source or clone) releases them —
    // otherwise disposing one mesh would free buffers the other still renders with.
    for (const r of [mesh._gpu, mesh.skeleton, mesh.vat, mesh.morphTargets, mesh.thinInstances]) {
        if (r) {
            retain(r);
        }
    }
    // Copy the source rotation as a QUATERNION — the Euler round-trip (mesh.rotation.x/y/z) is lossy
    // near gimbal lock and would skew the clone. set() marks the world matrix dirty so it recomputes.
    const rq = mesh.rotationQuaternion;
    meshClone.rotationQuaternion.set(rq.x, rq.y, rq.z, rq.w);
    if (mesh._localMatrix) {
        meshClone._localMatrix = (mesh._localMatrix as unknown as Mat4Storage).slice() as unknown as Mat4;
        meshClone._localMatrixLocked = mesh._localMatrixLocked;
    }
    for (const child of mesh.children) {
        const childClone = cloneTransformNode(child);
        childClone.parent = meshClone;
        meshClone.children.push(childClone);
    }
    return meshClone;
}
