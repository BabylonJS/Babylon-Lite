import { describe, expect, it, vi } from "vitest";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import type { EffectBindingLayout } from "../../../packages/babylon-lite/src/effect/effect-renderer";
import { createEffectWrapper, disposeEffectWrapper, setEffectUniforms } from "../../../packages/babylon-lite/src/effect/effect-renderer";
import { getEffectWrapperCompilationError, isEffectWrapperReady, whenEffectWrapperReady } from "../../../packages/babylon-lite/src/effect/effect-readiness";
import {
    setEffectColor3,
    setEffectColor4,
    setEffectFloat,
    setEffectFloatArray,
    setEffectFloatArray2,
    setEffectFloatArray3,
    setEffectFloatArray4,
    setEffectInt,
    setEffectIntArray,
    setEffectMatrix,
    setEffectMatrix3x3,
    setEffectVector2,
} from "../../../packages/babylon-lite/src/effect/effect-uniforms";

function harness(bindings: EffectBindingLayout[] = []) {
    let finishCompilation!: (info: GPUCompilationInfo) => void;
    const getCompilationInfo = vi.fn(
        () =>
            new Promise<GPUCompilationInfo>((resolve) => {
                finishCompilation = resolve;
            })
    );
    const createShaderModule = vi.fn(() => ({ getCompilationInfo }));
    const createBuffer = vi.fn(({ size }: GPUBufferDescriptor) => ({ bytes: new Uint8Array(size), destroy: vi.fn() }));
    const writeBuffer = vi.fn((buffer: { bytes: Uint8Array }, offset: number, data: ArrayBuffer, dataOffset: number, size: number) => {
        buffer.bytes.set(new Uint8Array(data, dataOffset, size), offset);
    });
    const engine = { _device: { createShaderModule, createBuffer, queue: { writeBuffer } } } as unknown as EngineContext;
    const wrapper = createEffectWrapper(engine, { name: "test", fragmentWGSL: "@fragment fn effectFragment() {}", bindings });
    return {
        wrapper,
        createShaderModule,
        getCompilationInfo,
        complete: (messages: GPUCompilationMessage[]) => finishCompilation({ messages } as unknown as GPUCompilationInfo),
        buffers: () => createBuffer.mock.results.map(({ value }) => value.bytes.buffer as ArrayBuffer),
        writeBuffer,
    };
}

describe("EffectWrapper readiness", () => {
    it("shares one lazy query and ignores non-error diagnostics", async () => {
        const { wrapper, createShaderModule, getCompilationInfo, complete } = harness();
        expect(createShaderModule).not.toHaveBeenCalled();
        expect(getCompilationInfo).not.toHaveBeenCalled();

        expect(isEffectWrapperReady(wrapper)).toBe(false);
        const ready = whenEffectWrapperReady(wrapper);
        expect(whenEffectWrapperReady(wrapper)).toBe(ready);
        expect(getEffectWrapperCompilationError(wrapper)).toBeNull();
        expect(createShaderModule).toHaveBeenCalledOnce();
        expect(getCompilationInfo).toHaveBeenCalledOnce();

        complete([{ type: "warning", message: "warning" } as GPUCompilationMessage]);
        await ready;
        expect(isEffectWrapperReady(wrapper)).toBe(true);
    });

    it("keeps all compilation errors and rejects the wait", async () => {
        const { wrapper, complete } = harness();
        expect(getEffectWrapperCompilationError(wrapper)).toBeNull();
        complete([
            { type: "error", lineNum: 7, linePos: 3, message: "invalid constructor" } as GPUCompilationMessage,
            { type: "info", message: "ignored" } as GPUCompilationMessage,
            { type: "error", lineNum: 0, message: "missing function" } as GPUCompilationMessage,
        ]);
        await expect(whenEffectWrapperReady(wrapper)).rejects.toThrow("7:3: invalid constructor\nmissing function");
        expect(isEffectWrapperReady(wrapper)).toBe(false);
        expect(getEffectWrapperCompilationError(wrapper)).toBe("7:3: invalid constructor\nmissing function");
    });
});

