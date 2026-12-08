/**
 * Runtime (post-boot) mesh building: materializing a mesh's renderable after the scene has already
 * been built. Serializing those builds against full material-group rebuilds lives in
 * `scene-runtime-build-hooks.ts`.
 *
 * Reached only through `await import(...)`, so scenes that never add a mesh — or never introduce a
 * material family — at runtime keep this module, and transitively `scene-rebuild.ts`, out of their
 * bundle. Its cross-chunk entry points are:
 *
 * - {@link A} — queue one runtime build, chained onto the drain's pending work.
 * - {@link B} — start (and lazily install) the build machinery for one mesh.
 * - {@link C} — materialize meshes whose material group was never built.
 *
 * The serializer `X` and the build state live in `scene-runtime-build-hooks.ts`, which
 * `scene-rebuild.ts` loads directly; this module lazily loads `scene-rebuild.ts` for PBR group
 * rebuilds, so that split keeps the two lazy modules from importing each other.
 *
 * These export names are intentionally terse and must NOT start with `_` followed by a lowercase
 * letter. Destructuring a dynamic import is a property access, so the Terser property mangler
 * (`terserPropertyManglePlugin` in `scripts/bundle-scenes-core.ts`, `regex: /^_[a-z]/`) rewrites the
 * IMPORT side — while the export declaration, being a module binding, keeps its original name. The
 * two then no longer match and the import silently resolves to `undefined`, breaking every scene
 * that reaches this module. It only shows up in a production bundle: dev and the parity suite serve
 * unmangled source. The `_lowerCamel` convention used for object FIELDS elsewhere is safe precisely
 * because both sides of a field access get mangled together.
 */
import type { Mesh } from "../mesh/mesh.js";
import type { MeshGroupBuilder } from "../render/renderable.js";
import type { SceneContext } from "./scene-core.js";
import type { Material } from "../material/material.js";
import type { RuntimeBuildRequest } from "./scene-material-swap.js";
import { installRuntimeBuilds, retireMeshRenderable } from "./scene-runtime-build-hooks.js";
import { getMaterialGroup } from "./scene-material-group.js";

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
    if (!scene._built && !scene._groups.get(builder)?.r) {
        // Before the first build, a group not built yet is built once by its deferred builder with every member it
        // then holds; the scene keeps draining until no deferred builder is left. Building this mesh here too would
        // draw it twice, and a group this created without that builder would leave later joiners unbuilt.
        const disposers = scene._meshDisposables.get(mesh);
        scene._meshDisposables.delete(mesh);
        retireMeshRenderable(scene, mesh, disposers);
        moveRuntimeMeshToGroup(scene, builder, mesh);
        return Promise.resolve();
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

function moveRuntimeMeshToGroup(scene: SceneContext, builder: MeshGroupBuilder, mesh: Mesh): void {
    for (const [groupBuilder, meshes] of scene._groups) {
        if (groupBuilder !== builder) {
            const index = meshes.indexOf(mesh);
            if (index >= 0) {
                meshes.splice(index, 1);
            }
        }
    }
    const target = getMaterialGroup(scene, builder);
    if (!target.includes(mesh)) {
        target.push(mesh);
    }
}
