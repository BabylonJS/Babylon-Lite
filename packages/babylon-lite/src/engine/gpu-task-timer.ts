import type { EngineContext, RenderingContext } from "./engine.js";
import type { FrameGraph } from "../frame-graph/frame-graph.js";
import type { Task } from "../frame-graph/task.js";
import type { SurfaceContext } from "./surface.js";
import { addFramePostSubmitHook } from "./frame-post-submit.js";
import type { RenderTaskGpuTiming, RenderTaskGpuTimings } from "./gpu-task-timing.js";
import { makeTimingSnapshot } from "./gpu-task-timing-snapshot.js";
import { gpuTimestampDelta } from "./gpu-timestamp-readback.js";

const INITIAL_TASK_CAPACITY = 64;
const MAX_IN_FLIGHT_READBACKS = 3;

interface TaskTimingRecord {
    readonly index: number;
    readonly name: string;
    readonly beginQueryIndex: number;
    readonly endQueryIndex: number;
    readonly scope?: true;
}

interface PendingTaskTimingReadback {
    readonly buffer: GPUBuffer;
    readonly byteLength: number;
    readonly frameIndex: number;
    readonly records: readonly TaskTimingRecord[];
    readonly droppedTaskCount: number;
    readonly droppedScopeCount: number;
    readonly publish: (snapshot: RenderTaskGpuTimings) => void;
}

interface WrappedFrameGraph {
    readonly graph: FrameGraph;
    readonly execute: () => number;
}

interface PatchedContextList {
    readonly list: RenderingContext[];
    readonly push: (...items: RenderingContext[]) => number;
}

interface PatchedSurfaceList {
    readonly list: SurfaceContext[];
    readonly push: (...items: SurfaceContext[]) => number;
}

interface ActiveTaskTiming {
    beginQueryIndex: number;
    endQueryIndex: number;
    passCount: number;
    conflicted: boolean;
    dropped: boolean;
}

interface ActiveScopeTiming {
    readonly name: string;
    readonly index: number;
    beginQueryIndex: number;
    endQueryIndex: number;
    dropped: boolean;
}

interface PatchedEncoderMethods {
    readonly encoder: GPUCommandEncoder;
    readonly beginRenderPass: PropertyDescriptor | undefined;
    readonly beginComputePass: PropertyDescriptor | undefined;
}

/** @internal GPU resources/state for opt-in per-frame-graph-task timestamp queries. */
export interface GpuTaskTimer {
    readonly device: GPUDevice;
    readonly querySet: GPUQuerySet;
    readonly resolveBuffer: GPUBuffer;
    readonly readbackPool: GPUBuffer[];
    readonly pendingReadbacks: Set<GPUBuffer>;
    readonly records: TaskTimingRecord[];
    readonly wrappedGraphs: WrappedFrameGraph[];
    readonly patchedContextLists: PatchedContextList[];
    readonly patchedSurfaceLists: PatchedSurfaceList[];
    readonly taskCapacity: number;
    currentEncoder: GPUCommandEncoder | null;
    patchedEncoderMethods: PatchedEncoderMethods | null;
    activeTaskTiming: ActiveTaskTiming | null;
    activeScopeTiming: ActiveScopeTiming | null;
    nextQueryIndex: number;
    nextTaskIndex: number;
    nextScopeIndex: number;
    scopeQueryCount: number;
    frameIndex: number;
    lastPublishedFrameIndex: number;
    droppedTaskCount: number;
    droppedScopeCount: number;
    inFlight: number;
    skipFrame: boolean;
    disposed: boolean;
}

/** Create the per-task GPU timer, or null when timestamp queries are unsupported. */
export function createGpuTaskTimer(device: GPUDevice): GpuTaskTimer | null {
    if (!device.features.has("timestamp-query")) {
        return null;
    }
    const queryCount = INITIAL_TASK_CAPACITY * 3;
    return {
        device,
        querySet: device.createQuerySet({ type: "timestamp", count: queryCount }),
        resolveBuffer: device.createBuffer({
            size: queryCount * 8,
            usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
        }),
        readbackPool: [],
        pendingReadbacks: new Set(),
        records: [],
        wrappedGraphs: [],
        patchedContextLists: [],
        patchedSurfaceLists: [],
        taskCapacity: INITIAL_TASK_CAPACITY,
        currentEncoder: null,
        patchedEncoderMethods: null,
        activeTaskTiming: null,
        activeScopeTiming: null,
        nextQueryIndex: 0,
        nextTaskIndex: 0,
        nextScopeIndex: 0,
        scopeQueryCount: 0,
        frameIndex: 0,
        lastPublishedFrameIndex: 0,
        droppedTaskCount: 0,
        droppedScopeCount: 0,
        inFlight: 0,
        skipFrame: false,
        disposed: false,
    };
}

