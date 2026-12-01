/**
 * GeometryRendererTask — frame-graph task that renders a list of meshes into
 * a multi-render-target (MRT) bundle of geometry textures (depth, normal,
 * reflectivity, velocity, …).
 *
 * Modelled on Babylon.js' `FrameGraphGeometryRendererTask`. Phase 1 supports
 * Standard materials only; meshes whose material family is not "standard" are
 * silently skipped.
 *
 * Architecture — MaterialView reuse of the standard renderable pipeline,
 * per directive: "we must use a material view, to make sure we reuse the
 * exact same shader code than the original material, but we inject some
 * shader code at the end of the fragment to output the data for the
 * geometry textures!"
 *
 * Each unique source Standard material is wrapped in a
 * {@link createStandardGeometryMaterialView}; the view's
 * {@link MaterialView._buildRenderable} hook (wired by the view factory)
 * produces a per-mesh {@link Renderable} via the shared
 * {@link buildStandardGeometryRenderable} factory. The Renderable handles
 * its own per-frame work: meshUBO + writeMeshLightSelection, matUBO
 * version refresh, group(1) bind group, vertex/index buffer setup, draw.
 * The task only owns the MRT pass scaffolding (scene UBO + bind group,
 * gp UBO, render-pass descriptor, draw loop) — mirroring how shadow
 * generators dispatch caster meshes through `addMeshToTask(task, mesh, { material: view })`.
 *
 * The task owns its own scene UBO + bind group + per-task gp UBO so
 * existing scenes that never import this module pay zero bytes for it.
 *
 * Per-type accessor wrappers: each `geometryXxxTexture` exposes the MRT's
 * relevant attachment as a regular `RenderTarget` (with its `_colorTexture` /
 * `_colorView` populated post-record), letting downstream tasks (e.g.
 * `createCopyToTextureTask`) consume a single geometry attachment as if it
 * were an ordinary single-attachment render target.
 */

import { F32 } from "../engine/typed-arrays.js";
import type { Camera } from "../camera/camera.js";
import type { EngineContext } from "../engine/engine.js";
import type { RenderTarget, RenderTargetDescriptor, RenderTargetSignature, RenderTargetSurfaceSize } from "../engine/render-target.js";
import { buildRenderTarget } from "../engine/render-target.js";
import type { RenderTargetMrt } from "../engine/render-target-mrt.js";
import { buildRenderTargetMrt, createRenderTargetMrt, disposeRenderTargetMrt, getSampledColorTexture, getSampledColorView } from "../engine/render-target-mrt.js";
import type { SurfaceContext } from "../engine/surface.js";
import type { Mesh } from "../mesh/mesh.js";
import type { Material, MaterialRenderFeatures } from "../material/material.js";
import { getMaterialSource } from "../material/material-view.js";
import type { StandardMaterialProps } from "../material/standard/standard-material.js";
import type { StandardGeometryMaterialView, StandardGeometryViewConfig } from "../material/standard/geometry-view.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import type { PbrGeometryMaterialView, PbrGeometryViewConfig } from "../material/pbr/pbr-geometry-view.js";
import type { NodeMaterial } from "../material/node/node-material.js";
import type { NodeGeometryMaterialView, NodeGeometryViewConfig } from "../material/node/node-geometry-view.js";
import type { DrawBinding, MeshRebuildResources, Renderable } from "../render/renderable.js";
import { createEmptyUniformBuffer } from "../resource/empty-uniform-buffer.js";
import { retireGpuResources, runGpuResourceCallbacks } from "../engine/gpu-resource-retirement.js";
import { getSceneBindGroupLayout } from "../render/scene-helpers.js";
import { ensureSceneLightState, getLightsUboSize, _writeTaskLightsData } from "../render/scene-lights-ubo.js";
import { SCENE_UBO_BYTES } from "../shader/scene-uniforms-size.js";
import type { SceneContext } from "../scene/scene-core.js";
import type { Task } from "./task.js";
import type { GeometryClearValue } from "./geometry-types.js";
import { GEOMETRY_TEXTURE_DESCRIPTIONS, GeometryTextureType } from "./geometry-types.js";
import { _packSceneUniforms } from "./scene-uniforms-pack.js";
import { _geometryProjection } from "./geometry-projection.js";
import type { TaaPostProcessTask } from "../post-process/taa.js";
import { getProjectionMatrix, _applyCameraViewport } from "../camera/camera.js";
import { multiplyMat4IntoBuffer } from "../math/multiply-mat4-into-buffer.js";
import type { Mat4Storage } from "../math/types.js";

// ─── Public API ────────────────────────────────────────────────────────────

/** One MRT color attachment requested by the user. */
export interface GeometryRendererTextureDescription {
    /** Which geometry value to write. */
    readonly type: GeometryTextureType;
    /** Per-attachment WebGPU format override. Defaults to
     *  `GEOMETRY_TEXTURE_DESCRIPTIONS[type].defaultFormat`. */
    readonly format?: GPUTextureFormat;
    /** Per-attachment clear-value override. Defaults to
     *  `GEOMETRY_TEXTURE_DESCRIPTIONS[type].clearValue`. Use to match a
     *  reference engine's clear behaviour (e.g. clear VIEW_DEPTH to 0 instead of
     *  the camera far plane to mirror BJS's PREPASS_DEPTH). */
    readonly clearValue?: GPUColor;
}

/** Configuration for a geometry-renderer frame-graph task. Describes the meshes, camera, target size, geometry texture attachments, and optional real-color output target used by the MRT pass. */
export interface GeometryRendererTaskConfig {
    name?: string;
    /** Caster meshes. When omitted, defaults to `scene.meshes`. */
    meshes?: readonly Mesh[];
    /** Per-pass camera override. Defaults to `scene.camera`. */
    camera?: Camera | null;
    /** Render-target size. Defaults to the scene's `surface`; accepts live
     *  `{ surface, scale }` dimensions as well as full surfaces and pixels. */
    size?:
        | SurfaceContext
        | RenderTargetSurfaceSize
        | {
              width: number;
              height: number;
          };
    /** MSAA sample count. Defaults to 1. */
    samples?: 1 | 4;
    /** Externally-owned depth attachment. When omitted, the task creates its
     *  own `depth32float` depth texture sized to match the color attachments. */
    depthTexture?: RenderTarget | null;
    /** Ordered list of MRT attachments (1..8). The array index becomes the
     *  fragment shader's `@location(i)` and the render-pass color attachment slot. */
    readonly textureDescriptions: readonly GeometryRendererTextureDescription[];
    /** Flip culling direction. Default false. */
    reverseCulling?: boolean;
    /** Optional color render-target that receives the *real* (lit) material
     *  color, written as an additional color attachment alongside the geometry
     *  data attachments. Must have the same `sampleCount` and resolved
     *  pixel size as the geometry MRT (size: `<surface>` with samples matching).
     *  When omitted, no real-color attachment is added to the pass.
     *
     *  The target attachment uses `loadOp: "load"` (matches BJS), so the
     *  caller must initialize the target's contents (e.g. via a clear pass)
     *  before the geometry task runs — unless {@link targetTextureClearColor}
     *  is provided. */
    targetTexture?: RenderTarget;
    /** When set together with {@link targetTexture}, the target attachment
     *  uses `loadOp: "clear"` with this color at the start of the geometry
     *  pass. Convenient for demo / standalone use where no prior task has
     *  initialized the target's contents. */
    targetTextureClearColor?: GPUColor;
}

