# Module: Scene

> Package path: `packages/babylon-lite/src/scene/scene.ts`

## Purpose

The Scene module defines `SceneContext` — the central, flat data container for all rendering state. It follows a strict one-way ownership model with no circular references: the scene holds references to the engine, camera, lights, and meshes, but none of those reference the scene back. The scene is material-agnostic — it delegates all pipeline/bind-group creation to material-owned builders via the `_buildGroup` pattern. It also provides `createDefaultCamera()` which computes an ArcRotateCamera auto-framed around loaded meshes' bounding boxes.

## Public API Surface

```typescript
/** Image processing configuration. */
export interface ImageProcessingConfig {
    exposure: number;
    contrast: number;
    toneMappingEnabled: boolean;
}

/** Top-level scene context — flat struct, no deep hierarchy. */
export interface SceneContext {
    readonly engine: Engine;
    clearColor: GPUColorDict;
    camera: ArcRotateCamera | FreeCamera | null;
    lights: LightBase[]; // All light types (HemisphericLight, DirectionalLight, PointLight, SpotLight)
    imageProcessing: ImageProcessingConfig;

    /** All meshes (standard, PBR, or any future material type). */
    meshes: Mesh[];

    /** Animation groups (one per glTF animation clip). */
    animationGroups: AnimationGroup[];

    fog: FogConfig | null;
    shadowGenerators: ShadowGenerator[];

    /** Background material primaryColor (linear RGB). */
    environmentPrimaryColor?: [number, number, number];

    /** Fixed timestep for animation ticks (ms, 0 = use real rAF delta). */
    fixedDeltaMs: number;

    /** Internal renderable lists — populated by material builders. */
    _renderables: Renderable[];
    _opaqueRenderables: Renderable[];
    _transparentRenderables: Renderable[];
    _prePasses: PrePassRenderable[];
    _uniformUpdaters: SceneUniformUpdater[];

    /** Fixed timestep alias (internal). */
    _fixedDeltaMs: number;

    /** Per-frame callbacks invoked before rendering. */
    _beforeRender: ((deltaMs: number) => void)[];

    /** Deferred builder functions; may be async. Drained by buildScene() during registerScene(). */
    _deferredBuilders: (() => void | Promise<void>)[];
}

/** Add an entity or asset container to the scene. Auto-routes by type. Adding a camera makes it
 *  the active `scene.camera`; an asset container's camera is installed only when none is set. */
export function addToScene(scene: SceneContext, entity: Mesh | LightBase | Camera | ShadowGenerator | TransformNode | AssetContainer): void;

/** Remove an entity or asset container from the scene, undoing addToScene. Idempotent.
 *  Removing a mesh from its LAST scene disposes it — every claim it holds on its shared GPU
 *  resources is released, the ones it last owned are destroyed, and the mesh is retired for good
 *  (re-adding it throws). See "Mesh GPU Lifetime". */
export function removeFromScene(scene: SceneContext, entity: Mesh | LightBase | Camera | ShadowGenerator | TransformNode | AssetContainer): void;

/** Set environment rotation around the Y axis, in radians. */
export function setEnvironmentRotation(scene: SceneContext, rotation: number): void;

/** Rotate only the image-based lighting around the Y axis, in radians; the visible skybox keeps its own orientation. */
export function setEnvironmentLightingRotation(scene: SceneContext, rotation: number): void;

/** Give the visible skybox a fixed Y rotation, in radians, independent of the lighting. Call before the skybox is built. */
export function setEnvironmentSkyboxRotation(scene: SceneContext, rotation: number): void;

/** Register a callback to run before each rendered frame. */
export function onBeforeRender(scene: SceneContext, cb: (deltaMs: number) => void): void;

/** Register a callback to run when `disposeScene(scene)` is called. */
export function onSceneDispose(scene: SceneContext, cb: () => void): void;

/** Build deferred GPU resources, build the frame graph, and register the scene for rendering.
 *  Every ordinary scene clears its target; use `createOverlayScene(baseScene, { rt, rst? })` to composite into explicit borrowed color targets with independent cleared depth.
 *  Rebuilds the scene first when its light/shadow topology changed since the initial build. */
export function registerScene(scene: SceneContext): Promise<void>;

/** Resolves once the meshes added (or given a material) after registration, and the text, depth-hosted sprite
 *  and billboard members added after it, have been built, starting the builds of still-queued meshes without a
 *  frame. Errors are thrown from the next frame, not rejected; await explicit rebuild APIs (e.g.
 *  `rebuildMaterial()`) separately. See "Runtime Adds & Removals". */
export function whenSceneBuildsComplete(scene: SceneContext): Promise<void>;

/** Remove the scene from the engine render list without disposing scene-owned resources. */
export function unregisterScene(scene: SceneContext): void;

/** Re-run every material group builder in place so renderables pick up the current light/shadow
 *  topology. No-op before the initial build. */
export function rebuildSceneRenderables(scene: SceneContext): Promise<void>;

/** Release all GPU resources owned by this scene. */
export function disposeScene(scene: SceneContext): void;

/** Create an empty scene context bound to the given engine. */
export interface SceneContextOptions {
    defaultRenderTask?: boolean;
}

export function createSceneContext(engine: Engine, options?: SceneContextOptions): SceneContext;

/** Create an ArcRotateCamera framed to fit all loaded meshes, assign it to scene. */
export function createDefaultCamera(scene: SceneContext): ArcRotateCamera;
```

