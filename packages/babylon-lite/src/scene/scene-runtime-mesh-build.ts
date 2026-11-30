/**
 * Runtime (post-boot) mesh building: materializing a mesh's renderable after the scene has already
 * been built, and serializing those builds against full material-group rebuilds.
 *
 * Reached only through `await import(...)`, so scenes that never add a mesh — or never introduce a
 * material family — at runtime keep this module, and transitively `scene-rebuild.ts`, out of their
 * bundle. Its cross-chunk entry points are:
 *
 * - {@link A} — queue one runtime build, chained onto the drain's pending work.
 * - {@link B} — start (and lazily install) the build machinery for one mesh.
 * - {@link C} — materialize meshes whose material group was never built.
 * - {@link X} — serialize a whole-group rebuild against the per-mesh builds.
 *
 * These four export names are intentionally terse and must NOT start with `_` followed by a lowercase
 * letter. Destructuring a dynamic import is a property access, so the Terser property mangler
 * (`terserPropertyManglePlugin` in `scripts/bundle-scenes-core.ts`, `regex: /^_[a-z]/`) rewrites the
 * IMPORT side — while the export declaration, being a module binding, keeps its original name. The
 * two then no longer match and the import silently resolves to `undefined`, breaking every scene
 * that reaches this module. It only shows up in a production bundle: dev and the parity suite serve
 * unmangled source. The `_lowerCamel` convention used for object FIELDS elsewhere is safe precisely
 * because both sides of a field access get mangled together.
 */
import type { Mesh } from "../mesh/mesh.js";
import type { MeshGroupBuilder, MeshGroupBuildResult, Renderable } from "../render/renderable.js";
import { retireGpuResources } from "../engine/gpu-resource-retirement.js";
import type { RuntimeSceneBuildHooks, SceneContext } from "./scene-core.js";
import type { Material } from "../material/material.js";
import type { RuntimeBuildRequest } from "./scene-material-swap.js";

const byOrder = (a: Renderable, b: Renderable): number => a.order - b.order;
type RuntimeRebuild = NonNullable<MeshGroupBuilder["_rebuildSingle"]>;
interface DetachablePacket {
    _disposed: boolean;
    _owner?: DetachablePacket[];
    _onOwnerEmpty?: () => void;
}
type DetachableDisposer = (() => void) & { p?: DetachablePacket };

interface RuntimeBuildState {
    disposed: boolean;
    error: Error | null;
    active: Set<Promise<void>>;
    chains: WeakMap<Mesh, Promise<void>>;
    generations: WeakMap<Mesh, number>;
    installed: WeakMap<Mesh, Set<MeshGroupBuilder>>;
    installedMeshes: Set<Mesh>;
    pendingDisposers: WeakMap<Mesh, (() => void)[]>;
    tail: Promise<void> | null;
}

function holdPendingDisposers(state: RuntimeBuildState, mesh: Mesh, disposers: (() => void)[]): void {
    state.pendingDisposers.set(mesh, disposers);
}

function releasePendingDisposers(state: RuntimeBuildState, mesh: Mesh, disposers: (() => void)[] | undefined): void {
    if (disposers && state.pendingDisposers.get(mesh) === disposers) {
        state.pendingDisposers.delete(mesh);
    }
}

interface PbrGeometrySceneState {
    _pbrGeomContext?: unknown;
    _pbrMeshGeomContexts?: WeakMap<Mesh, unknown>;
}

interface RuntimeRebuilder {
    bases: WeakMap<SceneContext, RuntimeRebuild>;
    dispatch: RuntimeRebuild;
    scenes: WeakMap<SceneContext, WeakMap<Mesh, RuntimeRebuild>>;
}

let _builderTails: WeakMap<MeshGroupBuilder, Promise<void>> | null = null;
let _runtimeRebuilders: WeakMap<MeshGroupBuilder, RuntimeRebuilder> | null = null;

/** @internal Start one runtime build and return a promise covering it plus every earlier build in this drain. */
export function A(scene: SceneContext, material: Material | null, mesh: Mesh, pending?: Promise<void>): Promise<void> {
    if (!material || mesh.material !== material) {
        return pending ?? Promise.resolve();
    }
    const current = B(scene, material._buildGroup, mesh);
    return pending ? Promise.all([pending, current]).then(() => undefined) : current;
}

