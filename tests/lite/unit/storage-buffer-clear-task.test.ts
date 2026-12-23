import { describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { createComputeOneShot } from "../../../packages/babylon-lite/src/compute/compute-one-shot";
import { createComputeBindingSet } from "../../../packages/babylon-lite/src/compute/compute-bindings";
import { createComputeDispatch } from "../../../packages/babylon-lite/src/compute/compute-dispatch";
import { addComputeDispatch, createComputeTask, submitComputeTasks } from "../../../packages/babylon-lite/src/compute/compute-task";
import { submitComputeTasksWithReadback } from "../../../packages/babylon-lite/src/compute/compute-task-readback";
import { createComputeShader } from "../../../packages/babylon-lite/src/compute/compute-shader";
import { computeStorageBufferBinding } from "../../../packages/babylon-lite/src/compute/compute-storage-buffer-binding";
import { createStorageBufferClearTask, setStorageBufferClearTaskRanges } from "../../../packages/babylon-lite/src/compute/storage-buffer-clear-task";
import { createStorageBuffer } from "../../../packages/babylon-lite/src/resource/storage-buffer";

const gpuGlobals = globalThis as unknown as Omit<typeof globalThis, "GPUBufferUsage" | "GPUShaderStage" | "GPUMapMode"> & {
    GPUBufferUsage?: Record<string, number>;
    GPUShaderStage?: Record<string, number>;
    GPUMapMode?: Record<string, number>;
};
gpuGlobals.GPUBufferUsage ??= { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, INDIRECT: 0x100, UNIFORM: 0x40, STORAGE: 0x80, QUERY_RESOLVE: 0x200 };
gpuGlobals.GPUShaderStage ??= { COMPUTE: 4 };
gpuGlobals.GPUMapMode ??= { READ: 1 };

type Command = ["pass", string] | ["dispatch", number] | ["clear", string, number, number] | ["copy", string];

function makeEncoder() {
    const commands: Command[] = [];
    return {
        commands,
        beginComputePass: (descriptor: GPUComputePassDescriptor) => {
            commands.push(["pass", String(descriptor.label)]);
            return {
                setPipeline: vi.fn(),
                setBindGroup: vi.fn(),
                dispatchWorkgroups: (x: number) => commands.push(["dispatch", x]),
                end: vi.fn(),
            } as unknown as GPUComputePassEncoder;
        },
        clearBuffer: (buffer: GPUBuffer, offset: number, size: number) => commands.push(["clear", String(buffer.label), offset, size]),
        copyBufferToBuffer: (source: GPUBuffer) => commands.push(["copy", String(source.label)]),
        finish: () => commands as unknown as GPUCommandBuffer,
    } as unknown as GPUCommandEncoder & { commands: Command[] };
}

function makeEngine() {
    const submits: Command[][] = [];
    const device = {
        limits: { maxBufferSize: 1 << 20, minStorageBufferOffsetAlignment: 256, maxComputeWorkgroupsPerDimension: 65535 },
        createBuffer: vi.fn(
            (descriptor: GPUBufferDescriptor) =>
                ({
                    size: descriptor.size,
                    label: descriptor.label,
                    getMappedRange: () => new ArrayBuffer(Number(descriptor.size)),
                    mapAsync: vi.fn(() => Promise.resolve()),
                    unmap: vi.fn(),
                    destroy: vi.fn(),
                }) as unknown as GPUBuffer
        ),
        createBindGroupLayout: vi.fn((descriptor: GPUBindGroupLayoutDescriptor) => descriptor as unknown as GPUBindGroupLayout),
        createPipelineLayout: vi.fn((descriptor: GPUPipelineLayoutDescriptor) => descriptor as unknown as GPUPipelineLayout),
        createShaderModule: vi.fn((descriptor: GPUShaderModuleDescriptor) => descriptor as unknown as GPUShaderModule),
        createComputePipeline: vi.fn((descriptor: GPUComputePipelineDescriptor) => descriptor as unknown as GPUComputePipeline),
        createBindGroup: vi.fn((descriptor: GPUBindGroupDescriptor) => descriptor as unknown as GPUBindGroup),
        createCommandEncoder: vi.fn(() => makeEncoder()),
        queue: {
            submit: vi.fn((buffers: GPUCommandBuffer[]) => submits.push(...(buffers as unknown as Command[][]))),
            writeBuffer: vi.fn(),
        },
    } as unknown as GPUDevice;
    const engine = { _device: device } as unknown as EngineContext;
    return { engine, submits };
}

function makeTask(engine: EngineContext, name: string) {
    const output = createStorageBuffer(engine, 64, { writable: true, label: "output" });
    const shader = createComputeShader(engine, {
        name,
        computeSource: "@group(0) @binding(0) var<storage, read_write> output: array<u32>; @compute @workgroup_size(1) fn main() { output[0] = 1u; }",
        bindings: [computeStorageBufferBinding("output", { group: 0, binding: 0, access: "read-write" })],
    });
    const task = createComputeTask(engine, name);
    addComputeDispatch(task, createComputeDispatch(shader, createComputeBindingSet(shader, { output }), { size: { x: 2 } }));
    task.record();
    return { task, output };
}

describe("storage-buffer clear task", () => {
    it("records its clears at its position in a direct submission, without a compute pass", async () => {
        const { engine, submits } = makeEngine();
        const bins = createStorageBuffer(engine, 32, { writable: true, label: "bins" });
        const first = makeTask(engine, "first");
        const second = makeTask(engine, "second");
        const clear = createStorageBufferClearTask(engine, [
            { buffer: bins, byteLength: 8 },
            { buffer: second.output, byteOffset: 16 },
        ]);
        clear.record();

        await submitComputeTasksWithReadback([first.task, clear, second.task], second.output, 0, 4);

        expect(submits).toEqual([
            [
                ["pass", "first"],
                ["dispatch", 2],
                ["clear", "bins", 0, 8],
                ["clear", "output", 16, 48],
                ["pass", "second"],
                ["dispatch", 2],
                ["copy", "output"],
            ],
        ]);
    });

    it("records into the current frame encoder, follows range updates and re-recording, and honors executionEnabled", () => {
        const { engine, submits } = makeEngine();
        const bins = createStorageBuffer(engine, 32, { writable: true, label: "bins" });
        const clear = createStorageBufferClearTask(engine, [{ buffer: bins }]);
        clear.record();
        const encoder = makeEncoder();
        engine._currentEncoder = encoder;
        clear._pass!._execute();
        engine._currentEncoder = undefined!;
        setStorageBufferClearTaskRanges(clear, [{ buffer: bins, byteOffset: 4, byteLength: 4 }]);
        clear.record();
        submitComputeTasks([clear]);
        setStorageBufferClearTaskRanges(clear, []);
        submitComputeTasks([clear]);
        clear.executionEnabled = false;
        setStorageBufferClearTaskRanges(clear, [{ buffer: bins }]);
        submitComputeTasks([clear]);

        expect(encoder.commands).toEqual([["clear", "bins", 0, 32]]);
        expect(submits).toEqual([[["clear", "bins", 4, 4]], []]);
    });

    it("completes one-shot scheduling once its clears are submitted, also with no ranges", async () => {
        const { engine, submits } = makeEngine();
        (engine._device.queue as { onSubmittedWorkDone?: () => Promise<undefined> }).onSubmittedWorkDone = vi.fn(async () => undefined);
        const bins = createStorageBuffer(engine, 32, { writable: true, label: "bins" });
        for (const clears of [[{ buffer: bins }], []]) {
            const clear = createStorageBufferClearTask(engine, clears);
            clear.record();
            const oneShot = createComputeOneShot(clear);
            submitComputeTasks([clear]);
            await oneShot.completion;
            expect(clear.executionEnabled).toBe(false);
            submitComputeTasks([clear]);
        }

        expect(submits).toEqual([[["clear", "bins", 0, 32]], []]);
    });

    it("rejects invalid ranges, read-only storage, foreign buffers, other tasks and disposed tasks", () => {
        const { engine } = makeEngine();
        const output = createStorageBuffer(engine, 64, { writable: true });
        const clear = createStorageBufferClearTask(engine);
        const other = makeEngine();

        expect(() => setStorageBufferClearTaskRanges(clear, [{ buffer: createStorageBuffer(engine, 16) }])).toThrow(/writable/);
        expect(() => setStorageBufferClearTaskRanges(clear, [{ buffer: output, byteOffset: 2 }])).toThrow(/multiples of 4/);
        expect(() => setStorageBufferClearTaskRanges(clear, [{ buffer: output, byteOffset: 8, byteLength: 64 }])).toThrow(/exceeds/);
        expect(() => setStorageBufferClearTaskRanges(clear, [{ buffer: createStorageBuffer(other.engine, 16, { writable: true }) }])).toThrow(/different engine/);
        expect(() => setStorageBufferClearTaskRanges(makeTask(engine, "compute").task, [])).toThrow(/not a storage-buffer clear task/);
        clear.dispose();
        expect(() => setStorageBufferClearTaskRanges(clear, [{ buffer: output }])).toThrow(/disposed/);
    });
});
