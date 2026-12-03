/** High-level Mesh — position/rotation/scaling + material + GPU geometry.
 *  Plain data (no scene reference). The scene collects meshes via addToScene(). */

import { BU } from "../engine/gpu-flags.js";
import type { EngineContext } from "../engine/engine.js";
import { createMappedBuffer } from "../resource/mapped-buffer.js";
import type { Material } from "../material/material.js";
import type { SkeletonData, MorphTargetData, VatData } from "../animation/types.js";
import type { ThinInstanceData } from "./thin-instance.js";
import type { WorldAabbAcc } from "./mesh-world-bounds.js";
import type { SceneNode } from "../scene/scene-node.js";
import { initSceneNodeTransform } from "../scene/scene-node.js";
import { eulerXYZToQuatTuple } from "../math/quat-euler.js";

// ─── Mesh GPU Geometry ───────────────────────────────────────────────

/** Per-attribute interleave override. When present, the attribute's GPU buffer
 *  is a shared interleaved slice: the pipeline uses `_stride` as the vertex
 *  buffer arrayStride and `_offset` as the layout `attributes[].offset`, while the
 *  draw binds the buffer at offset 0 (mirrors Babylon.js WebGPU; a non-zero
 *  setVertexBuffer bind offset corrupts vertex fetch on some AMD/Dawn paths).
 *  Absent attributes use the canonical tight layout (own buffer, default stride,
 *  offset 0) — byte-identical to non-interleaved meshes. */
export interface MeshVbAttr {
    /** @internal Vertex buffer arrayStride for this attribute's pipeline layout entry. */
    readonly _stride: number;
    /** @internal Byte offset within the shared buffer, encoded in the pipeline vertex
     *  layout `attributes[].offset` (the buffer is bound at offset 0). */
    readonly _offset: number;
    /** @internal Accessor vertex count when this attribute comes from an interleaved bufferView. */
    readonly _count?: number;
}

/** Null-prototype packing dictionary keyed by material attribute name. */
export interface MeshVbLayout {
    /** @internal */
    readonly [attributeName: string]: MeshVbAttr | undefined;
}

/** Opaque GPU geometry handle (user never touches these). */
export interface MeshGPU {
    readonly positionBuffer: GPUBuffer;
    readonly normalBuffer: GPUBuffer;
    readonly tangentBuffer?: GPUBuffer | null;
    readonly uvBuffer: GPUBuffer;
    readonly uv2Buffer?: GPUBuffer | null;
    readonly colorBuffer?: GPUBuffer | null;
    /** @internal Mesh-owned neutral color buffer installed by opt-in material helpers. */
    _shaderColorFallback?: GPUBuffer;
    readonly hasUv?: boolean;
    readonly hasUv2?: boolean;
    readonly hasTangent?: boolean;
    readonly hasColor?: boolean;
    readonly indexBuffer: GPUBuffer;
    readonly indexCount: number;
    readonly indexFormat: GPUIndexFormat;
    /** @internal First index element for exact active draw ranges. Undefined means zero. */
    _firstIndex?: number;
    /** @internal Complete initialized geometry retained independently of active CPU views. */
    _drawRangeSource?: {
        indexCount: number;
        positions: Float32Array;
        normals: Float32Array;
        indices: Uint32Array;
        uvs?: Float32Array;
        uvs2?: Float32Array;
        tangents?: Float32Array;
        colors?: Float32Array;
    };
    /** @internal First vertex of this mesh within a shared vertex allocation, applied as the
     *  draw call's `baseVertex`. Lets many meshes take slots in one GPU-resident slab without
     *  a non-zero `setVertexBuffer` bind offset. Undefined/0 → canonical behaviour. */
    _baseVertex?: number;
    /** @internal Logical vertex count in a GPU-produced mesh's slot. Does not include
     *  `_baseVertex` or unused capacity elsewhere in its shared allocation. */
    readonly _vertexCount?: number;
    /** @internal When false, disposing the mesh does NOT destroy its vertex-side buffers —
     *  they are BORROWED from a longer-lived allocation (a GPU-resident slab shared by many
     *  meshes) and must outlive this mesh. Without it, retiring one slot destroys the slab
     *  every other slot is still drawing from. Defaults to owning. */
    readonly _ownsVertexBuffers?: boolean;
    /** @internal When false, disposing the mesh does NOT destroy `indexBuffer` — the topology
     *  is shared across meshes and owned by the caller. Defaults to owning. */
    readonly _ownsIndexBuffer?: boolean;
    /** @internal Reserved vertex capacity for grow-only procedural geometry. */
    _vertexCapacity?: number;
    /** @internal Reserved index capacity for grow-only procedural geometry. */
    _indexCapacity?: number;
    /** @internal Reused padded indices whose inactive tail is degenerate. */
    _indexScratch?: Uint32Array;
    /** @internal Per-attribute interleave layout. Undefined → all attributes tight (default). */
    readonly _vbLayout?: MeshVbLayout;
    /** @internal Precomputed pipeline cache-key suffix for this mesh's interleave layout.
     *  Built once by the interleave module so the hot render path never assembles
     *  it. Undefined → tight mesh (empty suffix, byte-identical pipeline key). */
    readonly _vbKey?: string;
    /** @internal Extra-owner count when geometry is shared across glTF nodes or mesh clones.
     *  See resource/ref-count.ts. Absent/undefined means exactly one (implicit) owner. */
    _refCount?: number;
    /** @internal Rebuild one shared geometry per replacement device. Installed only
     *  by the glTF sharing path, so ordinary meshes pay no recovery-state cost. */
    _recoverShared?: (engine: EngineContext, mesh: Mesh, upload: (engine: EngineContext, mesh: Mesh) => MeshGPU) => MeshGPU;
}