export interface GeometryRendererTask extends Task {
    readonly name: string;
    /** The optional target texture the task wrote the real (lit) color into.
     *  Equal to {@link GeometryRendererTaskConfig.targetTexture} when the
     *  config provided one, otherwise `undefined`. */
    readonly outputTexture: RenderTarget | undefined;
    /** Single-attachment depth `RenderTarget` exposing the pass's depth/stencil
     *  attachment. Downstream tasks (e.g. a `RenderTask` running after the
     *  geometry pass) can consume this as a depth input to reuse the values
     *  written here. When the caller supplied an external `depthTexture` in the
     *  config, this returns that same RT; otherwise it wraps the MRT-owned
     *  depth and is populated post-`record()`. */
    readonly geometryDepthTexture: RenderTarget;
    /** Per-type accessors. `null` when that type was not requested. Each value
     *  is a single-attachment `RenderTarget` whose color slot aliases the
     *  matching MRT attachment, so downstream tasks (copy-to-texture, etc.)
     *  can consume it like an ordinary RT. */
    readonly geometryIrradianceTexture: RenderTarget | null;
    readonly geometryWorldPositionTexture: RenderTarget | null;
    readonly geometryLocalPositionTexture: RenderTarget | null;
    readonly geometryReflectivityTexture: RenderTarget | null;
    readonly geometryViewDepthTexture: RenderTarget | null;
    readonly geometryNormalizedViewDepthTexture: RenderTarget | null;
    readonly geometryScreenspaceDepthTexture: RenderTarget | null;
    readonly geometryViewNormalTexture: RenderTarget | null;
    readonly geometryWorldNormalTexture: RenderTarget | null;
    readonly geometryAlbedoTexture: RenderTarget | null;
    readonly geometryLinearVelocityTexture: RenderTarget | null;
    readonly geometryMeshBlendTagTexture: RenderTarget | null;
    /** Present when `createEnvironmentSpecularTextureDescription` ran before the task was created. */
    readonly geometryEnvironmentSpecularTexture?: RenderTarget | null;
    /** @internal Persistent task parameters; explicit velocity features may initialize reserved fields. */
    _paramsData: Float32Array | null;
    /** @internal Optional feature validation at the effective camera boundary. */
    _validateCamera?: (camera: Camera) => void;
    /** @internal Current raster jitter, when this pass participates in TAA. */
    _taaSample?: { frame: GPUCommandEncoder; taa: TaaPostProcessTask; x: number; y: number };
    /** @internal Task-local PBR factory, optionally decorated by an explicit geometry feature. */
    _createPbrGeometryView: ((src: PbrMaterialProps, cfg: PbrGeometryViewConfig) => PbrGeometryMaterialView) | null;
    /** Skip a mesh from the velocity attachment's previous-world tracking. */
    excludeFromVelocity(mesh: Mesh): void;
    /** Re-include a mesh in velocity tracking. */
    includeInVelocity(mesh: Mesh): void;
}

// ─── Internal types ────────────────────────────────────────────────────────

interface AttachmentInfo {
    readonly _type: GeometryTextureType;
    readonly _index: number;
    readonly _format: GPUTextureFormat;
    readonly _clearValue: GeometryClearValue;
}

/** A task-owned geometry view of one source material (Standard, PBR or Node). */
type GeometryView = (StandardGeometryMaterialView | PbrGeometryMaterialView | NodeGeometryMaterialView) & {
    /** @internal What the view was created against: the source's `_renderFeatures` object for Standard /
     *  PBR, the sync that created it for Node (see `ensureView`). */
    _rf?: unknown;
};

/** One mesh + its bound DrawBinding. The Renderable owns its own per-mesh
 *  GPU state (UBOs, bind group); the binding owns the per-signature pipeline. */
interface BoundMesh extends MeshRebuildResources {
    readonly _mesh: Mesh;
    readonly _binding: DrawBinding;
    readonly _view: GeometryView;
    /** @internal Forward renderable the scene tracked for the mesh when this entry was built (Standard / PBR
     *  scene meshes). While the scene still tracks that same renderable the entry is carried across syncs;
     *  without one the entry is rebuilt on every sync. */
    readonly _fwd?: Renderable;
}

