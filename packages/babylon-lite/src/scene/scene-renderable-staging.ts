/**
 * Attachment of a custom renderable added after its scene's first build (see `_addSceneRenderable` in
 * `scene-renderable-collection.ts`): binds it to the scene's render tasks before it joins the draw list, keeps the
 * draw list sorted, and delivers a failure from the next frame.
 *
 * Reached only through `await import(...)`, so scenes that never attach a renderable at runtime keep it out of their
 * bundle. It must not import `scene-renderable-collection.ts` or `scene-core.ts` at runtime
 * (tests/lite/build/lazy-import-cycles.test.ts).
 *
 * The entry point {@link V} is terse and must NOT be renamed to start with `_` followed by a lowercase letter (see the
 * note in `scene-runtime-mesh-build.ts`).
 */
import type { EngineContext } from "../engine/engine.js";
import type { Renderable } from "../render/renderable.js";
import type { RenderTaskBase } from "../frame-graph/render-task-base.js";
import type { SceneContext } from "./scene-core.js";
import type { SceneRenderableAttachment, SceneRenderableEntry } from "./scene-renderable-collection.js";
import { drawBindingLifecycle } from "../render/draw-binding-lifecycle.js";

type TaskNode = Partial<RenderTaskBase> & { _task?: TaskNode; _tasks?: TaskNode[]; _staticTasks?: TaskNode[] };

const byOrder = (a: Renderable, b: Renderable): number => a.order - b.order;

/** @internal Attach `entry`'s member to built `scene`, chained after `previous`; the result settles once both have
 *  and never rejects. The attachment is acquired only while `live()`. A render task rebinds the whole draw list when it
 *  changes, so a renderable it cannot bind (e.g. a billboard on a colour-only pass) would throw from every frame:
 *  while still live, the renderable is first bound once to every render task then drawing the scene's draw list.
 *  `commit` rechecks liveness (a bind runs the renderable's code synchronously and may remove the member or dispose
 *  the scene) and appends it; the sorted draw list's version is then bumped so the render tasks rebind it. A failed
 *  acquire or bind releases the attachment and, while live, is thrown once from the next frame by a callback the
 *  entry owns, so the member's removal drops it undelivered. */
export function V(
    scene: SceneContext,
    entry: SceneRenderableEntry,
    live: () => boolean,
    attach: (engine: EngineContext) => SceneRenderableAttachment | Promise<SceneRenderableAttachment>,
    commit: (attachment: SceneRenderableAttachment) => boolean,
    previous: Promise<void> | undefined
): Promise<void> {
    const attaching = (async () => {
        if (!live()) {
            return;
        }
        const attachment = await attach(scene.surface.engine);
        if (live()) {
            try {
                bindToRenderTasks(scene, attachment._renderable);
            } catch (error) {
                attachment._detach?.()();
                throw error;
            }
        }
        if (commit(attachment)) {
            scene._renderables.sort(byOrder);
            scene._renderableVersion++;
        }
    })().catch((error: unknown) => {
        if (live()) {
            // Thrown once, from the next frame: the callback removes itself as it throws, and the throw ends that
            // frame's callback loop, so the removal cannot make the loop skip another callback. The member stays
            // listed, so its entry drops the delivered callback (and with it the error).
            const callbacks = scene._beforeRender;
            const raise = (): void => {
                callbacks.splice(callbacks.indexOf(raise), 1);
                entry._raise = undefined;
                throw error;
            };
            callbacks.push((entry._raise = raise));
        }
    });
    // Resolving to `undefined` lets each settled link be collected instead of nesting every earlier result.
    return Promise.all([previous, attaching]).then(() => undefined);
}

/** Bind `renderable` once to every render task that now draws `scene`'s draw list, and retire the bindings. Throws
 *  what a failing bind throws. Covers the tasks the frame graph holds now, including those nested in composite tasks;
 *  a task added later binds the renderable when it records. */
function bindToRenderTasks(scene: SceneContext, renderable: Renderable): void {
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
