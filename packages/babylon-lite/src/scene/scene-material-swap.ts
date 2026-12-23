import type { SceneContext } from "./scene-core.js";
import type { Mesh } from "../mesh/mesh.js";
import type { Material } from "../material/material.js";
import type { Renderable } from "../render/renderable.js";
import { retireGpuResources } from "../engine/gpu-resource-retirement.js";

/** @internal Drain _materialSwapQueue: dispose old resources and rebuild renderables. */
export function processMaterialSwaps(scene: SceneContext): Promise<void> | void {
    const q = scene._materialSwapQueue;
    if (!q[0] || scene._runtimeBuilds?.w) {
        return;
    }
    let changed: number | undefined;
    let pending: Promise<void> | undefined;
    // Meshes whose material group has never been built (see the `!rebuild` branch below). Lazily
    // allocated so a drain without any such mesh — the overwhelmingly common case — allocates nothing.
    // Everything else about this path (coalescing, dispatch) lives in the lazily-imported runtime build
    // module, so scenes that never introduce a material family at runtime pay only this one branch.
    // Each entry is one runtime build request: the mesh, the material it is for, and the mesh's renderable
    // generation when the request was made, which identifies the request (see the load failure below).
    let firstBuilds: RuntimeBuildRequest[] | undefined;
    const renderables = scene._renderables;
    for (const mesh of q) {
        const mat = mesh.material;
        if (!mat) {
            continue;
        }
        const runtimeBuild = mesh._runtimeThinBuild;
        if (runtimeBuild) {
            // Published at once for `whenSceneBuildsComplete`: a later mesh of this drain may throw synchronously.
            pending = scene._swapDrain = runtimeBuild(scene, mesh, pending);
            continue;
        }
        // `mat` is non-null here (guarded above), so the group lookup needs no extra check. `group` is
        // kept — not just its rebuild closure — because the group's tracked output (`o`) is updated
        // below.
        const group = scene._groups.get(mat._buildGroup);
        const rebuild = group?.r;
        // No built group for this material: either the mesh was added at runtime as the FIRST of its
        // material family (`addToScene` creates the group but pushes no deferred builder once `_built` —
        // deferred builders only run at boot), or its material was just reassigned to a family with no
        // group at all (the `mesh.material` setter only enqueues, it never creates a group). Both used to
        // fall through here and then be discarded when the queue is cleared below: a silently invisible
        // mesh, no error, no warning. The group's build may also not cover this mesh's capabilities (`_w`).
        // Hand them to the runtime build path instead, which knows how to materialize such a group. The
        // material is the drain's: if it changes before the build runs, the setter has queued the mesh
        // again and the runtime build skips this request.
        if (!rebuild || group!._w?.(mesh)) {
            (firstBuilds ??= []).push([mesh, mat, mesh._renderableGen]);
            continue;
        }
        const old = scene._meshDisposables.get(mesh);
        if (old) {
            scene._meshDisposables.delete(mesh);
            // These disposables free the OLD renderable's GPU resources (per-mesh/material UBOs, the
            // GPU-cull state buffers, texture releases). They must NOT run synchronously: the old buffers
            // may still be referenced by the next frame command buffer, and destroying them now hits the
            // validation error "Buffer used in submit while destroyed" (seen when a
            // plugin / shadow-receiver variant change swaps a planted mesh's material — e.g. planting a
            // fern or agave). The new renderable is rebuilt below and replaces the old one, so nothing
            // records the old resources again; retire the teardown after the next submitted frame drains.
            retireGpuResources(scene.surface.engine, () => old.forEach((fn) => fn()));
        }
        const o = group.o;
        let dead: Renderable | undefined;
        for (let i = renderables.length; i--;) {
            if (renderables[i]!.mesh === mesh) {
                dead = renderables.splice(i, 1)[0];
            }
        }

        // Per-mesh generation: the drain rebuilds THIS mesh's renderable (a material assignment, a runtime add, replaced
        // geometry), so the shadow tasks requeue this caster alone and the other casters of its material keep their
        // packets. Rebuilding the material itself bumps its `_csmGen` instead. See _reconcileCsmCasters.
        mesh._renderableGen = -~mesh._renderableGen!;
        const built = rebuild(scene, mesh);
        // Keep the group's tracked output in sync (see SceneMeshGroup.o): a topology rebuild drops the
        // previous output by identity, so a swap-built renderable missing from `o` would survive it and
        // double-draw (NodeMaterial's opaque output is merged and carries no `mesh` to match on). The
        // superseded entry is REPLACED, not appended, so repeated swaps cannot retain dead renderables.
        if (o) {
            const oi = o.indexOf(dead!);
            oi < 0 ? o.push(built) : (o[oi] = built);
        }
        changed = renderables.push(built);
    }
    if (changed) {
        renderables.sort((a, b) => a.order - b.order);
        scene._renderableVersion++;
        scene._materialEpoch++; // material UBOs were rebuilt (CSM no longer reads this; it follows each caster's _renderableGen)
    }
    q.length = 0;
    // Asynchronous drains are recorded for `whenSceneBuildsComplete`: the runtime build module only tracks
    // the builds once its dynamic import has landed. Thin-instance builds were published above.
    if (!firstBuilds) {
        return pending;
    }
    // Dynamically imported (like `mesh/thin-instance.ts`) so scenes that never introduce a material
    // family at runtime keep `scene-runtime-mesh-build.ts` — and, transitively, `scene-rebuild.ts` —
    // out of their bundle. The build is asynchronous (module fetch, then shader compilation and a
    // full group build), so the mesh becomes visible some frames later rather than in this one.
    const builds = firstBuilds;
    return (scene._swapDrain = import("./scene-runtime-mesh-build.js").then(
        ({ C }) => C(scene, builds, pending),
        // The chunk itself failed to load. Route it the same way a build failure goes — the whole point of
        // this path is that a mesh must never disappear silently — while one of the requests is still live.
        (error: unknown) => {
            if (builds.some(([mesh, material, generation]) => _isRuntimeBuildLive(scene, mesh, material, generation))) {
                _reportRuntimeBuildError(scene, error);
            }
        }
    ));
}