interface GeometryRendererTaskInternal extends GeometryRendererTask {
    /** The MRT render target owning all the geometry-data color attachments
     *  and (when no external depth was supplied) the depth attachment. */
    _mrt: RenderTargetMrt;
    _attachments: AttachmentInfo[];
    /** One view per unique source material (Standard, PBR or Node). Kept across syncs together with the
     *  variants compiled on it, and replaced only when a sync publishes, pruned to the materials still drawn. */
    _views: Map<Material, GeometryView>;
    /** @internal What the published views and entries were built against, compared by identity: the device, the
     *  camera override as a view captures it (`config.camera ?? null`), the camera the pass draws with
     *  (`config.camera`, else `scene.camera`) and `config.reverseCulling`. Both camera elements are needed under a
     *  floating origin: the override decides whether an entry packs its world against that camera or against the
     *  live `scene.camera`, and the effective camera catches a replaced `scene.camera` whose version equals the
     *  old one. A sync that sees any of them changed carries nothing and reuses no view. Under a floating origin
     *  `execute()` empties it once a frame draws with another camera than the stamped one, so the next sync
     *  carries nothing either. */
    _cfg: unknown[];
    /** @internal Device the task's own buffers live on; `record()` recreates them on a replacement device. */
    _device: GPUDevice;
    /** Render bindings — opaque first then alpha-blended (sorted in record()). */
    _bound: BoundMesh[];
    _wrapperTargets: (RenderTarget | null)[];
    _ownedDepthWrapper: RenderTarget | null;
    _sceneUBO: GPUBuffer;
    _sceneBG: GPUBindGroup | null;
    _sceneData: Float32Array;
    /** Optional UBO holding `previousViewProjection` + `cameraNearFar`. Allocated
     *  when at least one attachment needs it (LINEAR_VELOCITY or NORMALIZED_VIEW_DEPTH). */
    _paramsUBO: GPUBuffer | null;
    _previousViewProjection: Float32Array;
    _renderPassDescriptor: GPURenderPassDescriptor;
    _colorAttachments: GPURenderPassColorAttachment[];
    /** Meshes explicitly removed from this scene. Needed only for caller-supplied
     *  `config.meshes`, which may contain off-scene meshes and therefore cannot be
     *  filtered by `scene.meshes` alone. Cleared for a mesh when it is re-added. */
    _removedMeshes: WeakSet<Mesh> | null;
    /** Scene `_renderableVersion` captured at the last `_bound` (re)build. When the
     *  scene mutates (mesh add/remove or material swap both bump `_renderableVersion`),
     *  `execute` re-syncs `_bound` before drawing so a removed mesh is not drawn against
     *  destroyed UBOs/vertex buffers and a swapped material's view is rebuilt — mirroring
     *  the forward RenderTask's `_lastVersion` auto-resync. `-1` until first record. */
    _boundVer: number;
    /** Task-owned lights UBO holding positional light data relative to a
     *  `config.camera` override under floating origin. Null when the task uses the
     *  scene's active camera (it then binds the shared scene lights state, which is
     *  already relative to that camera). */
    _ownLightsUBO: GPUBuffer | null;
    _ownLightsScratch: Float32Array | null;
    _excludedFromVelocity: Set<Mesh>;
    _needsVelocity: boolean;
    _needsParams: boolean;
    /** Signature passed to renderable.bind(). Reused — fields are mutated in record().
     *  `_colorFormat` holds the joined format list so the shared pipeline cache key includes
     *  every MRT slot, while `_colorFormats` is the array the geometry renderable consumes
     *  to build `fragment.targets`. */
    _signature: { _colorFormat: string; _colorFormats: GPUTextureFormat[]; _depthStencilFormat?: GPUTextureFormat; _depthCompare?: GPUCompareFunction; _sampleCount: number };
    /** Lazily-loaded material-family bridges. Each is populated by `_preload`
     *  only when at least one mesh resolves to that family, so a Standard-only
     *  scene never pays for the PBR runtime chunk (and vice-versa). */
    _createStandardGeometryView: ((src: StandardMaterialProps, cfg: StandardGeometryViewConfig) => StandardGeometryMaterialView) | null;
    _computeStandardFeatures: ((mat: StandardMaterialProps) => number) | null;
    _computePbrFeatures: ((mat: PbrMaterialProps) => MaterialRenderFeatures) | null;
    _isPbrForwardCurrent: ((scene: SceneContext, forward: Renderable | undefined, mesh: Mesh) => boolean) | null;
    _createNodeGeometryView: ((src: NodeMaterial, cfg: NodeGeometryViewConfig) => NodeGeometryMaterialView) | null;
    /** In-flight bridge import for a material family that first appeared after `_preload`. */
    _lateLoad?: Promise<void>;
}

// ─── Factory ───────────────────────────────────────────────────────────────

/** Create a geometry-renderer task. All GPU resources are allocated lazily
 *  during the first `record()` call (when the frame graph is built). */