/** @internal Materialize a drain's worth of meshes whose material group has never been built.
 *
 *  Entry point for `processMaterialSwaps`, reached through a dynamic import so the runtime-build
 *  subtree stays out of scenes that never introduce a material family at runtime.
 *
 *  Builds are chained per mesh rather than coalesced per group up front: a mesh that arrived through
 *  the `mesh.material` setter (which only enqueues) is not in the target group yet, and only its own
 *  `moveRuntimeMeshToGroup` call puts it there. Non-PBR families then build each mesh on its own. For
 *  the PBR family `B` rebuilds the whole group, so each member moves itself into the group first and
 *  then joins the pending group rebuild: N meshes joining one brand-new group share a single rebuild. */
export function C(scene: SceneContext, requests: readonly RuntimeBuildRequest[], pending?: Promise<void>): Promise<void> {
    let chain = pending;
    // `A` skips a request whose mesh has another material by now: the setter queued the mesh again.
    for (const [mesh, material] of requests) {
        chain = A(scene, material, mesh, chain);
    }
    // Route a build failure through the scene's runtime-build error hook, which rethrows it from the
    // next `onBeforeRender` — the caller only catches module-load failures.
    return (chain ?? Promise.resolve()).catch((error: unknown) => {
        scene._runtimeBuilds?._x(error);
    });
}

/** @internal Lazily install runtime-build state and materialize one post-build mesh.
 *
 *  A PBR mesh moves itself into its group and only then joins the full PBR group rebuild that has not been
 *  dispatched yet, so meshes rebuilt together (one `rebuildMaterial` call, one swap drain) share a single
 *  rebuild. Joining only after the move is what makes this safe: a mesh is in the group the shared rebuild
 *  reads before it waits on that rebuild. A mesh that so far only went through the `mesh.material` setter
 *  (which enqueues without moving it) never joins. */
export function B(scene: SceneContext, builder: MeshGroupBuilder, mesh: Mesh): Promise<void> {
    if (scene._z || !scene.meshes.includes(mesh)) {
        return scene._runtimeBuilds?.all().catch(() => undefined) ?? Promise.resolve();
    }
    moveRuntimeMeshToGroup(scene, builder, mesh);
    const hooks = scene._runtimeBuilds ?? installRuntimeBuilds(scene);
    if (builder._materialFamily === "pbr" && (scene._built || scene._groups.get(builder)?.r)) {
        // A full PBR rebuild reads group membership only once its exclusive work starts, strictly after it is
        // dispatched below, so every mesh moved into its group before dispatch is covered: join it instead of
        // queueing an identical one. Requests made after dispatch share ONE follow-up, dispatched once the
        // previous rebuild settles. The slot is tracked once, so joiners add no per-mesh promise wiring.
        if (!hooks._n) {
            hooks._l = Promise.resolve(hooks._l)
                .then(() => import("./scene-rebuild.js"))
                .finally(() => {
                    // Dispatch, or a failed chunk load: membership is not read yet, but meshes moved from now on
                    // need the next rebuild. Clearing on failure too keeps the slot from sticking to a dead request.
                    hooks._n = undefined;
                })
                .then(({ rebuildScenePbrPipelines }) => (scene._z ? undefined : rebuildScenePbrPipelines(scene, true)))
                .catch((error: unknown) => {
                    scene._runtimeBuilds?._x(error);
                });
            hooks._n = hooks.track(hooks._l);
        }
        return hooks._n;
    }
    return hooks.queue(builder, mesh).catch(() => undefined);
}

/** @internal Serialize a full material-group rebuild against lazy per-mesh builds. */
export function X<T>(scene: SceneContext, builder: MeshGroupBuilder, work: () => Promise<T>): Promise<T> {
    if (scene._z) {
        return Promise.resolve(undefined as T);
    }
    return (scene._runtimeBuilds ?? installRuntimeBuilds(scene)).exclusive(builder, work);
}

