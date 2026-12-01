import { describe, expect, it, vi } from "vitest";
import { createVolumetricFogDustTask, volumetricFogDustCullWgsl, volumetricFogDustDrawWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-dust";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import type { Task } from "../../../packages/babylon-lite/src/frame-graph/task";
import type { VolumetricFog } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog";

interface PassLog {
    descriptor: GPURenderPassDescriptor;
    bindGroups: unknown[];
    indirect: [unknown, number][];
}

interface ComputeLog {
    pipelines: unknown[];
    dispatches: number[][];
}

function fixture(depthFormat: GPUTextureFormat = "depth24plus-stencil8") {
    const passes: PassLog[] = [];
    const computes: ComputeLog[] = [];
    const clears: [unknown, number, number][] = [];
    const bindGroups: { label?: string; entries: GPUBindGroupEntry[] }[] = [];
    const buffers: { label?: string; size: number; usage: number; destroy: ReturnType<typeof vi.fn> }[] = [];
    const writes: Uint32Array[] = [];
    const renderPipelines: GPURenderPipelineDescriptor[] = [];
    const computePipelines: GPUComputePipelineDescriptor[] = [];
    const device = {
        limits: { maxStorageBufferBindingSize: 128 << 20, maxBufferSize: 256 << 20 },
        createBindGroupLayout: () => ({}),
        createPipelineLayout: () => ({}),
        createShaderModule: () => ({}),
        createRenderPipeline: (descriptor: GPURenderPipelineDescriptor) => (renderPipelines.push(descriptor), { render: true }),
        createComputePipeline: (descriptor: GPUComputePipelineDescriptor) => (computePipelines.push(descriptor), { entry: descriptor.compute.entryPoint }),
        createBuffer: (descriptor: GPUBufferDescriptor) => {
            const buffer = {
                label: descriptor.label,
                size: descriptor.size,
                usage: descriptor.usage,
                destroy: vi.fn(),
                getMappedRange: () => new ArrayBuffer(descriptor.size),
                unmap: () => undefined,
            };
            buffers.push(buffer);
            return buffer;
        },
        createBindGroup: (descriptor: { label?: string; entries: GPUBindGroupEntry[] }) => (bindGroups.push(descriptor), { label: descriptor.label }),
        queue: { writeBuffer: (_buffer: unknown, _offset: number, data: Float32Array) => writes.push(new Uint32Array(data.buffer.slice(0))) },
    };
    const encoder = {
        clearBuffer: (buffer: unknown, offset: number, size: number) => clears.push([buffer, offset, size]),
        beginComputePass: () => {
            const log: ComputeLog = { pipelines: [], dispatches: [] };
            computes.push(log);
            return {
                setPipeline: (pipeline: unknown) => log.pipelines.push(pipeline),
                setBindGroup: () => undefined,
                dispatchWorkgroups: (...groups: number[]) => log.dispatches.push(groups),
                end: () => undefined,
            };
        },
        beginRenderPass: (descriptor: GPURenderPassDescriptor) => {
            const log: PassLog = { descriptor: { ...descriptor }, bindGroups: [], indirect: [] };
            log.descriptor.colorAttachments = [{ ...(descriptor.colorAttachments as GPURenderPassColorAttachment[])[0]! }];
            log.descriptor.depthStencilAttachment = { ...descriptor.depthStencilAttachment! };
            passes.push(log);
            return {
                setPipeline: () => undefined,
                setBindGroup: (index: number, group: unknown) => (log.bindGroups[index] = group),
                drawIndirect: (buffer: unknown, offset: number) => log.indirect.push([buffer, offset]),
                end: () => undefined,
            };
        },
    };
    const engine = { _device: device, _currentEncoder: encoder, _currentDelta: 16 } as unknown as EngineContext;
    const colorView = { color: true };
    const depthView = { depth: true };
    const sceneUbo = { scene: true };
    const rt = { _colorView: colorView, _depthView: depthView, _width: 200, _height: 100 };
    const renderTask = {
        name: "scene",
        engine,
        enabled: true as boolean | undefined,
        _config: { rt } as { rt: typeof rt; depth?: { _depthView: unknown } },
        _targetSignature: { _colorFormat: "rgba16float", _depthStencilFormat: depthFormat, _sampleCount: 4 },
        _sceneUBO: sceneUbo as unknown,
        _linearOpaqueEncoder: engine._currentEncoder,
    };
    const tasks: Task[] = [{ name: "shadow" } as Task, renderTask as unknown as Task];
    const scene = { _frameGraph: { _tasks: tasks } };
    (renderTask as { scene?: unknown }).scene = scene;
    const integrated = { view: { integrated: true }, sampler: { sampler: true } };
    const fog = {
        rayDistanceSampling: true,
        temporalReprojection: true,
        depthMapping: { kind: "power", exponent: 2 },
        _disposed: false,
        _task: renderTask,
        _gpu: { device, paramsBuffer: { params: true }, integrated, transferEncoder: encoder, localTransferEnabled: true } as unknown,
    } as unknown as VolumetricFog;
    const floats = (index: number) => new Float32Array(writes[index]!.buffer);
    return {
        passes,
        computes,
        clears,
        bindGroups,
        buffers,
        writes,
        floats,
        renderPipelines,
        computePipelines,
        engine,
        device,
        renderTask,
        tasks,
        fog,
        colorView,
        depthView,
        sceneUbo,
        integrated,
    };
}

function recorded(f: ReturnType<typeof fixture>, options?: Parameters<typeof createVolumetricFogDustTask>[1]) {
    const dust = createVolumetricFogDustTask(f.fog, options);
    f.tasks.push(dust);
    dust.record();
    return dust;
}

describe("createVolumetricFogDustTask", () => {
    it("exposes defaults and the fog's scene target, and rejects invalid options or disposed fog", () => {
        const { fog, renderTask } = fixture();
        const dust = createVolumetricFogDustTask(fog);
        expect(dust).toMatchObject({ name: "volumetric-fog-dust", count: 16384, radius: 8, size: 0.003, intensity: 8, turbulence: 0.05, twinkle: 0.6, timeScale: 1, time: 0 });
        expect(dust.drift).toEqual([0.008, 0.004, 0.004]);
        expect(dust.outputTexture).toBe(renderTask._config.rt);
        expect(() => createVolumetricFogDustTask(fog, { count: 1.5 })).toThrow(RangeError);
        expect(() => createVolumetricFogDustTask(fog, { count: 16777217 })).toThrow(RangeError);
        expect(() => createVolumetricFogDustTask(fog, { radius: 0 })).toThrow(RangeError);
        expect(() => createVolumetricFogDustTask(fog, { twinkle: 1.5 })).toThrow(RangeError);
        expect(() => createVolumetricFogDustTask(fog, { drift: [0, Number.NaN, 0] })).toThrow(RangeError);
        expect(() => createVolumetricFogDustTask({ ...fog, _disposed: true } as VolumetricFog)).toThrow(/live fog/);
    });

    it("must be recorded after the fog's actual producer, including in a split graph", () => {
        const { fog, tasks } = fixture();
        const dust = createVolumetricFogDustTask(fog);
        tasks.splice(1, 0, dust);
        expect(() => dust.record()).toThrow(/after the task that produces fog transfer/);
        tasks.splice(1, 1);
        tasks.push(dust);
        expect(() => dust.record()).not.toThrow();
        const producer = { name: "renamable-producer" } as Task;
        fog._task._afterOpaqueTask = producer;
        tasks.push(producer);
        expect(() => dust.record()).toThrow(/after the task that produces fog transfer/);
        tasks.splice(2, 1);
        tasks.push(dust);
        expect(() => dust.record()).not.toThrow();
        tasks.splice(2, 1);
        expect(() => dust.record()).toThrow(/after the task that produces fog transfer/);
    });

    it("culls and lights every mote in one compute dispatch, then draws the visible ones indirectly", () => {
        const f = fixture();
        const dust = recorded(f, { count: 100000 });
        expect(dust.execute!()).toBe(1);
        const drawArgs = f.buffers.find((buffer) => buffer.label === "volumetric-fog-dust-draw")!;
        expect(drawArgs.usage & GPUBufferUsage.INDIRECT).toBeTruthy();
        // The instance count is reset before the cull pass appends to it.
        expect(f.clears).toEqual([[drawArgs, 4, 4]]);
        expect(f.computes).toHaveLength(1);
        // 1563 workgroups of 64 motes, in rows of 1024 workgroups (65,536 motes).
        expect(f.computes[0]!.dispatches).toEqual([[1024, 2]]);
        expect(f.passes).toHaveLength(1);
        const pass = f.passes[0]!;
        expect(pass.descriptor.colorAttachments).toEqual([{ view: f.colorView, loadOp: "load", storeOp: "store" }]);
        expect(pass.descriptor.depthStencilAttachment).toEqual({ view: f.depthView, depthReadOnly: true, stencilReadOnly: true });
        expect(pass.indirect).toEqual([[drawArgs, 0]]);
        const pipeline = f.renderPipelines[0]!;
        expect(pipeline.primitive?.topology).toBe("triangle-strip");
        expect(pipeline.depthStencil).toEqual({ format: "depth24plus-stencil8", depthWriteEnabled: false, depthCompare: "greater-equal" });
        expect(pipeline.multisample?.count).toBe(4);
        expect((pipeline.fragment!.targets as GPUColorTargetState[])[0]!.blend).toEqual({
            color: { srcFactor: "one", dstFactor: "one", operation: "add" },
            alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" },
        });
        expect(f.computePipelines.map((descriptor) => descriptor.compute.entryPoint)).toEqual(["cull", "clampCount"]);
        // The cull bindings read the scene task's own scene UBO and the fog's volume.
        const cull = f.bindGroups.find((group) => group.label === "volumetric-fog-dust-cull")!;
        expect(cull.entries.map((entry) => entry.resource)).toEqual([
            { buffer: f.sceneUbo },
            { buffer: expect.anything() },
            { buffer: { params: true } },
            f.integrated.view,
            f.integrated.sampler,
            { buffer: drawArgs },
            { buffer: expect.anything() },
        ]);
    });

    it("spans several dispatch rows for large counts", () => {
        const f = fixture();
        const dust = recorded(f, { count: 16777216 });
        dust.execute!();
        expect(f.computes[0]!.dispatches[0]).toEqual([1024, 256]);
    });

    it("sizes the visible list for every mote within the device limits, and clamps the instance count when smaller", () => {
        const f = fixture();
        const dust = recorded(f, { count: 70000 });
        dust.execute!();
        const visible = () => f.buffers.filter((buffer) => buffer.label === "volumetric-fog-dust-visible");
        expect(visible().map((buffer) => buffer.size)).toEqual([131072 * 16]);
        expect(f.computes[0]!.pipelines).toEqual([{ entry: "cull" }]);
        dust.count = 1000;
        dust.execute!();
        expect(visible().map((buffer) => buffer.size)).toEqual([131072 * 16, 65536 * 16]);
        expect(visible()[0]!.destroy).toHaveBeenCalled();
        f.device.limits.maxStorageBufferBindingSize = 32768 * 16;
        dust.count = 100000;
        dust.execute!();
        expect(visible().at(-1)!.size).toBe(32768 * 16);
        expect(f.computes.at(-1)!.pipelines).toEqual([{ entry: "cull" }, { entry: "clampCount" }]);
        expect(f.computes.at(-1)!.dispatches.at(-1)).toEqual([1]);
    });

    it("uses a separate depth target and leaves stencil writable for a depth-only format", () => {
        const f = fixture("depth32float");
        const separate = { _depthView: { separate: true } };
        f.renderTask._config.depth = separate;
        const dust = recorded(f);
        dust.execute!();
        expect(f.passes[0]!.descriptor.depthStencilAttachment).toEqual({ view: separate._depthView, depthReadOnly: true, stencilReadOnly: false });
    });

    it("requires opaque depth and local transfer published by the current frame's producer", () => {
        const f = fixture();
        const producer = { name: "after-opaque", executionEnabled: true } as Task;
        f.fog._task._afterOpaqueTask = producer;
        f.tasks.push(producer);
        const dust = recorded(f);
        const state = f.fog._gpu!;
        state.transferEncoder = undefined;
        expect(dust.execute!()).toBe(0);
        producer.executionEnabled = false;
        state.transferEncoder = {} as GPUCommandEncoder;
        expect(dust.execute!()).toBe(0);
        producer.executionEnabled = true;
        state.transferEncoder = f.engine._currentEncoder;
        f.fog._task._linearOpaqueEncoder = undefined;
        expect(dust.execute!()).toBe(0);
        f.fog._task._linearOpaqueEncoder = f.engine._currentEncoder;
        state.localTransferEnabled = false;
        expect(dust.execute!()).toBe(0);
        expect(f.computes).toHaveLength(0);
        state.localTransferEnabled = true;
        expect(dust.execute!()).toBe(1);
        expect(f.computes).toHaveLength(1);
    });

    it("skips missing fog state, zero count or zero intensity without stopping animation", () => {
        const f = fixture();
        const dust = recorded(f);
        const state = f.fog._gpu;
        f.fog._gpu = null;
        expect(dust.execute!()).toBe(0);
        f.fog._gpu = state;
        dust.count = 0;
        expect(dust.execute!()).toBe(0);
        dust.count = 10;
        dust.intensity = 0;
        expect(dust.execute!()).toBe(0);
        expect(f.passes).toHaveLength(0);
        expect(f.computes).toHaveLength(0);
        expect(dust.time).toBeCloseTo(0.048);
    });

    it("uploads the wrapped drift, the clamped and scaled time, the mote fields, the count and the pixel size", () => {
        const f = fixture();
        const dust = recorded(f, { count: 1234, radius: 2, size: 0.004, intensity: 3, drift: [1, -1, 0.5], turbulence: 0.2, twinkle: 0.25, timeScale: 2 });
        (f.engine as { _currentDelta: number })._currentDelta = 1000;
        dust.execute!();
        expect(dust.time).toBeCloseTo(0.2);
        const data = f.floats(0);
        expect(Array.from(data.subarray(0, 9))).toEqual([
            expect.closeTo(0.2, 6),
            expect.closeTo(3.8, 6),
            expect.closeTo(0.1, 6),
            expect.closeTo(0.2, 6),
            2,
            expect.closeTo(0.004, 6),
            3,
            0.25,
            expect.closeTo(0.2, 6),
        ]);
        expect(f.writes[0]![12]).toBe(1234);
        expect(data[14]).toBeCloseTo(1 / 200);
        expect(data[15]).toBeCloseTo(1 / 100);
        for (let frame = 0; frame < 30; frame++) {
            dust.execute!();
        }
        const last = f.floats(f.writes.length - 1);
        for (let axis = 0; axis < 3; axis++) {
            expect(last[axis]).toBeGreaterThanOrEqual(0);
            expect(last[axis]).toBeLessThan(4);
        }
    });

    it("rebuilds its cull bindings only when the fog's GPU state or the scene UBO changes", () => {
        const f = fixture();
        const dust = recorded(f);
        dust.execute!();
        dust.execute!();
        const cullGroups = () => f.bindGroups.filter((group) => group.label === "volumetric-fog-dust-cull");
        expect(cullGroups()).toHaveLength(1);
        f.fog._gpu = { ...f.fog._gpu! };
        dust.execute!();
        expect(cullGroups()).toHaveLength(2);
        f.renderTask._sceneUBO = { replaced: true };
        dust.execute!();
        expect(cullGroups()).toHaveLength(3);
    });

    it("throws for invalid editable values at execution, and releases its buffers on disposal", () => {
        const f = fixture();
        const dust = recorded(f);
        dust.size = -1;
        expect(() => dust.execute!()).toThrow(RangeError);
        dust.size = 0.003;
        dust.time = Number.POSITIVE_INFINITY;
        expect(() => dust.execute!()).toThrow(RangeError);
        dust.time = 0;
        dust.execute!();
        dust.dispose();
        for (const buffer of f.buffers) {
            expect(buffer.destroy).toHaveBeenCalled();
        }
    });
});

describe("volumetric fog dust shaders", () => {
    it("light each mote once with the fog's radiance per unit extinction, for both sampling profiles", () => {
        const rayDistance = volumetricFogDustCullWgsl({ rayDistanceSampling: true, temporalReprojection: true, depthMapping: { kind: "power", exponent: 2 } });
        const viewDepth = volumetricFogDustCullWgsl({ rayDistanceSampling: false, temporalReprojection: false, depthMapping: { kind: "power", exponent: 2 } });
        for (const code of [rayDistance, viewDepth]) {
            expect(code).toContain("@compute @workgroup_size(64) fn cull(");
            expect(code).toContain("fn fogTransferAtDepth(");
            expect(code).toContain("let extinction=before.a-after.a;");
            expect(code).toContain("let scattered=max(after.rgb-before.rgb,vec3f(0.0))/extinction*mix(before.a,after.a,");
            expect(code).toContain("let index=atomicAdd(&drawArgs[1],1u);");
            expect(code).toContain("4.038");
        }
        expect(rayDistance).toContain("fogDecodeOpticalTransfer");
        expect(viewDepth).not.toContain("fogDecodeOpticalTransfer");
        const draw = volumetricFogDustDrawWgsl();
        expect(draw).toContain("var<storage,read> visible:array<vec4u>");
        expect(draw).toContain("exp(-4.0*dot(input.corner,input.corner))");
    });

    it("uses axial view Z rather than eye distance for off-axis perspective motes", () => {
        const code = volumetricFogDustCullWgsl({ rayDistanceSampling: false, temporalReprojection: false, depthMapping: { kind: "linear" } });
        expect(code).toContain("var moteDepth=clip.w;");
        expect(code).not.toContain("length(offset)");
        expect(code).toContain("let viewZs=vec2f(front,back);");
        expect(code).toContain("if(!ortho){deviceDepths*=vec2f(nearZ)/viewZs;}");
    });

    it("uses parallel view depth and samples the same column at both edges for off-center orthographic motes", () => {
        for (const rayDistanceSampling of [false, true]) {
            const code = volumetricFogDustCullWgsl({ rayDistanceSampling, temporalReprojection: false, depthMapping: { kind: "linear" } });
            expect(code).toContain("if(ortho){moteDepth=farZ-ndc.z*(farZ-nearZ);}");
            expect(code).toContain("var deviceDepths=(vec2f(farZ)-viewZs)/(farZ-nearZ);");
            expect(code).toContain("let before=fogTransferAtDepth(coord,deviceDepths.x);");
            expect(code).toContain("let after=fogTransferAtDepth(coord,deviceDepths.y);");
            expect(code).not.toContain("eye+direction*");
        }
    });
});
