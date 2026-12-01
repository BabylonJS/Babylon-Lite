/** The phases of a linear HDR scene render task as frame-graph tasks. See docs/lite/architecture/59-linear-scene-tasks.md. */
import type { EngineContext } from "../engine/engine.js";
import type { RenderTarget } from "../engine/render-target.js";
import type { SceneContext } from "../scene/scene-core.js";
import { createLinearScenePresent, didLinearOpaquePhaseRun, isTransmissionInstalled } from "./linear-scene-color.js";
import { drawList, drawTaskOpaque, setTaskPassState, type RenderTaskBase } from "./render-task-base.js";
import { beginTaskPass } from "./render-task-phase-pass.js";
import type { Task } from "./task.js";

/** The phases of a linear HDR scene render task, exposed as frame-graph tasks. */
export interface LinearSceneTasks {
    /** Linear HDR target (`rgba16float`, at the surface's sample count) that the three scene tasks render into. */
    readonly sceneTexture: RenderTarget;
    /** The scene's default render task. It now draws opaque and direct renderables only. */
    readonly opaqueTask: Task;
    /** Runs the render task's after-opaque phase (volumetric fog: volume and composite) when installed and enabled. */
    readonly afterOpaqueTask: Task;
    /** Draws the scene's transparent renderables, back to front, over `sceneTexture`. */
    readonly transparentTask: Task;
    /** Final image processing of `source` into the scene's surface. */
    readonly imageProcessingTask: Task;
    /** Linear `rgba16float` colour to present at the surface's dimensions, single-sample or multisampled.
     *  Must be built when set after the first record. Defaults to `sceneTexture`. */
    source: RenderTarget;
}

let splitTasks: WeakSet<RenderTaskBase> | null = null;

/**
 * Split the linear HDR rendering of an unregistered scene into opaque, after-opaque and transparent frame-graph tasks,
 * so that other tasks can run between them. The scene's default render task must render linear scene colour with a
 * shared image-processing task (`enableVolumetricFog` installs both); enable fog and its options first.
 * @param scene - The unregistered scene.
 * @param engine - The scene's engine.
 * @returns The scene target, the three scene tasks, the image-processing task and its presented source.
 */
export function splitLinearSceneTasks(scene: SceneContext, engine: EngineContext): LinearSceneTasks {
    if (scene.surface.engine !== engine || scene._built) {
        throw new Error("Linear scene tasks require an unregistered scene on the supplied engine.");
    }
    const tasks = scene._frameGraph._tasks;
    const renderTask = tasks.find((entry): entry is RenderTaskBase => "_renderables" in entry && entry.name === "scene");
    const present = renderTask?._linearSceneColor ? renderTask._linearPresent : undefined;
    const presentPosition = present ? tasks.indexOf(present._task) : -1;
    if (!renderTask || !present || presentPosition < 0 || present._source !== renderTask._config.rt || present._target !== scene.surface.scRT) {
        throw new Error("Linear scene tasks require the scene's default render task to render linear scene color with a shared present; enable volumetric fog first.");
    }
    if (splitTasks?.has(renderTask) || isTransmissionInstalled(renderTask)) {
        throw new Error("Linear scene tasks: the scene is already split, or scene transmission owns its render pass.");
    }
    const sceneTexture = renderTask._config.rt;
    const samples = (): number => renderTask._targetSignature._sampleCount;
    const opaqueRan = (): boolean => didLinearOpaquePhaseRun(renderTask);

    const opaque: NonNullable<RenderTaskBase["_executeWithTransmission"]> = (sampleCount) => {
        renderTask._assertLinearReady?.();
        const phase = renderTask._afterOpaque;
        if (phase?.enabled()) {
            phase.validate?.();
        }
        const pass = beginTaskPass(renderTask, null, sampleCount, false);
        const draws = drawTaskOpaque(renderTask, pass);
        pass.end();
        return draws;
    };
    renderTask._executeWithTransmission = opaque;
    // The scene tasks share the render task's pass state: they must keep its executor and run in order after it.
    const assertSplit = (): void => {
        const scenePosition = tasks.indexOf(renderTask);
        const afterOpaquePosition = tasks.indexOf(afterOpaqueTask);
        if (renderTask._executeWithTransmission !== opaque || scenePosition < 0 || afterOpaquePosition <= scenePosition || tasks.indexOf(transparentTask) <= afterOpaquePosition) {
            throw new Error("Linear scene tasks: the scene, after-opaque and transparent tasks must run in this order, and scene transmission is not supported.");
        }
    };

    const afterOpaqueTask: Task = {
        name: "scene-after-opaque",
        engine,
        scene,
        _passes: [],
        record: assertSplit,
        execute(): number {
            const phase = renderTask._afterOpaque;
            return opaqueRan() && phase?.enabled() ? phase.execute(engine, samples()) : 0;
        },
        dispose(): void {},
    };
    const transparentTask: Task = {
        name: "scene-transparent",
        engine,
        scene,
        _passes: [],
        record: assertSplit,
        execute(): number {
            if (!opaqueRan()) {
                return 0;
            }
            const resolve = renderTask._config.rst?._colorView ?? null;
            if (renderTask._transparentBindings.length === 0 && !resolve) {
                return 0;
            }
            // Resume colour and depth; the last pass of the scene also performs the task's MSAA resolve, if any.
            const pass = beginTaskPass(renderTask, resolve, samples(), true);
            setTaskPassState(renderTask, pass);
            const draws = drawList(pass, renderTask._transparentBindings, engine);
            pass.end();
            return draws;
        },
        dispose(): void {},
    };
    renderTask._afterOpaqueTask = afterOpaqueTask;

    let source = sceneTexture;
    let recorded = false;
    const target = present._target;
    let recordingSource = sceneTexture;
    const imageProcessingTask = createLinearScenePresent(present._task.name, () => recordingSource, engine, scene);
    const record = imageProcessingTask.record;
    const recordSource = (candidate: RenderTarget): void => {
        if (!candidate._colorTexture) {
            throw new Error("Linear scene tasks: source color texture must be built before recording the present.");
        }
        if (candidate._width !== target._width || candidate._height !== target._height) {
            throw new RangeError("Linear scene tasks: source dimensions must match the destination surface.");
        }
        recordingSource = candidate;
        try {
            record();
        } finally {
            recordingSource = sceneTexture;
        }
    };
    imageProcessingTask.record = () => {
        recordSource(source);
        recorded = true;
    };
    const executePresent = imageProcessingTask.execute!;
    imageProcessingTask.execute = () => (opaqueRan() ? executePresent() : 0);
    tasks[presentPosition] = imageProcessingTask;
    tasks.splice(tasks.indexOf(renderTask) + 1, 0, afterOpaqueTask, transparentTask);
    present._task.dispose();
    present._task = imageProcessingTask;
    (splitTasks ??= new WeakSet()).add(renderTask);

    return {
        sceneTexture,
        opaqueTask: renderTask,
        afterOpaqueTask,
        transparentTask,
        imageProcessingTask,
        get source(): RenderTarget {
            return source;
        },
        set source(value: RenderTarget) {
            if (value._descriptor.format !== "rgba16float") {
                throw new TypeError("Linear scene tasks: source must be an rgba16float render target.");
            }
            if (value === source) {
                return;
            }
            if (recorded) {
                recordSource(value);
            }
            source = value;
        },
    };
}