/** Install timed frame-graph execute wrappers on all contexts currently registered with the engine. */
export function installGpuTaskTimer(timer: GpuTaskTimer, engine: EngineContext, publish: (snapshot: RenderTaskGpuTimings) => void): () => void {
    patchSurfaceList(timer, engine._surfaces);
    for (const surface of engine.surfaces) {
        patchSurface(timer, surface);
    }
    const resolveTaskTiming = (encoder: GPUCommandEncoder) => {
        if (timer.currentEncoder === encoder) {
            finishTaskTimingFrame(timer, publish);
        }
    };
    const removePostSubmit = addFramePostSubmitHook(engine, "persistent", resolveTaskTiming);
    const scopeTiming = (name: string, begin: boolean) => recordTaskScope(timer, name, begin);
    engine._gpuTaskTimerScope = scopeTiming;
    return () => {
        if (engine._gpuTaskTimerScope === scopeTiming) {
            engine._gpuTaskTimerScope = undefined;
        }
        restoreWrappedFrameGraphs(timer, removePostSubmit);
        disposeGpuTaskTimer(timer);
    };
}

function patchSurfaceList(timer: GpuTaskTimer, list: SurfaceContext[]): void {
    for (const patched of timer.patchedSurfaceLists) {
        if (patched.list === list) {
            return;
        }
    }
    const push = list.push;
    list.push = (...items: SurfaceContext[]) => {
        const length = push.apply(list, items);
        for (const surface of items) {
            patchSurface(timer, surface);
        }
        return length;
    };
    timer.patchedSurfaceLists.push({ list, push });
}

function patchSurface(timer: GpuTaskTimer, surface: SurfaceContext): void {
    const contexts = surface._renderingContexts;
    patchContextList(timer, contexts);
    for (const context of contexts) {
        const graph = getFrameGraphFromContext(context);
        if (graph) {
            wrapFrameGraph(timer, graph);
        }
    }
}

function patchContextList(timer: GpuTaskTimer, list: RenderingContext[]): void {
    for (const patched of timer.patchedContextLists) {
        if (patched.list === list) {
            return;
        }
    }
    const push = list.push;
    list.push = (...items: RenderingContext[]) => {
        const length = push.apply(list, items);
        for (const context of items) {
            const graph = getFrameGraphFromContext(context);
            if (graph) {
                wrapFrameGraph(timer, graph);
            }
        }
        return length;
    };
    timer.patchedContextLists.push({ list, push });
}

function wrapFrameGraph(timer: GpuTaskTimer, graph: FrameGraph): void {
    for (const wrapped of timer.wrappedGraphs) {
        if (wrapped.graph === graph) {
            return;
        }
    }
    const original = graph.execute;
    const timed = () => executeTimedFrameGraph(timer, graph);
    graph.execute = timed;
    timer.wrappedGraphs.push({ graph, execute: original });
}

function restoreWrappedFrameGraphs(timer: GpuTaskTimer, removePostSubmit: () => void): void {
    for (const patched of timer.patchedSurfaceLists) {
        patched.list.push = patched.push;
    }
    timer.patchedSurfaceLists.length = 0;
    for (const patched of timer.patchedContextLists) {
        patched.list.push = patched.push;
    }
    timer.patchedContextLists.length = 0;
    for (const wrapped of timer.wrappedGraphs) {
        wrapped.graph.execute = wrapped.execute;
    }
    timer.wrappedGraphs.length = 0;
    restoreTimingEncoder(timer);
    removePostSubmit();
}

function getFrameGraphFromContext(context: RenderingContext): FrameGraph | null {
    const owner = context as RenderingContext & { _frameGraph?: unknown; frameGraph?: unknown };
    const graph = owner._frameGraph ?? owner.frameGraph;
    return isFrameGraph(graph) ? graph : null;
}

function isFrameGraph(value: unknown): value is FrameGraph {
    return typeof value === "object" && value !== null && "_tasks" in value && "execute" in value;
}

function executeTimedFrameGraph(timer: GpuTaskTimer, graph: FrameGraph): number {
    let drawCalls = 0;
    for (const task of graph._tasks) {
        if (task.executionEnabled === false) {
            continue;
        }
        drawCalls += gpuTaskTimerExecute(timer, task);
    }
    return drawCalls;
}