function installRuntimeBuilds(scene: SceneContext): RuntimeSceneBuildHooks {
    const state: RuntimeBuildState = {
        disposed: false,
        error: null,
        active: new Set(),
        chains: new WeakMap(),
        generations: new WeakMap(),
        installed: new WeakMap(),
        installedMeshes: new Set(),
        pendingDisposers: new WeakMap(),
        tail: null,
    };
    const pbrState = scene as SceneContext & PbrGeometrySceneState;
    const hooks: RuntimeSceneBuildHooks = {
        queue: (builder, mesh) => {
            const generation = (state.generations.get(mesh) ?? 0) + 1;
            const material = mesh.material;
            state.generations.set(mesh, generation);
            const previous = state.chains.get(mesh);
            const waits = [state.tail, _builderTails?.get(builder)].filter((wait): wait is Promise<void> => !!wait);
            let release = (): void => undefined;
            const reservation = new Promise<void>((resolve) => {
                release = resolve;
            });
            state.tail = reservation;
            (_builderTails ??= new WeakMap()).set(builder, reservation);
            const request = (previous ? previous.catch(() => undefined) : Promise.resolve())
                .then(() => Promise.all(waits))
                .then(() => materializeRuntimeMesh(scene, state, builder, mesh, material, generation))
                .catch((error: unknown) => {
                    if (isLiveRequest(scene, state, builder, mesh, material, generation)) {
                        state.error = error instanceof Error ? error : new Error("Runtime mesh build failed", { cause: error });
                    }
                    throw error;
                })
                .finally(() => {
                    release();
                    if (state.tail === reservation) {
                        state.tail = null;
                    }
                    if (_builderTails?.get(builder) === reservation) {
                        _builderTails.delete(builder);
                    }
                });
            const tracked = request.finally(() => {
                if (state.chains.get(mesh) === tracked) {
                    state.chains.delete(mesh);
                }
            });
            state.chains.set(mesh, tracked);
            return hooks.track(tracked);
        },
        all: () => Promise.all(state.active).then(() => undefined),
        track: (promise) => {
            const tracked = promise.finally(() => state.active.delete(tracked));
            state.active.add(tracked);
            return Promise.all(state.active).then(() => undefined);
        },
        base: (builder, rebuild) => {
            const runtime = _runtimeRebuilders?.get(builder);
            if (runtime) {
                runtime.bases.set(scene, rebuild);
            }
            return runtime?.dispatch ?? rebuild;
        },
        get w() {
            return !!state.tail;
        },
        pendingDisposers: (mesh) => state.pendingDisposers.get(mesh),
        holdPendingDisposers: (mesh, disposers) => holdPendingDisposers(state, mesh, disposers),
        releasePendingDisposers: (mesh, disposers) => releasePendingDisposers(state, mesh, disposers),
        reset: (mesh) => {
            resetRuntimeRebuild(scene, state, mesh);
            pbrState._pbrMeshGeomContexts?.delete(mesh);
        },
        remove: (mesh) => {
            state.generations.set(mesh, (state.generations.get(mesh) ?? 0) + 1);
            state.chains.delete(mesh);
            clearRuntimeRebuild(scene, state, mesh);
            pbrState._pbrMeshGeomContexts?.delete(mesh);
        },
        dropBase: (builder) => {
            const runtime = _runtimeRebuilders?.get(builder);
            if (runtime) {
                // Both the per-scene base and every per-mesh specialisation derived from it are stale: they
                // captured the discarded build's shadow bindings and light permutation.
                runtime.bases.delete(scene);
                runtime.scenes.delete(scene);
            }
        },
        wait: async (meshes) => {
            const pending = new Set<Promise<void>>();
            for (const mesh of meshes) {
                const task = state.chains.get(mesh);
                if (task) {
                    pending.add(task);
                }
            }
            await Promise.all(pending);
        },
        inFlight: () => (state.tail ? [...state.active, state.tail] : [...state.active]),
        _e: (clear = true) => {
            if (state.error) {
                const error = state.error;
                if (clear) {
                    state.error = null;
                }
                throw error;
            }
        },
        _x: (error) => {
            state.error = error instanceof Error ? error : new Error("Runtime mesh build failed", { cause: error });
        },
        _d: () => state.disposed,
        exclusive: (builder, work) => {
            const waits: Promise<void>[] = [];
            if (state.tail) {
                waits.push(state.tail);
            }
            const builderTail = _builderTails?.get(builder);
            if (builderTail) {
                waits.push(builderTail);
            }
            const task = Promise.all(waits).then(work);
            const tail = task.then(
                () => undefined,
                () => undefined
            );
            state.tail = tail;
            (_builderTails ??= new WeakMap()).set(builder, tail);
            void tail.then(() => {
                if (state.tail === tail) {
                    state.tail = null;
                }
                if (_builderTails?.get(builder) === tail) {
                    _builderTails.delete(builder);
                }
            });
            return task;
        },
    };
    scene._runtimeBuilds = hooks;
    (scene._beforeRender ??= []).push(() => {
        hooks._e();
    });
    scene._disposables.push(() => {
        state.disposed = true;
        state.active.clear();
        for (const mesh of state.installedMeshes) {
            resetRuntimeRebuild(scene, state, mesh);
        }
        for (const builder of scene._groups.keys()) {
            _runtimeRebuilders?.get(builder)?.bases.delete(scene);
        }
        scene._runtimeBuilds = undefined;
        pbrState._pbrMeshGeomContexts = undefined;
    });
    return hooks;
}