export function createGeometryRendererTask(config: GeometryRendererTaskConfig, engine: EngineContext, scene: SceneContext): GeometryRendererTask {
    const eng = engine as EngineContext;
    const sc = scene as SceneContext;
    if (config.textureDescriptions.length === 0) {
        throw new Error("GeometryRendererTask: textureDescriptions must contain at least one entry.");
    }
    if (config.textureDescriptions.length + (config.targetTexture ? 1 : 0) > 8) {
        throw new Error("GeometryRendererTask: too many color attachments.");
    }

    const samples = config.samples ?? 1;
    const attachments: AttachmentInfo[] = config.textureDescriptions.map((d, i) => {
        const desc = GEOMETRY_TEXTURE_DESCRIPTIONS[d.type];
        if (!desc) {
            throw new Error(`GeometryRendererTask: unknown texture type ${d.type as number}.`);
        }
        const format = d.format ?? desc.defaultFormat;
        return {
            _type: d.type,
            _index: i,
            _format: format,
            _clearValue: d.clearValue ?? desc.clearValue,
        };
    });
    const needsVelocity = attachments.some((a) => a._type === GeometryTextureType.LINEAR_VELOCITY);
    const needsParams = needsVelocity || attachments.some((a) => a._type === GeometryTextureType.NORMALIZED_VIEW_DEPTH);
    const size = config.size ?? sc.surface;

    if (config.depthTexture) {
        const ds = config.depthTexture._descriptor.samples ?? 1;
        if (ds !== samples) {
            throw new Error(`GeometryRendererTask: depthTexture sampleCount (${ds}) must match samples (${samples}).`);
        }
    }

    if (config.targetTexture) {
        const ts = config.targetTexture._descriptor.samples ?? 1;
        if (ts !== samples) {
            throw new Error(`GeometryRendererTask: targetTexture sampleCount (${ts}) must match samples (${samples}).`);
        }
        if (!config.targetTexture._descriptor.format) {
            throw new Error("GeometryRendererTask: targetTexture must have a format.");
        }
    }

    const colorFormats = attachments.map((a) => a._format);
    const outputTarget = createRenderTargetMrt({
        label: config.name ?? "geometry-renderer",
        colorFormats,
        depthStencilFormat: config.depthTexture ? undefined : "depth32float",
        sampleCount: samples,
        size,
    });
    const depthCompare = config.targetTexture?._descriptor.depthCompare ?? config.depthTexture?._descriptor.depthCompare;
    const depthClearValue = config.targetTexture?._descriptor.depthClearValue ?? config.depthTexture?._descriptor.depthClearValue;

    const typeAccessors = new Array<RenderTarget | null>(GEOMETRY_TEXTURE_DESCRIPTIONS.length).fill(null) as unknown as Record<GeometryTextureType, RenderTarget | null>;
    const wrapperTargets = attachments.map((a) => (typeAccessors[a._type] = createWrapperRenderTarget(outputTarget, a)));

    const ownedDepthWrapper: RenderTarget | null = config.depthTexture ? null : createDepthWrapperRenderTarget(outputTarget, samples, depthClearValue, depthCompare);
    const geometryDepthTexture: RenderTarget = config.depthTexture ?? ownedDepthWrapper!;

    const sceneUBO = createEmptyUniformBuffer(eng, SCENE_UBO_BYTES);

    const paramsUBO = needsParams ? createEmptyUniformBuffer(eng, 80) : null;
    const paramsData = needsParams ? new F32(20) : null;

    // Pass color attachments: one per geometry MRT slot + optional trailing
    // target-texture slot (populated each record() from the live RT view).
    const colorAttachments: GPURenderPassColorAttachment[] = attachments.map((a) => ({
        view: undefined!,
        loadOp: "clear",
        storeOp: "store",
        clearValue: a._clearValue,
    }));
    if (config.targetTexture) {
        const hasClear = config.targetTextureClearColor !== undefined;
        colorAttachments.push({
            view: undefined!,
            loadOp: hasClear ? "clear" : "load",
            storeOp: "store",
            ...(hasClear ? { clearValue: config.targetTextureClearColor! } : {}),
        });
    }
    const renderPassDescriptor: GPURenderPassDescriptor = {
        label: config.name ?? "geometry-renderer",
        colorAttachments,
    };

    // Pipeline signature for renderable.bind(). Includes the optional target
    // texture format when emitColor is set.
    const sigColorFormats = colorFormats.slice();
    if (config.targetTexture) {
        sigColorFormats.push(config.targetTexture._descriptor.format!);
    }
    const signature = {
        _colorFormat: sigColorFormats.join(),
        _colorFormats: sigColorFormats,
        _depthStencilFormat: (config.depthTexture ? config.depthTexture._descriptor.dFormat : outputTarget._descriptor.depthStencilFormat) ?? "depth32float",
        _depthCompare: depthCompare ?? ("greater-equal" as GPUCompareFunction),
        _sampleCount: samples,
    };

    const task = {
        name: config.name ?? "geometry-renderer",
        engine: eng,
        scene: sc,
        _passes: [],
        _mrt: outputTarget,
        outputTexture: config.targetTexture,
        geometryDepthTexture,
        excludeFromVelocity(mesh: Mesh) {
            task._excludedFromVelocity.add(mesh);
        },
        includeInVelocity(mesh: Mesh) {
            task._excludedFromVelocity.delete(mesh);
        },
        _attachments: attachments,
        _views: new Map(),
        _cfg: [],
        _device: eng._device,
        _bound: [],
        _wrapperTargets: wrapperTargets,
        _ownedDepthWrapper: ownedDepthWrapper,
        _sceneUBO: sceneUBO,
        _sceneBG: null,
        _sceneData: new F32(SCENE_UBO_BYTES / 4),
        _paramsUBO: paramsUBO,
        _paramsData: paramsData,
        _previousViewProjection: new F32(16),
        _renderPassDescriptor: renderPassDescriptor,
        _colorAttachments: colorAttachments,
        _removedMeshes: null,
        _boundVer: -1,
        _ownLightsUBO: null,
        _ownLightsScratch: null,
        _excludedFromVelocity: new Set(),
        _needsVelocity: needsVelocity,
        _needsParams: needsParams,
        _signature: signature,
        _createStandardGeometryView: null,
        _computeStandardFeatures: null,
        _createPbrGeometryView: null,
        _computePbrFeatures: null,
        _isPbrForwardCurrent: null,
        _createNodeGeometryView: null,

        _removeMesh(value: object): void {
            const mesh = value as Mesh;
            (task._removedMeshes ??= new WeakSet()).add(mesh);
            const removed: BoundMesh[] = [];
            for (let i = task._bound.length - 1; i >= 0; i--) {
                if (task._bound[i]!._mesh === mesh) {
                    removed.push(task._bound.splice(i, 1)[0]!);
                }
            }
            retireGeometryBindings(eng, removed);
        },

        async _preload(): Promise<void> {
            const meshes = (config.meshes ?? sc.meshes) as readonly Mesh[];
            let hasStandard = false;
            let hasPbr = false;
            let hasNode = false;
            for (const mesh of meshes) {
                const family = resolveMaterialFamily(mesh.material);
                if (family === "standard") {
                    hasStandard = true;
                } else if (family === "pbr") {
                    hasPbr = true;
                } else if (family === "node") {
                    hasNode = true;
                }
            }
            const loads: Promise<void>[] = [];
            for (const attachment of task._attachments) {
                GEOMETRY_TEXTURE_DESCRIPTIONS[attachment._type]!._validate?.(attachment._format, attachment._clearValue, samples);
            }
            if (hasStandard) {
                loads.push(
                    (async () => {
                        const [viewMod, matMod] = await Promise.all([
                            import("../material/standard/geometry-view.js"),
                            import("../material/standard/standard-material-features.js"),
                        ]);
                        // Expose the family only once its optional helpers (skeletal velocity, thin instances)
                        // are in too: `resolveSourceMaterial` treats the factory as proof that the whole family
                        // is ready, and a resize / scene mutation can reach it while this is still in flight.
                        await viewMod.preloadStandardGeometryFeatures(meshes, task._needsVelocity);
                        task._createStandardGeometryView = viewMod.createStandardGeometryMaterialView;
                        task._computeStandardFeatures = matMod._computeStandardMaterialFeatures;
                    })()
                );
            }
            if (hasPbr) {
                loads.push(
                    (async () => {
                        const [viewMod, matMod] = await Promise.all([import("../material/pbr/pbr-geometry-view.js"), import("../material/pbr/pbr-material-features.js")]);
                        task._createPbrGeometryView = viewMod.createPbrGeometryMaterialView;
                        task._computePbrFeatures = matMod._computePbrMaterialFeatures;
                        task._isPbrForwardCurrent = viewMod.isPbrForwardBuildCurrent;
                    })()
                );
            }
            if (hasNode) {
                loads.push(
                    (async () => {
                        const viewMod = await import("../material/node/node-geometry-view.js");
                        task._createNodeGeometryView = viewMod.createNodeGeometryMaterialView;
                    })()
                );
            }
            await Promise.all(loads);
        },

        record(): void {
            recordTask(task, config, eng, sc);
        },
        execute(): number {
            return executeTask(task, eng, sc, config);
        },
        dispose(): void {
            disposeTask(task, eng);
        },
    } as unknown as GeometryRendererTaskInternal;
    for (let type = 0; type < GEOMETRY_TEXTURE_DESCRIPTIONS.length; type++) {
        (task as unknown as Record<string, RenderTarget | null>)["geometry" + GEOMETRY_TEXTURE_DESCRIPTIONS[type]!.name + "Texture"] = typeAccessors[type as GeometryTextureType];
    }
    return task;
}

// ─── Record ────────────────────────────────────────────────────────────────