/** Execute one frame-graph task with timestamps attached to its real GPU passes. */
function gpuTaskTimerExecute(timer: GpuTaskTimer, task: Task): number {
    const engine = task.engine;
    const encoder = engine._currentEncoder;
    if (timer.currentEncoder !== encoder) {
        beginTaskTimingFrame(timer, encoder);
    }
    const taskIndex = timer.nextTaskIndex++;
    if (timer.skipFrame) {
        return executeTask(task);
    }

    const timing: ActiveTaskTiming = { beginQueryIndex: -1, endQueryIndex: -1, passCount: 0, conflicted: false, dropped: false };
    const scopeRecordStart = timer.records.length;
    let measured = false;
    timer.activeTaskTiming = timing;
    try {
        const drawCalls = executeTask(task);
        if (timing.passCount > 0 && !timing.conflicted && !timing.dropped) {
            timer.records.push({ index: taskIndex, name: task.name, beginQueryIndex: timing.beginQueryIndex, endQueryIndex: timing.endQueryIndex });
            measured = true;
        }
        return drawCalls;
    } finally {
        if (!measured) {
            if (timing.dropped) {
                timer.droppedScopeCount += timer.records.length - scopeRecordStart;
            }
            timer.records.length = scopeRecordStart;
        }
        timer.activeScopeTiming = null;
        timer.activeTaskTiming = null;
    }
}

function recordTaskScope(timer: GpuTaskTimer, name: string, begin: boolean): void {
    if (!timer.activeTaskTiming) {
        return;
    }
    const scope = timer.activeScopeTiming;
    if (begin) {
        if (scope) {
            throw new Error("GPU timing scopes must not overlap.");
        }
        timer.activeScopeTiming = { index: timer.nextScopeIndex++, name, beginQueryIndex: -1, endQueryIndex: -1, dropped: false };
    } else if (scope) {
        if (scope.name !== name) {
            throw new Error("GPU timing scope end does not match its beginning.");
        }
        timer.activeScopeTiming = null;
        if (scope.dropped) {
            timer.droppedScopeCount++;
        } else if (scope.beginQueryIndex >= 0) {
            timer.records.push({ index: scope.index, name: scope.name, beginQueryIndex: scope.beginQueryIndex, endQueryIndex: scope.endQueryIndex, scope: true });
        }
    }
}

function executeTask(task: Task): number {
    if (task.execute) {
        return task.execute();
    }
    let drawCalls = 0;
    for (const pass of task._passes) {
        drawCalls += pass._execute();
    }
    return drawCalls;
}

function beginTaskTimingFrame(timer: GpuTaskTimer, encoder: GPUCommandEncoder): void {
    restoreTimingEncoder(timer);
    timer.currentEncoder = encoder;
    timer.patchedEncoderMethods = patchTimingEncoder(timer, encoder);
    timer.records.length = 0;
    timer.nextQueryIndex = 0;
    timer.nextTaskIndex = 0;
    timer.nextScopeIndex = 0;
    timer.scopeQueryCount = 0;
    timer.droppedTaskCount = 0;
    timer.droppedScopeCount = 0;
    timer.skipFrame = timer.inFlight > MAX_IN_FLIGHT_READBACKS;
}

function patchTimingEncoder(timer: GpuTaskTimer, encoder: GPUCommandEncoder): PatchedEncoderMethods {
    const beginRenderPass = encoder.beginRenderPass.bind(encoder);
    const beginComputePass = encoder.beginComputePass.bind(encoder);
    const renderDescriptor = Object.getOwnPropertyDescriptor(encoder, "beginRenderPass");
    const computeDescriptor = Object.getOwnPropertyDescriptor(encoder, "beginComputePass");
    if (!Reflect.set(encoder, "beginRenderPass", (descriptor: GPURenderPassDescriptor) => beginRenderPass(withTaskTimestamps(timer, descriptor)), encoder)) {
        throw new Error("GPU task timing could not instrument render passes on this command encoder.");
    }
    if (!Reflect.set(encoder, "beginComputePass", (descriptor?: GPUComputePassDescriptor) => beginComputePass(withTaskTimestamps(timer, descriptor)), encoder)) {
        restoreEncoderMethod(encoder, "beginRenderPass", renderDescriptor);
        throw new Error("GPU task timing could not instrument compute passes on this command encoder.");
    }
    return { encoder, beginRenderPass: renderDescriptor, beginComputePass: computeDescriptor };
}