// ─── Mesh ────────────────────────────────────────────────────────────

/** A renderable mesh — plain data with transform, material, and GPU geometry.
 *  Works with both standard and PBR pipelines; routing is based on material type.
 *  Extends SceneNode for the full TRS + parent + children hierarchy. */
export interface Mesh extends SceneNode {
    /** @internal Engine that owns the mesh's GPU geometry. */
    _engine?: EngineContext;
    /** Unique ID from source file (e.g. .babylon). Used for light include/exclude filtering. */
    id?: string;
    material: Material;
    receiveShadows: boolean;
    /** @internal When true, colour and geometry draws of this mesh are omitted.
     *  Shadow casting, picking and `visible` are unaffected.
     *  Written only by opt-in features (mesh opacity). */
    _skipColorDraw?: boolean;
    /** OBJECT-LOCAL axis-aligned bounding box of this mesh's own geometry — the box the vertex
     *  buffer occupies BEFORE `worldMatrix`, and before any thin-instance matrix. Every reader
     *  composes it the same way the shaders do:
     *    plain mesh        → `worldMatrix × corner`
     *    thin-instanced    → `worldMatrix × instanceMatrix × corner`
     *
     *  Local, not world, because it is the only frame that survives the mesh moving. A `Mesh` owns a
     *  live TRS plus a parent chain, so a world-baked box goes stale the instant anything in that chain
     *  changes and there is no way to recover the local box from it. Local also is the only frame in which
     *  a thin-instance prototype can be expressed at all: one prototype box is reused under hundreds of
     *  instance matrices, so it cannot hold any one instance's world placement. The shadow fit
     *  (`computeDirectionalLightMatrix`, `_castersWorldAabb`), the GPU thin-instance cull, the Havok shape
     *  extents and `computeMaxExtents` all rely on exactly this.
     *
     *  This used to be documented as world-space, and the glTF loader honoured that by baking the node's
     *  world matrix in while leaving the mesh parented under that same node — so every reader that
     *  (correctly) applied `worldMatrix` transformed loaded meshes twice, and CSM cascades mis-fit for any
     *  parented glTF caster. Loaders now publish the raw geometry box and let the node chain supply the
     *  transform, which is lossless: the mesh's `worldMatrix` already reproduces that node's world matrix.
     *  Consumers that need a loaded model's box in its ROOT frame must compose it with the node
     *  world-at-load matrix themselves.
     *
     *  A consumer MAY supply conservative custom bounds enclosing the prototype geometry (for example
     *  to cover vertex deformation), but MUST NOT replace them with the union of thin-instance placements.
     *  Shadow fitting derives aggregate instance bounds without changing this geometry-local box. */
    boundMin?: [number, number, number];
    boundMax?: [number, number, number];
    /** Skeleton GPU data (skeletal animation). Type-only — no module dependency. */
    skeleton?: SkeletonData | null;
    /** Baked vertex-animation (VAT) GPU data — replaces live skinning so the mesh thin-instances.
     *  Mutually exclusive with live `skeleton` skinning. Type-only — no module dependency. */
    vat?: VatData | null;
    /** Morph target GPU data. Type-only — no module dependency. */
    morphTargets?: MorphTargetData | null;
    /** @internal Route this thin-instanced mesh through scene-local runtime materialization. */
    _runtimeThinBuild?: (scene: import("../scene/scene-core.js").SceneContext, mesh: Mesh, pending?: Promise<void>) => Promise<void>;
    /** User-controlled render order. Lower = drawn first within phase.
     *  Only affects ordering within the opaque or transparent phase. */
    renderOrder?: number;
    /** On a transmission-enabled render task, draw this transparent mesh LAST — after the transmissive
     *  surface and after the scene-colour grab — so it sits on top of the water/glass AND is excluded from
     *  what that surface refracts (e.g. lily pads resting on water should not appear in the refraction).
     *  Enable transmission on the task with `enableRenderTaskTransmission`; only transparent surfaces
     *  (`needAlphaBlending`) are deferred. No effect on tasks without transmission. */
    renderOnTop?: boolean;
    /** Thin instance data (CPU-side). GPU buffer managed by render system. */
    thinInstances?: ThinInstanceData | null;
    /** @internal Optional feature-owned setup-time world-bounds expansion. */
    _expandWorldBounds?: (bounds: WorldAabbAcc, mesh: Mesh) => void;
    /** Explicit opt-in that this mesh's RGBA vertex or thin-instance colours drive
     *  translucency (Babylon `AbstractMesh.hasVertexAlpha`). When `true` and the mesh
     *  carries either colour source, the Standard forward path treats it as
     *  alpha-blended: source-over blending, depth-write disabled, and sorted into the
     *  transparent phase. The geometry path applies the same behavior for vertex
     *  colours. Defaults to `false`/opaque. Set this explicitly (or via a loader that
     *  knows the vertex-colour accessor is VEC4); Lite never scans buffers to infer it. */
    hasVertexAlpha?: boolean;
    /** When `false`, the GPU picker skips this mesh.  Defaults to `true`
     *  (undefined behaves as pickable).  Mirrors BJS `AbstractMesh.isPickable`. */
    pickable?: boolean;
    /**
     * Packed mesh-blending tag. Undefined is equivalent to zero/disabled.
     * Bits 0..5 are the group and bits 6..7 are the radius class.
     */
    meshBlendingTag?: number;
    // name, children, position, rotation, rotationQuaternion, scaling,
    // parent, worldMatrix, worldMatrixVersion — all inherited from SceneNode

