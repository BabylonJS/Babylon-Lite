import { describe, expect, it, vi } from "vitest";
import { createFrameGraph } from "../../../packages/babylon-lite/src/frame-graph/frame-graph";
import { installLinearRenderTaskExecution } from "../../../packages/babylon-lite/src/frame-graph/linear-render-task-execute";
import { didLinearOpaquePhaseRun, trackLinearOpaquePhase } from "../../../packages/babylon-lite/src/frame-graph/linear-scene-color";
import { splitLinearSceneTasks } from "../../../packages/babylon-lite/src/frame-graph/linear-scene-tasks";
import { createMsaaResolveTask, MSAA_RESOLVE_WGSL } from "../../../packages/babylon-lite/src/frame-graph/msaa-resolve-task";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { disposeGpuResourceRetirements } from "../../../packages/babylon-lite/src/engine/gpu-resource-retirement";
import type { RenderTarget } from "../../../packages/babylon-lite/src/engine/render-target";
import type { RenderTaskBase } from "../../../packages/babylon-lite/src/frame-graph/render-task-base";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import type { Task } from "../../../packages/babylon-lite/src/frame-graph/task";

interface FakeTexture {
    sampleCount: number;
    createView: () => { texture: FakeTexture };
    destroy: () => void;
}

function fakeTexture(sampleCount = 1): FakeTexture {
    const texture: FakeTexture = { sampleCount, createView: () => ({ texture }), destroy: vi.fn() };
    return texture;
}

function target(descriptor: RenderTarget["_descriptor"]): RenderTarget {
    const color = descriptor.format ? fakeTexture(descriptor.samples) : null;
    const depth = descriptor.dFormat ? fakeTexture(descriptor.samples) : null;
    return {
        _descriptor: descriptor,
        _colorTexture: color,
        _colorView: color?.createView() ?? null,
        _depthTexture: depth,
        _depthView: depth?.createView() ?? null,
        _width: 64,
        _height: 32,
    } as unknown as RenderTarget;
}

interface PassLog {
    descriptor: GPURenderPassDescriptor;
    loadOp?: GPULoadOp;
    depthLoadOp?: GPULoadOp;
    draws: number;
}

const binding = (draw = vi.fn(() => 1)) => ({ renderable: { mesh: null }, pipeline: {}, draw });

