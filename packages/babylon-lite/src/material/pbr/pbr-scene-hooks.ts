/** Scene-level PBR setup hooks registry.
 *
 *  Kept apart from `pbr-flags.ts` so an opt-in that only needs to register a hook (the shadow-caster override setter)
 *  does not pull the flag/feature module into apps that never build a PBR group. */

import type { EngineContext } from "../../engine/engine.js";
import type { Mesh } from "../../mesh/mesh.js";
import type { SceneContext } from "../../scene/scene.js";

/** @internal A PBR feature that must mutate the *scene* (not just contribute a
 *  `PbrExt`) before renderables are built — e.g. transmission, which retargets the
 *  render task's colour buffer and appends a frame-graph task.
 *
 *  An opt-in setter runs at material-creation time and has no scene, so it registers
 *  the hook instead of calling it; `buildPbrRenderables` drains the list with the
 *  `scene`/`engine`/`meshes` it already holds. This is the same inversion `PbrExt`
 *  uses for per-material work, and it keeps the feature's trigger predicate and
 *  `import()` specifier out of the renderable's shared chunk.
 *
 *  The registry is per-runtime, so a hook fires for every mesh group once any material
 *  opts in — each hook MUST re-check `meshes` and return early when its feature is
 *  absent. A hook that resolves `true` asks for the shared `pbr-template-ext` to be loaded for the group (a material
 *  that never renders in it, such as a shadow-caster override, needs UV transforms or UV2). */
export type PbrSceneHook = (scene: SceneContext, engine: EngineContext, meshes: readonly Mesh[]) => void | boolean | Promise<void | boolean>;

let _pbrSceneHooks: Set<PbrSceneHook> | null = null;
/** @internal Register a scene-setup hook. Idempotent (keyed by function identity). */
export function _registerPbrSceneHook(hook: PbrSceneHook): void {
    (_pbrSceneHooks ??= new Set()).add(hook);
}
/** @internal Iterate the registered scene-setup hooks. */
export function _getPbrSceneHooks(): Iterable<PbrSceneHook> {
    return _pbrSceneHooks ?? [];
}