    /** @internal */
    _gpu: MeshGPU;
    /** @internal Set by `disposeMeshGpu`: this mesh released its claim on every GPU resource it
     *  owned and is retired for good. Buffers whose last claim went away are already destroyed;
     *  surviving ones now belong to their remaining owners only. Either way the mesh must never
     *  re-enter a scene — it would draw with dead handles, or release a second claim it no longer
     *  holds and free buffers a sibling still renders with. `addToScene` rejects it, repeat
     *  `disposeMeshGpu` calls are no-ops (so the idempotent `removeFromScene` stays idempotent),
     *  and `cloneTransformNode` refuses it — cloning retired geometry is the same bug wearing a
     *  new name, and the clone's claims could never be released. */
    _disposed?: boolean;
    /** @internal Sign of the world-matrix 3x3 determinant the geometry's triangle winding was
     *  authored for. Procedural meshes default to `+1`; the glTF loader marks its meshes `-1`
     *  because they live under the RH→LH `__root__` flip. `enableMirroredMeshes()` reverses winding
     *  whenever a mesh's current world determinant sign disagrees with this. */
    _authoredSign?: number;
    /** @internal Reason cloning this mesh is currently forbidden. */
    _clone?: string;
    /** @internal Non-triangle primitive topology index: 1=point-list, 2=line-list,
     *  3=line-strip, 4=triangle-strip. Undefined means triangle-list. */
    _topology?: number;
    /** @internal Per-polyline point counts retained by createLineSystem for stable-topology updates. */
    _linePointCounts?: Uint32Array;
    /** @internal Creation-time dash/gap ratio retained by createDashedLines for stable-topology updates. */
    _dashedLineOptions?: readonly [dashSize: number, gapSize: number];
    /** @internal Highest CSM cascade this mesh casts into; undefined means all cascades. */
    _shadowMaxCascade?: number;
    /** @internal Generation of this mesh's own renderable, advanced when a one-mesh path rebuilds it (the material-swap
     *  drain, a runtime build). The shadow tasks then requeue this caster alone: its packets may reference the per-mesh
     *  resources that rebuild retired, while the other casters of its material keep theirs. */
    _renderableGen?: number;
    /** @internal */
    _cpuPositions?: Float32Array;
    /** @internal */
    _cpuNormals?: Float32Array;
    /** @internal Set by the glTF loader when the primitive had no NORMAL attribute: flat-shaded (glTF spec). */
    _flatNormal?: boolean;
    /** @internal */
    _cpuUvs?: Float32Array;
    /** @internal */
    _cpuUv2s?: Float32Array | null;
    /** @internal */
    _cpuTangents?: Float32Array | null;
    /** @internal */
    _cpuColors?: Float32Array | null;
    /** @internal */
    _cpuIndices?: Uint32Array;
    /** @internal */
    _cpuGpuIndices?: Uint16Array | Uint32Array;
    /** @internal */
    _cpuIndexFormat?: GPUIndexFormat;
}