function fixture(samples = 4) {
    const passes: PassLog[] = [];
    const bindGroups: GPUBindGroupEntry[][] = [];
    const buffers: { destroy: ReturnType<typeof vi.fn> }[] = [];
    const bundle = { setBindGroup: () => undefined, setPipeline: () => undefined, finish: () => ({}) };
    const device = {
        createBindGroupLayout: () => ({}),
        createPipelineLayout: () => ({}),
        createShaderModule: () => ({}),
        createRenderPipeline: vi.fn(() => ({})),
        createRenderBundleEncoder: () => bundle,
        createBuffer: () => {
            const buffer = { destroy: vi.fn() };
            buffers.push(buffer);
            return buffer;
        },
        createBindGroup: vi.fn(({ entries }: { entries: GPUBindGroupEntry[] }) => (bindGroups.push(entries), {})),
        createTexture: (descriptor: { sampleCount?: number }) => fakeTexture(descriptor.sampleCount ?? 1),
        queue: { writeBuffer: () => undefined },
    };
    const encoder = {
        beginRenderPass: (descriptor: GPURenderPassDescriptor) => {
            const log: PassLog = {
                descriptor,
                loadOp: (descriptor.colorAttachments as GPURenderPassColorAttachment[])[0]?.loadOp,
                depthLoadOp: descriptor.depthStencilAttachment?.depthLoadOp,
                draws: 0,
            };
            passes.push(log);
            return {
                setPipeline: () => undefined,
                setBindGroup: () => undefined,
                setViewport: () => undefined,
                setScissorRect: () => undefined,
                executeBundles: () => undefined,
                draw: () => log.draws++,
                end: () => undefined,
            };
        },
    };
    const engine = { _device: device, _currentEncoder: encoder } as unknown as EngineContext;
    const size = { width: 64, height: 32 };
    const sceneTarget = target({ lbl: "scene-linear", format: "rgba16float", dFormat: "depth24plus-stencil8", samples, size });
    const present = { name: "volumetric-fog-image-processing", dispose: vi.fn() } as unknown as Task;
    const scRT = target({ lbl: "swapchain", format: "bgra8unorm", samples: 1, size });
    const phase = { enabled: vi.fn(() => true), validate: vi.fn(), execute: vi.fn(() => 1) };
    const colorAttachment = { view: sceneTarget._colorView, loadOp: "clear" as GPULoadOp, storeOp: "store" };
    const opaqueDraw = vi.fn(() => 1);
    const transparentDraw = vi.fn(() => 1);
    const renderTask = {
        name: "scene",
        engine,
        enabled: true as boolean | undefined,
        executionEnabled: true,
        _renderables: [],
        _linearSceneColor: undefined as true | undefined,
        _linearPresent: { _task: present, _source: sceneTarget, _target: scRT },
        _passes: [],
        _config: { rt: sceneTarget } as { rt: RenderTarget; rst?: RenderTarget },
        _targetSignature: { _sampleCount: samples },
        _colorAttachment: colorAttachment,
        _renderPassDescriptor: { colorAttachments: [colorAttachment], depthStencilAttachment: { view: {}, depthLoadOp: "clear", depthStoreOp: "store" } },
        _opaqueBindings: [binding(opaqueDraw)],
        _directBindings: [],
        _transparentBindings: [binding(transparentDraw)],
        _ob: [] as unknown[],
        _lastVis: -1,
        _sceneBG: {},
        _afterOpaque: phase as RenderTaskBase["_afterOpaque"],
        _assertLinearReady: vi.fn(),
        _executeWithTransmission: undefined as RenderTaskBase["_executeWithTransmission"],
        record(): void {},
        execute(): number {
            return this._executeWithTransmission!(samples);
        },
    };
    const graph = createFrameGraph(engine);
    graph._tasks.push({ name: "shadow", _passes: [], record(): void {} } as unknown as Task, renderTask as unknown as Task, present);
    const scene = {
        _built: false,
        camera: {},
        surface: { engine, scRT },
        _frameGraph: graph,
        clearColor: { r: 0, g: 0, b: 0, a: 1 },
        imageProcessing: { exposure: 1, contrast: 1, toneMappingEnabled: true },
    } as unknown as SceneContext;
    (renderTask as { scene?: SceneContext }).scene = scene;
    installLinearRenderTaskExecution(renderTask as unknown as RenderTaskBase);
    trackLinearOpaquePhase(renderTask as unknown as RenderTaskBase);
    const executeFrame = (): number => {
        engine._currentEncoder = { ...encoder } as unknown as GPUCommandEncoder;
        return graph.execute();
    };
    return {
        passes,
        bindGroups,
        buffers,
        device,
        engine,
        scene,
        renderTask,
        present,
        phase,
        opaqueDraw,
        transparentDraw,
        sceneTarget,
        graph,
        executeFrame,
        tasks: () => graph._tasks,
    };
}

