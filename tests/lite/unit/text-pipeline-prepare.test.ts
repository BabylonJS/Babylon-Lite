/**
 * `prepareTextPipeline` compiles the text renderer's pipeline asynchronously ahead of the first draw, so the
 * draw finds it in the cache instead of compiling synchronously. Pure CPU: the device is mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import type { SurfaceContext } from "../../../packages/babylon-lite/src/engine/surface";
import type * as PipelineModule from "../../../packages/babylon-lite/src/text/_gpu/text-pipeline";

let mod: typeof PipelineModule;

beforeEach(async () => {
    vi.resetModules();
    mod = await import("../../../packages/babylon-lite/src/text/_gpu/text-pipeline");
});

interface Compile {
    resolve: (p: object) => void;
    reject: (e: Error) => void;
}

function createMockDevice() {
    const pending: Compile[] = [];
    const device = {
        createBuffer: vi.fn((desc: { size: number }) => ({ getMappedRange: () => new ArrayBuffer(desc.size), unmap: vi.fn(), destroy: vi.fn() })),
        createBindGroupLayout: vi.fn(() => ({})),
        createPipelineLayout: vi.fn(() => ({})),
        createShaderModule: vi.fn((desc: { label: string }) => ({ label: desc.label })),
        createRenderPipeline: vi.fn(() => ({ kind: "sync" })),
        createRenderPipelineAsync: vi.fn(() => new Promise<object>((resolve, reject) => pending.push({ resolve, reject }))),
    };
    const compile = (i: number): Compile => {
        const c = pending[i];
        if (!c) {
            throw new Error(`no pending pipeline compile #${i}`);
        }
        return c;
    };
    return { device, compile };
}

function createMockEngine() {
    const { device, compile } = createMockDevice();
    const engine = { _device: device as unknown as GPUDevice, format: "bgra8unorm" } as unknown as EngineContext & { engine: EngineContext };
    engine.engine = engine;
    return { engine, device, compile };
}

describe("prepareTextPipeline", () => {
    it("lets the first draw reuse the asynchronously compiled pipeline", async () => {
        const { engine, device, compile } = createMockEngine();
        const prepared = mod.prepareTextPipeline(engine);
        const pipeline = { kind: "async" };
        compile(0).resolve(pipeline);
        await prepared;

        const set = mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false);

        expect(set._pipeline).toBe(pipeline);
        expect(device.createRenderPipeline).not.toHaveBeenCalled();
    });

    it("prepares the render format of an auxiliary surface, not the primary one", async () => {
        const { engine, device, compile } = createMockEngine();
        const aux = { engine, format: "bgra8unorm-srgb" } as unknown as SurfaceContext;
        const prepared = mod.prepareTextPipeline(aux);
        const pipeline = { kind: "async" };
        compile(0).resolve(pipeline);
        await prepared;

        expect(mod.getOrCreateTextPipeline(engine, "bgra8unorm-srgb", 1, null, false)._pipeline).toBe(pipeline);
        expect(device.createRenderPipeline).not.toHaveBeenCalled();
        mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false);
        expect(device.createRenderPipeline).toHaveBeenCalledTimes(1);
    });

    it("keeps the synchronously created pipeline when a draw needs it before the compile resolves", async () => {
        const { engine, device, compile } = createMockEngine();
        const prepared = mod.prepareTextPipeline(engine);
        const sync = mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false)._pipeline;
        compile(0).resolve({ kind: "async" });
        await prepared;

        expect(device.createRenderPipeline).toHaveBeenCalledTimes(1);
        expect(mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false)._pipeline).toBe(sync);
    });

    it("shares one compile between concurrent calls", async () => {
        const { engine, device, compile } = createMockEngine();
        const first = mod.prepareTextPipeline(engine);
        const second = mod.prepareTextPipeline(engine);
        compile(0).resolve({ kind: "async" });
        await Promise.all([first, second]);

        expect(device.createRenderPipelineAsync).toHaveBeenCalledTimes(1);
    });

    it("rejects a failed compile and retries on the next call", async () => {
        const { engine, device, compile } = createMockEngine();
        const failed = mod.prepareTextPipeline(engine);
        compile(0).reject(new Error("compile failed"));
        await expect(failed).rejects.toThrow("compile failed");

        const retried = mod.prepareTextPipeline(engine);
        compile(1).resolve({ kind: "async" });
        await retried;

        expect(device.createRenderPipelineAsync).toHaveBeenCalledTimes(2);
    });

    it("rejects and drops the result when the cache is cleared while compiling", async () => {
        const { engine, device, compile } = createMockEngine();
        const prepared = mod.prepareTextPipeline(engine);
        mod.clearTextPipelineCache(engine);
        compile(0).resolve({ kind: "async" });
        await expect(prepared).rejects.toThrow();

        expect(mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false)._pipeline).toEqual({ kind: "sync" });
        expect(device.createRenderPipeline).toHaveBeenCalledTimes(1);
    });

    it("rejects when the device is replaced while compiling", async () => {
        const { engine, compile } = createMockEngine();
        const replacement = createMockDevice();
        const prepared = mod.prepareTextPipeline(engine);
        engine._device = replacement.device as unknown as GPUDevice;
        compile(0).resolve({ kind: "async" });
        await expect(prepared).rejects.toThrow();

        mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false);
        expect(replacement.device.createRenderPipeline).toHaveBeenCalledTimes(1);
    });

    it("resolves when recovery rebuilds both pipelines between the two compiles settling", async () => {
        const { engine, compile } = createMockEngine();
        const variant = { _id: "styled", _vertModule: {} as GPUShaderModule, _fragModule: {} as GPUShaderModule };
        mod._installTextVariantResolver(() => variant);
        const prepared = mod.prepareTextPipeline(engine);
        const replacement = createMockDevice();
        engine._device = replacement.device as unknown as GPUDevice;
        compile(0).resolve({ kind: "stale-base" });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const rebuilt = mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false);
        compile(1).resolve({ kind: "stale-styled" });

        await expect(prepared).resolves.toBeUndefined();
        expect(replacement.device.createRenderPipeline).toHaveBeenCalledTimes(2);
        expect(mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false)).toEqual(rebuilt);
    });

    it("also compiles the installed styling variant pipeline", async () => {
        const { engine, device, compile } = createMockEngine();
        const variant = { _id: "styled", _vertModule: {} as GPUShaderModule, _fragModule: {} as GPUShaderModule };
        mod._installTextVariantResolver(() => variant);
        const prepared = mod.prepareTextPipeline(engine);
        const base = { kind: "base" };
        const styled = { kind: "styled" };
        compile(0).resolve(base);
        compile(1).resolve(styled);
        await prepared;

        const set = mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false);

        expect(set._pipeline).toBe(base);
        expect(set._variantPipeline).toBe(styled);
        expect(device.createRenderPipeline).not.toHaveBeenCalled();
    });
});
