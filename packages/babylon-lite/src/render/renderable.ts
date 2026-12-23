/** Renderable — the universal draw contract.
 *
 *  Every visible entity in the scene implements this interface.
 *  The engine iterates renderables in order; no hardcoded pipeline branching.
 *
 *  Renderables are created lazily by scene.build() before the first frame.
 *  Materials own their shaders and pipelines (pillar 4c). */

import type { EngineContext } from "../engine/engine.js";
import type { Mesh } from "../mesh/mesh.js";
import type { Material } from "../material/material.js";
import type { RenderTargetSignature } from "../engine/render-target.js";
import type { SceneContext } from "../scene/scene-core.js";
import type { Camera } from "../camera/camera.js";

/** Dynamic per-pass data available before a binding draws. */
export interface DrawUpdateContext {
    readonly targetWidth: number;
    readonly targetHeight: number;
    /** @internal Active pass camera. Null for camera-less passes. */
    readonly _camera?: Camera | null;
    /** @internal Actual viewport-adjusted aspect used by the pass's scene UBO. */
    _projectionAspect?: number;
}

/** @internal Feature-owned work collected during binding updates and flushed before the render pass. */
export interface DrawUpdateBatch {
    /** @internal Cache generation is unavailable as soon as retirement is scheduled. */
    _retired?: boolean;
    reset(): void;
    flush(engine: EngineContext): void;
    destroy(): void;
}

/**
 * A per-pass draw binding produced by `Renderable.bind(engine, target)`.
 *
 * Target-specific GPU state (resolved pipeline(s), sceneBG, etc.) is captured in the
 * `draw` closure so the binding itself has no material-specific payload. The same
 * `Renderable` can be bound multiple times (once per pass it participates in) with
 * a separate `DrawBinding` each time.
 */
export interface DrawBinding {
    /** Back-reference for sort/eviction (order, mesh identity). */
    readonly renderable: Renderable;
    /** Pipeline used by this binding. The render pass task owns setPipeline()
     *  and dedups consecutive bindings with the same pipeline. */
    readonly pipeline: GPURenderPipeline;
    /** Issue draw commands for this renderable into `pass`. The render pass task has
     *  already set the scene bind group (group 0) and `pass.setPipeline(pipeline)` if
     *  it changed. The closure handles per-mesh / per-material bind groups,
     *  vertex/index buffers, and drawIndexed. Returns the number of GPU draw calls. */
    draw(pass: GPURenderPassEncoder | GPURenderBundleEncoder, engine: EngineContext): number;
    /** Update dirty per-pass state before draw. Called once per frame per binding.
     *  Per-mesh state (e.g. world matrix) shared across bindings should be
     *  version-guarded to avoid redundant writes. Render task transparent sorting
     *  runs after these updates, so renderables may refresh `_worldCenter` here. */
    update?(context: DrawUpdateContext): void;
    /** @internal Lazy feature batches used by this binding. */
    readonly _updateBatches?: readonly DrawUpdateBatch[];
    /** @internal Scratch: camera-space depth for transparent sorting (per-pass). */
    _sortDistance?: number;
}

/** Something that draws itself into a render pass. The bind() method returns a
 *  DrawBinding capturing target-specific GPU state and the per-frame draw closure. */
