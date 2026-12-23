import { afterEach, describe, expect, it, vi } from "vitest";
import { createGpuFrameTimer, gpuFrameTimerBegin, gpuFrameTimerEnd, gpuFrameTimerResolve } from "../../../packages/babylon-lite/src/engine/gpu-timer";

function fixture() {
    const calls: unknown[] = [];
    const querySet = {} as GPUQuerySet;
    const pipeline = {} as GPUComputePipeline;
    const module = {} as GPUShaderModule;
    const createComputePipeline = vi.fn(() => pipeline);
    const createShaderModule = vi.fn(() => module);
    const encoder = {
        beginComputePass: (descriptor: GPUComputePassDescriptor) => {
            calls.push(descriptor.timestampWrites);
            return {
                setPipeline: (value: GPUComputePipeline) => calls.push(["pipeline", value]),
                dispatchWorkgroups: (count: number) => calls.push(["dispatch", count]),
                end: () => calls.push("end"),
            };
        },
    } as unknown as GPUCommandEncoder;
    const device = {
        features: new Set(["timestamp-query"]),
        createShaderModule,
        createComputePipeline,
        createQuerySet: () => querySet,
        createBuffer: () => ({}),
    } as unknown as GPUDevice;
    return { device, encoder, calls, querySet, pipeline, module, createComputePipeline, createShaderModule };
}

describe("GPU frame marker dispatch", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("does not allocate a pipeline when timestamp queries are unsupported", () => {
        const f = fixture();
        (f.device.features as unknown as Set<string>).clear();
        expect(createGpuFrameTimer(f.device)).toBeNull();
        expect(f.createComputePipeline).not.toHaveBeenCalled();
        expect(f.createShaderModule).not.toHaveBeenCalled();
    });

    it("records one configured workgroup inside each marker and reuses the timer pipeline", () => {
        const f = fixture();
        const timer = createGpuFrameTimer(f.device)!;
        for (let frame = 0; frame < 2; frame++) {
            gpuFrameTimerBegin(timer, f.encoder);
            f.calls.push("payload");
            gpuFrameTimerEnd(timer, f.encoder);
        }
        expect(f.createShaderModule).toHaveBeenCalledExactlyOnceWith({ code: "@compute @workgroup_size(1) fn main() {}" });
        expect(f.createComputePipeline).toHaveBeenCalledExactlyOnceWith({ layout: "auto", compute: { module: f.module, entryPoint: "main" } });
        const frameCalls = [
            { querySet: f.querySet, beginningOfPassWriteIndex: 0 },
            ["pipeline", f.pipeline],
            ["dispatch", 1],
            "end",
            "payload",
            { querySet: f.querySet, endOfPassWriteIndex: 1 },
            ["pipeline", f.pipeline],
            ["dispatch", 1],
            "end",
        ];
        expect(f.calls).toEqual([...frameCalls, ...frameCalls]);
    });

    it("keeps readback asynchronous and publishes the resolved interval", async () => {
        const f = fixture();
        const timer = createGpuFrameTimer(f.device)!;
        let release!: () => void;
        const map = new Promise<void>((resolve) => {
            release = resolve;
        });
        const range = new ArrayBuffer(16);
        const values = new DataView(range);
        values.setUint32(0, 0xffff_ffff, true);
        values.setUint32(4, 0x20_0000, true);
        values.setUint32(8, 3_000_000, true);
        values.setUint32(12, 0x20_0001, true);
        const buffer = { mapAsync: () => map, getMappedRange: () => range, unmap: vi.fn() } as unknown as GPUBuffer;
        timer.pool.push(buffer);
        vi.stubGlobal("BigUint64Array", undefined);
        vi.stubGlobal("BigInt", undefined);
        Object.assign(f.device, {
            createCommandEncoder: () => ({ resolveQuerySet: vi.fn(), copyBufferToBuffer: vi.fn(), finish: vi.fn() }),
            queue: { submit: vi.fn() },
        });
        gpuFrameTimerResolve(timer);
        expect(timer.lastMs).toBe(0);
        expect(timer.inFlight).toBe(1);
        release();
        await map;
        expect(timer.lastMs).toBe(3.000001);
        expect(timer.inFlight).toBe(0);
        expect(timer.pool).toEqual([buffer]);
        expect(f.createComputePipeline).toHaveBeenCalledOnce();
    });
});