/** Wire ObservableVec3/ObservableQuat TRS and children onto a partially-built mesh object.
 *  Used by all mesh creation paths (factories, loaders). */
export function initMeshTransform(partialMesh: Partial<Mesh> & { _flatNormal?: boolean }, px = 0, py = 0, pz = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1): Mesh {
    const [iqx, iqy, iqz, iqw] = eulerXYZToQuatTuple(rx, ry, rz);
    const mesh = initSceneNodeTransform({ children: [], ...partialMesh }, px, py, pz, iqx, iqy, iqz, iqw, sx, sy, sz);
    Object.defineProperties(mesh, { worldMatrix: { enumerable: false }, worldMatrixVersion: { enumerable: false } });
    return mesh;
}

// ─── GPU Geometry Upload ─────────────────────────────────────────────

/** Upload typed arrays to GPU buffers and return a MeshGPU handle. */
export function uploadMeshToGPU(
    engine: EngineContext,
    positions: Float32Array,
    normals: Float32Array,
    indices: Uint32Array,
    uvs?: Float32Array,
    uvs2?: Float32Array,
    tangents?: Float32Array,
    colors?: Float32Array
): MeshGPU {
    const device = engine._device;
    const positionBuffer = createMappedBuffer(engine, positions, BU.VERTEX);
    const normalBuffer = createMappedBuffer(engine, normals, BU.VERTEX);
    const indexBuffer = createMappedBuffer(engine, indices, BU.INDEX);

    // UVs: use provided or create zero-filled buffer
    let uvBuffer: GPUBuffer;
    if (uvs && uvs.length > 0) {
        uvBuffer = createMappedBuffer(engine, uvs, BU.VERTEX);
    } else {
        uvBuffer = device.createBuffer({
            size: (positions.length / 3) * 8,
            usage: BU.VERTEX,
            mappedAtCreation: true,
        });
        uvBuffer.unmap();
    }

    // UV2: only create if provided
    let uv2Buffer: GPUBuffer | null = null;
    if (uvs2 && uvs2.length > 0) {
        uv2Buffer = createMappedBuffer(engine, uvs2, BU.VERTEX);
    }

    const tangentBuffer = tangents && tangents.length > 0 ? createMappedBuffer(engine, tangents, BU.VERTEX) : null;
    const colorBuffer = colors && colors.length > 0 ? createMappedBuffer(engine, colors, BU.VERTEX) : null;

    return {
        positionBuffer,
        normalBuffer,
        uvBuffer,
        uv2Buffer,
        tangentBuffer,
        colorBuffer,
        hasUv: !!uvs && uvs.length > 0,
        hasUv2: !!uvs2 && uvs2.length > 0,
        hasTangent: !!tangents && tangents.length > 0,
        hasColor: !!colors && colors.length > 0,
        indexBuffer,
        indexCount: indices.length,
        indexFormat: "uint32",
    };
}