describe("splitLinearSceneTasks", () => {
    it("inserts the after-opaque and transparent tasks after the scene task and replaces the image processing in place", () => {
        const { engine, scene, renderTask, present, sceneTarget, tasks } = fixture();
        const stages = splitLinearSceneTasks(scene, engine);
        expect(tasks().map((task) => task.name)).toEqual(["shadow", "scene", "scene-after-opaque", "scene-transparent", "volumetric-fog-image-processing"]);
        expect(stages.opaqueTask).toBe(renderTask);
        expect(stages.afterOpaqueTask).toBe(tasks()[2]);
        expect(stages.transparentTask).toBe(tasks()[3]);
        expect(stages.imageProcessingTask).toBe(tasks()[4]);
        expect(renderTask._linearPresent._task).toBe(stages.imageProcessingTask);
        expect((renderTask as unknown as RenderTaskBase)._afterOpaqueTask).toBe(stages.afterOpaqueTask);
        expect(present.dispose).toHaveBeenCalledTimes(1);
        expect(stages.sceneTexture).toBe(sceneTarget);
        expect(stages.source).toBe(sceneTarget);
        expect(() => splitLinearSceneTasks(scene, engine)).toThrow(/already split/);
    });

    it("rejects registered scenes, foreign engines, scenes without linear color and transmission-owned passes", () => {
        const registered = fixture();
        (registered.scene as { _built: boolean })._built = true;
        expect(() => splitLinearSceneTasks(registered.scene, registered.engine)).toThrow(/unregistered scene/);
        const foreign = fixture();
        expect(() => splitLinearSceneTasks(foreign.scene, fixture().engine)).toThrow(/unregistered scene/);
        const display = fixture();
        display.renderTask._linearSceneColor = undefined;
        expect(() => splitLinearSceneTasks(display.scene, display.engine)).toThrow(/enable volumetric fog first/);
        const transmission = fixture();
        transmission.renderTask._executeWithTransmission = () => 0;
        expect(() => splitLinearSceneTasks(transmission.scene, transmission.engine)).toThrow(/scene transmission/);
        expect(transmission.tasks()).toHaveLength(3);
    });

    it("draws only the opaque surfaces in the scene task, after validating the guard and the enabled phase", () => {
        const { passes, engine, scene, renderTask, phase, opaqueDraw, transparentDraw } = fixture();
        splitLinearSceneTasks(scene, engine);
        expect(renderTask.execute()).toBe(1);
        expect(renderTask._assertLinearReady).toHaveBeenCalledTimes(1);
        expect(phase.validate).toHaveBeenCalledTimes(1);
        expect(phase.execute).not.toHaveBeenCalled();
        expect(passes).toHaveLength(1);
        expect(passes[0]).toMatchObject({ loadOp: "clear", depthLoadOp: "clear" });
        expect(opaqueDraw).toHaveBeenCalled();
        expect(transparentDraw).not.toHaveBeenCalled();
    });

    it("skips dependent phases when the frame graph skips opaque, even if a later task re-enables it", () => {
        const { engine, scene, renderTask, phase, transparentDraw, passes, graph, executeFrame } = fixture();
        const stages = splitLinearSceneTasks(scene, engine);
        const prepared: boolean[] = [];
        graph._tasks.splice(2, 0, {
            name: "observe-opaque",
            engine,
            _passes: [],
            record(): void {},
            dispose(): void {},
            execute(): number {
                prepared.push(didLinearOpaquePhaseRun(renderTask as unknown as RenderTaskBase));
                renderTask.executionEnabled = true;
                return 0;
            },
        });
        graph.build();
        expect(executeFrame()).toBe(4);
        expect(phase.execute).toHaveBeenCalledWith(engine, 4);
        expect(passes).toHaveLength(3);
        renderTask.executionEnabled = false;
        expect(executeFrame()).toBe(0);
        expect(passes).toHaveLength(3);
        expect(transparentDraw).toHaveBeenCalledTimes(1);
        expect(phase.execute).toHaveBeenCalledTimes(1);

        phase.enabled.mockReturnValue(false);
        renderTask._opaqueBindings.length = 0;
        expect(executeFrame()).toBe(2); // A cleared opaque pass also counts, even with no draws.
        phase.enabled.mockReturnValue(true);
        renderTask.enabled = false;
        expect(executeFrame()).toBe(0);
        expect(phase.execute).toHaveBeenCalledTimes(1);
        expect(prepared).toEqual([true, false, true, false]);
        expect(graph._tasks).toContain(stages.imageProcessingTask);
    });

    it("resumes color and depth for the transparent surfaces, and skips the pass without any", () => {
        const { passes, engine, scene, renderTask, transparentDraw } = fixture();
        const stages = splitLinearSceneTasks(scene, engine);
        renderTask.execute();
        expect(stages.transparentTask.execute!()).toBe(1);
        expect(passes[1]).toMatchObject({ loadOp: "load", depthLoadOp: "load" });
        expect(transparentDraw).toHaveBeenCalledTimes(1);
        renderTask._transparentBindings.length = 0;
        expect(stages.transparentTask.execute!()).toBe(0);
        expect(passes).toHaveLength(2);
    });

    it("lets tasks run between the scene tasks but rejects a reordering at record time", () => {
        const { engine, scene, tasks } = fixture();
        const stages = splitLinearSceneTasks(scene, engine);
        tasks().splice(2, 0, { name: "effect" } as Task);
        expect(() => stages.afterOpaqueTask.record()).not.toThrow();
        expect(() => stages.transparentTask.record()).not.toThrow();
        const list = tasks();
        list.splice(list.indexOf(stages.afterOpaqueTask), 1);
        list.splice(1, 0, stages.afterOpaqueTask);
        expect(() => stages.afterOpaqueTask.record()).toThrow(/must run in this order/);
    });

    it("presents source and re-records the image processing only after registration, when source changes", () => {
        const { bindGroups, engine, scene } = fixture();
        const stages = splitLinearSceneTasks(scene, engine);
        const post = target({ lbl: "post", format: "rgba16float", samples: 1, size: { width: 64, height: 32 } });
        expect(() => (stages.source = target({ format: "rgba8unorm", samples: 1, size: { width: 64, height: 32 } }))).toThrow(TypeError);
        stages.source = post;
        expect(bindGroups).toHaveLength(0);
        stages.imageProcessingTask.record();
        const presented = (): unknown => (bindGroups.at(-1)?.[1]?.resource as unknown as { texture: unknown }).texture;
        expect(presented()).toBe(post._colorTexture);
        const count = bindGroups.length;
        stages.source = post;
        expect(bindGroups).toHaveLength(count);
        stages.source = stages.sceneTexture;
        expect(presented()).toBe(stages.sceneTexture._colorTexture);
    });

    it("keeps the previous source and live present state when a replacement cannot be recorded", () => {
        const { bindGroups, buffers, device, engine, scene, graph, executeFrame } = fixture();
        const stages = splitLinearSceneTasks(scene, engine);
        graph.build();
        const size = { width: 64, height: 32 };
        const unbuilt = target({ format: "rgba16float", samples: 1, size });
        unbuilt._colorTexture = null;
        expect(() => (stages.source = unbuilt)).toThrow(/must be built/);
        const wrongSize = target({ format: "rgba16float", samples: 1, size });
        wrongSize._width = 16;
        expect(() => (stages.source = wrongSize)).toThrow(/dimensions must match/);
        const replacement = target({ format: "rgba16float", samples: 1, size });
        device.createRenderPipeline.mockImplementationOnce(() => {
            throw new Error("recording failed");
        });
        expect(() => (stages.source = replacement)).toThrow(/recording failed/);
        expect(stages.source).toBe(stages.sceneTexture);
        expect(buffers).toHaveLength(1);
        expect(buffers[0]!.destroy).not.toHaveBeenCalled();
        expect(bindGroups).toHaveLength(1);
        expect(executeFrame()).toBe(4);

        stages.source = replacement;
        expect(stages.source).toBe(replacement);
        // The frame encoder may already hold a reference to the old group's buffer.
        expect(buffers[0]!.destroy).not.toHaveBeenCalled();
        disposeGpuResourceRetirements(engine);
        expect(buffers[0]!.destroy).toHaveBeenCalledOnce();
        expect(buffers[1]!.destroy).not.toHaveBeenCalled();
    });
});