function moveRuntimeMeshToGroup(scene: SceneContext, builder: MeshGroupBuilder, mesh: Mesh): void {
    for (const [groupBuilder, meshes] of scene._groups) {
        if (groupBuilder !== builder) {
            const index = meshes.indexOf(mesh);
            if (index >= 0) {
                meshes.splice(index, 1);
            }
        }
    }
    let target = scene._groups.get(builder);
    if (!target) {
        target = [];
        scene._groups.set(builder, target);
    }
    if (!target.includes(mesh)) {
        target.push(mesh);
    }
}

async function materializeRuntimeMesh(scene: SceneContext, state: RuntimeBuildState, builder: MeshGroupBuilder, mesh: Mesh, material: Material, generation: number): Promise<void> {
    if (!isLiveRequest(scene, state, builder, mesh, material, generation)) {
        return;
    }

    const previousDisposers = scene._meshDisposables.get(mesh);
    if (previousDisposers) {
        scene._meshDisposables.delete(mesh);
        holdPendingDisposers(state, mesh, previousDisposers);
    }
    const previousRebuild = builder._rebuildSingle;
    const runtimeRebuilder = _runtimeRebuilders?.get(builder);
    const previousSceneBase = runtimeRebuilder?.bases.get(scene) ?? scene._groups.get(builder)?.r;
    const hadBuiltGroup = !!scene._groups.get(builder)?.r;
    const disposableStart = scene._disposables.length;
    const pbrState = scene as SceneContext & PbrGeometrySceneState;
    const previousPbrContext = pbrState._pbrGeomContext;
    let builtPbrContext: unknown;
    let result: MeshGroupBuildResult;

    try {
        result = await builder(scene, [mesh]);
        builtPbrContext = pbrState._pbrGeomContext;
    } catch (error) {
        discardMeshBuild(scene, state, mesh, previousDisposers);
        discardDisposedSceneCallbacks(scene, state);
        if (!isLiveRequest(scene, state, builder, mesh, material, generation)) {
            return;
        }
        throw error;
    } finally {
        builder._rebuildSingle = previousRebuild;
        if (builder._materialFamily === "pbr" && hadBuiltGroup) {
            pbrState._pbrGeomContext = previousPbrContext;
        }
    }

    if (!isLiveRequest(scene, state, builder, mesh, material, generation)) {
        discardMeshBuild(scene, state, mesh, previousDisposers);
        discardDisposedSceneCallbacks(scene, state);
        return;
    }

    for (let i = scene._renderables.length - 1; i >= 0; i--) {
        if (scene._renderables[i]!.mesh === mesh) {
            scene._renderables.splice(i, 1);
        }
    }
    if (previousDisposers) {
        for (const dispose of previousDisposers) {
            const lifetimeIndex = scene._disposables.indexOf(dispose);
            if (lifetimeIndex >= 0) {
                scene._disposables.splice(lifetimeIndex, 1);
            }
            const packet = (dispose as DetachableDisposer).p;
            if (packet) {
                packet._disposed = true;
                const owner = packet._owner;
                if (owner) {
                    const index = owner.indexOf(packet);
                    if (index >= 0) {
                        owner.splice(index, 1);
                    }
                    packet._owner = undefined;
                    if (owner.length === 0) {
                        packet._onOwnerEmpty?.();
                    }
                } else {
                    packet._onOwnerEmpty?.();
                }
                if (packet._onOwnerEmpty) {
                    packet._onOwnerEmpty = undefined;
                }
            }
        }
        retireGpuResources(scene.surface.engine, () => {
            for (const dispose of previousDisposers) {
                dispose();
            }
        });
    }
    releasePendingDisposers(state, mesh, previousDisposers);
    scene._renderables.push(...result.renderables);
    // Keep the group's tracked output in sync: a later topology rebuild drops the previous output by
    // identity, and a runtime-built renderable that is missing from it would survive and double-draw.
    const runtimeGroup = scene._groups.get(builder);
    if (runtimeGroup) {
        runtimeGroup.o = [...(runtimeGroup.o ?? []).filter((renderable) => renderable.mesh !== mesh), ...result.renderables];
    }
    if (result.updater) {
        scene._uniformUpdaters.push(result.updater);
    }
    if (hadBuiltGroup) {
        dedupeGroupCleanup(scene, disposableStart);
    }
    if (builder._materialFamily === "pbr" && hadBuiltGroup && builtPbrContext) {
        (pbrState._pbrMeshGeomContexts ??= new WeakMap()).set(mesh, builtPbrContext);
    }
    installRuntimeRebuild(scene, state, builder, mesh, result.rebuildSingle, hadBuiltGroup ? previousSceneBase : result.rebuildSingle);
    mesh._renderableGen = -~mesh._renderableGen!;
    const group = scene._groups.get(builder);
    if (group && !hadBuiltGroup) {
        group.r = result.rebuildSingle;
    }
    scene._renderables.sort(byOrder);
    scene._renderableVersion++;
    scene._materialEpoch++;
}