function recordTask(task: GeometryRendererTaskInternal, config: GeometryRendererTaskConfig, eng: EngineContext, sc: SceneContext): void {
    buildRenderTargetMrt(task._mrt, eng);

    if (config.targetTexture && (config.targetTexture._syncEager || !config.targetTexture._colorTexture)) {
        buildRenderTarget(config.targetTexture, eng);
    }
    if (config.depthTexture?._syncEager) {
        buildRenderTarget(config.depthTexture, eng);
    }

    const mrt = task._mrt;
    for (const a of task._attachments) {
        const w = task._wrapperTargets[a._index]!;
        w._colorTexture = getSampledColorTexture(mrt, a._index);
        w._colorView = getSampledColorView(mrt, a._index);
        w._width = mrt._width;
        w._height = mrt._height;
    }
    if (task._ownedDepthWrapper) {
        task._ownedDepthWrapper._depthTexture = mrt._depthTexture;
        task._ownedDepthWrapper._depthView = mrt._depthView;
        task._ownedDepthWrapper._width = mrt._width;
        task._ownedDepthWrapper._height = mrt._height;
    }

    if (task._device !== eng._device) {
        // Device-loss recovery replaced the device: the task's own buffers went with the lost one. The views
        // capture `_paramsUBO`, and the sync below rebuilds them all, as its stamp includes the device.
        task._device = eng._device;
        task._sceneUBO = createEmptyUniformBuffer(eng, SCENE_UBO_BYTES);
        task._paramsUBO = task._needsParams ? createEmptyUniformBuffer(eng, 80) : null;
        task._ownLightsUBO = null;
    }
    const lightsUBO = _resolveTaskLightsUBO(task, eng, sc, config);
    task._sceneBG = eng._device.createBindGroup({
        layout: getSceneBindGroupLayout(eng),
        entries: [
            { binding: 0, resource: { buffer: task._sceneUBO } },
            { binding: 1, resource: { buffer: lightsUBO } },
        ],
    });
    // Re-sync the per-mesh bindings/views (make-before-break, retiring only the
    // superseded entries) then sync the render-pass descriptor. Entries never
    // capture the MRT, the scene bind group or the lights UBO, so current ones
    // are carried across a resize / frame-graph rebuild with the same camera,
    // culling and device.
    rebuildBoundMeshes(task, config, eng, sc);
    rebuildRenderPassDescriptor(task, config);
}

/** Re-sync the task's per-mesh `_bound` list + `_views` with the current mesh set, retiring
 *  superseded entries' owned GPU resources make-before-break, and record the scene mutation
 *  version it reflects. Called at `record()` and again from `execute()` whenever
 *  `sc._renderableVersion` advances (mesh add/removal, material swap or rebuild) so the task
 *  never draws a removed mesh's destroyed UBOs/vertex buffers or a swapped material's stale
 *  view. The mesh source mirrors `record()`: the common auto path (`config.meshes` omitted)
 *  reads `sc.meshes`; caller-supplied off-scene meshes remain supported, while the task-local
 *  removal list excludes meshes explicitly removed through `removeFromScene`.
 *
 *  The sync is incremental, like the forward RenderTask's resync that only re-binds the
 *  scene-owned renderables. A Standard or PBR entry is derived from its mesh's forward build:
 *  everything it captures either forces a forward rebuild when it changes (material features
 *  and textures, mesh capabilities and vertex layout, the PBR context and light / shadow
 *  request), is constant for the task (attachments, signature), is stamped in `_cfg` (device,
 *  camera override and effective camera, culling direction), or is read live (world, light
 *  selection, material UBO version, vertex/index buffers, thin-instance counts). So an entry
 *  whose mesh still draws the same source material through the forward renderable it was built
 *  alongside is carried as is — same renderable, binding, update state and lifetime sink — and
 *  only new or changed entries are built. Node entries, and meshes without a forward renderable
 *  of their own (off-scene meshes of an explicit list), are rebuilt on every sync, and so is
 *  everything once the stamp changes or `execute()` has cleared it. */
function rebuildBoundMeshes(task: GeometryRendererTaskInternal, config: GeometryRendererTaskConfig, eng: EngineContext, sc: SceneContext): void {
    // Make-before-break: build every new entry with its own resource batch, publish the
    // complete list atomically, then retire the superseded entries after the next submitted
    // frame drains. Unpublished candidate batches can be released synchronously; carried
    // entries are the same objects in both lists and are never retired here.
    const oldBound = task._bound;
    // Views and entries capture the device, the camera and the culling direction. When any changed since the
    // last publish (`config.camera` set, replaced or removed, or `reverseCulling` changed, before
    // `frameGraph.build()`; `scene.camera` replaced for a task without a camera of its own; a replacement device
    // after device loss), nothing is carried and every view is created afresh. The camera takes two elements,
    // both compared by identity:
    // - the override as a view captures it (`config.camera ?? null`, so an omitted and a null override are the
    //   same choice). Under a floating origin it decides what an entry packs its world against and which
    //   camera's version re-packs it: the override itself, or whatever `scene.camera` is at each pack (and
    //   whether a PBR entry receives shadows). Without it, moving one camera A between `scene.camera` and
    //   `config.camera` keeps the effective camera and carries the entries: one built without an override then
    //   follows a later `scene.camera` while the pass draws with A, and one built for the override A stays on A
    //   while the pass follows `scene.camera`;
    // - the camera the pass draws with (`config.camera ?? scene.camera`). Without it, replacing `scene.camera` for
    //   a task without an override carries entries packed against the old camera, which re-pack only when the
    //   version they compare moves, and the new camera's version can equal the old one. It only sees the camera
    //   at a sync: frames drawn with other cameras in between are caught by `executeTask`, which clears the stamp.
    // The stamp is published with the list, so a failed sync is retried the same way.
    const cfg = [task._device, config.camera ?? null, config.camera ?? sc.camera, config.reverseCulling];
    const fresh = cfg.some((value, index) => value !== task._cfg[index]);
    // This sync's own copy of the view cache: the views it creates replace `_views` only when it publishes, so
    // a failed sync never leaves a view built against another stamp for a later sync to reuse.
    const views = new Map(fresh ? [] : task._views);
    const previous = new Map(fresh ? [] : oldBound.map((b) => [b._mesh, b]));
    const nextBound: BoundMesh[] = [];
    const created: MeshRebuildResources[] = [];
    const removed = task._removedMeshes;
    const meshes = config.meshes ?? sc.meshes;
    const attachmentTypes = task._attachments.map((a) => a._type);
    // Forward renderable each PBR group currently tracks per mesh (filled lazily below).
    const forwardBuilt = new Map<unknown, Map<Mesh | undefined, Renderable>>();
    // Forward renderable the scene draws per Standard mesh. Standard's synchronous single-mesh
    // rebuild replaces the scene entry, not the group's tracked output (filled lazily below).
    let forward: Map<Mesh | undefined, Renderable> | undefined;
    try {
        for (const mesh of meshes) {
            if (removed?.has(mesh)) {
                if (!sc.meshes.includes(mesh)) {
                    continue;
                }
                removed.delete(mesh);
            }
            const resolved = resolveSourceMaterial(task, mesh.material);
            if (!resolved) {
                continue;
            }
            // A PBR geometry renderable reuses the scene's forward PBR context, and that context only covers
            // what the forward build that published it has seen. Forward (re)builds are asynchronous and
            // make-before-break, so a PBR mesh of the scene is bound only while the renderable its group
            // tracks for it was built for the mesh's CURRENT generation — PBR context, material, mesh
            // capabilities, shadow receiving and light setup (see `isPbrForwardBuildCurrent`): not before its
            // first forward build, and not while a rebuild is pending or still owed, when the group tracks
            // the old output. Otherwise it stays out of the pass; the forward build bumps
            // `_renderableVersion` when it completes, which re-syncs this list. Off-scene meshes of an
            // explicit list are never forward-built and keep using the scene-level context.
            // This gate runs before the carry check below, so it also decides whether a carried entry may stay.
            let fwd: Renderable | undefined;
            if (resolved._family === "pbr" && (!config.meshes || sc.meshes.includes(mesh))) {
                const group = sc._groups.get((resolved._mat as Material)._buildGroup);
                let built = forwardBuilt.get(group);
                if (!built) {
                    forwardBuilt.set(group, (built = new Map(group?.o?.map((renderable) => [renderable.mesh, renderable]))));
                }
                fwd = built.get(mesh);
                if (!task._isPbrForwardCurrent!(sc, fwd, mesh)) {
                    continue;
                }
            } else if (resolved._family === "standard") {
                fwd = (forward ??= new Map(sc._renderables.map((renderable) => [renderable.mesh, renderable]))).get(mesh);
            }
            const prev = previous.get(mesh);
            if (fwd && prev?._fwd === fwd && prev._view.source === resolved._mat) {
                // The forward pass still draws what this entry was built alongside: nothing to allocate.
                // A mesh listed twice carries its first occurrence only.
                previous.delete(mesh);
                nextBound.push(prev);
                continue;
            }
            const resources: MeshRebuildResources = { _lifetimeDisposers: [] };
            created.push(resources);
            const view = ensureView(task, views, created, resolved, attachmentTypes, config);
            // Natural dispatch — view._buildGroup is the standard or PBR geometry
            // builder, its _rebuildSingle returns the per-mesh geometry-MRT Renderable.
            const renderable: Renderable = view._buildGroup._rebuildSingle!(sc, mesh, view, resources);
            if (isAlphaBlend(renderable) && !config.targetTexture) {
                // Alpha-blended meshes write no depth and no geometry output, only the real color: without one they draw nothing.
                // `resources` is the last entry of `created` (`ensureView` does not add any).
                releaseGeometryResources([created.pop()!]);
                continue;
            }
            renderable._lifetimeDisposers = resources._lifetimeDisposers;
            const binding = renderable.bind(eng, task._signature as unknown as RenderTargetSignature);
            nextBound.push({ _mesh: mesh, _binding: binding, _view: view, _lifetimeDisposers: resources._lifetimeDisposers, _fwd: fwd });
        }
    } catch (error) {
        // Only this sync's candidates are released; `_bound`, every carried entry and `_views` stay as they were.
        // The views this sync created are dropped with its local cache (their variants' buffers went with the
        // released sinks).
        releaseGeometryResources(created);
        throw error;
    }

    // Opaque first, then alpha-blended. The alpha pass blends the real color only (ALPHA_COMBINE) with depth-write off,
    // leaving every geometry output to the surface behind — an opaque mesh drawn after a transparent one would overwrite
    // its color contribution with src-alpha=1.0.
    nextBound.sort((a, b) => (isAlphaBlend(a._binding.renderable) ? 1 : 0) - (isAlphaBlend(b._binding.renderable) ? 1 : 0));

    const kept = new Set(nextBound);
    task._bound = nextBound;
    // Keep the views of the materials still drawn; a view whose stamp went stale is replaced on its next use.
    task._views = new Map(nextBound.map((b) => [b._view.source, views.get(b._view.source) ?? b._view]));
    task._cfg = cfg;
    task._boundVer = sc._renderableVersion;

    retireGeometryBindings(
        eng,
        oldBound.filter((b) => !kept.has(b))
    );
}