/** @internal One runtime build request: the mesh, the material it is for, and the mesh's `_renderableGen` when it
 *  was made. Consumed by the runtime build module (`C`). */
export type RuntimeBuildRequest = [mesh: Mesh, material: Material, generation: number | undefined];

/** @internal Whether a dispatched runtime build request is still the mesh's current one, so its failure needs
 *  reporting: the scene is alive and still owns the mesh, no rebuild has replaced the mesh's renderable since the
 *  request (`_renderableGen` is unchanged; e.g. a later drain rebuilt it with a material of an already-built group),
 *  and the mesh still has the request's material (another material means a newer request, which reports its own
 *  failure). Queue membership is deliberately not consulted: a drain that throws synchronously leaves its already
 *  dispatched meshes queued, and their requests are still wanted. A failure of a superseded request is not
 *  reported, so removing or replacing a mesh while its build loads cannot stop the rest of the scene from rendering. */
export function _isRuntimeBuildLive(scene: SceneContext, mesh: Mesh, material: Material | null, generation: number | undefined): boolean {
    return !scene._z && scene.meshes.includes(mesh) && mesh._renderableGen === generation && mesh.material === material;
}

/** @internal Throw a runtime-build failure from the next rendered frame. `_runtimeBuilds` is installed by the
 *  runtime build module, so it is missing when loading that module is what failed: the error is then thrown
 *  once by a temporary before-render callback, which removes itself as it throws (the throw ends that frame's
 *  callback loop, so the removal cannot skip another callback). Shared with the thin-instance runtime build. */
export function _reportRuntimeBuildError(scene: SceneContext, error: unknown): void {
    if (scene._runtimeBuilds) {
        scene._runtimeBuilds._x(error);
        return;
    }
    const callbacks = scene._beforeRender;
    const raise = (): void => {
        callbacks.splice(callbacks.indexOf(raise), 1);
        throw error;
    };
    callbacks.push(raise);
}
