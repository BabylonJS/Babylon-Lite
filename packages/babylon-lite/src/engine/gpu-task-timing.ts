import type { EngineContext } from "./engine.js";
import type { RenderTask } from "../frame-graph/render-task.js";
import type { OverdrawCostMeasure } from "../frame-graph/overdraw-probe-run.js";
import { makeTimingSnapshot } from "./gpu-task-timing-snapshot.js";

export type { OverdrawCostMeasure };

/** Availability / lifecycle state for per-frame-graph-task GPU timings. */
export type RenderTaskGpuTimingStatus = "unsupported" | "disabled" | "pending" | "available" | "error";

/** GPU time measured for one frame-graph task in one rendered frame. */
export interface RenderTaskGpuTiming {
    /** Execution-order index within `tasks` or `scopes`, counted separately. Useful when names repeat. */
    readonly index: number;
    /** The task's existing frame-graph label (`Task.name`, e.g. `"shadow"`, `"scene"`, `"post-process"`). */
    readonly name: string;
    /** GPU duration for this task in milliseconds. Task intervals can overlap and are not additive. */
    readonly durationMs: number;
}

/** Latest per-task GPU timing snapshot for an engine. */
export interface RenderTaskGpuTimings {
    /** `unsupported` when the WebGPU device lacks `timestamp-query`; `pending` until the first readback lands. */
    readonly status: RenderTaskGpuTimingStatus;
    /** Whether this engine's device exposes WebGPU timestamp queries. */
    readonly supported: boolean;
    /** Whether task timing is currently enabled and recording future frames. */
    readonly enabled: boolean;
    /** Monotonic profiler frame index for the snapshot. `0` means no measured frame has completed yet. */
    readonly frameIndex: number;
    /** Measured tasks in frame execution order. Empty until `status === "available"`.
     * Tasks that issue no render or compute pass are omitted because standard WebGPU timestamps attach to passes. */
    readonly tasks: readonly RenderTaskGpuTiming[];
    /** Nested GPU intervals, excluded from `tasks` to avoid double-counting. Absent when none were recorded. */
    readonly scopes?: readonly RenderTaskGpuTiming[];
    /** Elapsed GPU time from the earliest measured task begin to the latest measured task end.
     * Task intervals may overlap on the GPU, so summing `tasks[].durationMs` can overcount this total. */
    readonly totalDurationMs: number;
    /** Number of tasks skipped in that frame because the profiler's query-set capacity was exceeded. */
    readonly droppedTaskCount: number;
    /** Number of nested scopes skipped for query capacity, when nonzero. */
    readonly droppedScopeCount?: number;
    /** Readback failure message when `status === "error"`. */
    readonly error?: string;
}

/** Whether per-render-task GPU timing can run on this engine's WebGPU device. */
export function isRenderTaskGpuTimingSupported(engine: EngineContext): boolean {
    return engine._device.features.has("timestamp-query");
}

/** Return the latest task GPU timing snapshot without stalling the GPU or CPU. */
export function getRenderTaskGpuTimings(engine: EngineContext): RenderTaskGpuTimings {
    if (!isRenderTaskGpuTimingSupported(engine)) {
        return makeTimingSnapshot("unsupported", false, false, 0, [], 0, 0);
    }
    const snapshot = engine._gpuTaskTimingResult;
    if (snapshot) {
        return snapshot;
    }
    if (engine._gpuTaskTimerWanted) {
        return makeTimingSnapshot("pending", true, true, 0, [], 0, 0);
    }
    return makeTimingSnapshot("disabled", true, false, 0, [], 0, 0);
}

/** Enable or disable per-frame-graph-task GPU timing.
 *
 * The profiling implementation is loaded with a dynamic import on first enable. Engines that never call this
 * function do not fetch the profiler chunk or carry task-timing code in the always-fetched frame graph.
 * The returned snapshot is `unsupported` if the device lacks WebGPU `timestamp-query`, `pending` immediately
 * after enable, and `available` once a later frame's async timestamp readback completes.
 */