function releaseGeometryResources(entries: readonly MeshRebuildResources[]): void {
    for (const entry of entries) {
        runGpuResourceCallbacks(entry._lifetimeDisposers.splice(0));
    }
}

/** Retire one published geometry generation after its last possible submission. */
function retireGeometryBindings(eng: EngineContext, bound: readonly BoundMesh[]): void {
    if (bound.length > 0) {
        retireGpuResources(eng, () => releaseGeometryResources(bound));
    }
}

interface ResolvedMaterial {
    _mat: StandardMaterialProps | PbrMaterialProps | NodeMaterial;
    _family: "standard" | "pbr" | "node";
}

/** The view of `resolved`'s source material in `views`, the current sync's own view cache, shared by every mesh
 *  of that material. Standard / PBR views, with the variants compiled on them, persist across syncs for as long
 *  as the source keeps its `_renderFeatures` object: `rebuildMaterial`, transmission, clustered lights and
 *  plugins replace that object, which yields a fresh view. A Node view must not outlive the sync (`pass`) that
 *  created it, as its geometry resources snapshot the material's live uniforms once (`ensureGeometryNodeUBO`).
 *  `pass` must not reference the view cache: a stamp holding the cache would keep every earlier view alive. */
function ensureView(
    task: GeometryRendererTaskInternal,
    views: Map<Material, GeometryView>,
    pass: object,
    resolved: ResolvedMaterial,
    attachmentTypes: readonly GeometryTextureType[],
    config: GeometryRendererTaskConfig
): GeometryView {
    const mat = resolved._mat as Material;
    const stamp = resolved._family === "node" ? pass : mat._renderFeatures;
    const cached = views.get(mat);
    if (cached && cached._rf === stamp) {
        return cached;
    }
    const viewConfig = {
        attachments: attachmentTypes,
        emitColor: config.targetTexture !== undefined,
        gpUBO: task._paramsUBO,
        reverseCulling: config.reverseCulling,
        // Effective task camera flows to EVERY geometry family so their world /
        // previous-world packing + floating-origin invalidation share the same
        // origin as the task's view/projection + positional lights.
        camera: config.camera ?? null,
        velocityExclusions: task._excludedFromVelocity,
    };
    const view: GeometryView =
        resolved._family === "standard"
            ? task._createStandardGeometryView!(resolved._mat as StandardMaterialProps, viewConfig)
            : resolved._family === "pbr"
              ? task._createPbrGeometryView!(resolved._mat as PbrMaterialProps, viewConfig)
              : task._createNodeGeometryView!(resolved._mat as NodeMaterial, viewConfig);
    view._rf = stamp;
    views.set(mat, view);
    return view;
}

function isAlphaBlend(r: Renderable): boolean {
    return r.isTransparent === true;
}

