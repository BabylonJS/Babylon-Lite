import type { MeshGroupBuilder } from "../render/renderable.js";
import type { SceneContext, SceneMeshGroup } from "./scene-core.js";

/** @internal The scene's group for `build`, created on first use. A group created before the scene's initial build
 *  also gets a deferred builder that builds it once, with every mesh it holds when the builder runs, so each of its
 *  meshes gets exactly one renderable. Imports only types, so the lazily loaded runtime mesh build can share it
 *  without reaching `scene-core.ts`. */
export function getMaterialGroup(ctx: SceneContext, build: MeshGroupBuilder): SceneMeshGroup {
    let group = ctx._groups.get(build);
    if (!group) {
        group = [] as SceneMeshGroup;
        ctx._groups.set(build, group);
        if (!ctx._built) {
            ctx._deferredBuilders.push(async () => {
                // Every mesh left this group before boot (re-materialed into another family or removed). Builders
                // require at least one mesh, so drop the group unbuilt; a later join creates a fresh one.
                if (!group![0]) {
                    ctx._groups.delete(build);
                    return;
                }
                const result = await build(ctx, group!);
                ctx._renderables.push(...result.renderables);
                group!.o = result.renderables;
                if (result.updater) {
                    ctx._uniformUpdaters.push(result.updater);
                }
                group!.r = result.rebuildSingle;
            });
        }
    }
    return group;
}
