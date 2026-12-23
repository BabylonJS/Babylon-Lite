import { describe, expect, it, vi } from "vitest";

import { renderFrame, setGpuTimingEnabled } from "../../../packages/babylon-lite/src/engine/engine";
import type { EngineContext, RenderingContext } from "../../../packages/babylon-lite/src/engine/engine";
import { addFramePostSubmitHook } from "../../../packages/babylon-lite/src/engine/frame-post-submit";
import { getRenderTaskGpuTimings, isRenderTaskGpuTimingSupported, setRenderTaskGpuTimingEnabled } from "../../../packages/babylon-lite/src/engine/gpu-task-timing";
import { installGpuTaskTimer, type GpuTaskTimer } from "../../../packages/babylon-lite/src/engine/gpu-task-timer";
import { createFrameGraph } from "../../../packages/babylon-lite/src/frame-graph/frame-graph";
import type { Pass } from "../../../packages/babylon-lite/src/frame-graph/pass";
import type { Task } from "../../../packages/babylon-lite/src/frame-graph/task";

function makeEngineWithFeatures(features: Iterable<GPUFeatureName>): EngineContext {
    return {
        _device: { features: new Set(features) },
    } as unknown as EngineContext;
}

function makeTimer(
    options: {
        device?: GPUDevice;
        querySet?: GPUQuerySet;
        resolveBuffer?: GPUBuffer;
        readbackPool?: GPUBuffer[];
        pendingReadbacks?: Set<GPUBuffer>;
        taskCapacity?: number;
        inFlight?: number;
    } = {}
): GpuTaskTimer {
    return {
        device: options.device ?? ({} as GPUDevice),
        querySet: options.querySet ?? ({ destroy: () => undefined } as unknown as GPUQuerySet),
        resolveBuffer: options.resolveBuffer ?? ({ destroy: () => undefined } as unknown as GPUBuffer),
        readbackPool: options.readbackPool ?? [],
        pendingReadbacks: options.pendingReadbacks ?? new Set(),
        records: [],
        wrappedGraphs: [],
        patchedContextLists: [],
        patchedSurfaceLists: [],
        taskCapacity: options.taskCapacity ?? 64,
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
        inFlight: options.inFlight ?? 0,
        skipFrame: false,
        disposed: false,
    };
}

function makePass(engine: EngineContext, name: string, drawCalls: number, log: string[], kind: "render" | "compute" | "none" = "render"): Pass {
    return {
        name,
        _parentTask: undefined!,
        _dependencies: new Set(),
        _executeFunc: null,
        _beforeExecute: null,
        _initialize(): void {
            return;
        },
        _execute(): number {
            log.push(`pass:${name}`);
            if (kind === "render") {
                engine._currentEncoder.beginRenderPass({ colorAttachments: [] }).end();
            } else if (kind === "compute") {
                engine._currentEncoder.beginComputePass().end();
            }
            return drawCalls;
        },
        _dispose(): void {
            return;
        },
    };
}

function makeTask(
    engine: EngineContext,
    name: string,
    drawCalls: number,
    log: string[],
    useTaskExecute: boolean,
    kinds: readonly ("render" | "compute" | "none")[] = ["render"]
): Task {
    const task: Task = {
        name,
        engine,
        _passes: [],
        record(): void {
            return;
        },
        dispose(): void {
            return;
        },
    };
    if (useTaskExecute) {
        task.execute = () => {
            log.push(`task:${name}`);
            for (const kind of kinds) {
                if (kind === "render") {
                    engine._currentEncoder.beginRenderPass({ colorAttachments: [] }).end();
                } else if (kind === "compute") {
                    engine._currentEncoder.beginComputePass().end();
                }
            }
            return drawCalls;
        };
    } else {
        for (const [index, kind] of kinds.entries()) {
            const pass = makePass(engine, kinds.length === 1 ? name : `${name}-${index}`, index === 0 ? drawCalls : 0, log, kind);
            pass._parentTask = task;
            task._passes.push(pass);
        }
    }
    return task;
}