function withTaskTimestamps<T extends GPURenderPassDescriptor | GPUComputePassDescriptor | undefined>(timer: GpuTaskTimer, descriptor: T): T {
    const timing = timer.activeTaskTiming;
    if (!timing || timing.conflicted) {
        return descriptor;
    }
    const scope = timer.activeScopeTiming;
    if (timing.dropped) {
        if (scope) {
            scope.dropped = true;
        }
        return descriptor;
    }
    if (descriptor?.timestampWrites !== undefined) {
        timing.conflicted = true;
        return descriptor;
    }
    const queryCapacity = timer.taskCapacity * 2;
    const firstPass = timing.passCount === 0;
    if (timer.nextQueryIndex + (firstPass ? 2 : 1) > queryCapacity) {
        timing.dropped = true;
        timer.droppedTaskCount++;
        if (scope) {
            scope.dropped = true;
        }
        return descriptor;
    }
    let beginQueryIndex = -1;
    if (firstPass) {
        beginQueryIndex = timing.beginQueryIndex = timer.nextQueryIndex++;
    }
    timing.endQueryIndex = timer.nextQueryIndex++;
    timing.passCount++;
    // Share task boundaries when possible; use a separate query budget for
    // interior scope starts so scopes cannot crowd out later tasks.
    if (scope && !scope.dropped) {
        if (scope.beginQueryIndex < 0) {
            if (firstPass) {
                scope.beginQueryIndex = beginQueryIndex;
            } else if (timer.scopeQueryCount < timer.taskCapacity) {
                scope.beginQueryIndex = beginQueryIndex = queryCapacity + timer.scopeQueryCount++;
            } else {
                scope.dropped = true;
            }
        }
        scope.endQueryIndex = timing.endQueryIndex;
    }
    const timestampWrites: NonNullable<GPUComputePassDescriptor["timestampWrites"]> = {
        querySet: timer.querySet,
        endOfPassWriteIndex: timing.endQueryIndex,
    };
    if (beginQueryIndex >= 0) {
        timestampWrites.beginningOfPassWriteIndex = beginQueryIndex;
    }
    return { ...descriptor, timestampWrites } as T;
}

function restoreTimingEncoder(timer: GpuTaskTimer): void {
    const patched = timer.patchedEncoderMethods;
    if (patched) {
        restoreEncoderMethod(patched.encoder, "beginRenderPass", patched.beginRenderPass);
        restoreEncoderMethod(patched.encoder, "beginComputePass", patched.beginComputePass);
    }
    timer.currentEncoder = null;
    timer.patchedEncoderMethods = null;
    timer.activeTaskTiming = null;
    timer.activeScopeTiming = null;
}

function restoreEncoderMethod(encoder: GPUCommandEncoder, property: "beginRenderPass" | "beginComputePass", descriptor: PropertyDescriptor | undefined): void {
    if (descriptor) {
        Object.defineProperty(encoder, property, descriptor);
    } else {
        Reflect.deleteProperty(encoder, property);
    }
}

/** Resolve this frame's task timestamps after renderFrame has submitted the command buffer. */
function finishTaskTimingFrame(timer: GpuTaskTimer, publish: (snapshot: RenderTaskGpuTimings) => void): void {
    if (timer.disposed) {
        return;
    }
    timer.frameIndex++;
    const records = timer.records.slice();
    // The scope-only range follows the task range. Gaps are safe to resolve:
    // only query indices referenced by completed records are read back.
    const queryCount = timer.scopeQueryCount > 0 ? timer.taskCapacity * 2 + timer.scopeQueryCount : timer.nextQueryIndex;
    const droppedTaskCount = timer.droppedTaskCount;
    const droppedScopeCount = timer.droppedScopeCount;
    timer.records.length = 0;
    timer.nextQueryIndex = timer.scopeQueryCount = 0;
    timer.droppedTaskCount = timer.droppedScopeCount = 0;
    restoreTimingEncoder(timer);
    if (timer.skipFrame || timer.inFlight > MAX_IN_FLIGHT_READBACKS) {
        return;
    }
    if (records.length === 0) {
        if (droppedTaskCount > 0 || droppedScopeCount > 0) {
            const snapshot = makeTimingSnapshot("available", true, true, timer.frameIndex, [], droppedTaskCount, 0);
            publishTaskTimingSnapshot(timer, publish, withScopes(snapshot, [], droppedScopeCount));
        }
        return;
    }

    const byteLength = queryCount * 8;
    const readback = timer.readbackPool.pop() ?? createReadbackBuffer(timer);
    const encoder = timer.device.createCommandEncoder({ label: "gpu-task-timing-resolve" });
    encoder.resolveQuerySet(timer.querySet, 0, queryCount, timer.resolveBuffer, 0);
    encoder.copyBufferToBuffer(timer.resolveBuffer, 0, readback, 0, byteLength);
    timer.device.queue.submit([encoder.finish()]);
    timer.inFlight++;
    timer.pendingReadbacks.add(readback);
    void finishTaskTimingReadback(timer, {
        buffer: readback,
        byteLength,
        frameIndex: timer.frameIndex,
        records,
        droppedTaskCount,
        droppedScopeCount,
        publish,
    });
}

