/**
 * Binding check for a custom renderable attached after its scene's first build (see `_addSceneRenderable` in
 * `scene-renderable-collection.ts`), run before the renderable joins the draw list.
 *
 * Reached only through `await import(...)`, so scenes that never attach a renderable at runtime keep it out of their
 * bundle. It must not import `scene-renderable-collection.ts` (tests/lite/build/lazy-import-cycles.test.ts).
 *
 * The entry point {@link V} is terse and must NOT be renamed to start with `_` followed by a lowercase letter (see the
 * note in `scene-runtime-mesh-build.ts`).
 */
import type { Renderable } from "../render/renderable.js";
import type { RenderTaskBase } from "../frame-graph/render-task-base.js";
import type { SceneContext } from "./scene-core.js";
import { drawBindingLifecycle } from "../render/draw-binding-lifecycle.js";

type TaskNode = Partial<RenderTaskBase> & { _task?: TaskNode; _tasks?: TaskNode[]; _staticTasks?: TaskNode[] };

/** @internal Bind `renderable` once to every render task that now draws `scene`'s draw list, and retire the bindings.
 *  Throws what a failing bind throws. Covers the tasks the frame graph holds now, including those nested in composite
 *  tasks; a task added later binds the renderable when it records. */
export function V(scene: SceneContext, renderable: Renderable): void {
    const tasks: (TaskNode | undefined)[] = [...scene._frameGraph._tasks];
    const seen = new Set<TaskNode>();
    while (tasks.length) {
        const task = tasks.pop();
        if (!task || seen.has(task)) {
            continue;
        }
        seen.add(task);
        tasks.push(task._task, ...(task._tasks ?? []), ...(task._staticTasks ?? []));
        // The render tasks that rebind `scene._renderables` whenever it changes (see `prepareRenderTaskPass`).
        if (task._renderables && task._targetSignature && task.scene === scene && task._config!.autoMirror !== false) {
            const binding = renderable.bind(task.engine!, task._targetSignature);
            drawBindingLifecycle?._retire([[binding]]);
        }
    }
}
