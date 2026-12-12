/** SPZ-owned splat attach/detach. Keeps container cleanup, visibility and picking
 *  fragment plumbing out of the shared GS pipelines so non-SPZ scenes pay nothing. */

import type { SceneContext } from "../scene/scene-core.js";
import type { Renderable } from "../render/renderable.js";
import type { _WritableVisibility } from "../scene/scene-node.js";
import type { ParsedSplat } from "../loader-splat/splat-data.js";
import type { GaussianSplattingMesh, GsShaderFragment } from "../mesh/GaussianSplatting/gaussian-splatting-mesh.js";
import { buildSplatGeometry } from "../loader-splat/splat-data.js";
import { createGaussianSplattingMesh, disposeGaussianSplattingMesh } from "../mesh/GaussianSplatting/gaussian-splatting-mesh.js";
import { attachGaussianSplattingMesh } from "../mesh/GaussianSplatting/gaussian-splatting-pipeline.js";
import { retireGpuResourcesNow } from "../engine/gpu-resource-retirement.js";
import SplatSortWorker from "../loader-splat/splat-sort-worker.ts?worker&inline";

/** An attached SPZ splat and the idempotent function that removes it from its scene. */
export interface AttachedSpzSplat {
    mesh: GaussianSplattingMesh;
    detach: () => void;
}

function removeItem<T>(list: T[], item: T): boolean {
    const index = list.indexOf(item);
    if (index >= 0) {
        list.splice(index, 1);
    }
    return index >= 0;
}

/** Attach a decoded SPZ splat unless `cancelled()` reports that its asset was removed while the SH chunk loaded.
 *  Detaching removes its renderable now and retires its GPU resources after in-flight frames. */
export async function attachSpzSplat(
    scene: SceneContext,
    name: string,
    parsed: ParsedSplat,
    fragments: readonly GsShaderFragment[] | undefined,
    cancelled: () => boolean
): Promise<AttachedSpzSplat> {
    const mesh = createGaussianSplattingMesh(scene.surface.engine, name, buildSplatGeometry(parsed.data), new SplatSortWorker({ name: "babylon-lite-splat-sort" }), parsed);
    const shPipeline = parsed.sh && parsed.shDegree && parsed.shDegree > 0 ? await import("../mesh/GaussianSplatting/gaussian-splatting-pipeline-sh.js") : null;
    if (cancelled()) {
        // Never published to a draw list or pick source, so no frame can reference it.
        disposeGaussianSplattingMesh(mesh);
        return { mesh, detach: () => {} };
    }
    const lists = scene as unknown as { _renderables: Renderable[]; _disposables: (() => void)[] };
    const renderableIndex = lists._renderables.length;
    const disposableIndex = lists._disposables.length;
    // The shared attach functions synchronously push exactly one renderable and one disposer.
    if (shPipeline) {
        shPipeline.attachGaussianSplattingMeshSH(scene, mesh, parsed.sh!, fragments);
    } else {
        attachGaussianSplattingMesh(scene, mesh, fragments);
    }
    const renderable = lists._renderables[renderableIndex]!;
    const dispose = lists._disposables[disposableIndex]!;
    scene._renderableVersion++;
    if (fragments?.length) {
        const ids = fragments.map((fragment) => fragment.id).join();
        mesh._gsPickingVariant = { fragments, basicKey: "basic:" + ids, detailedKey: "detailed:" + ids };
    }

    // Shared GS bindings ignore `visible`; SPZ nodes inherit glTF visibility, so gate their draws here.
    const bind = renderable.bind;
    renderable.bind = (engine, signature) => {
        const binding = bind.call(renderable, engine, signature);
        const draw = binding.draw;
        binding.draw = (pass, eng) => (mesh.visible === false ? 0 : draw.call(binding, pass, eng));
        return binding;
    };

    let attached = true;
    const detach = (): void => {
        if (!attached) {
            return;
        }
        attached = false;
        // GPU picking skips invisible splats until the retired disposer unregisters the pick source.
        (mesh as _WritableVisibility).visible = false;
        if (removeItem(lists._renderables, renderable)) {
            scene._renderableVersion++;
        }
        if (removeItem(lists._disposables, dispose)) {
            // Fence now rather than on the next submit (an idle engine may never render again), in a
            // batch of its own so other teardown queued for the next submit keeps waiting.
            retireGpuResourcesNow(scene.surface.engine, dispose);
        }
    };
    return { mesh, detach };
}
