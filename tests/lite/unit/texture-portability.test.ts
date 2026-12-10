import { describe, expect, it, vi } from "vitest";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine.js";
import { acquireTexture } from "../../../packages/babylon-lite/src/resource/texture-acquire.js";
import { releaseTexture } from "../../../packages/babylon-lite/src/resource/texture-release.js";
import { clearSamplerCache, getOrCreateSampler } from "../../../packages/babylon-lite/src/resource/sampler-pool.js";
import { createTexture2DFromPixels, updateTexture2DFromPixels } from "../../../packages/babylon-lite/src/texture/pixels-texture.js";
import { cloneTexture2D } from "../../../packages/babylon-lite/src/texture/texture-2d.js";
import { isTextureReady } from "../../../packages/babylon-lite/src/texture/texture-readiness.js";
import { updateTextureSampling } from "../../../packages/babylon-lite/src/texture/texture-sampling.js";
import { createTypedTexture2DFromPixels, updateTypedTexture2DFromPixels } from "../../../packages/babylon-lite/src/texture/typed-pixels-texture.js";

function fixture(float32Filterable = false) {
    const device = {
        features: new Set(float32Filterable ? ["float32-filterable"] : []),
        queue: { writeTexture: vi.fn() },
        createTexture: vi.fn((desc: GPUTextureDescriptor) => ({
            format: desc.format,
            createView: () => ({}),
            destroy: vi.fn(),
        })),
        createSampler: vi.fn((desc: GPUSamplerDescriptor) => ({ ...desc })),
    };
    return { engine: { _device: device } as unknown as EngineContext, device };
}

describe("portable raw texture uploads", () => {
    it.each([
        ["r8unorm", new Uint8Array(6), 3],
        ["rg16float", new Uint16Array(12), 12],
        ["rgba32float", new Float32Array(24), 48],
    ] as const)("uploads tightly packed %s rows without 256-byte alignment", (format, pixels, bytesPerRow) => {
        const { engine, device } = fixture();
        const tex = createTypedTexture2DFromPixels(engine, pixels, 3, 2, { format });
        expect(device.createTexture).toHaveBeenCalledWith(expect.objectContaining({ format }));
        expect(device.queue.writeTexture).toHaveBeenCalledExactlyOnceWith({ texture: tex.texture }, pixels, { bytesPerRow, rowsPerImage: 2 }, { width: 3, height: 2 });
        updateTypedTexture2DFromPixels(tex, pixels.subarray(1), { x: 1, y: 1, format });
        expect(device.queue.writeTexture).toHaveBeenLastCalledWith(
            { texture: tex.texture, origin: { x: 1, y: 1 } },
            pixels.subarray(1),
            { bytesPerRow: (bytesPerRow * 2) / 3, rowsPerImage: 1 },
            { width: 2, height: 1 }
        );
        expect(() => updateTypedTexture2DFromPixels(tex, pixels, { format: "rgba8unorm" })).toThrow("does not match");
    });

    it("keeps the positional RGBA8 updater separate from typed validation", () => {
        const { engine, device } = fixture();
        const texture = createTexture2DFromPixels(engine, new Uint8Array(8), 2, 1, { srgb: true });
        expect(texture.texture.format).toBe("rgba8unorm-srgb");
        const bytes = Uint8Array.of(10, 20, 30, 40);
        updateTexture2DFromPixels(texture, bytes, 1, 0, 1, 1);
        expect(device.queue.writeTexture).toHaveBeenLastCalledWith(
            { texture: texture.texture, origin: { x: 1, y: 0 } },
            bytes,
            { bytesPerRow: 4, rowsPerImage: 1 },
            { width: 1, height: 1 }
        );
        expect(() => createTypedTexture2DFromPixels(engine, new Uint8Array(8), 2, 1, { format: "r16float" })).toThrow("Uint16Array");
        expect(() => updateTypedTexture2DFromPixels(texture, bytes)).toThrow("expected a typed pixel texture");
        expect(device.queue.writeTexture).toHaveBeenCalledTimes(2);
    });

    it("uses the full dimensions when a positional update omits the region", () => {
        const { engine, device } = fixture();
        const bytes = new Uint8Array(24);
        const texture = createTexture2DFromPixels(engine, bytes, 3, 2);
        updateTexture2DFromPixels(texture, bytes);
        expect(device.queue.writeTexture).toHaveBeenLastCalledWith(
            { texture: texture.texture, origin: { x: 0, y: 0 } },
            bytes,
            { bytesPerRow: 12, rowsPerImage: 2 },
            { width: 3, height: 2 }
        );
    });

    it("requires the device feature for float32 filtering on both create and update", () => {
        const { engine, device } = fixture();
        expect(() => createTypedTexture2DFromPixels(engine, new Float32Array(1), 1, 1, { format: "r32float", minFilter: "linear" })).toThrow("float32-filterable");
        expect(device.createTexture).not.toHaveBeenCalled();
        const tex = createTypedTexture2DFromPixels(engine, new Float32Array(1), 1, 1, { format: "r32float" });
        expect(() => updateTextureSampling(tex, { magFilter: "linear" }, engine)).toThrow("float32-filterable");
        const capableEngine = fixture(true).engine;
        const capable = createTypedTexture2DFromPixels(capableEngine, new Float32Array(1), 1, 1, { format: "r32float", minFilter: "linear" });
        expect(() => updateTextureSampling(capable, { magFilter: "linear" }, capableEngine)).not.toThrow();
    });
});