function rebuildRenderPassDescriptor(task: GeometryRendererTaskInternal, config: GeometryRendererTaskConfig): void {
    const mrt = task._mrt;
    for (const a of task._attachments) {
        const att = task._colorAttachments[a._index]!;
        att.view = mrt._colorViews[a._index]!;
        att.resolveTarget = mrt._resolveColorViews[a._index] ?? undefined;
    }
    if (config.targetTexture) {
        const tail = task._colorAttachments[task._attachments.length]!;
        tail.view = config.targetTexture._colorView!;
        tail.resolveTarget = undefined;
    }
    let depthView: GPUTextureView | null;
    let depthFormat: GPUTextureFormat | undefined;
    let depthClearValue: number;
    if (config.depthTexture) {
        depthView = config.depthTexture._depthView;
        depthFormat = config.depthTexture._descriptor.dFormat;
        depthClearValue = config.targetTexture?._descriptor.depthClearValue ?? config.depthTexture._descriptor.depthClearValue ?? 0;
    } else {
        depthView = mrt._depthView;
        depthFormat = mrt._descriptor.depthStencilFormat;
        depthClearValue = task.geometryDepthTexture._descriptor.depthClearValue ?? 0;
    }
    const depthAttachment: GPURenderPassDepthStencilAttachment | null = depthView
        ? {
              view: depthView,
              depthClearValue,
              depthLoadOp: "clear",
              depthStoreOp: "store",
              ...(depthFormat?.includes("stencil") ? { stencilClearValue: 0, stencilLoadOp: "clear" as const, stencilStoreOp: "store" as const } : {}),
          }
        : null;
    task._renderPassDescriptor.depthStencilAttachment = depthAttachment ?? undefined;
}

// ─── Effective-camera floating-origin coherence ──────────────────────────────

/** Whether the task must maintain its OWN floating-origin state relative to a
 *  `config.camera` override — a distinct positional-light and view origin. Only
 *  meaningful under floating origin AND when an override camera is supplied; the
 *  scene's active camera already carries the FO flag and the shared scene lights
 *  are already offset against it. */
function _usesOverrideFO(eng: EngineContext, config: GeometryRendererTaskConfig): boolean {
    return !!eng.useFloatingOrigin && !!config.camera;
}

/** Resolve the lights UBO bound at scene-BG slot 1: the task-owned override-relative
 *  UBO under override-FO (lazily allocated empty here, filled per-frame by
 *  {@link _refreshTaskLightsUBO}), else the shared scene lights UBO. */
function _resolveTaskLightsUBO(task: GeometryRendererTaskInternal, eng: EngineContext, sc: SceneContext, config: GeometryRendererTaskConfig): GPUBuffer {
    if (!_usesOverrideFO(eng, config)) {
        return ensureSceneLightState(eng, sc)._buffer;
    }
    if (!task._ownLightsUBO) {
        task._ownLightsScratch = new F32(getLightsUboSize() / 4);
        task._ownLightsUBO = createEmptyUniformBuffer(eng, getLightsUboSize());
    }
    return task._ownLightsUBO;
}

/** Per-frame fill of the task-owned lights UBO: positional lights offset by the
 *  OVERRIDE camera (not the scene's active camera), so they share the same origin as
 *  the task's world/view packing. No-op without override-FO. */
function _refreshTaskLightsUBO(task: GeometryRendererTaskInternal, eng: EngineContext, sc: SceneContext, config: GeometryRendererTaskConfig): void {
    const scratch = task._ownLightsScratch;
    if (!scratch || !_usesOverrideFO(eng, config)) {
        return;
    }
    _writeTaskLightsData(eng, scratch, { camera: config.camera!, lights: sc.lights } as unknown as SceneContext);
    eng._device.queue.writeBuffer(task._ownLightsUBO!, 0, scratch as Float32Array<ArrayBuffer>);
}

/** Under floating origin, force the packed view (and view-projection at data[0..15])
 *  origin-relative to the EFFECTIVE task camera, regardless of whether that camera
 *  carries the scene's `_useFloatingOrigin` flag. A `config.camera` override never
 *  becomes the scene's active camera, so `scene._update` never sets that flag on it
 *  and `getViewMatrix` would otherwise leave the large absolute translation in —
 *  desynced from the origin-relative mesh/previous-world/light packing. Zeroing the
 *  view translation column (view is at data[16..31]; translation at 12..14 → 28..30)
 *  and re-multiplying by the projection reproduces exactly what an FO-flagged camera
 *  yields; for a camera that already carries the flag this is an idempotent no-op. */
function _forceFoView(data: Float32Array, camera: Camera, aspect: number): void {
    data[28] = 0;
    data[29] = 0;
    data[30] = 0;
    const proj = getProjectionMatrix(camera, aspect) as unknown as Mat4Storage;
    multiplyMat4IntoBuffer(data as unknown as Mat4Storage, 0, proj, 0, data as unknown as Mat4Storage, 16);
}

// ─── Execute ───────────────────────────────────────────────────────────────

function executeTask(task: GeometryRendererTaskInternal, eng: EngineContext, sc: SceneContext, config: GeometryRendererTaskConfig): number {
    const camera = config.camera ?? sc.camera;
    if (!camera) {
        return 0;
    }
    task._validateCamera?.(camera);
    const mrt = task._mrt;
    if (mrt._width === 0 || mrt._height === 0) {
        return 0;
    }
    // Re-sync `_bound` before drawing when the scene mutated since the last (re)build.
    // Mesh removal and material swap both bump `sc._renderableVersion`; without this a
    // stale `_bound` entry would bind a removed mesh's destroyed UBOs/vertex buffers or
    // a swapped material's old view. `rebuildBoundMeshes` rebuilds only the entries whose
    // forward build changed and retires the superseded ones make-before-break, so the
    // frame just submitted stays valid. Mirrors the forward RenderTask's `_lastVersion`
    // auto-resync in `prepareRenderTaskPass`.
    if (sc._renderableVersion !== task._boundVer) {
        rebuildBoundMeshes(task, config, eng, sc);
    }
    // Under a floating origin an entry built without `config.camera` re-packs its world only when the version of
    // whatever `scene.camera` is at that frame differs from the one it compared last, so once a frame draws with
    // another camera than the stamped one, the stamp no longer tells what the entry is packed against:
    // `scene.camera` can go through other cameras and come back to the stamped one with a version equal to the last
    // one compared (per-object counters start equal), which leaves the entry packed against the previous camera's
    // origin. Such an entry must not be carried, so the stamp is cleared and the next sync (a `frameGraph.build()`
    // or a scene mutation) rebuilds the whole pass. Clearing it rather than rebuilding here keeps switching
    // `scene.camera` between frames free of pass rebuilds.
    if (eng.useFloatingOrigin && camera !== task._cfg[2]) {
        task._cfg.length = 0;
    }
    const viewport = camera.viewport;
    const aspect = (mrt._width / mrt._height) * (viewport ? viewport.width / viewport.height : 1);
    writeSceneUBO(task, eng, sc, camera, aspect);
    // Positional light data must share the effective task camera's origin; under an
    // override-FO the task owns its lights UBO and refreshes it here each frame.
    _refreshTaskLightsUBO(task, eng, sc, config);
    if (task._needsParams) {
        writeParamsUBO(task, eng, camera);
    }

    // Pre-frame DrawBinding update (mesh UBO refresh, mat UBO version, etc.).
    const updateCtx = { targetWidth: mrt._width, targetHeight: mrt._height, _camera: camera };
    for (const b of task._bound) {
        b._binding.update?.(updateCtx);
    }

    const pass = eng._currentEncoder.beginRenderPass(task._renderPassDescriptor);
    _applyCameraViewport(pass, camera, mrt._width, mrt._height);
    pass.setBindGroup(0, task._sceneBG!);
    let lastPipeline: GPURenderPipeline | null = null;
    let draws = 0;
    for (const b of task._bound) {
        if (b._mesh.visible === false || b._mesh._skipColorDraw) {
            continue;
        }
        const pipeline = b._binding.pipeline;
        if (pipeline !== lastPipeline) {
            pass.setPipeline(pipeline);
            lastPipeline = pipeline;
        }
        draws += b._binding.draw(pass, eng);
    }
    pass.end();
    if (task._needsVelocity) {
        task._previousViewProjection.set(task._sceneData.subarray(0, 16));
    }
    return draws;
}