## Internal Architecture

### SceneContext — Flat Data Struct

`createSceneContext(engine, options?)` returns a plain object with these defaults. By default it also appends the swapchain render task named `"scene"`; pass `{ defaultRenderTask: false }` when the caller will provide the final swapchain task explicitly, such as a post-process chain.

| Field                     | Default                                                       | Description                                                               |
| ------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `engine`                  | passed in                                                     | Immutable reference to Engine                                             |
| `clearColor`              | `{ r: 0.2, g: 0.2, b: 0.3, a: 1.0 }`                          | Render pass clear color                                                   |
| `camera`                  | `null`                                                        | Set by `addToScene(camera)`, `createDefaultCamera`, or direct assignment  |
| `lights`                  | `[]`                                                          | All light types (LightBase[])                                             |
| `meshes`                  | `[]`                                                          | All meshes (standard, PBR, etc.)                                          |
| `animationGroups`         | `[]`                                                          | Animation groups from glTF clips                                          |
| `fog`                     | `null`                                                        | Fog configuration (null = disabled)                                       |
| `shadowGenerators`        | `[]`                                                          | Shadow generators                                                         |
| `imageProcessing`         | `{ exposure: 1.0, contrast: 1.0, toneMappingEnabled: false }` | Image processing params                                                   |
| `_renderables`            | `[]`                                                          | All renderables (combined list)                                           |
| `_opaqueRenderables`      | `[]`                                                          | Opaque renderables sorted by `order`                                      |
| `_transparentRenderables` | `[]`                                                          | Transparent renderables sorted back-to-front per frame                    |
| `_prePasses`              | `[]`                                                          | Pre-pass entities (shadow depth, compute)                                 |
| `_uniformUpdaters`        | `[]`                                                          | Per-frame UBO updaters                                                    |
| `_fixedDeltaMs`           | `0`                                                           | Fixed timestep for animation (ms)                                         |
| `_beforeRender`           | `[]`                                                          | Pre-render callbacks `(deltaMs) => void`                                  |
| `_deferredBuilders`       | `[]`                                                          | Async-capable builders drained by `buildScene()` during `registerScene()` |

### Design Principle: One-Way Ownership

```
Engine ← SceneContext → Camera
                      → Lights[]
                      → Meshes[]
                      → AnimationGroups[]
                      → ShadowGenerators[]
                      → _renderables[]
                      → _prePasses[]
                      → _uniformUpdaters[]
                      → _beforeRender[]
```

No child objects reference the scene. The engine iterates the renderable arrays as opaque contracts.

### `addToScene()` — Entity Routing

`addToScene(scene, entity)` inspects the entity and routes it to the correct collection:

```typescript
function addToScene(scene: SceneContext, entity: Mesh | LightBase | ShadowGenerator | TransformNode | AssetContainer) {
    // AssetContainer — from loadGltf() or loadBabylon()
    if ("entities" in entity) {
        const result = entity as AssetContainer;
        for (const e of result.entities) addToScene(scene, e); // recurse into individual entities
        if (result.clearColor) ctx.clearColor = result.clearColor;
        if (result.animationGroups?.length) {
            const engine = ctx.engine as EngineContextInternal;
            const groups = result.animationGroups;
            ctx.animationGroups.push(...groups);
            ctx._beforeRender.push((dt) => {
                for (const g of groups) tickAnimation(g, dt, engine);
            });
        }
        return;
    }
    if (isTransformNode(entity)) {
        // TransformNode: collect all meshes from hierarchy and add each
        const meshes = collectMeshes(entity, entity.parent ?? undefined);
        for (const m of meshes) {
            ctx.add(m);
        }
        return;
    }
    if ("_gpu" in entity && "material" in entity) {
        // Mesh → meshes + register material builder (deduped by builder identity)
        this.meshes.push(entity);
        // Subscribe this scene to the mesh. A mesh never references the scene (one-way
        // ownership), so the reverse index lives off the mesh in a lazily-allocated
        // `WeakMap<Mesh, Set<SceneContext>>`. The `mesh.material` setter is installed
        // exactly once (on the mesh's first registration); the captured subscriber set is
        // mutated in place, so a mesh shared across scenes notifies ALL of them on swap.
        // The set's size also ref-counts the mesh's shared GPU buffers: disposeScene /
        // removeFromScene only call disposeMeshGpu on the LAST scene removal.
        registerMeshScene(this, entity);
        const builder = entity.material?._buildGroup;
        if (builder && !_groups.has(builder)) {
            _groups.set(builder, []);
            this._deferredBuilders.push(async () => {
                const result = await builder(this, _groups.get(builder)!);
                this._renderables.push(...result.renderables);
                if (result.updater) this._uniformUpdaters.push(result.updater);
            });
        }
        _groups.get(builder)?.push(entity);
    } else {
        // Light → lights
        this.lights.push(entity as LightBase);
    }
}
```