describe("createMsaaResolveTask", () => {
    it("rejects single-sample sources and a missing depth attachment", () => {
        const { engine } = fixture();
        const single = target({ format: "rgba16float", samples: 1, size: { width: 64, height: 32 } });
        expect(() => createMsaaResolveTask({ sourceTexture: single }, engine)).toThrow(/multisampled color/);
        const colorOnly = target({ format: "rgba16float", samples: 4, size: { width: 64, height: 32 } });
        expect(() => createMsaaResolveTask({ sourceTexture: colorOnly, depth: true }, engine)).toThrow(/no depth attachment/);
    });

    it("resolves color, then depth when requested, into single-sample targets it owns", () => {
        const { passes, bindGroups, engine, scene, sceneTarget } = fixture();
        const resolve = createMsaaResolveTask({ name: "resolve", sourceTexture: sceneTarget, depth: true }, engine, scene);
        expect(resolve.outputTexture._descriptor).toMatchObject({ format: "rgba16float", samples: 1 });
        expect(resolve.depthTexture?._descriptor).toMatchObject({ dFormat: "depth32float", samples: 1 });
        resolve.record();
        expect(bindGroups.at(-1)?.[0]?.resource).toBe(sceneTarget._colorView);
        expect(resolve.execute!()).toBe(2);
        expect(passes[0]).toMatchObject({ loadOp: "clear" });
        expect((passes[0]!.descriptor.colorAttachments as GPURenderPassColorAttachment[])[0]!.view).toBe(resolve.outputTexture._colorView);
        expect(passes[1]!.descriptor.depthStencilAttachment?.view).toBe(resolve.depthTexture!._depthView);
        expect(createMsaaResolveTask({ sourceTexture: sceneTarget }, engine).depthTexture).toBeNull();
    });

    it("rebinds after the source is reallocated and disposes its targets", () => {
        const { bindGroups, engine, scene, sceneTarget } = fixture();
        const resolve = createMsaaResolveTask({ sourceTexture: sceneTarget }, engine, scene);
        resolve.record();
        const count = bindGroups.length;
        resolve.execute!();
        expect(bindGroups).toHaveLength(count);
        const replacement = fakeTexture(4);
        Object.assign(sceneTarget, { _colorTexture: replacement, _colorView: replacement.createView() });
        resolve.execute!();
        expect(bindGroups).toHaveLength(count + 1);
        const output = resolve.outputTexture._colorTexture as unknown as FakeTexture;
        resolve.dispose();
        expect(output.destroy).toHaveBeenCalled();
        expect(resolve.outputTexture._colorTexture).toBeNull();
    });

    it("averages the samples in a tone-mapped space", () => {
        expect(MSAA_RESOLVE_WGSL).toContain("c.rgb/(1.0+max(c.r,max(c.g,c.b)))");
        expect(MSAA_RESOLVE_WGSL).toContain("t.rgb/max(1.0-max(t.r,max(t.g,t.b)),1e-4)");
    });
});

