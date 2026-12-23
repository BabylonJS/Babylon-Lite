import { describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { createComputeBindingSet } from "../../../packages/babylon-lite/src/compute/compute-bindings";
import { createComputeDispatch } from "../../../packages/babylon-lite/src/compute/compute-dispatch";
import { addComputeDispatch, createComputeTask } from "../../../packages/babylon-lite/src/compute/compute-task";
import { submitComputeTasksWithMappedReadback, submitComputeTasksWithReadback } from "../../../packages/babylon-lite/src/compute/compute-task-readback";
import { createComputeShader } from "../../../packages/babylon-lite/src/compute/compute-shader";
import { computeStorageBufferBinding } from "../../../packages/babylon-lite/src/compute/compute-storage-buffer-binding";
import { createStorageBuffer, disposeStorageBuffer, readStorageBuffer } from "../../../packages/babylon-lite/src/resource/storage-buffer";
import { captureEngineGpuErrors } from "../../../packages/babylon-lite/src/engine/engine-gpu-events";

const gpuGlobals = globalThis as unknown as Omit<typeof globalThis, "GPUBufferUsage" | "GPUShaderStage" | "GPUMapMode"> & {
    GPUBufferUsage?: Record<string, number>;
    GPUShaderStage?: Record<string, number>;
    GPUMapMode?: Record<string, number>;
};
gpuGlobals.GPUBufferUsage ??= { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, INDIRECT: 0x100, UNIFORM: 0x40, STORAGE: 0x80 };
gpuGlobals.GPUShaderStage ??= { COMPUTE: 4 };
gpuGlobals.GPUMapMode ??= { READ: 1 };

type Command = ["pass", string] | ["dispatch", number] | ["copy", GPUBuffer, number, GPUBuffer, number, number];

function makeEngine() {
    const submits: Command[][] = [];
    const created: GPUBufferDescriptor[] = [];
    const device = {
        limits: { maxBufferSize: 1 << 20, minStorageBufferOffsetAlignment: 256, maxComputeWorkgroupsPerDimension: 65535 },
        createBuffer: vi.fn((descriptor: GPUBufferDescriptor) => {
            created.push(descriptor);
            const bytes = new Uint32Array(Number(descriptor.size) / 4).map((_, index) => index + 1);
            return {
                size: descriptor.size,
                label: descriptor.label,
                getMappedRange: vi.fn((offset = 0, size = bytes.byteLength) => bytes.buffer.slice(offset, offset + size)),
                mapAsync: vi.fn(() => Promise.resolve()),
                unmap: vi.fn(),
                destroy: vi.fn(),
            } as unknown as GPUBuffer;
        }),
        createBindGroupLayout: vi.fn((descriptor: GPUBindGroupLayoutDescriptor) => descriptor as unknown as GPUBindGroupLayout),
        createPipelineLayout: vi.fn((descriptor: GPUPipelineLayoutDescriptor) => descriptor as unknown as GPUPipelineLayout),
        createShaderModule: vi.fn((descriptor: GPUShaderModuleDescriptor) => descriptor as unknown as GPUShaderModule),
        createComputePipeline: vi.fn((descriptor: GPUComputePipelineDescriptor) => descriptor as unknown as GPUComputePipeline),
        createBindGroup: vi.fn((descriptor: GPUBindGroupDescriptor) => descriptor as unknown as GPUBindGroup),
        createCommandEncoder: vi.fn(() => {
            const commands: Command[] = [];
            return {
                beginComputePass: (descriptor: GPUComputePassDescriptor) => {
                    commands.push(["pass", String(descriptor.label)]);
                    return {
                        setPipeline: vi.fn(),
                        setBindGroup: vi.fn(),
                        dispatchWorkgroups: (x: number) => commands.push(["dispatch", x]),
                        end: vi.fn(),
                    } as unknown as GPUComputePassEncoder;
                },
                copyBufferToBuffer: (source: GPUBuffer, sourceOffset: number, destination: GPUBuffer, destinationOffset: number, size: number) =>
                    commands.push(["copy", source, sourceOffset, destination, destinationOffset, size]),
                finish: () => commands as unknown as GPUCommandBuffer,
            } as unknown as GPUCommandEncoder;
        }),
        queue: {
            submit: vi.fn((buffers: GPUCommandBuffer[]) => submits.push(...(buffers as unknown as Command[][]))),
            writeBuffer: vi.fn(),
        },
    } as unknown as GPUDevice;
    const engine = { _device: device } as unknown as EngineContext;
    return { engine, device, submits, created };
}

function makeTask(engine: EngineContext, output = createStorageBuffer(engine, 64, { writable: true, label: "output" })) {
    const shader = createComputeShader(engine, {
        name: "fill",
        computeSource: "@group(0) @binding(0) var<storage, read_write> output: array<u32>; @compute @workgroup_size(1) fn main() { output[0] = 1u; }",
        bindings: [computeStorageBufferBinding("output", { group: 0, binding: 0, access: "read-write" })],
    });
    const task = createComputeTask(engine, "fill-task");
    addComputeDispatch(task, createComputeDispatch(shader, createComputeBindingSet(shader, { output }), { size: { x: 3 } }));
    task.record();
    return { task, output };
}

describe("submitComputeTasksWithReadback", () => {
    it("records the tasks and the readback copy into one submission", async () => {
        const { engine, submits, created } = makeEngine();
        const { task, output } = makeTask(engine);

        const bytes = await submitComputeTasksWithReadback([task], output, 16, 8);

        expect(submits).toHaveLength(1);
        const staging = created.at(-1)!;
        expect(staging).toMatchObject({ label: "output-readback", size: 8 });
        expect(submits[0]!.map((command) => command[0])).toEqual(["pass", "dispatch", "copy"]);
        expect(submits[0]![2]!.slice(2)).toEqual([16, expect.objectContaining({ label: "output-readback" }), 0, 8]);
        expect([...new Uint32Array(bytes)]).toEqual([1, 2]);
        expect(output._readPending).toBeUndefined();
    });

    it("reuses the staging allocation shared with readStorageBuffer", async () => {
        const { engine, device } = makeEngine();
        const { task, output } = makeTask(engine);

        await readStorageBuffer(output, 0, 64);
        const allocations = vi.mocked(device.createBuffer).mock.calls.length;
        await submitComputeTasksWithReadback([task], output, 0, 32);
        await submitComputeTasksWithReadback([task], output);

        expect(vi.mocked(device.createBuffer).mock.calls.length).toBe(allocations);
    });

    it("copies the range even when every task is disabled", async () => {
        const { engine, submits } = makeEngine();
        const { task, output } = makeTask(engine);
        task.executionEnabled = false;

        await submitComputeTasksWithReadback([task], output, 0, 4);

        expect(submits).toHaveLength(1);
        expect(submits[0]!.map((command) => command[0])).toEqual(["copy"]);
    });

    it("rejects invalid requests before submitting anything", async () => {
        const { engine, submits } = makeEngine();
        const { task, output } = makeTask(engine);
        const readOnly = createStorageBuffer(engine, 16);

        await expect(submitComputeTasksWithReadback([task], readOnly)).rejects.toThrow(/writable StorageBuffer/);
        await expect(submitComputeTasksWithReadback([task], output, 2, 4)).rejects.toThrow(/multiples of 4/);
        await expect(submitComputeTasksWithReadback([task], output, 0, 128)).rejects.toThrow(/exceeds/);
        const pending = submitComputeTasksWithReadback([task], output, 0, 4);
        await expect(submitComputeTasksWithReadback([task], output, 0, 4)).rejects.toThrow(/still pending/);
        await pending;
        const other = makeEngine();
        await expect(submitComputeTasksWithReadback([makeTask(other.engine).task], output)).rejects.toThrow(/same engine/);

        expect(submits).toHaveLength(1);
    });

    it("submits the tasks without a copy for an empty range", async () => {
        const { engine, submits } = makeEngine();
        const { task, output } = makeTask(engine);

        expect((await submitComputeTasksWithReadback([task], output, 0, 0)).byteLength).toBe(0);
        expect(submits[0]!.map((command) => command[0])).toEqual(["pass", "dispatch"]);
    });
});

describe("submitComputeTasksWithMappedReadback", () => {
    it("resolves to the mapped range without a copy and unmaps on release", async () => {
        const { engine, submits, created } = makeEngine();
        const { task, output } = makeTask(engine);

        const mapped = await submitComputeTasksWithMappedReadback([task], output, 16, 8);

        expect(submits).toHaveLength(1);
        expect(submits[0]!.map((command) => command[0])).toEqual(["pass", "dispatch", "copy"]);
        expect(created.at(-1)).toMatchObject({ label: "output-readback", size: 8 });
        const staging = submits[0]![2]![3] as GPUBuffer;
        expect(vi.mocked(staging.getMappedRange)).toHaveBeenCalledWith(0, 8);
        expect([...new Uint32Array(mapped.data)]).toEqual([1, 2]);
        expect(vi.mocked(staging.unmap)).not.toHaveBeenCalled();
        expect(output._readPending).toBeDefined();

        mapped.release();
        mapped.release();

        expect(vi.mocked(staging.unmap)).toHaveBeenCalledTimes(1);
        expect(output._readPending).toBeUndefined();
    });

    it("holds the storage buffer until release", async () => {
        const { engine, submits } = makeEngine();
        const { task, output } = makeTask(engine);

        const mapped = await submitComputeTasksWithMappedReadback([task], output, 0, 8);
        await expect(submitComputeTasksWithMappedReadback([task], output, 0, 8)).rejects.toThrow(/still pending/);
        await expect(submitComputeTasksWithReadback([task], output, 0, 8)).rejects.toThrow(/still pending/);
        let read = false;
        const later = readStorageBuffer(output, 0, 8).then((bytes) => {
            read = true;
            return bytes;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(read).toBe(false);

        mapped.release();

        expect([...new Uint32Array(await later)]).toEqual([1, 2]);
        expect(submits).toHaveLength(2);
        await submitComputeTasksWithMappedReadback([task], output, 0, 8).then(({ release }) => release());
    });

    it("settles a waiting read when released after the storage buffer is disposed", async () => {
        const { engine } = makeEngine();
        const { task, output } = makeTask(engine);

        const mapped = await submitComputeTasksWithMappedReadback([task], output, 0, 8);
        const waiting = readStorageBuffer(output, 0, 8);
        disposeStorageBuffer(output);
        mapped.release();

        await expect(waiting).rejects.toThrow();
        expect(output._readPending).toBeUndefined();
    });

    it("releases the storage buffer when mapping fails", async () => {
        const { engine, device } = makeEngine();
        const { task, output } = makeTask(engine);
        vi.mocked(device.createBuffer).mockImplementationOnce(
            (descriptor) =>
                ({
                    size: descriptor.size,
                    mapAsync: vi.fn(() => Promise.reject(new Error("map failed"))),
                    getMappedRange: vi.fn(),
                    unmap: vi.fn(),
                    destroy: vi.fn(),
                }) as unknown as GPUBuffer
        );

        await expect(submitComputeTasksWithMappedReadback([task], output, 0, 8)).rejects.toThrow(/map failed/);

        expect(output._readPending).toBeUndefined();
    });

    it("rejects invalid requests and handles an empty range", async () => {
        const { engine, submits } = makeEngine();
        const { task, output } = makeTask(engine);

        await expect(submitComputeTasksWithMappedReadback([task], createStorageBuffer(engine, 16))).rejects.toThrow(/writable StorageBuffer/);
        await expect(submitComputeTasksWithMappedReadback([task], output, 0, 6)).rejects.toThrow(/multiples of 4/);
        const empty = await submitComputeTasksWithMappedReadback([task], output, 0, 0);
        empty.release();

        expect(empty.data.byteLength).toBe(0);
        expect(submits).toHaveLength(1);
        expect(submits[0]!.map((command) => command[0])).toEqual(["pass", "dispatch"]);
        expect(output._readPending).toBeUndefined();
    });
});

describe("failed staging allocations", () => {
    /** The first staging handle always fails to map, as an invalid out-of-memory allocation would. */
    function makeFailingEngine() {
        const env = makeEngine();
        const create = vi.mocked(env.device.createBuffer).getMockImplementation()!;
        let failing: GPUBuffer | undefined;
        vi.mocked(env.device.createBuffer).mockImplementation((descriptor) => {
            const buffer = create(descriptor);
            if (!failing && descriptor.label === "output-readback") {
                failing = buffer;
                vi.mocked(buffer.mapAsync).mockImplementation(() => Promise.reject(new Error("invalid staging")));
            }
            return buffer;
        });
        return { ...env, failing: () => failing! };
    }
    const paths = {
        copied: (tasks: ReturnType<typeof makeTask>["task"][], output: ReturnType<typeof makeTask>["output"]) =>
            submitComputeTasksWithReadback(tasks, output, 0, 8).then((data) => new Uint32Array(data)),
        mapped: (tasks: ReturnType<typeof makeTask>["task"][], output: ReturnType<typeof makeTask>["output"]) =>
            submitComputeTasksWithMappedReadback(tasks, output, 0, 8).then((mapped) => {
                const values = new Uint32Array(mapped.data.slice(0));
                mapped.release();
                return values;
            }),
    };

    for (const [name, read] of Object.entries(paths)) {
        it(`evicts and destroys a staging copy that failed to map, so a same-size retry allocates a fresh one (${name})`, async () => {
            const { engine, failing, submits } = makeFailingEngine();
            const { task, output } = makeTask(engine);

            await expect(read([task], output)).rejects.toThrow(/invalid staging/);

            expect(failing().destroy).toHaveBeenCalledTimes(1);
            expect(output._readback).toBeUndefined();
            expect(output._readPending).toBeUndefined();

            await expect(read([task], output)).resolves.toEqual(new Uint32Array([1, 2]));
            const retryCopy = submits[1]!.find((command) => command[0] === "copy")!;
            expect(retryCopy[3]).not.toBe(failing());
            expect(output._readback).toBe(retryCopy[3]);
        });

        it(`lets readStorageBuffer retry with a fresh staging copy after a failed mapping (${name})`, async () => {
            const { engine, failing } = makeFailingEngine();
            const { task, output } = makeTask(engine);

            await expect(read([task], output)).rejects.toThrow(/invalid staging/);

            await expect(readStorageBuffer(output, 0, 8)).resolves.toEqual(new Uint32Array([1, 2]).buffer);
            expect(output._readback).not.toBe(failing());
        });
    }
});

describe("readback inside captureEngineGpuErrors", () => {
    it("discards and releases a mapped result after a captured validation error, and the next read works", async () => {
        const { engine, device } = makeEngine();
        const { task, output } = makeTask(engine);
        const validation = { message: "invalid submission" } as GPUError;
        const errors: (GPUError | null)[] = [null, validation, null];
        Object.assign(device, {
            pushErrorScope: vi.fn(),
            popErrorScope: vi.fn(() => Promise.resolve(errors.shift() ?? null)),
        });
        const consumed: number[][] = [];

        // The documented pattern: start the read inside a synchronous callback, observe its outcome at once and
        // return a non-thenable; then check the scopes and release any successful mapping.
        const read = async () => {
            const capture = await captureEngineGpuErrors(engine, () => ({
                outcome: submitComputeTasksWithMappedReadback([task], output, 0, 8).then(
                    (mapped) => ({ mapped }),
                    (error: unknown) => ({ error })
                ),
            }));
            const outcome = await capture.value.outcome;
            try {
                if ("error" in outcome) {
                    throw outcome.error;
                }
                if (!capture.validationError && !capture.outOfMemoryError && !capture.internalError) {
                    consumed.push([...new Uint32Array(outcome.mapped.data)]);
                }
            } finally {
                if ("mapped" in outcome) {
                    outcome.mapped.release();
                }
            }
        };

        await read();
        expect(consumed).toEqual([]);
        expect(output._readPending).toBeUndefined();

        await read();
        expect(consumed).toEqual([[1, 2]]);
        await expect(readStorageBuffer(output, 0, 8)).resolves.toEqual(new Uint32Array([1, 2]).buffer);
    });
});
