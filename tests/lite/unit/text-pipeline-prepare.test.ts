/**
 * `prepareTextPipeline` compiles the text renderer's pipeline asynchronously ahead of the first draw, so the
 * draw finds it in the cache instead of compiling synchronously. Pure CPU: the device is mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import type * as PipelineModule from "../../../packages/babylon-lite/src/text/_gpu/text-pipeline";

let mod: typeof PipelineModule;

beforeEach(async () => {
    vi.resetModules();
    mod = await import("../../../packages/babylon-lite/src/text/_gpu/text-pipeline");
});

function createMockEngine() {
    const pending: ((p: object) => void)[] = [];
    const device = {
        createBuffer: vi.fn((desc: { size: number }) => ({ getMappedRange: () => new ArrayBuffer(desc.size), unmap: vi.fn(), destroy: vi.fn() })),
        createBindGroupLayout: vi.fn(() => ({})),
        createPipelineLayout: vi.fn(() => ({})),
        createShaderModule: vi.fn((desc: { label: string }) => ({ label: desc.label })),
        createRenderPipeline: vi.fn(() => ({ kind: "sync" })),
        createRenderPipelineAsync: vi.fn(() => new Promise<object>((resolve) => pending.push(resolve))),
    };
    const engine = { _device: device as unknown as GPUDevice } as unknown as EngineContext;
    const resolve = (i: number, p: object): void => {
        const settle = pending[i];
        if (!settle) {
            throw new Error(`no pending pipeline compile #${i}`);
        }
        settle(p);
    };
    return { engine, device, resolve };
}

describe("prepareTextPipeline", () => {
    it("lets the first draw reuse the asynchronously compiled pipeline", async () => {
        const { engine, device, resolve } = createMockEngine();
        const prepared = mod.prepareTextPipeline(engine, "bgra8unorm");
        const pipeline = { kind: "async" };
        resolve(0, pipeline);
        await prepared;

        const set = mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false);

        expect(set._pipeline).toBe(pipeline);
        expect(device.createRenderPipeline).not.toHaveBeenCalled();
    });

    it("keeps the synchronously created pipeline when a draw needs it before the compile resolves", async () => {
        const { engine, device, resolve } = createMockEngine();
        const prepared = mod.prepareTextPipeline(engine, "bgra8unorm");
        const sync = mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false)._pipeline;
        resolve(0, { kind: "async" });
        await prepared;

        expect(device.createRenderPipeline).toHaveBeenCalledTimes(1);
        expect(mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false)._pipeline).toBe(sync);
    });

    it("drops the result when the cache is cleared while compiling", async () => {
        const { engine, device, resolve } = createMockEngine();
        const prepared = mod.prepareTextPipeline(engine, "bgra8unorm");
        mod.clearTextPipelineCache(engine);
        resolve(0, { kind: "async" });
        await prepared;

        expect(mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false)._pipeline).toEqual({ kind: "sync" });
        expect(device.createRenderPipeline).toHaveBeenCalledTimes(1);
    });

    it("also compiles the installed styling variant pipeline", async () => {
        const { engine, device, resolve } = createMockEngine();
        const variant = { _id: "styled", _vertModule: {} as GPUShaderModule, _fragModule: {} as GPUShaderModule };
        mod._installTextVariantResolver(() => variant);
        const prepared = mod.prepareTextPipeline(engine, "bgra8unorm");
        const base = { kind: "base" };
        const styled = { kind: "styled" };
        resolve(0, base);
        resolve(1, styled);
        await prepared;

        const set = mod.getOrCreateTextPipeline(engine, "bgra8unorm", 1, null, false);

        expect(set._pipeline).toBe(base);
        expect(set._variantPipeline).toBe(styled);
        expect(device.createRenderPipeline).not.toHaveBeenCalled();
    });
});