The `AssetContainer` branch is checked first (via `'entities' in entity`). For `glTF` results, `entities` contains a single root `TransformNode` — the TransformNode branch then calls `collectMeshes` to pull all child meshes into the scene. For `.babylon` results, `entities` is flat `[...meshes, ...lights]`, dispatched directly.

The scene never branches on material type (PBR vs standard). Materials self-describe their builder via `material._buildGroup`, and the scene groups meshes by builder identity using an internal `Map<MeshGroupBuilder, Mesh[]>`. Each unique builder is registered as a deferred builder exactly once.

### Mesh GPU Lifetime — `removeFromScene` Contract

A mesh's GPU resources (geometry `_gpu`, skeleton, morph targets, thin instances) are **shared and ref-counted** (`resource/ref-count.ts`): several scenes may hold the same mesh, `cloneTransformNode` shares buffers with its clone, and the glTF loader shares one geometry across nodes referencing the same primitive.

- `removeFromScene(scene, mesh)` / `disposeScene(scene)` unregister the scene from the mesh (`unregisterMeshScene`). Only when the mesh leaves its **last** scene is `disposeMeshGpu(mesh)` called, which releases the mesh's claim on each shared resource. Removing a mesh from one of several scenes holding it is not a disposal — re-adding it there is fine. `disposeMeshGpu` is also public, so calling it directly disposes the mesh the same way, whether or not it ever belonged to a scene.
- Each resource's buffers are destroyed when that release was the **last** claim on it; resources still owned by a clone or another glTF node survive.
- Scene disposal drains a snapshot of `_disposables`, so every callback present when disposal starts runs exactly once even when a callback unregisters itself or a related shared-resource callback during cleanup. Repeated `disposeScene` calls are no-ops.
- Right after marking the scene disposed (`_z`), and before any `_disposables` entry, disposal runs the optional internal `_earlyDispose` callback. Default disposal runs `_disposables` in order and stops at the first throwing callback, so a release that must always run, and cannot throw, goes here instead. A feature installs it by chaining onto the previous callback. It is kept apart from `_disposables` so installing it never shifts the saved disposer boundary that a material-group rebuild uses to deduplicate cleanups. The only core cost is the optional-chained call in `disposeScene`.
- **Disposal is terminal, for the mesh.** `disposeMeshGpu` marks the mesh `_disposed` and returns early on any repeat call, so the idempotent `removeFromScene` never releases a claim twice (a second release would report the surviving clone's claim as the last one and destroy buffers still in use). `addToScene` throws for a disposed mesh from then on: `Mesh "<name>" cannot be added: it was disposed when it left its last scene. Create a new mesh instead.`, and `cloneTransformNode` likewise refuses it — a clone of a disposed mesh could never release the claims cloning retains. The flag is per-mesh, not per-resource, because both failure modes are per-mesh: a sole owner would draw with destroyed handles, while a shared owner would release a second claim it no longer holds and free buffers a surviving sibling still renders with. It also covers resources destroyed independently of the shared geometry (a per-node skeleton or morph target whose geometry is shared) and stale handles left behind by device-loss recovery, which only rebuilds meshes still in a scene.
- The guard runs before any scene state is mutated, so a rejected mesh add leaves the scene untouched. Adding a hierarchy or asset container is not transactional: entities processed before the offending mesh stay added.
- Removing a mesh you intend to show again is therefore never valid unless another scene still holds it. Otherwise build a new mesh. To hide a mesh temporarily, call `setMeshVisible(mesh, false)` instead of removing it, and `setMeshVisible(mesh, true)` to show it again. `SceneNode.visible` is read-only in the public API: `setMeshVisible` cascades the value to descendants and bumps the visibility epoch so cached opaque render bundles are re-recorded, which a plain field write would not do.

### Deferred Building & `_buildGroup` Pattern

Materials carry a `_buildGroup: MeshGroupBuilder` function that knows how to create GPU pipelines, bind groups, and renderables for a batch of meshes sharing that material type. The flow:

1. `addToScene(scene, mesh)` groups the mesh by its `material._buildGroup` identity.
2. If this is the first mesh for a given builder, a deferred builder is registered.
3. At `buildScene(scene)` time (called by `registerScene()` before the frame graph is built), each deferred builder runs once with the full batch of meshes for that group.
4. Builders return `MeshGroupBuildResult`; `renderables` are pushed onto `_renderables`, and an optional `updater` is pushed onto `_uniformUpdaters` only when present.

`mesh.material` may be assigned or replaced after `addToScene` and before the initial build. The material setter queues the mesh. When that queue is non-empty, the initial `buildScene` drops the queued swaps, since the boot builders already use each mesh's final material, and refills the still-unbuilt groups from every scene mesh's current `material._buildGroup` in add order, creating a group and its deferred builder when needed. A mesh added with no material therefore builds once its material is set, and a mesh moved to another material family is built only by the new family's builder. A boot group that ends up empty, because its meshes were moved to another family or removed before boot, is never passed to its builder (builders require at least one mesh). Its deferred builder removes it from `_groups` instead, so a mesh that joins that family later in the boot drain creates and builds a fresh group.

`buildScene(scene)` is async — deferred builders may return `Promise<void>` for GPU resource creation. It drains
the deferred builders and then the material-swap queue, and repeats both while that last drain queued new
deferred work (a new material group, a custom renderable), so `_built` is set with no `await` after the last
drain. Work queued during the drain's `await` still sees `_built` false; without the repeat nothing would ever
run it. Before the first build, a group's deferred builder is its only publisher: a mesh that the boot drain
hands to the runtime build path for a group not built yet (e.g. a material assigned during the drain's
`await`) retires any renderable it already has and joins that group, creating it and its deferred builder
when needed (`getMaterialGroup`, `scene-material-group.ts`), so the repeat builds it once instead of
twice. When that builder runs, it first drops the group's members whose material no longer belongs to its
family: a material cleared or changed after the move (a changed one's queued swap places the mesh) never
reaches the builder, which needs each mesh's material.

This decouples scene setup from GPU resource creation, ensures all assets are loaded before pipelines are built, and keeps scene.ts entirely material-agnostic.

### Runtime Adds & Removals (after `registerScene`)

Deferred builders only run at boot, inside `buildScene()`. Meshes added afterwards go through the
per-frame material-swap queue (`processMaterialSwaps`, drained from the scene's `_update` hook), which
covers two distinct cases (custom renderables attach directly instead; see Custom-renderable collections):

- **The material's group already exists and has been built** (`group.r` is set) — the mesh's renderable
  is rebuilt synchronously in that same frame, so there is no missing-mesh flash.
- **The material's group has never been built** — either the mesh is the FIRST of its material family in
  this scene, or `mesh.material` was reassigned to a family with no group at all (the material setter only
  enqueues; it never creates a group). These are handed to the runtime build path
  (`scene-runtime-mesh-build.ts`, dynamically imported so static scenes do not bundle it), which
  materializes the group: PBR rebuilds the whole group via `rebuildScenePbrPipelines`, other families
  build the single mesh and install the group's rebuild function. Each PBR mesh first moves itself into
  the group and then joins the PBR group rebuild that has not been dispatched yet, so the meshes of one
  drain or one `rebuildMaterial` call share a single rebuild; requests that arrive while a rebuild runs
  fold into one follow-up, dispatched after it settles.
  The per-scene build state, the per-mesh queue, and the serializer that makes a full group rebuild wait
  for in-flight per-mesh builds live in `scene-runtime-build-hooks.ts`. `scene-rebuild.ts` lazy-loads that
  module rather than `scene-runtime-mesh-build.ts`, which itself lazy-loads `scene-rebuild.ts`, so the two
  lazy modules never import each other (enforced by `tests/lite/build/lazy-import-cycles.test.ts`).

`rebuildMaterial()` may also drain the queue synchronously for the PBR meshes of one material, when their group
already composed their variants: it queues only those meshes, drains, and puts the meshes queued for other
reasons back for the next frame's drain (27-render-pipeline, PBR Material Rebuild Lifecycle).

> **Introducing a material family at runtime is ASYNCHRONOUS.** It requires a dynamic module import plus
> shader compilation and a full group build, so the mesh becomes visible some frames after `addToScene`
> returns — `addToScene` itself returns `void`. Adding at least one mesh of each material family before
> `registerScene` keeps everything synchronous. Build failures surface through the scene's before-render
> error hook rather than being swallowed.

`whenSceneBuildsComplete(scene)` (`scene-builds-complete.ts`) is the readiness signal for these builds, for
applications that render on demand and would otherwise never render the frame that shows the mesh. Its
scope is the material-swap queue (mesh adds and material assignments after registration) plus the
custom-renderable attachments started after the first build. Explicit rebuild
APIs (`rebuildMaterial()`, `enableMaterialPlugins()`, `rebuildSceneRenderables()`) return their own
promise, which callers await separately; for example, the first PBR `rebuildMaterial()` starts with a
preload chain that is neither a drain nor tracked by `_runtimeBuilds` until later. It loops until nothing
is left:

1. On a registered scene (`_built`), it drains meshes still in `_materialSwapQueue` itself, so no frame has
   to be rendered first. The drain returns early while an exclusive build runs; the next pass retries.
2. It awaits, with `Promise.allSettled`, the latest asynchronous drain (`scene._swapDrain`),
   `_runtimeBuilds.inFlight()` (tracked builds plus the exclusive group rebuild), and the custom-renderable
   attachment chain (`scene._renderableAttach`, which each runtime add extends and which settles once every
   attachment started so far has settled; it resolves to `undefined`, so settled links are not retained).
3. It returns once the drain and the attachment chain are unchanged since the previous pass and nothing is in
   flight.

`processMaterialSwaps` records `_swapDrain` whenever a drain starts asynchronous work (runtime mesh or
thin-instance builds). That covers the dynamic import of `scene-runtime-mesh-build.ts`, during which
`_runtimeBuilds` does not track the builds yet and may not exist. A thin-instance build is published the
moment it starts, so a later mesh of the same drain that throws synchronously cannot hide it from the
waiter. A disposed scene (`_z`) or a scene not yet registered resolves immediately.

**Errors never reject the promise; they are thrown from the next rendered frame**, as with continuous
rendering:

- A failed runtime build goes through `_runtimeBuilds._x()`, rethrown by its before-render hook.
- A failed load of `scene-runtime-mesh-build.ts` itself (the drain's import, or the thin-instance runtime
  build's) has no `_runtimeBuilds` to report to. `_reportRuntimeBuildError` (`scene-material-swap.ts`) then
  installs a temporary before-render callback that removes itself as it throws the error (the throw ends
  that frame's callback loop, so the removal skips no other callback); with hooks present it uses `_x()`.
  The failure is reported only while a request is still the mesh's current one (`_isRuntimeBuildLive`).
  Each request (`RuntimeBuildRequest`: mesh, material, and the mesh's `_renderableGen` when the drain ran)
  is identified by that generation, which every renderable rebuild increments. So the request is live while
  the scene is not disposed, still owns the mesh, the generation is unchanged (no later drain or rebuild
  replaced the renderable, e.g. after a switch to a material of an already-built group), and the mesh still
  has the request's material (another material means a newer request, which reports its own failure). Queue
  membership is not consulted: a drain that throws synchronously leaves meshes it already dispatched queued,
  and their requests are still wanted. For a drain batch, one live request is enough. Removing or replacing a mesh while its
  build loads therefore cannot stop the rest of the scene from rendering. The generation is per mesh, so a
  rebuild of a mesh shared with another scene also supersedes the request.
- A rebuild that throws synchronously while the helper drains the queue stops its draining (draining again
  would only repeat the error). The caught error is passed to `_reportRuntimeBuildError`, so the next frame
  throws it once from its before-render callbacks. The queue still holds the meshes, and that frame's drain
  retries them only afterwards: the retry may succeed (e.g. an `onBeforeRender` callback fixed the cause),
  so the frame cannot rely on it to surface the original error.
- A failed custom-renderable attachment started after the first build, including one whose bind check failed,
  is thrown once from the next frame by a before-render callback that its entry owns and that removes itself
  (from the frame's callbacks and from its entry, so a still-listed member keeps neither it nor the error)
  as it throws. It does not go through `_reportRuntimeBuildError`: `_x()` keeps only one error, which a
  removal could not withdraw. It is installed only while its member is live (the scene is not disposed and
  the member was not removed or re-added since), and removing the member, even to re-add it at once, drops
  it undelivered. The member stays listed but undrawn; removing and re-adding it retries the attachment. A
  failed attachment of the initial build rejects `registerScene()` instead, like any deferred builder.

`removeFromScene` mirrors this asymmetry on the teardown side: scene bookkeeping (list splices, group and
frame-graph eviction, renderable-version bump) is synchronous, but **GPU teardown is deferred** —
per-mesh/material UBOs, texture releases and shared geometry buffers are retired via `retireGpuResources`
and only destroyed after the next `queue.submit` has drained. This makes `removeFromScene` legal from
inside `onBeforeRender` (destroying mid-frame hits "Destroyed texture / Buffer used in a submit") and
preserves make-before-break for resources shared with another mesh: a rebuild re-acquires the texture
before the deferred release lands, so its ref count never dips to zero. Because the free is deferred, the
right to release a mesh's shared buffers is taken as a one-shot, revocable claim
(`claimMeshGpuDisposal` / `consumeMeshGpuDisposal`), so a repeat removal, a re-add, or a `disposeScene`
in between cannot free the same buffers twice.

### Custom-renderable collections

Text renderables, depth-hosted Sprite2D layers and billboard systems are not `SceneEntity` values and do not
go through `addToScene` / `removeFromScene` / `onSceneChange`. Each family owns four public functions in its
feature module, built on the internal `scene/scene-renderable-collection.ts` helpers:

| Family                       | Add (idempotent)                   | Remove (`boolean`)                      | Discover (add-order snapshot)     | Observe                                 |
| ---------------------------- | ---------------------------------- | --------------------------------------- | --------------------------------- | --------------------------------------- |
| `TextRenderable`             | `addTextRenderableToScene`         | `removeTextRenderableFromScene`         | `getSceneTextRenderables`         | `onSceneTextRenderablesChanged`         |
| Depth-hosted `Sprite2DLayer` | `addDepthHostedSpriteLayerToScene` | `removeDepthHostedSpriteLayerFromScene` | `getSceneDepthHostedSpriteLayers` | `onSceneDepthHostedSpriteLayersChanged` |
| `BillboardSpriteSystem`      | `addBillboardSystemToScene`        | `removeBillboardSystemFromScene`        | `getSceneBillboardSystems`        | `onSceneBillboardSystemsChanged`        |

Semantics shared by every family:

- **Membership.** A collection is allocated lazily (by the family's first add or subscription) on
  `scene._renderableCollections` (a `Map` keyed by family) as an insertion-ordered `Map` from member to its scene-side entry.
  Adding a member again does nothing; removing returns `true` only when the member was present. A member
  re-added after removal moves to the end of the discovery order.
- **Build.** Before the scene's first build, an add queues the member's render attachment on the scene's
  deferred builders, so it builds with the scene's other deferred work at `registerScene`. Once the scene has
  built (`_built`, which stays true across unregister/re-register), an add loads
  `scene-renderable-staging.ts` on demand and chains that load at once onto `_renderableAttach` for
  `whenSceneBuildsComplete`. That module owns the runtime attachment (the bind and the sorted insert), so scenes
  that only add members before registration carry none of it. The collection catches a failed module load and a
  failed attachment under the same entry-owned handler, so a chunk that fails to load is delivered from the next
  frame like any other attachment failure, removal cancels it, and the chain never rejects, so later adds still
  extend `whenSceneBuildsComplete`. It acquires the
  attachment only after it loads, so a member removed (or moved
  to another scene) while the module loads never acquires one. When the attachment resolves, the renderable is
  bound once to each render task then drawing the scene's draw list, including tasks nested in composite
  tasks, the bindings are retired, and the renderable is inserted into the sorted draw list with a
  `_renderableVersion` bump, so the render tasks rebind it. The render
  tasks rebind the whole draw list whenever it changes, so a renderable a task cannot bind (e.g. a billboard
  on a colour-only pass) would otherwise throw from every frame. If a bind throws, the attachment is released
  and fails like any other (see the errors above). A task added later binds the renderable when it records.
  The attachment is always asynchronous (billboards also load their renderable module), so the member draws
  from a later frame. Feature registrations (the billboard pick source) are installed before the addition is
  published.
  Each add creates a fresh entry; liveness (scene not disposed, member still this entry) is checked before the
  attachment is acquired, before the renderable is bound, and again right before it is appended, with no `await`
  between the bind and the append. A bind runs the renderable's own code synchronously and may itself remove the
  member or dispose the scene, so the last check follows the bind. An attachment that finishes after its member
  was removed or re-added, or after its scene was disposed, therefore releases its GPU state instead of being
  drawn, and a remove→re-add before build draws once.
- **Removal.** The built renderable is spliced from `_renderables` synchronously (bumping
  `_renderableVersion`), a failed attachment's pending error is dropped, feature registrations such as the
  billboard pick source are unregistered, and the
  attachment's GPU state is detached now and released through `retireGpuResources` after in-flight frames.
  The member object itself stays caller-owned and can be re-added.
- **Events.** `onScene…Changed(scene, listener)` reports only committed membership changes
  (`{ type: "added" | "removed", entity }`). The dispatcher is installed by the first subscription, so
  scenes that never observe a family carry no dispatch code. Changes made by a listener are queued until
  the current event reaches every listener; listener failures do not stop later listeners and are rethrown
  (one error, or an `AggregateError`) to the mutating caller after the change commits. The returned
  unsubscribe is idempotent. Observing a disposed scene throws.
- **Disposal.** `disposeScene` releases every built member's GPU state immediately through the scene
  disposable each attachment registers (removal drops it; an attachment landing after disposal sees `_z` and
  releases itself), and
  publishes no removal events (matching `onSceneChange`). Collections are not separately torn down: a disposed
  scene's getters return `[]` and its removes return `false`; its pick sources are cleared by `disposeScene`.

A `TextRenderable` keeps one GPU record that its draw bindings capture, so it should be a member of one scene
at a time: removing it from (or disposing) a scene releases that record even if another scene still draws
the renderable. This matches the existing `disposeScene` behavior.

### Hidden State (accessed via `(scene as any)`)

| Property       | Set by              | Type                  | Purpose                                   |
| -------------- | ------------------- | --------------------- | ----------------------------------------- |
| `_envTextures` | `loadEnvironment()` | `EnvironmentTextures` | IBL cubemap + BRDF LUT                    |
| `_pbrSceneBGL` | PBR builder         | `GPUBindGroupLayout`  | PBR scene BGL for background reuse        |
| `_pbrSceneBG`  | PBR builder         | `GPUBindGroup`        | PBR scene bind group for background reuse |

> **Removed**: `_gpuMeshes` and the `GpuMesh` type no longer exist. Meshes carry their GPU data in `mesh._gpu` and their bounding boxes in `mesh.boundMin`/`mesh.boundMax` directly.

### Auto-Framing Camera (`createDefaultCamera`)

Algorithm:

1. Read `scene.meshes` (may be empty).
2. Compute world-space AABB across all meshes by iterating `boundMin`/`boundMax` on each `Mesh`.
3. Compute diagonal: `diag = √(sx² + sy² + sz²)` where `sx = maxX - minX`, etc.
4. Radius = `diag * 1.5` (Babylon formula).
5. Center = midpoint of AABB.
6. If radius is 0 or non-finite: radius = 1, center = (0,0,0).
7. Create camera: `alpha = -π/2`, `beta = π/2`, `radius`, `target = center`.
8. Set `minZ = radius * 0.01`, `maxZ = radius * 1000`.
9. Assign `scene.camera = cam`.

## Lifecycle: What Is Baked At Build Time

`registerScene` / `registerSceneWithShadowSupport` run the deferred group builders **once**
(`_built`); `unregisterScene` only detaches the scene from its surface's render list, so a
re-registration re-attaches rather than re-builds. What each category costs:

| Change after the initial build                                    | Takes effect                                                                                                   |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Light position / direction / colour / intensity                   | Immediately — the lights UBO is re-packed every frame and uploaded when its data changes                       |
| **Removing** or swapping a light                                  | Data: next frame (the packed light data changes). Baked state: rebuilt automatically on the next registration  |
| Removing a shadow generator                                       | Rebuilt automatically on the next registration                                                                 |
| **Adding** a light, or attaching a generator to an existing light | Data: next frame (the light count changes). Baked state: only via an explicit `rebuildSceneRenderables(scene)` |
| `mesh.material = …`                                               | Next frame, via the material-swap drain                                                                        |

Baked per renderable at build time: the per-mesh light **index** list, the single- vs multi-light
shader permutation, whether the mesh receives shadows, and the shadow bind group of the generator
attached to each light. `rebuildSceneRenderables(scene)` re-runs the group builders so all of it is
recomputed. To temporarily disable an already-attached generator without changing that topology,
use `setShadowGeneratorEnabled(generator, false)`; it preserves the baked bindings, neutralizes the
receiver contribution, and pauses map rendering. `removeFromScene` installs a rebuild hook that
`buildScene` runs, so a **removal** is
picked up automatically on the scene's next registration and the natural flow works:

```ts
unregisterScene(scene);
removeFromScene(scene, oldLight); // its shadow generator goes with it — arms the rebuild
addToScene(scene, newLight); // with its own generator
await registerSceneWithShadowSupport(scene); // rebuilds, then re-attaches
```

A scene that only **adds** a light to an already-built scene installs no hook (keeping `addToScene`
free of rebuild bytes for every scene that never mutates topology) — call `rebuildSceneRenderables`
explicitly in that case.

Removing a shadow generator does **not** free its GPU resources inline: receiver renderables built
before the removal still bind them, so the teardown is queued on `_pendingTopologyRetirements` and
drained by an all-family rebuild (after the replacement bind groups exist) or by `disposeScene`. A
family-scoped rebuild (image processing → PBR only) deliberately never drains it.

Only group-owned renderables are replaced. Feature-owned entries in `_renderables` (skybox, ground,
HDR backdrop, Gaussian splats) are preserved: each `SceneMeshGroup` records its last build's output
in `group.o` — a group's meshes can be merged into one combined renderable with no `mesh`
back-reference, so ownership cannot be recovered by mesh identity. Node materials that captured
`shadowGenerators` at parse time keep their own references and are out of scope for a topology swap.

## Babylon.js Equivalence Map

| Babylon Lite                    | Babylon.js                                                        |
| ------------------------------- | ----------------------------------------------------------------- |
| `createSceneContext(engine)`    | `new BABYLON.Scene(engine)`                                       |
| `scene.clearColor`              | `scene.clearColor`                                                |
| `scene.camera`                  | `scene.activeCamera`                                              |
| `scene.lights`                  | `scene.lights`                                                    |
| `scene.meshes`                  | `scene.meshes`                                                    |
| `scene.animationGroups`         | `scene.animationGroups`                                           |
| `addToScene(scene, entity)`     | `scene.addMesh()` / `scene.addLight()` (depending on entity type) |
| `scene._renderables`            | `scene._renderingManager._renderingGroups`                        |
| `scene._prePasses`              | `scene.onBeforeRenderObservable` handlers                         |
| `scene._beforeRender`           | `scene.onBeforeRenderObservable`                                  |
| `scene._uniformUpdaters`        | Internal UBO update during `scene.render()`                       |
| `scene._deferredBuilders`       | `scene._prepareFrame()` lazy compilation                          |
| `scene.imageProcessing`         | `scene.imageProcessingConfiguration`                              |
| `createDefaultCamera(scene)`    | `scene.createDefaultCameraOrLight(true, true, true)`              |
| `scene.environmentPrimaryColor` | `env.groundMaterial.primaryColor`                                 |

## Dependencies

- **Imports**: `Engine` from `../engine/engine.js`, `ArcRotateCamera` + `createArcRotateCamera` from `../camera/arc-rotate.js`, `vec3` from `../math/vec3.js`, `Renderable`/`PrePassRenderable`/`SceneUniformUpdater`/`MeshGroupBuilder` from `../render/renderable.js`, `Mesh` from `../mesh/mesh.js` (type-only), `AnimationGroup` and `tickAnimation` from `../animation/animation-group.js`.
- **Depended on by**: `engine.ts`, all material renderables, all loaders.

## Test Specification

| Test                                         | Description                                                                                                                 |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `createSceneContext returns valid defaults`  | Verify all fields match documented defaults                                                                                 |
| `addToScene routes mesh`                     | Add Mesh → appears in `meshes`, builder registered in `_deferredBuilders`                                                   |
| `addToScene routes light`                    | Add light → appears in `lights`                                                                                             |
| `addToScene routes shadow generator`         | Add ShadowGenerator → appears in `shadowGenerators` + `_prePasses`                                                          |
| `addToScene deduplicates builders`           | Two meshes with same `_buildGroup` → one deferred builder                                                                   |
| `createDefaultCamera with meshes`            | Provide meshes with known bounds, verify radius = diag\*1.5                                                                 |
| `createDefaultCamera with no meshes`         | radius=1, center=(0,0,0)                                                                                                    |
| `deferred builders run at buildScene()`      | Register builder → verify called by `buildScene()`                                                                          |
| `buildScene() awaits async builders`         | Register async builder → verify awaited                                                                                     |
| `rebuildSceneRenderables no-op pre-build`    | `_built === false` → builders not re-run                                                                                    |
| `rebuildSceneRenderables preserves features` | Skybox/ground renderables survive; group output replaced                                                                    |
| `rebuildSceneRenderables regroups meshes`    | Material-swapped mesh rebuilt by its CURRENT family builder                                                                 |
| `rebuild retires old disposers after build`  | Make-before-break ordering; task-owned auxiliary resources untouched                                                        |
| `light removal marks topology dirty`         | `_lightListVersion` bumped, rebuild hook installed, teardown deferred                                                       |
| `addToScene rejects a disposed mesh`         | Remove a sole-owner mesh, re-add it → throws, scene left untouched                                                          |
| `addToScene rejects a disposed clone`        | Remove a mesh whose clone still owns the geometry, re-add it → throws                                                       |
| `removeFromScene stays idempotent`           | Remove a clone's source twice → the clone's geometry is never destroyed                                                     |
| `cloneTransformNode rejects a disposed mesh` | Clone a mesh removed from its last scene → throws instead of pinning it                                                     |
| `addToScene keeps multi-scene meshes`        | Remove a mesh from one of two scenes holding it → re-add succeeds                                                           |
| `pre-boot material assignment regroups`      | Set/replace/clear material after `addToScene` → built only by final family; emptied groups (incl. PBR) skipped              |
| Test                                         | Description                                                                                                                 |
| -------------------------------------------  | -------------------------------------------------------------------------                                                   |
| `createSceneContext returns valid defaults`  | Verify all fields match documented defaults                                                                                 |
| `addToScene routes mesh`                     | Add Mesh → appears in `meshes`, builder registered in `_deferredBuilders`                                                   |
| `addToScene routes light`                    | Add light → appears in `lights`                                                                                             |
| `addToScene routes shadow generator`         | Add ShadowGenerator → appears in `shadowGenerators` + `_prePasses`                                                          |
| `addToScene deduplicates builders`           | Two meshes with same `_buildGroup` → one deferred builder                                                                   |
| `createDefaultCamera with meshes`            | Provide meshes with known bounds, verify radius = diag\*1.5                                                                 |
| `createDefaultCamera with no meshes`         | radius=1, center=(0,0,0)                                                                                                    |
| `deferred builders run at buildScene()`      | Register builder → verify called by `buildScene()`                                                                          |
| `buildScene() awaits async builders`         | Register async builder → verify awaited                                                                                     |
| `rebuildSceneRenderables no-op pre-build`    | `_built === false` → builders not re-run                                                                                    |
| `rebuildSceneRenderables preserves features` | Skybox/ground renderables survive; group output replaced                                                                    |
| `rebuildSceneRenderables regroups meshes`    | Material-swapped mesh rebuilt by its CURRENT family builder                                                                 |
| `rebuild retires old disposers after build`  | Make-before-break ordering; task-owned auxiliary resources untouched                                                        |
| `light removal marks topology dirty`         | `_lightListVersion` bumped, rebuild hook installed, teardown deferred                                                       |
| `scene272-runtime-mesh-swap`                 | Remove a textured mesh + add a clone sharing its material from `onBeforeRender` → no destroyed-resource submit, matches BJS |
| `scene273-runtime-material-family`           | Add the first PBR mesh to a built StandardMaterial-only scene → the mesh renders instead of being silently dropped          |
| `scene-renderable-collection.test.ts`        | Custom-renderable add/remove/get/onChanged semantics, remove/re-add before build, removal after build, scene disposal       |

## File Manifest

| File                                       | Size       | Purpose                                                                   |
| ------------------------------------------ | ---------- | ------------------------------------------------------------------------- |
| `src/scene/scene.ts`                       | ~150 lines | SceneContext interface, factory, entity routing, auto-framing camera      |
| `src/scene/scene-renderable-collection.ts` | ~170 lines | Internal custom-renderable collections (membership, build attach, events) |