describe("render-task GPU timing public state", () => {
    it("reports unsupported devices without installing profiler hooks", async () => {
        const engine = makeEngineWithFeatures([]);

        expect(isRenderTaskGpuTimingSupported(engine)).toBe(false);
        expect(getRenderTaskGpuTimings(engine)).toMatchObject({ status: "unsupported", supported: false, enabled: false, tasks: [], totalDurationMs: 0 });

        const enabled = await setRenderTaskGpuTimingEnabled(engine, true);

        expect(enabled).toMatchObject({ status: "unsupported", supported: false, enabled: false, tasks: [], totalDurationMs: 0 });
        expect(engine._gpuTaskTimerDisable).toBeUndefined();
    });

    it("treats repeated enable calls as idempotent while profiling is already requested", async () => {
        const engine = makeEngineWithFeatures(["timestamp-query"]);
        engine._gpuTaskTimerWanted = true;
        engine._gpuTaskTimerEpoch = 7;

        const snapshot = await setRenderTaskGpuTimingEnabled(engine, true);

        expect(snapshot).toMatchObject({ status: "pending", supported: true, enabled: true, tasks: [], totalDurationMs: 0 });
        expect(engine._gpuTaskTimerEpoch).toBe(7);
    });

    it("creates a fresh timer after profiling is disabled and re-enabled", async () => {
        const querySetDestroyers: ReturnType<typeof vi.fn>[] = [];
        const bufferDestroyers: ReturnType<typeof vi.fn>[] = [];
        const device = {
            features: new Set<GPUFeatureName>(["timestamp-query"]),
            createQuerySet: () => {
                const destroy = vi.fn();
                querySetDestroyers.push(destroy);
                return { destroy } as unknown as GPUQuerySet;
            },
            createBuffer: () => {
                const destroy = vi.fn();
                bufferDestroyers.push(destroy);
                return { destroy } as unknown as GPUBuffer;
            },
        } as unknown as GPUDevice;
        const engine = {
            _device: device,
            surfaces: [],
            _surfaces: [],
        } as unknown as EngineContext;

        await setRenderTaskGpuTimingEnabled(engine, true);
        const firstTimer = engine._gpuTaskTimer;

        expect(firstTimer).toBeDefined();
        expect(querySetDestroyers).toHaveLength(1);
        expect(bufferDestroyers).toHaveLength(1);

        await setRenderTaskGpuTimingEnabled(engine, false);

        expect(querySetDestroyers[0]).toHaveBeenCalledOnce();
        expect(bufferDestroyers[0]).toHaveBeenCalledOnce();
        expect(engine._gpuTaskTimer).toBeUndefined();

        await setRenderTaskGpuTimingEnabled(engine, true);

        expect(engine._gpuTaskTimer).toBeDefined();
        expect(engine._gpuTaskTimer).not.toBe(firstTimer);
        expect(querySetDestroyers).toHaveLength(2);
        expect(bufferDestroyers).toHaveLength(2);

        await setRenderTaskGpuTimingEnabled(engine, false);
    });

    it("dispatches the shared GPU timing resolver exactly once per rendered frame", () => {
        const frameResolve = vi.fn();
        const taskResolve = vi.fn();
        const resolveGpuTimers = vi.fn(() => {
            frameResolve();
            taskResolve();
        });
        const texture = {
            width: 1,
            height: 1,
            createView: () => ({}) as GPUTextureView,
        } as unknown as GPUTexture;
        const encoder = {
            finish: () => ({}) as GPUCommandBuffer,
        } as unknown as GPUCommandEncoder;
        const engine = {
            _device: {
                createCommandEncoder: () => encoder,
                queue: { submit: () => undefined },
            },
            _context: { getCurrentTexture: () => texture },
            scRT: {},
            format: "rgba8unorm",
            _renderingContexts: [
                {
                    _update: () => undefined,
                    _drawCallsPre: 0,
                    _record: () => 0,
                },
            ],
            _cbs: [{} as GPUCommandBuffer],
            drawCallCount: 0,
            _gpuTimerResolve: resolveGpuTimers,
            _gpuTaskTimerResolve: taskResolve,
        } as unknown as EngineContext;
        Object.assign(engine, { engine, surfaces: [engine], _surfaces: [engine] });

        renderFrame(engine, 16);

        expect(resolveGpuTimers).toHaveBeenCalledOnce();
        expect(frameResolve).toHaveBeenCalledOnce();
        expect(taskResolve).toHaveBeenCalledOnce();
    });

    it("keeps task timing on the shared resolver when frame timing is disabled", () => {
        const taskResolve = vi.fn();
        const engine = {
            gpuFrameTimeMs: 12,
            _gpuTimerBegin: vi.fn(),
            _gpuTimerEnd: vi.fn(),
            _gpuTimerResolve: vi.fn(),
            _gpuTaskTimerResolve: taskResolve,
        } as unknown as EngineContext;

        setGpuTimingEnabled(engine, false);

        expect(engine.gpuFrameTimeMs).toBe(0);
        expect(engine._gpuTimerBegin).toBeUndefined();
        expect(engine._gpuTimerEnd).toBeUndefined();
        expect(engine._gpuTimerResolve).toBe(taskResolve);
        expect(engine._gpuTaskTimerResolve).toBe(taskResolve);
    });
});