function writeSceneUBO(task: GeometryRendererTaskInternal, eng: EngineContext, sc: SceneContext, camera: Camera, aspect: number): void {
    const data = task._sceneData;
    _packSceneUniforms(data, eng, sc, camera, aspect);
    // Run the opt-in fog/clip-plane/environment contributors so the geometry pass
    // sees the same SceneUniforms state as the forward render task.
    const contribs = sc._sceneUboContributors;
    if (contribs) {
        for (const c of contribs) {
            c(data, sc);
        }
    }
    // Force the view/view-projection origin-relative to the EFFECTIVE camera under
    // floating origin (handles a `config.camera` override that never carried the
    // scene's FO flag). Velocity captures these same task-owned values after drawing.
    if (eng.useFloatingOrigin) {
        _forceFoView(data, camera, aspect);
    }
    _geometryProjection?.(task, data, camera, aspect);
    eng._device.queue.writeBuffer(task._sceneUBO, 0, data as Float32Array<ArrayBuffer>);
}

function writeParamsUBO(task: GeometryRendererTaskInternal, eng: EngineContext, camera: Camera): void {
    const data = task._paramsData!;
    data.set(task._previousViewProjection, 0);
    data[16] = camera.nearPlane;
    data[17] = camera.farPlane;
    eng._device.queue.writeBuffer(task._paramsUBO!, 0, data as Float32Array<ArrayBuffer>);
}

// ─── Dispose ───────────────────────────────────────────────────────────────

function disposeTask(task: GeometryRendererTaskInternal, eng: EngineContext): void {
    // Use a detached generation because the task's live array is cleared below.
    retireGeometryBindings(eng, [...task._bound]);
    task._passes.length = 0;
    task._bound.length = 0;
    task._views.clear();
    disposeRenderTargetMrt(task._mrt);
    task._sceneUBO.destroy();
    task._paramsUBO?.destroy();
    task._ownLightsUBO?.destroy();
    task._ownLightsUBO = null;
    task._ownLightsScratch = null;
    task._wrapperTargets.length = 0;
}

// ─── Helpers ───────────────────────────────────────────────────────────────

/** Resolve a mesh's material family without importing any family runtime —
 *  reads only the build-group tag. Used by `_preload` to decide which family
 *  bridges to dynamically import. */
function resolveMaterialFamily(material: Material | null | undefined): "standard" | "pbr" | "node" | null {
    if (!material) {
        return null;
    }
    const family = getMaterialSource(material)._buildGroup?._materialFamily;
    return family === "standard" || family === "pbr" || family === "node" ? family : null;
}

function resolveSourceMaterial(task: GeometryRendererTaskInternal, material: Material | null | undefined): ResolvedMaterial | null {
    if (!material) {
        return null;
    }
    const src = getMaterialSource(material) as Material & { _renderFeatures?: { features: number } };
    const buildGroup = src._buildGroup;
    if (!buildGroup) {
        return null;
    }
    const family = buildGroup._materialFamily;
    // `_preload` imports a family bridge only for the families present when it runs. When a family first
    // appears later (a PBR mesh added to a Standard-only scene), skip its meshes while the bridge is
    // imported, then reset `_boundVer` so the next `execute()` binds them. A rejected import is reported
    // and ends the same way — cached promise dropped, bound list stale — so the next frame starts a fresh
    // attempt instead of locking this family (and any later one) out for good.
    if (!(family === "standard" ? task._createStandardGeometryView : family === "pbr" ? task._createPbrGeometryView : family !== "node" || task._createNodeGeometryView)) {
        task._lateLoad ??= task._preload!()
            .catch((error: unknown) => console.error(error))
            .then(() => {
                task._lateLoad = undefined;
                task._boundVer = -1;
            });
        return null;
    }
    if (family === "standard") {
        const mat = src as StandardMaterialProps;
        if (!mat._renderFeatures) {
            mat._renderFeatures = { features: task._computeStandardFeatures!(mat) };
        }
        return { _mat: mat, _family: "standard" };
    }
    if (family === "pbr") {
        const mat = src as PbrMaterialProps;
        if (!mat._renderFeatures) {
            mat._renderFeatures = task._computePbrFeatures!(mat);
        }
        return { _mat: mat, _family: "pbr" };
    }
    if (family === "node") {
        // Node materials carry their own `_renderFeatures` (set at parse time)
        // and own all geometry-shader emission, so no feature computation is needed.
        return { _mat: src as NodeMaterial, _family: "node" };
    }
    return null;
}

/** Build a wrapper RenderTarget that aliases one MRT attachment as a regular
 *  single-attachment RT. The wrapper is `_eager: true`: `buildRenderTarget`
 *  becomes a no-op and `disposeRenderTarget` will not destroy the shared
 *  underlying texture. Slots are populated by `recordTask`. */
function createWrapperRenderTarget(mrt: RenderTargetMrt, attachment: AttachmentInfo): RenderTarget {
    const baseDesc = mrt._descriptor;
    const wrapperDesc: RenderTargetDescriptor = {
        lbl: `${baseDesc.label ?? "geometry"}.${attachment._index}`,
        format: attachment._format,
        samples: 1,
        size: baseDesc.size,
    };
    return {
        _descriptor: wrapperDesc,
        _colorTexture: null,
        _colorView: null,
        _depthTexture: null,
        _depthView: null,
        _width: 0,
        _height: 0,
        _eager: true,
    };
}

function createDepthWrapperRenderTarget(
    mrt: RenderTargetMrt,
    sampleCount: number,
    depthClearValue: number | undefined,
    depthCompare: GPUCompareFunction | undefined
): RenderTarget {
    const baseDesc = mrt._descriptor;
    const wrapperDesc: RenderTargetDescriptor = {
        lbl: `${baseDesc.label ?? "geometry"}.depth`,
        dFormat: baseDesc.depthStencilFormat,
        depthClearValue,
        depthCompare,
        samples: sampleCount,
        size: baseDesc.size,
    };
    return {
        _descriptor: wrapperDesc,
        _colorTexture: null,
        _colorView: null,
        _depthTexture: null,
        _depthView: null,
        _width: 0,
        _height: 0,
        _eager: true,
    };
}