export interface Renderable {
    /** Sort key for draw order (lower = drawn first). Default: 100 (opaque), 200 (transparent). */
    readonly order: number;
    /** Whether this renderable is transparent (auto-derived from material). */
    readonly isTransparent: boolean;
    /** @internal True transmissive/refractive surface. Excluded from opaque-scene RTT; also direct-drawn. */
    readonly _transmissive?: boolean;
    /** @internal Whether this non-transparent renderable must direct-draw after cached opaque bundles. */
    readonly _direct?: boolean;
    /** Reference to the source mesh (for distance sort + material-change detection). */
    readonly mesh?: Mesh;
    /** @internal Fixed transparent sort depth when there is no world center. Defaults to zero. */
    _sortDistance?: number;
    /** @internal World-space center for distance sort computation. */
    _worldCenter?: [number, number, number];
    /** @internal Material reference at build time — for detecting material swaps. */
    _lastMaterial?: any;
    /** @internal Generation of the forward state this renderable was built for — the request its build made of
     *  the PBR context: the context object itself, the mesh feature bits (receive-shadows included), the light
     *  mode, the single-light type, and the material's render-feature object (replaced whenever
     *  `rebuildMaterial` invalidates it). Lets a pass that derives its own renderable from the forward context
     *  (the PBR geometry renderer) tell a current forward build from retained make-before-break output.
     *  Stamped by the PBR group builder. */
    _gen?: readonly [unknown, number, number, string, unknown];
    /** @internal Owner-provided sink for cached resources that outlive individual bind() generations. */
    _lifetimeDisposers?: (() => void)[];
    /** @internal Rebuilds this renderable on a replacement device after device loss.
     *
     *  Background thunks are stamped only by enabled recovery capture, closing over the builder
     *  and its arguments. Recovery restores renderables by traversing `scene._renderables` and calling
     *  this, so it never needs to know what kind of renderable it is holding — the same way
     *  material textures already recover through `Texture2D._recoverySource`. Keeping the thunk
     *  here rather than a per-subsystem descriptor keeps `render/` free of any dependency on the
     *  loaders that build renderables, and keeps those loaders free of recovery-specific code.
     *
     *  Only for renderables that no retained material group owns, such as loader-built
     *  backgrounds and scene-hosted MeshLoD batches. A removed batch may return null.
     *  Renderables produced by a material group builder must NOT set this: recovery already
     *  rebuilds them by re-running the build through `scene._groups`, which one call at a time
     *  also restores that group's `rebuildSingle` closure, its `o` output list, and its uniform
     *  updater — none of which a `Renderable`-returning thunk can express, and a group can emit
     *  several renderables or merge its meshes into one. Setting both would rebuild them twice
     *  and leave duplicates in `scene._renderables`. */
    _rebuild?: () => Renderable | null | Promise<Renderable | null>;
    /**
     * Resolve target-specific GPU state (pipeline) and return a `DrawBinding` whose
     * `draw` closure captures that state. Called by the render pass task at build/insert
     * time. The scene bind group (group 0) is set once per pass by the task — renderables
     * never see it. Renderables that need to participate in multiple passes with different
     * target formats should pick the appropriate pipeline based on `target`.
     */
    bind(engine: EngineContext, target: RenderTargetSignature): DrawBinding;
}

/** Something that runs before the main render pass (shadow maps, compute, etc.). */
export interface PrePassRenderable {
    /** Execute pre-pass work (e.g., render shadow depth map + blur). Returns the number of GPU draw calls issued. */
    execute(encoder: GPUCommandEncoder, engine: EngineContext): number;
}

/** Updatable scene uniforms — called once per frame before any draw calls.
 *  Multiple renderables may share a scene UBO; only one updater is needed per UBO. */
export interface SceneUniformUpdater {
    /** Write per-frame camera/light/fog data to the scene UBO. */
    update(engine: EngineContext): void;
}

/** @internal Explicit ownership for resources created by an auxiliary mesh rebuild. */
export interface MeshRebuildResources {
    /** @internal Cached resources released when the renderable is retired. */
    readonly _lifetimeDisposers: (() => void)[];
}

/** @internal Build a fresh renderable for one mesh, optionally using task-owned resources.
 *  Resource caches may be shared; renderable identity and its lifetime sink are unique to each rebuild. */
export type MeshRebuilder = (scene: SceneContext, mesh: Mesh, materialOverride?: Material, resources?: MeshRebuildResources) => Renderable;

/** Build result from a mesh group builder. */
export interface MeshGroupBuildResult {
    renderables: Renderable[];
    updater?: SceneUniformUpdater;
    /** @internal Widening predicate of this build's rebuild closure: truthy for a mesh it cannot compose
     *  (installed as the group's `_w` once committed). Omitted by builders whose closure handles every mesh. */
    _w?: ((mesh: Mesh) => unknown) | null;
    /** Closure used to rebuild a single mesh — captures the per-scene context
     *  (composer, BG caches, lights UBO, …) so material swaps and per-pass overrides
     *  reuse the same setup. The scene stores it on its material group as `r`;
     *  a builder-wide `_rebuildSingle` cache does not establish readiness in another scene. */
    rebuildSingle: MeshRebuilder;
}

/**
 * A function that builds renderables for a group of meshes sharing the same
 * material type. Each material module exports one. The scene calls it at build
 * time — no pipeline-specific logic in scene.ts.
 *
 *  - Scene-dependent rebuilds must resolve through the scene group's `r`.
 *    `_rebuildSingle` is also cached by builders, but is only a standalone fallback
 *    for factories explicitly marked `_sceneIndependentRebuild`.
 *
 * @param scene  - The scene context (for engine, camera, env textures, etc.)
 * @param meshes - All meshes that use this builder's material type.
 */
export type MeshGroupBuilder = ((scene: SceneContext, meshes: Mesh[]) => Promise<MeshGroupBuildResult>) & {
    /** @internal */
    _rebuildSingle?: MeshRebuilder;
    /** @internal The standalone rebuild factory derives all context from its arguments, not a prior scene build. */
    _sceneIndependentRebuild?: boolean;
    /** @internal */
    _materialFamily?: "standard" | "pbr" | "node" | "shader";
    /** @internal Pending opt-in feature preload required before this builder runs. */
    _preload?: Promise<void>;
};