function installRuntimeRebuild(
    scene: SceneContext,
    state: RuntimeBuildState,
    builder: MeshGroupBuilder,
    mesh: Mesh,
    rebuild: RuntimeRebuild,
    sceneBase: RuntimeRebuild | undefined
): void {
    let runtime = _runtimeRebuilders?.get(builder);
    if (!runtime) {
        const scenes = new WeakMap<SceneContext, WeakMap<Mesh, RuntimeRebuild>>();
        const bases = new WeakMap<SceneContext, RuntimeRebuild>();
        const dispatch: RuntimeRebuild = (targetScene, targetMesh, override, resources) => {
            const specialized = scenes.get(targetScene)?.get(targetMesh);
            if (specialized) {
                return specialized(targetScene, targetMesh, override, resources);
            }
            const base = bases.get(targetScene) ?? targetScene._groups.get(builder)?.r;
            if (base) {
                return base(targetScene, targetMesh, override, resources);
            }
            throw new Error("Material group has not completed its initial build");
        };
        runtime = { bases, dispatch, scenes };
        (_runtimeRebuilders ??= new WeakMap()).set(builder, runtime);
    }

    let meshes = runtime.scenes.get(scene);
    if (!meshes) {
        meshes = new WeakMap();
        runtime.scenes.set(scene, meshes);
    }
    meshes.set(mesh, rebuild);
    if (!runtime.bases.has(scene)) {
        runtime.bases.set(scene, sceneBase ?? rebuild);
    }
    const group = scene._groups.get(builder);
    if (group) {
        group.r = runtime.dispatch;
    }
    let installed = state.installed.get(mesh);
    if (!installed) {
        installed = new Set();
        state.installed.set(mesh, installed);
    }
    installed.add(builder);
    state.installedMeshes.add(mesh);
}

function clearRuntimeRebuild(scene: SceneContext, state: RuntimeBuildState, mesh: Mesh): void {
    const builders = state.installed.get(mesh);
    if (builders) {
        for (const builder of builders) {
            _runtimeRebuilders?.get(builder)?.scenes.get(scene)?.delete(mesh);
        }
        state.installed.delete(mesh);
        state.installedMeshes.delete(mesh);
    }
}

function resetRuntimeRebuild(scene: SceneContext, state: RuntimeBuildState, mesh: Mesh): void {
    clearRuntimeRebuild(scene, state, mesh);
}

function isLiveRequest(scene: SceneContext, state: RuntimeBuildState, builder: MeshGroupBuilder, mesh: Mesh, material: Material, generation: number): boolean {
    return !state.disposed && state.generations.get(mesh) === generation && scene.meshes.includes(mesh) && mesh.material === material && material._buildGroup === builder;
}

function discardMeshBuild(scene: SceneContext, state: RuntimeBuildState, mesh: Mesh, previousDisposers: (() => void)[] | undefined): void {
    const builtDisposers = scene._meshDisposables.get(mesh);
    if (builtDisposers && builtDisposers !== previousDisposers) {
        scene._meshDisposables.delete(mesh);
        for (const dispose of builtDisposers) {
            dispose();
        }
    }
    if (previousDisposers) {
        if (scene.meshes.includes(mesh)) {
            scene._meshDisposables.set(mesh, previousDisposers);
        } else if (state.disposed) {
            for (const dispose of previousDisposers) {
                dispose();
            }
        } else {
            retireGpuResources(scene.surface.engine, () => {
                for (const dispose of previousDisposers) {
                    dispose();
                }
            });
        }
    }
    releasePendingDisposers(state, mesh, previousDisposers);
}

function discardDisposedSceneCallbacks(scene: SceneContext, state: RuntimeBuildState): void {
    if (!state.disposed) {
        return;
    }
    const callbacks = scene._disposables.splice(0);
    for (const dispose of callbacks) {
        dispose();
    }
}

function dedupeGroupCleanup(scene: SceneContext, start: number): void {
    const existing = new Set(scene._disposables.slice(0, start));
    for (let i = scene._disposables.length - 1; i >= start; i--) {
        if (existing.has(scene._disposables[i]!)) {
            scene._disposables.splice(i, 1);
        }
    }
}