export async function setRenderTaskGpuTimingEnabled(engine: EngineContext, enabled: boolean): Promise<RenderTaskGpuTimings> {
    if (!enabled) {
        engine._gpuTaskTimerEpoch = (engine._gpuTaskTimerEpoch ?? 0) + 1;
        engine._gpuTaskTimerWanted = false;
        engine._gpuTaskTimerDisable?.();
        engine._gpuTaskTimerDisable = undefined;
        engine._gpuTaskTimer = undefined;
        const supported = isRenderTaskGpuTimingSupported(engine);
        engine._gpuTaskTimingResult = makeTimingSnapshot(supported ? "disabled" : "unsupported", supported, false, 0, [], 0, 0);
        return engine._gpuTaskTimingResult;
    }

    if (!isRenderTaskGpuTimingSupported(engine)) {
        engine._gpuTaskTimerWanted = false;
        engine._gpuTaskTimingResult = makeTimingSnapshot("unsupported", false, false, 0, [], 0, 0);
        return engine._gpuTaskTimingResult;
    }

    if (engine._gpuTaskTimerWanted) {
        return getRenderTaskGpuTimings(engine);
    }

    const epoch = (engine._gpuTaskTimerEpoch ?? 0) + 1;
    engine._gpuTaskTimerEpoch = epoch;
    engine._gpuTaskTimerWanted = true;
    engine._gpuTaskTimingResult = makeTimingSnapshot("pending", true, true, 0, [], 0, 0);
    const { createGpuTaskTimer, installGpuTaskTimer } = await import("./gpu-task-timer.js");
    if (!engine._gpuTaskTimerWanted || engine._gpuTaskTimerEpoch !== epoch) {
        return getRenderTaskGpuTimings(engine);
    }

    if (engine._gpuTaskTimer === undefined) {
        engine._gpuTaskTimer = createGpuTaskTimer(engine._device);
    }
    const timer = engine._gpuTaskTimer;
    if (!timer) {
        engine._gpuTaskTimerWanted = false;
        engine._gpuTaskTimingResult = makeTimingSnapshot("unsupported", false, false, 0, [], 0, 0);
        return engine._gpuTaskTimingResult;
    }

    engine._gpuTaskTimerDisable = installGpuTaskTimer(timer, engine, (snapshot) => {
        if (engine._gpuTaskTimerWanted && engine._gpuTaskTimerEpoch === epoch) {
            engine._gpuTaskTimingResult = snapshot;
        }
    });
    return getRenderTaskGpuTimings(engine);
}

/**
 * Measure the GPU cost of `task`'s overdraw. The task must have rendered at
 * least once (bindings and scene bind group built). `repeats` defaults to 9.
 *
 * The diagnostic implementation is loaded only when the probe is called, so
 * scenes that do not opt in retain no probe runtime code.
 */
export function measureRenderTaskOverdrawCost(task: RenderTask, options?: { repeats?: number }): Promise<OverdrawCostMeasure>;
/** @deprecated Use measureRenderTaskOverdrawCost(task, ...) instead. */
export function measureRenderTaskOverdrawCost(engine: EngineContext, task: RenderTask, options?: { repeats?: number }): Promise<OverdrawCostMeasure>;
export async function measureRenderTaskOverdrawCost(
    engineOrReceiver: EngineContext | RenderTask,
    second?: RenderTask | { repeats?: number },
    third?: { repeats?: number }
): Promise<OverdrawCostMeasure> {
    const legacy = "_device" in engineOrReceiver;
    const task = (legacy ? second : engineOrReceiver) as RenderTask;
    const engine = legacy ? engineOrReceiver : task.engine;
    const options = (legacy ? third : second) as { repeats?: number } | undefined;
    const { _measureRenderTaskOverdrawCost } = await import("../frame-graph/overdraw-probe-run.js");
    return _measureRenderTaskOverdrawCost(engine, task, options);
}