describe("linear render task execution", () => {
    it("converts the effective clear color, including a task override, and restores both colors", () => {
        const seen: { task?: GPUColorDict; scene: GPUColorDict }[] = [];
        const scene = { clearColor: { r: 0.25, g: 0.25, b: 0.25, a: 1 }, imageProcessing: { exposure: 1, contrast: 1, toneMappingEnabled: false } };
        const taskColor = { r: 0.25, g: 0.5, b: 1, a: 0.5 };
        const task = {
            scene,
            _config: { clrColor: taskColor } as { clrColor?: GPUColorDict },
            execute(): number {
                const own = this._config.clrColor;
                seen.push({ task: own && { ...own }, scene: { ...scene.clearColor } });
                return 1;
            },
        };
        installLinearRenderTaskExecution(task as unknown as RenderTaskBase);

        expect(task.execute()).toBe(1);
        expect(seen[0]!.task!.r).toBeCloseTo(0.25 ** 2.2, 6);
        expect(seen[0]!.task!.g).toBeCloseTo(0.5 ** 2.2, 6);
        expect(seen[0]!.task!.b).toBeCloseTo(1, 6);
        expect(seen[0]!.task!.a).toBe(0.5);
        expect(seen[0]!.scene).toEqual({ r: 0.25, g: 0.25, b: 0.25, a: 1 });
        expect(task._config.clrColor).toBe(taskColor);

        task._config.clrColor = undefined;
        task.execute();
        expect(seen[1]!.task).toBeUndefined();
        expect(seen[1]!.scene.r).toBeCloseTo(0.25 ** 2.2, 6);
        expect(scene.clearColor).toEqual({ r: 0.25, g: 0.25, b: 0.25, a: 1 });
    });
});