describe("named EffectWrapper uniform setters", () => {
    it("packs scalars, adjacent vec3 and f32, vectors and column-major matrices into the declared bindings", () => {
        const { wrapper, buffers, writeBuffer } = harness([
            {
                binding: 2,
                kind: "uniform",
                uniformByteLength: 160,
                fields: [
                    { name: "vector", type: "vec2f" },
                    { name: "color", type: "vec3f" },
                    { name: "exposure", type: "f32" },
                    { name: "rgba", type: "vec4f" },
                    { name: "normal", type: "mat3x3f" },
                    { name: "transform", type: "mat4x4f" },
                ],
            },
            { name: "counters", binding: 5, kind: "uniform", fields: [{ name: "mode", type: "u32" }] },
        ]);
        setEffectVector2(wrapper, "vector", { x: 1, y: 2 });
        setEffectColor3(wrapper, "color", { r: 3, g: 4, b: 5 });
        setEffectFloat(wrapper, "exposure", 6);
        setEffectColor4(wrapper, "rgba", { r: 7, g: 8, b: 9, a: 10 });
        setEffectMatrix3x3(wrapper, "normal", [1, 2, 3, 4, 5, 6, 7, 8, 9]);
        const matrix = Float32Array.from({ length: 16 }, (_, i) => i + 1);
        setEffectMatrix(wrapper, "transform", matrix);
        setEffectInt(wrapper, "mode", 0x80000001);

        const [main, counters] = buffers();
        expect([...new Float32Array(main!)]).toEqual([1, 2, 0, 0, 3, 4, 5, 6, 7, 8, 9, 10, 1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9, 0, ...matrix]);
        expect(new Uint32Array(counters!)[0]).toBe(0x80000001);
        expect(writeBuffer).toHaveBeenCalledTimes(7);
    });

    it("pads array elements, preserves raw updates outside the written prefix and handles signed integers", () => {
        const { wrapper, buffers, writeBuffer } = harness([
            {
                binding: 0,
                kind: "uniform",
                uniformByteLength: 160,
                fields: [
                    { name: "floats", type: "f32", count: 2 },
                    { name: "pairs", type: "vec2f", count: 2 },
                    { name: "triples", type: "vec3f", count: 2 },
                    { name: "quads", type: "vec4f", count: 2 },
                    { name: "ints", type: "i32", count: 2 },
                ],
            },
        ]);
        const initial = new Float32Array(40);
        initial[12] = 9;
        setEffectUniforms(wrapper, initial);
        setEffectFloatArray(wrapper, "floats", [1, 2]);
        setEffectFloatArray2(wrapper, "pairs", [3, 4]);
        setEffectFloatArray3(wrapper, "triples", [1, 2, 3, 4, 5, 6]);
        setEffectFloatArray4(wrapper, "quads", [1, 2, 3, 4, 5, 6, 7, 8]);
        setEffectIntArray(wrapper, "ints", new Int32Array([-1, -2]));
        setEffectIntArray(wrapper, "ints", []);

        const [buffer] = buffers();
        expect([...new Float32Array(buffer!, 0, 32)]).toEqual([1, 0, 0, 0, 2, 0, 0, 0, 3, 4, 0, 0, 9, 0, 0, 0, 1, 2, 3, 0, 4, 5, 6, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
        expect([...new Int32Array(buffer!, 128, 8)]).toEqual([-1, 0, 0, 0, -2, 0, 0, 0]);
        expect(writeBuffer).toHaveBeenCalledTimes(6);
    });

    it("rejects unknown, mismatched and malformed writes before queueing data", () => {
        const { wrapper, writeBuffer } = harness([{ binding: 0, uniformByteLength: 32, kind: "uniform", fields: [{ name: "pairs", type: "vec2f", count: 2 }] }]);
        expect(() => setEffectFloat(wrapper, "typo", 1)).toThrow(/unknown uniform field/);
        expect(() => setEffectFloat(wrapper, "pairs", 1)).toThrow(TypeError);
        expect(() => setEffectFloatArray2(wrapper, "pairs", [1])).toThrow(RangeError);
        expect(() => setEffectFloatArray2(wrapper, "pairs", [1, 2, 3, 4, 5, 6])).toThrow(RangeError);
        expect(writeBuffer).not.toHaveBeenCalled();
        disposeEffectWrapper(wrapper);
        expect(() => setEffectFloatArray2(wrapper, "pairs", [1, 2])).toThrow(/unknown uniform field/);

        const undersized = harness([{ binding: 0, kind: "uniform", fields: [{ name: "values", type: "f32", count: 2 }] }]);
        expect(() => setEffectFloatArray(undersized.wrapper, "values", [1])).toThrow(/needs 32 bytes/);
        expect(undersized.writeBuffer).not.toHaveBeenCalled();
    });
});