describe("texture facade sampling and readiness", () => {
    it("merges partial changes into a shared pooled sampler without changing clones or pixel storage", () => {
        const { engine, device } = fixture();
        const tex = createTexture2DFromPixels(engine, new Uint8Array(4), 1, 1, { addressModeV: "repeat" });
        const clone = cloneTexture2D(tex, {});
        const original = tex.sampler;
        const allocation = tex.texture;
        updateTextureSampling(tex, { minFilter: "linear", magFilter: "linear", mipmapFilter: "linear", maxAnisotropy: 4 }, engine);
        expect(tex.sampler).toMatchObject({ addressModeV: "repeat", maxAnisotropy: 4 });
        expect(clone.sampler).toBe(original);
        updateTextureSampling(clone, { minFilter: "linear", magFilter: "linear", mipmapFilter: "linear", maxAnisotropy: 4 }, engine);
        expect(clone.sampler).toBe(tex.sampler);
        expect(device.createSampler).toHaveBeenCalledTimes(2);
        expect(device.queue.writeTexture).toHaveBeenCalledTimes(1);
        expect(tex.texture).toBe(allocation);
        expect(() => updateTextureSampling(tex, { minFilter: "nearest" }, engine)).toThrow("anisotropy");
        expect(() => updateTextureSampling(tex, { addressModeU: "repeat" }, fixture().engine)).toThrow("ordinary Lite-pooled sampler");
    });

    it("does not overwrite a custom LOD clamp it cannot preserve", () => {
        const { engine } = fixture();
        const tex = createTexture2DFromPixels(engine, new Uint8Array(4), 1, 1);
        const custom = getOrCreateSampler(engine, { lodMaxClamp: 0 });
        tex.sampler = custom;
        expect(() => updateTextureSampling(tex, { addressModeU: "repeat" }, engine)).toThrow("ordinary Lite-pooled sampler");
        expect(tex.sampler).toBe(custom);
    });

    it("reacquires a pooled sampler after a cache clear without losing existing settings", () => {
        const { engine } = fixture();
        const tex = createTexture2DFromPixels(engine, new Uint8Array(4), 1, 1, { addressModeV: "repeat" });
        const previous = tex.sampler;
        clearSamplerCache(engine);
        updateTextureSampling(tex, { minFilter: "linear" }, engine);
        expect(tex.sampler).not.toBe(previous);
        expect(tex.sampler).toBe(getOrCreateSampler(engine, { addressModeV: "repeat", minFilter: "linear" }));
    });

    it("distinguishes pending and failed uploads from a live shared allocation or a final release", () => {
        const { engine } = fixture();
        const tex = createTexture2DFromPixels(engine, new Uint8Array(4), 1, 1);
        const html = Object.assign(tex, { _readyState: { state: "pending" } });
        expect(isTextureReady(html)).toBe(false);
        html._readyState.state = "failed";
        expect(isTextureReady(html)).toBe(false);
        html._readyState.state = "ready";
        acquireTexture(html);
        expect(releaseTexture(html)).toBe(false);
        expect(isTextureReady(html)).toBe(true);
        expect(releaseTexture(html)).toBe(true);
        expect(isTextureReady(html)).toBe(false);
    });
});
