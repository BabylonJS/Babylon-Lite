import { afterEach, describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { createComputeBindingSet } from "../../../packages/babylon-lite/src/compute/compute-bindings";
import { createComputeDispatch } from "../../../packages/babylon-lite/src/compute/compute-dispatch";
import { addComputeDispatch, createComputeTask, submitComputeTasks } from "../../../packages/babylon-lite/src/compute/compute-task";
import { createComputeOneShot } from "../../../packages/babylon-lite/src/compute/compute-one-shot";
import { submitComputeTasksWithReadback } from "../../../packages/babylon-lite/src/compute/compute-task-readback";
import {
    createComputeTimestampQuery,
    createComputeTimestampTask,
    disposeComputeTimestampQuery,
    readComputeTimestamps,
} from "../../../packages/babylon-lite/src/compute/compute-timestamp-task";
import { createComputeShader } from "../../../packages/babylon-lite/src/compute/compute-shader";
import { computeStorageBufferBinding } from "../../../packages/babylon-lite/src/compute/compute-storage-buffer-binding";
import { createStorageBuffer } from "../../../packages/babylon-lite/src/resource/storage-buffer";

const gpuGlobals = globalThis as unknown as Omit<typeof globalThis, "GPUBufferUsage" | "GPUShaderStage" | "GPUMapMode"> & {
    GPUBufferUsage?: Record<string, number>;
    GPUShaderStage?: Record<string, number>;
    GPUMapMode?: Record<string, number>;
};
gpuGlobals.GPUBufferUsage ??= { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, INDIRECT: 0x100, UNIFORM: 0x40, STORAGE: 0x80, QUERY_RESOLVE: 0x200 };
gpuGlobals.GPUShaderStage ??= { COMPUTE: 4 };
gpuGlobals.GPUMapMode ??= { READ: 1 };

type Command = ["pass", string, number | undefined] | ["dispatch", number] | ["resolve", number, number] | ["copy", string, string, number];

/** Fake device; mapped timestamp copies return `ticks` (nanoseconds). */
function makeEngine(ticks: bigint[] = [], features: string[] = ["timestamp-query"]) {
    const mappedTimestamps = new BigUint64Array(ticks).buffer;
    const submits: Command[][] = [];
    const buffers: GPUBuffer[] = [];
    const device = {
        features: new Set(features),
        limits: { maxBufferSize: 1 << 20, minStorageBufferOffsetAlignment: 256, maxComputeWorkgroupsPerDimension: 65535 },
        createQuerySet: vi.fn((descriptor: GPUQuerySetDescriptor) => ({ ...descriptor, destroy: vi.fn() }) as unknown as GPUQuerySet),
        createBuffer: vi.fn((descriptor: GPUBufferDescriptor) => {
            const buffer = {
                size: descriptor.size,
                label: descriptor.label,
                getMappedRange: () => mappedTimestamps,
                mapAsync: vi.fn(() => Promise.resolve()),
                unmap: vi.fn(),
                destroy: vi.fn(),
            } as unknown as GPUBuffer;
            buffers.push(buffer);
            return buffer;
        }),
        createBindGroupLayout: vi.fn((descriptor: GPUBindGroupLayoutDescriptor) => descriptor as unknown as GPUBindGroupLayout),
        createPipelineLayout: vi.fn((descriptor: GPUPipelineLayoutDescriptor) => descriptor as unknown as GPUPipelineLayout),
        createShaderModule: vi.fn((descriptor: GPUShaderModuleDescriptor) => descriptor as unknown as GPUShaderModule),
        createComputePipeline: vi.fn((descriptor: GPUComputePipelineDescriptor) => descriptor as unknown as GPUComputePipeline),
        createBindGroup: vi.fn((descriptor: GPUBindGroupDescriptor) => descriptor as unknown as GPUBindGroup),
        createCommandEncoder: vi.fn(() => makeEncoder()),
        queue: {
            submit: vi.fn((list: GPUCommandBuffer[]) => submits.push(...(list as unknown as Command[][]))),
            writeBuffer: vi.fn(),
        },
    } as unknown as GPUDevice;
    const engine = { _device: device } as unknown as EngineContext;
    return { engine, submits, buffers };
}

function makeEncoder() {
    const commands: Command[] = [];
    return {
        commands,
        beginComputePass: (descriptor: GPUComputePassDescriptor) => {
            commands.push(["pass", String(descriptor.label), descriptor.timestampWrites?.beginningOfPassWriteIndex]);
            return {
                setPipeline: vi.fn(),
                setBindGroup: vi.fn(),
                dispatchWorkgroups: (x: number) => commands.push(["dispatch", x]),
                end: vi.fn(),
            } as unknown as GPUComputePassEncoder;
        },
        resolveQuerySet: (_set: GPUQuerySet, first: number, count: number) => commands.push(["resolve", first, count]),
        copyBufferToBuffer: (source: GPUBuffer, _offset: number, destination: GPUBuffer, _destinationOffset: number, size: number) =>
            commands.push(["copy", String(source.label), String(destination.label), size]),
        finish: () => commands as unknown as GPUCommandBuffer,
    } as unknown as GPUCommandEncoder & { commands: Command[] };
}

function makeTask(engine: EngineContext, name: string) {
    const output = createStorageBuffer(engine, 64, { writable: true, label: "output" });
    const shader = createComputeShader(engine, {
        name,
        computeSource: "@group(0) @binding(0) var<storage, read_write> output: array<u32>; @compute @workgroup_size(1) fn main() { output[0] = 1u; }",
        bindings: [computeStorageBufferBinding("output", { group: 0, binding: 0, access: "read-write" })],
    });
    const task = createComputeTask(engine, name);
    addComputeDispatch(task, createComputeDispatch(shader, createComputeBindingSet(shader, { output }), { size: { x: 1 } }));
    task.record();
    return { task, output };
}

function timestampTask(...args: Parameters<typeof createComputeTimestampTask>) {
    const task = createComputeTimestampTask(...args);
    task.record();
    return task;
}

describe("compute timestamp tasks", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("write timestamps as empty passes around tasks and resolve them into the same submission", async () => {
        const { engine, submits } = makeEngine([1000n, 3000n, 4500n]);
        const query = createComputeTimestampQuery(engine, 4)!;
        const work = makeTask(engine, "work");
        const more = makeTask(engine, "more");

        await submitComputeTasksWithReadback(
            [timestampTask(query, "begin"), work.task, timestampTask(query, "middle"), more.task, timestampTask(query, "end", true)],
            work.output,
            0,
            4
        );

        expect(submits).toEqual([
            [
                ["pass", "undefined", 0],
                ["pass", "work", undefined],
                ["dispatch", 1],
                ["pass", "undefined", 1],
                ["pass", "more", undefined],
                ["dispatch", 1],
                ["pass", "undefined", 2],
                ["resolve", 0, 3],
                ["copy", "compute-timestamps-resolve", "compute-timestamps-read", 24],
                ["copy", "output", "output-readback", 4],
            ],
        ]);
        expect(await readComputeTimestamps(query)).toEqual({
            marks: [
                { name: "begin", ms: 0 },
                { name: "middle", ms: 0.002 },
                { name: "end", ms: 0.0035 },
            ],
            dropped: 0,
            saturated: false,
        });
        expect(await readComputeTimestamps(query)).toBeNull();
    });

    it("preserves small offsets from large counter values without BigInt", async () => {
        const start = 0x20_0000_ffff_ffffn;
        const { engine } = makeEngine([start, start + 1n, start - 1n]);
        vi.stubGlobal("BigUint64Array", undefined);
        vi.stubGlobal("BigInt", undefined);
        const query = createComputeTimestampQuery(engine, 3)!;
        submitComputeTasks([timestampTask(query, "start"), timestampTask(query, "next"), timestampTask(query, "earlier", true)]);

        expect((await readComputeTimestamps(query))?.marks).toEqual([
            { name: "start", ms: 0 },
            { name: "next", ms: 0.000001 },
            { name: "earlier", ms: 0 },
        ]);
    });

    it("count timestamps beyond capacity, start a new set per encoder, and reuse the readback copy", async () => {
        const { engine, submits, buffers } = makeEngine([0n, 5000n]);
        const query = createComputeTimestampQuery(engine, 2)!;
        const begin = timestampTask(query, "begin");
        const end = timestampTask(query, "end", true);

        submitComputeTasks([begin, begin, begin, end]);
        const first = await readComputeTimestamps(query);
        const allocated = buffers.length;
        // An unresolved write in an abandoned encoder does not leak into the next set.
        engine._currentEncoder = makeEncoder();
        begin._pass!._execute();
        engine._currentEncoder = undefined!;
        submitComputeTasks([begin, end]);
        const second = await readComputeTimestamps(query);

        expect(submits[0]!.filter(([kind]) => kind === "pass").map((command) => command[2])).toEqual([0, 1]);
        expect(first).toEqual({
            marks: [
                { name: "begin", ms: 0 },
                { name: "begin", ms: 0.005 },
            ],
            dropped: 2,
            saturated: false,
        });
        expect(second?.marks.map((mark) => mark.name)).toEqual(["begin", "end"]);
        expect(buffers.length).toBe(allocated);
    });

    it("destroy a copy that failed to map instead of reusing it", async () => {
        const { engine, buffers } = makeEngine([0n, 1000n]);
        const query = createComputeTimestampQuery(engine)!;
        const begin = timestampTask(query, "begin");
        const end = timestampTask(query, "end", true);

        const createBuffer = vi.mocked(engine._device.createBuffer);
        const create = createBuffer.getMockImplementation()!;
        createBuffer.mockImplementationOnce((descriptor) => {
            const buffer = create(descriptor);
            vi.mocked(buffer.mapAsync).mockRejectedValueOnce(new Error("mapping failed"));
            return buffer;
        });

        submitComputeTasks([begin, end]);
        const failed = buffers.at(-1)!;
        await expect(readComputeTimestamps(query)).rejects.toThrow("mapping failed");
        submitComputeTasks([begin, end]);
        const next = await readComputeTimestamps(query);

        expect(failed.destroy).toHaveBeenCalledOnce();
        expect(buffers.at(-1)).not.toBe(failed);
        expect(next?.marks).toEqual([
            { name: "begin", ms: 0 },
            { name: "end", ms: 0.001 },
        ]);
    });

    it("bound the copies being mapped in a burst, report saturation, skip superseded sets, and recover", async () => {
        const { engine, buffers } = makeEngine([0n, 2000n]);
        const query = createComputeTimestampQuery(engine, 4096)!;
        const begin = timestampTask(query, "begin");
        const end = timestampTask(query, "end", true);
        const createBuffer = vi.mocked(engine._device.createBuffer);
        const create = createBuffer.getMockImplementation()!;
        const settle: (() => void)[] = [];
        const ranges = vi.fn();
        createBuffer.mockImplementation((descriptor) => {
            const buffer = create(descriptor);
            if (descriptor.label === "compute-timestamps-read") {
                vi.mocked(buffer.mapAsync).mockImplementation(() => new Promise<undefined>((resolve) => settle.push(() => resolve(undefined))));
                const read = buffer.getMappedRange.bind(buffer);
                (buffer as { getMappedRange: GPUBuffer["getMappedRange"] }).getMappedRange = (...args) => {
                    ranges();
                    return read(...args);
                };
            }
            return buffer;
        });
        const copies = () => buffers.filter((buffer) => buffer.label === "compute-timestamps-read");

        for (let i = 0; i < 1000; i++) {
            submitComputeTasks([begin, end]);
        }

        expect(copies()).toHaveLength(3);
        expect(settle).toHaveLength(3);
        await expect(readComputeTimestamps(query)).resolves.toEqual({ marks: [], dropped: 0, saturated: true });
        for (const resolve of settle.splice(0)) {
            resolve();
        }
        await Promise.resolve();
        await Promise.resolve();
        // The three mapped sets were superseded before being read: none was decoded.
        expect(ranges).not.toHaveBeenCalled();

        submitComputeTasks([begin, end]);
        settle.splice(0).forEach((resolve) => resolve());
        await expect(readComputeTimestamps(query)).resolves.toEqual({
            marks: [
                { name: "begin", ms: 0 },
                { name: "end", ms: 0.002 },
            ],
            dropped: 0,
            saturated: false,
        });
        expect(copies()).toHaveLength(3);
    });

    it("destroy copies still being mapped when the query is disposed", () => {
        const { engine, buffers } = makeEngine([0n, 1000n]);
        const query = createComputeTimestampQuery(engine)!;
        const begin = timestampTask(query, "begin");
        const end = timestampTask(query, "end", true);
        const createBuffer = vi.mocked(engine._device.createBuffer);
        const create = createBuffer.getMockImplementation()!;
        createBuffer.mockImplementation((descriptor) => {
            const buffer = create(descriptor);
            vi.mocked(buffer.mapAsync).mockImplementation(() => new Promise(() => {}));
            return buffer;
        });

        submitComputeTasks([begin, end]);
        const copy = buffers.find((buffer) => buffer.label === "compute-timestamps-read")!;
        disposeComputeTimestampQuery(query);

        expect(copy.destroy).toHaveBeenCalled();
    });

    it("measure tasks inside a rendered frame once the frame is submitted", async () => {
        const { engine } = makeEngine([10n, 2010n]);
        const query = createComputeTimestampQuery(engine)!;
        const encoder = makeEncoder();
        engine._currentEncoder = encoder;
        timestampTask(query, "begin")._pass!._execute();
        timestampTask(query, "end", true)._pass!._execute();
        engine._gpuTaskTimerResolve?.(encoder);

        expect(encoder.commands.map((command) => command[0])).toEqual(["pass", "pass", "resolve", "copy"]);
        expect(await readComputeTimestamps(query)).toEqual({
            marks: [
                { name: "begin", ms: 0 },
                { name: "end", ms: 0.002 },
            ],
            dropped: 0,
            saturated: false,
        });
    });

    it("complete one-shot scheduling once their timestamp is submitted", async () => {
        const { engine, submits } = makeEngine([0n]);
        (engine._device.queue as { onSubmittedWorkDone?: () => Promise<undefined> }).onSubmittedWorkDone = vi.fn(async () => undefined);
        const query = createComputeTimestampQuery(engine)!;
        const task = timestampTask(query, "begin");
        const oneShot = createComputeOneShot(task);

        submitComputeTasks([task]);
        await oneShot.completion;
        expect(task.executionEnabled).toBe(false);
        submitComputeTasks([task]);

        expect(submits).toEqual([[["pass", "undefined", 0]]]);
    });

    it("write nothing after disposal and release the post-submit hook", () => {
        const { engine, submits } = makeEngine([0n]);
        const query = createComputeTimestampQuery(engine)!;
        const task = timestampTask(query, "begin", true);
        disposeComputeTimestampQuery(query);
        submitComputeTasks([task]);

        expect(submits).toEqual([[]]);
        expect(engine._gpuTaskTimerResolve).toBeUndefined();
        expect(() => createComputeTimestampTask(query)).toThrow(/live/);
    });

    it("return null without timestamp-query and validate capacity", () => {
        expect(createComputeTimestampQuery(makeEngine([], []).engine)).toBeNull();
        expect(() => createComputeTimestampQuery(makeEngine().engine, 0)).toThrow(/capacity/);
        expect(() => createComputeTimestampQuery(makeEngine().engine, 4097)).toThrow(/capacity/);
    });
});