function createReadbackBuffer(timer: GpuTaskTimer): GPUBuffer {
    return timer.device.createBuffer({
        size: timer.taskCapacity * 3 * 8,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
}

async function finishTaskTimingReadback(timer: GpuTaskTimer, pending: PendingTaskTimingReadback): Promise<void> {
    const buffer = pending.buffer;
    try {
        // Let the resolve/copy submit leave the JavaScript stack before mapping.
        await Promise.resolve();
        await buffer.mapAsync(GPUMapMode.READ, 0, pending.byteLength);
        if (timer.disposed) {
            return;
        }
        const raw = new DataView(buffer.getMappedRange(0, pending.byteLength));
        const tasks: RenderTaskGpuTiming[] = [];
        const scopes: RenderTaskGpuTiming[] = [];
        let earliestBegin: number | null = null;
        let latestEnd: number | null = null;
        for (const record of pending.records) {
            const begin = record.beginQueryIndex;
            const end = record.endQueryIndex;
            const duration = gpuTimestampDelta(raw, begin, end);
            if (duration < 0) {
                if (record.scope) {
                    throw new Error(`Invalid GPU timestamp interval for ${record.name}.`);
                }
                continue;
            }
            (record.scope ? scopes : tasks).push({ index: record.index, name: record.name, durationMs: duration / 1e6 });
            if (!record.scope) {
                earliestBegin = earliestBegin === null || gpuTimestampDelta(raw, earliestBegin, begin) < 0 ? begin : earliestBegin;
                latestEnd = latestEnd === null || gpuTimestampDelta(raw, latestEnd, end) > 0 ? end : latestEnd;
            }
        }
        const totalDurationMs = earliestBegin === null || latestEnd === null ? 0 : gpuTimestampDelta(raw, earliestBegin, latestEnd) / 1e6;
        buffer.unmap();
        timer.pendingReadbacks.delete(buffer);
        timer.readbackPool.push(buffer);
        timer.inFlight--;
        const snapshot = makeTimingSnapshot("available", true, true, pending.frameIndex, tasks, pending.droppedTaskCount, totalDurationMs);
        publishTaskTimingSnapshot(timer, pending.publish, withScopes(snapshot, scopes, pending.droppedScopeCount));
    } catch (error) {
        if (timer.disposed) {
            return;
        }
        timer.pendingReadbacks.delete(buffer);
        timer.inFlight--;
        buffer.destroy();
        publishTaskTimingSnapshot(
            timer,
            pending.publish,
            makeTimingSnapshot("error", true, true, pending.frameIndex, [], pending.droppedTaskCount, 0, readbackErrorMessage(error))
        );
    }
}

function withScopes(snapshot: RenderTaskGpuTimings, scopes: RenderTaskGpuTiming[], droppedScopeCount: number): RenderTaskGpuTimings {
    return droppedScopeCount ? { ...snapshot, scopes, droppedScopeCount } : scopes.length ? { ...snapshot, scopes } : snapshot;
}

function publishTaskTimingSnapshot(timer: GpuTaskTimer, publish: (snapshot: RenderTaskGpuTimings) => void, snapshot: RenderTaskGpuTimings): void {
    if (snapshot.frameIndex > timer.lastPublishedFrameIndex) {
        timer.lastPublishedFrameIndex = snapshot.frameIndex;
        publish(snapshot);
    }
}

function disposeGpuTaskTimer(timer: GpuTaskTimer): void {
    if (timer.disposed) {
        return;
    }
    timer.disposed = true;
    timer.querySet.destroy();
    timer.resolveBuffer.destroy();
    for (const buffer of timer.readbackPool) {
        buffer.destroy();
    }
    for (const buffer of timer.pendingReadbacks) {
        buffer.destroy();
    }
    timer.readbackPool.length = 0;
    timer.pendingReadbacks.clear();
    timer.inFlight = 0;
}

function readbackErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