describe("GPU task timing installer", () => {
    it.each([false, true])("publishes an envelope for overlapping tasks and restores on disable (scopes: %s)", async (scopes) => {
        const log: string[] = [];
        const engine = makeEngineWithFeatures(["timestamp-query"]);
        const passDescriptors: Array<{ kind: "render" | "compute"; descriptor: GPURenderPassDescriptor | GPUComputePassDescriptor | undefined }> = [];
        const rawEncoder = {
            beginRenderPass: (descriptor: GPURenderPassDescriptor) => {
                passDescriptors.push({ kind: "render", descriptor });
                return { end: () => undefined } as unknown as GPURenderPassEncoder;
            },
            beginComputePass: (descriptor?: GPUComputePassDescriptor) => {
                passDescriptors.push({ kind: "compute", descriptor });
                return { end: () => undefined } as unknown as GPUComputePassEncoder;
            },
        } as unknown as GPUCommandEncoder;
        engine._currentEncoder = rawEncoder;

        const fg = createFrameGraph(engine);
        const originalExecute = fg.execute;
        const disabledTask = makeTask(engine, "disabled-pass", 7, log, false);
        disabledTask.executionEnabled = false;
        const primary = makeTask(engine, "task-execute", 2, log, true, ["compute"]);
        const last = makeTask(engine, "pass-execute", 3, log, false, ["render", "compute"]);
        if (scopes) {
            const executePrimary = primary.execute!;
            primary.execute = () => {
                engine._gpuTaskTimerScope?.("volumetric-fog-volume", true);
                const draws = executePrimary();
                engine._gpuTaskTimerScope?.("volumetric-fog-volume", false);
                return draws;
            };
            const lastPass = last._passes[1]!;
            const executeLast = lastPass._execute;
            lastPass._execute = () => {
                engine._gpuTaskTimerScope?.("volumetric-fog-composite", true);
                const draws = executeLast();
                engine._gpuTaskTimerScope?.("volumetric-fog-composite", false);
                return draws;
            };
        }
        fg._tasks.push(primary, disabledTask, last);
        const surface = { _renderingContexts: [{ frameGraph: fg }] };
        Object.assign(engine, { surfaces: [surface], _surfaces: [surface] });

        const start = 0x20_0000_ffff_ffffn;
        const timestamps = new BigUint64Array([0n, 4_000_000n, 2_000_000n, 3_000_000n, 4_500_001n, 0n, 4_000_000n].map((offset) => start + offset));
        let resolvedQueryCount = 0;
        const readback = {
            mapAsync: () => Promise.resolve(),
            getMappedRange: () => timestamps.buffer,
            unmap: () => undefined,
            destroy: () => undefined,
        } as unknown as GPUBuffer;
        const timer = makeTimer({
            device: {
                createCommandEncoder: () =>
                    ({
                        resolveQuerySet: (_querySet: GPUQuerySet, _firstQuery: number, queryCount: number) => {
                            resolvedQueryCount = queryCount;
                        },
                        copyBufferToBuffer: () => undefined,
                        finish: () => ({}) as GPUCommandBuffer,
                    }) as unknown as GPUCommandEncoder,
                queue: { submit: () => undefined },
            } as unknown as GPUDevice,
            readbackPool: [readback],
            taskCapacity: 3,
        });
        const snapshots: unknown[] = [];
        let previousResolveCalls = 0;
        const previousResolve = () => {
            previousResolveCalls++;
            engine._gpuTaskTimerResolve?.();
        };
        engine._gpuTimerResolve = previousResolve;
        const restore = installGpuTaskTimer(timer, engine, (snapshot) => snapshots.push(snapshot));

        expect(fg.execute()).toBe(5);
        const canvasEncoder = engine._currentEncoder;
        expect(canvasEncoder).toBe(rawEncoder);
        engine._gpuTaskTimerResolve?.({} as GPUCommandEncoder);
        await Promise.resolve();
        expect(snapshots).toEqual([]);

        engine._gpuTaskTimerResolve?.(canvasEncoder);
        engine._gpuTimerResolve?.();
        await Promise.resolve();
        await Promise.resolve();

        expect(fg.execute).not.toBe(originalExecute);
        expect(previousResolveCalls).toBe(1);
        expect(log).toEqual(["task:task-execute", "pass:pass-execute-0", "pass:pass-execute-1"]);
        expect(passDescriptors).toHaveLength(3);
        expect(passDescriptors.map(({ kind, descriptor }) => ({ kind, timestampWrites: descriptor?.timestampWrites }))).toEqual([
            { kind: "compute", timestampWrites: { querySet: timer.querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } },
            { kind: "render", timestampWrites: { querySet: timer.querySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 } },
            { kind: "compute", timestampWrites: { querySet: timer.querySet, endOfPassWriteIndex: 4, ...(scopes ? { beginningOfPassWriteIndex: 6 } : {}) } },
        ]);
        expect(resolvedQueryCount).toBe(scopes ? 7 : 5);
        expect(snapshots).toEqual([
            {
                status: "available",
                supported: true,
                enabled: true,
                frameIndex: 1,
                tasks: [
                    { index: 0, name: "task-execute", durationMs: 4 },
                    { index: 1, name: "pass-execute", durationMs: 2.500001 },
                ],
                ...(scopes
                    ? {
                          scopes: [
                              { index: 0, name: "volumetric-fog-volume", durationMs: 4 },
                              { index: 1, name: "volumetric-fog-composite", durationMs: 0.500001 },
                          ],
                      }
                    : {}),
                totalDurationMs: 4.500001,
                droppedTaskCount: 0,
                error: undefined,
            },
        ]);

        restore();
        expect(fg.execute).toBe(originalExecute);
        expect(engine._currentEncoder).toBe(rawEncoder);
        expect(engine._gpuTimerResolve).toBe(previousResolve);
        expect(engine._gpuTaskTimerResolve).toBeUndefined();
        expect(engine._gpuTaskTimerScope).toBeUndefined();
    });

    it("preserves frame-bound post-submit work registered before the first timed task", () => {
        const engine = makeEngineWithFeatures(["timestamp-query"]);
        const rawEncoder = {
            beginRenderPass: () => ({ end: () => undefined }) as unknown as GPURenderPassEncoder,
            beginComputePass: () => ({ end: () => undefined }) as unknown as GPUComputePassEncoder,
        } as unknown as GPUCommandEncoder;
        engine._currentEncoder = rawEncoder;

        const fg = createFrameGraph(engine);
        fg._tasks.push(makeTask(engine, "empty", 0, [], true, ["none"]));
        const surface = { _renderingContexts: [{ frameGraph: fg }] };
        Object.assign(engine, { surfaces: [surface], _surfaces: [surface] });

        const timer = makeTimer();
        const restore = installGpuTaskTimer(timer, engine, () => undefined);
        const submitted = vi.fn();
        const cancelled = vi.fn();
        addFramePostSubmitHook(engine, "frame", submitted, cancelled);

        fg.execute();
        expect(engine._currentEncoder).toBe(rawEncoder);
        engine._gpuTaskTimerResolve?.(rawEncoder);

        expect(submitted).toHaveBeenCalledOnce();
        expect(submitted).toHaveBeenCalledWith(rawEncoder);
        expect(cancelled).not.toHaveBeenCalled();
        restore();
    });

    it("omits tasks without GPU passes and preserves execution-order indices", async () => {
        const log: string[] = [];
        const engine = makeEngineWithFeatures(["timestamp-query"]);
        const descriptors: GPUComputePassDescriptor[] = [];
        engine._currentEncoder = {
            beginRenderPass: () => ({ end: () => undefined }) as unknown as GPURenderPassEncoder,
            beginComputePass: (descriptor?: GPUComputePassDescriptor) => {
                descriptors.push(descriptor!);
                return { end: () => undefined } as unknown as GPUComputePassEncoder;
            },
        } as unknown as GPUCommandEncoder;

        const fg = createFrameGraph(engine);
        fg._tasks.push(makeTask(engine, "empty", 0, log, true, ["none"]), makeTask(engine, "measured", 1, log, true, ["compute"]));
        const surface = { _renderingContexts: [{ frameGraph: fg }] };
        Object.assign(engine, { surfaces: [surface], _surfaces: [surface] });

        const timestamps = new BigUint64Array([1_000_000n, 3_000_000n]);
        const readback = {
            mapAsync: () => Promise.resolve(),
            getMappedRange: () => timestamps.buffer,
            unmap: () => undefined,
            destroy: () => undefined,
        } as unknown as GPUBuffer;
        const timer = makeTimer({
            device: {
                createCommandEncoder: () =>
                    ({
                        resolveQuerySet: () => undefined,
                        copyBufferToBuffer: () => undefined,
                        finish: () => ({}) as GPUCommandBuffer,
                    }) as unknown as GPUCommandEncoder,
                queue: { submit: () => undefined },
            } as unknown as GPUDevice,
            readbackPool: [readback],
        });
        const snapshots: unknown[] = [];
        installGpuTaskTimer(timer, engine, (snapshot) => snapshots.push(snapshot));

        expect(fg.execute()).toBe(1);
        engine._gpuTaskTimerResolve?.(engine._currentEncoder);
        await Promise.resolve();
        await Promise.resolve();

        expect(descriptors).toHaveLength(1);
        expect(snapshots).toEqual([
            {
                status: "available",
                supported: true,
                enabled: true,
                frameIndex: 1,
                tasks: [{ index: 1, name: "measured", durationMs: 2 }],
                totalDurationMs: 2,
                droppedTaskCount: 0,
                error: undefined,
            },
        ]);
    });

    it("executes over-capacity tasks without adding timestamp writes", () => {
        const log: string[] = [];
        const engine = makeEngineWithFeatures(["timestamp-query"]);
        const descriptors: Array<GPUComputePassDescriptor | undefined> = [];
        engine._currentEncoder = {
            beginRenderPass: () => ({ end: () => undefined }) as unknown as GPURenderPassEncoder,
            beginComputePass: (descriptor?: GPUComputePassDescriptor) => {
                descriptors.push(descriptor);
                return { end: () => undefined } as unknown as GPUComputePassEncoder;
            },
        } as unknown as GPUCommandEncoder;

        const fg = createFrameGraph(engine);
        fg._tasks.push(makeTask(engine, "measured", 1, log, true, ["compute"]), makeTask(engine, "dropped", 2, log, true, ["compute"]));
        const surface = { _renderingContexts: [{ frameGraph: fg }] };
        Object.assign(engine, { surfaces: [surface], _surfaces: [surface] });
        const timer = makeTimer({ taskCapacity: 1 });
        const restore = installGpuTaskTimer(timer, engine, () => undefined);

        expect(fg.execute()).toBe(3);

        expect(descriptors).toHaveLength(2);
        expect(descriptors[0]?.timestampWrites).toEqual({ querySet: timer.querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 });
        expect(descriptors[1]?.timestampWrites).toBeUndefined();
        expect(timer.records).toEqual([{ index: 0, name: "measured", beginQueryIndex: 0, endQueryIndex: 1 }]);
        expect(timer.droppedTaskCount).toBe(1);
        restore();
    });

    it("does not reuse slots consumed before a task timestamp conflict", () => {
        const engine = makeEngineWithFeatures(["timestamp-query"]);
        const descriptors: GPUComputePassDescriptor[] = [];
        const foreignQuerySet = {} as GPUQuerySet;
        engine._currentEncoder = {
            beginRenderPass: () => ({ end: () => undefined }) as unknown as GPURenderPassEncoder,
            beginComputePass: (descriptor?: GPUComputePassDescriptor) => {
                descriptors.push(descriptor!);
                return { end: () => undefined } as unknown as GPUComputePassEncoder;
            },
        } as unknown as GPUCommandEncoder;
        const conflicted = makeTask(engine, "conflicted", 1, [], true, ["none"]);
        conflicted.execute = () => {
            engine._currentEncoder.beginComputePass().end();
            engine._currentEncoder.beginComputePass({ timestampWrites: { querySet: foreignQuerySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } }).end();
            return 1;
        };
        const measured = makeTask(engine, "measured", 1, [], true, ["compute"]);
        const fg = createFrameGraph(engine);
        fg._tasks.push(conflicted, measured);
        const surface = { _renderingContexts: [{ frameGraph: fg }] };
        Object.assign(engine, { surfaces: [surface], _surfaces: [surface] });
        const timer = makeTimer();
        const restore = installGpuTaskTimer(timer, engine, () => undefined);

        expect(fg.execute()).toBe(2);

        expect(descriptors.map((descriptor) => descriptor.timestampWrites)).toEqual([
            { querySet: timer.querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
            { querySet: foreignQuerySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
            { querySet: timer.querySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
        ]);
        expect(timer.records).toEqual([{ index: 1, name: "measured", beginQueryIndex: 2, endQueryIndex: 3 }]);
        expect(timer.nextQueryIndex).toBe(4);
        restore();
    });

    it("publishes a dropped multi-pass task and omits its scopes when no unique end slot remains", async () => {
        const engine = makeEngineWithFeatures(["timestamp-query"]);
        const descriptors: GPUComputePassDescriptor[] = [];
        engine._currentEncoder = {
            beginRenderPass: () => ({ end: () => undefined }) as unknown as GPURenderPassEncoder,
            beginComputePass: (descriptor?: GPUComputePassDescriptor) => {
                descriptors.push(descriptor!);
                return { end: () => undefined } as unknown as GPUComputePassEncoder;
            },
        } as unknown as GPUCommandEncoder;
        const fg = createFrameGraph(engine);
        const task = makeTask(engine, "too-many-passes", 1, [], true, ["none"]);
        task.execute = () => {
            engine._gpuTaskTimerScope?.("first-pass", true);
            engine._currentEncoder.beginComputePass().end();
            engine._gpuTaskTimerScope?.("first-pass", false);
            engine._gpuTaskTimerScope?.("last-pass", true);
            engine._currentEncoder.beginComputePass().end();
            engine._gpuTaskTimerScope?.("last-pass", false);
            return 1;
        };
        fg._tasks.push(task);
        const surface = { _renderingContexts: [{ frameGraph: fg }] };
        Object.assign(engine, { surfaces: [surface], _surfaces: [surface] });
        const timer = makeTimer({ taskCapacity: 1 });
        const snapshots: unknown[] = [];
        const restore = installGpuTaskTimer(timer, engine, (snapshot) => snapshots.push(snapshot));

        expect(fg.execute()).toBe(1);

        expect(descriptors[0]?.timestampWrites).toEqual({ querySet: timer.querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 });
        expect(descriptors[1]?.timestampWrites).toBeUndefined();
        expect(timer.records).toEqual([]);
        expect(timer.nextQueryIndex).toBe(2);
        expect(timer.droppedTaskCount).toBe(1);
        engine._gpuTaskTimerResolve?.(engine._currentEncoder);
        await Promise.resolve();

        expect(snapshots).toEqual([
            {
                status: "available",
                supported: true,
                enabled: true,
                frameIndex: 1,
                tasks: [],
                scopes: [],
                totalDurationMs: 0,
                droppedTaskCount: 1,
                droppedScopeCount: 2,
                error: undefined,
            },
        ]);
        restore();
    });

    it("drops excess interior scopes without dropping their enclosing task", () => {
        const engine = makeEngineWithFeatures(["timestamp-query"]);
        engine._currentEncoder = {
            beginRenderPass: () => ({ end: () => undefined }) as unknown as GPURenderPassEncoder,
            beginComputePass: () => ({ end: () => undefined }) as unknown as GPUComputePassEncoder,
        } as unknown as GPUCommandEncoder;
        const fg = createFrameGraph(engine);
        const task = makeTask(engine, "five-passes", 1, [], true);
        task.execute = () => {
            engine._currentEncoder.beginComputePass().end();
            for (const name of ["first", "second", "third", "dropped"]) {
                engine._gpuTaskTimerScope?.(name, true);
                engine._currentEncoder.beginComputePass().end();
                engine._gpuTaskTimerScope?.(name, false);
            }
            return 1;
        };
        fg._tasks.push(task);
        const surface = { _renderingContexts: [{ frameGraph: fg }] };
        Object.assign(engine, { surfaces: [surface], _surfaces: [surface] });
        const timer = makeTimer({ taskCapacity: 3 });
        const restore = installGpuTaskTimer(timer, engine, () => undefined);

        expect(fg.execute()).toBe(1);
        expect(timer.records.map(({ name }) => name)).toEqual(["first", "second", "third", "five-passes"]);
        expect(timer.droppedScopeCount).toBe(1);
        expect(timer.droppedTaskCount).toBe(0);
        restore();
    });

    it("does not let an older readback overwrite a newer dropped-task snapshot", async () => {
        const engine = makeEngineWithFeatures(["timestamp-query"]);
        engine._currentEncoder = {
            beginRenderPass: () => ({ end: () => undefined }) as unknown as GPURenderPassEncoder,
            beginComputePass: () => ({ end: () => undefined }) as unknown as GPUComputePassEncoder,
        } as unknown as GPUCommandEncoder;
        const fg = createFrameGraph(engine);
        fg._tasks.push(makeTask(engine, "first-frame", 1, [], true, ["compute"]));
        const surface = { _renderingContexts: [{ frameGraph: fg }] };
        Object.assign(engine, { surfaces: [surface], _surfaces: [surface] });
        let finishMap!: () => void;
        const mapAsync = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    finishMap = resolve;
                })
        );
        const readback = {
            mapAsync,
            getMappedRange: () => new BigUint64Array([0n, 2_000_000n]).buffer,
            unmap: () => undefined,
            destroy: () => undefined,
        } as unknown as GPUBuffer;
        const timer = makeTimer({
            device: {
                createCommandEncoder: () =>
                    ({
                        resolveQuerySet: () => undefined,
                        copyBufferToBuffer: () => undefined,
                        finish: () => ({}) as GPUCommandBuffer,
                    }) as unknown as GPUCommandEncoder,
                queue: { submit: () => undefined },
            } as unknown as GPUDevice,
            readbackPool: [readback],
            taskCapacity: 1,
        });
        const snapshots: unknown[] = [];
        const restore = installGpuTaskTimer(timer, engine, (snapshot) => snapshots.push(snapshot));

        fg.execute();
        engine._gpuTaskTimerResolve?.(engine._currentEncoder);
        await Promise.resolve();
        expect(mapAsync).toHaveBeenCalledOnce();

        fg._tasks.length = 0;
        fg._tasks.push(makeTask(engine, "dropped-frame", 1, [], true, ["compute", "compute"]));
        engine._currentEncoder = {
            beginRenderPass: () => ({ end: () => undefined }) as unknown as GPURenderPassEncoder,
            beginComputePass: () => ({ end: () => undefined }) as unknown as GPUComputePassEncoder,
        } as unknown as GPUCommandEncoder;
        fg.execute();
        engine._gpuTaskTimerResolve?.(engine._currentEncoder);

        expect(snapshots).toEqual([
            {
                status: "available",
                supported: true,
                enabled: true,
                frameIndex: 2,
                tasks: [],
                totalDurationMs: 0,
                droppedTaskCount: 1,
                error: undefined,
            },
        ]);

        finishMap();
        await Promise.resolve();
        await Promise.resolve();

        expect(snapshots).toHaveLength(1);
        expect(timer.inFlight).toBe(0);
        expect(timer.pendingReadbacks).not.toContain(readback);
        expect(timer.readbackPool).toContain(readback);
        restore();
    });

    it("wraps frame graphs registered on surfaces added after install", () => {
        const engine = makeEngineWithFeatures(["timestamp-query"]);
        const primarySurface = { _renderingContexts: [] as RenderingContext[] };
        const surfaces = [primarySurface] as unknown as EngineContext["_surfaces"];
        Object.assign(engine, { surfaces, _surfaces: surfaces });
        const timer = makeTimer();
        const restore = installGpuTaskTimer(timer, engine, () => undefined);
        expect(engine._gpuTimerResolve).toBe(engine._gpuTaskTimerResolve);

        const laterFg = createFrameGraph(engine);
        const originalExecute = laterFg.execute;
        const laterSurface = { _renderingContexts: [] as RenderingContext[] };
        engine._surfaces.push(laterSurface as unknown as EngineContext["_surfaces"][number]);
        laterSurface._renderingContexts.push({ frameGraph: laterFg } as RenderingContext & { frameGraph: typeof laterFg });

        expect(laterFg.execute).not.toBe(originalExecute);
        restore();
        expect(laterFg.execute).toBe(originalExecute);
        expect(engine._gpuTimerResolve).toBeUndefined();
        expect(engine._gpuTaskTimerResolve).toBeUndefined();
    });

    it("destroys query, resolve, pooled, and pending readback resources on restore", () => {
        const engine = makeEngineWithFeatures(["timestamp-query"]);
        const surfaces = [] as unknown as EngineContext["_surfaces"];
        Object.assign(engine, { surfaces, _surfaces: surfaces });
        const querySetDestroy = vi.fn();
        const resolveBufferDestroy = vi.fn();
        const pooledReadbackDestroy = vi.fn();
        const pendingReadbackDestroy = vi.fn();
        const pendingReadback = { destroy: pendingReadbackDestroy } as unknown as GPUBuffer;
        const timer = makeTimer({
            querySet: { destroy: querySetDestroy } as unknown as GPUQuerySet,
            resolveBuffer: { destroy: resolveBufferDestroy } as unknown as GPUBuffer,
            readbackPool: [{ destroy: pooledReadbackDestroy } as unknown as GPUBuffer],
            pendingReadbacks: new Set([pendingReadback]),
            inFlight: 1,
        });
        const restore = installGpuTaskTimer(timer, engine, () => undefined);

        restore();
        restore();

        expect(querySetDestroy).toHaveBeenCalledOnce();
        expect(resolveBufferDestroy).toHaveBeenCalledOnce();
        expect(pooledReadbackDestroy).toHaveBeenCalledOnce();
        expect(pendingReadbackDestroy).toHaveBeenCalledOnce();
        expect(timer.readbackPool).toEqual([]);
        expect(timer.pendingReadbacks.size).toBe(0);
        expect(timer.inFlight).toBe(0);
        expect(timer.disposed).toBe(true);
    });

    it.each(["resolve", "reject"] as const)("does not publish a readback whose mapAsync %s after restore", async (outcome) => {
        const engine = makeEngineWithFeatures(["timestamp-query"]);
        engine._currentEncoder = {
            beginRenderPass: () => ({ end: () => undefined }) as unknown as GPURenderPassEncoder,
            beginComputePass: () => ({ end: () => undefined }) as unknown as GPUComputePassEncoder,
        } as unknown as GPUCommandEncoder;
        const fg = createFrameGraph(engine);
        fg._tasks.push(makeTask(engine, "late-task", 1, [], true));
        const surface = { _renderingContexts: [{ frameGraph: fg }] };
        Object.assign(engine, { surfaces: [surface], _surfaces: [surface] });

        let settleMap!: () => void;
        const mapAsync = vi.fn(
            () =>
                new Promise<void>((resolve, reject) => {
                    settleMap = outcome === "resolve" ? resolve : () => reject(new Error("buffer destroyed"));
                })
        );
        const readbackDestroy = vi.fn();
        const readbackUnmap = vi.fn();
        const readback = {
            mapAsync,
            getMappedRange: () => new BigUint64Array([0n, 1_000_000n]).buffer,
            unmap: readbackUnmap,
            destroy: readbackDestroy,
        } as unknown as GPUBuffer;
        const timer = makeTimer({
            device: {
                createCommandEncoder: () =>
                    ({
                        resolveQuerySet: () => undefined,
                        copyBufferToBuffer: () => undefined,
                        finish: () => ({}) as GPUCommandBuffer,
                    }) as unknown as GPUCommandEncoder,
                queue: { submit: () => undefined },
            } as unknown as GPUDevice,
            readbackPool: [readback],
        });
        const snapshots: unknown[] = [];
        const restore = installGpuTaskTimer(timer, engine, (snapshot) => snapshots.push(snapshot));

        fg.execute();
        engine._gpuTimerResolve?.();
        await Promise.resolve();

        expect(mapAsync).toHaveBeenCalledOnce();
        expect(timer.pendingReadbacks.has(readback)).toBe(true);

        restore();
        settleMap();
        await Promise.resolve();
        await Promise.resolve();

        expect(readbackDestroy).toHaveBeenCalledOnce();
        expect(readbackUnmap).not.toHaveBeenCalled();
        expect(snapshots).toEqual([]);
    });
});
