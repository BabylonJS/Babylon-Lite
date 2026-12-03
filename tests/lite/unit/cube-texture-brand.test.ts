/**
 * CubeTexture brand — compile-time guard.
 *
 * `Texture2D` is structurally `{ texture, view, sampler, ... }`. Before `CubeTexture`
 * was branded, a plain 2D texture satisfied the cube reflection slot and only failed
 * later inside WebGPU, when a `2d` view was bound to a `texture_cube<f32>` binding.
 * These assertions keep that hole closed at compile time.
 */
import { describe, expect, it, vi } from "vitest";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine.js";
import { TU } from "../../../packages/babylon-lite/src/engine/gpu-flags.js";
import { createStandardMaterial } from "../../../packages/babylon-lite/src/material/standard/create-standard-material.js";
import { setStandardReflectionCubeTexture } from "../../../packages/babylon-lite/src/material/standard/set-std-cube-reflection.js";
import type { CubeTexture } from "../../../packages/babylon-lite/src/texture/cube-texture.js";
import { disposePrefilteredCubeTexture, prefilterCubeTexture } from "../../../packages/babylon-lite/src/texture/prefilter-cube-texture.js";
import type { Texture2D } from "../../../packages/babylon-lite/src/texture/texture-2d.js";
import { isTextureReady } from "../../../packages/babylon-lite/src/texture/texture-readiness.js";

describe("CubeTexture brand", () => {
    it("only accepts a loadCubeTexture result (compile-time)", () => {
        const mat = createStandardMaterial();

        const cube = { _texture: {} as GPUTexture, _view: {} as GPUTextureView, _sampler: {} as GPUSampler } as CubeTexture;
        setStandardReflectionCubeTexture(mat, cube); // ✅ branded
        expect(mat._reflectionCubeTexture).toBe(cube);

        const plain: Texture2D = { texture: {} as GPUTexture, view: {} as GPUTextureView, sampler: {} as GPUSampler, width: 8, height: 8 };
        // @ts-expect-error a Texture2D lacks the cube-texture brand and its internal members
        setStandardReflectionCubeTexture(mat, plain);

        // Clearing is still allowed.
        setStandardReflectionCubeTexture(mat, null);
        expect(mat._reflectionCubeTexture).toBeNull();
    });

    it("prefilters an explicitly owned or receiver-owned cube with the same linear mip-zero copy", () => {
        const copyTextureToTexture = vi.fn();
        const texture = { width: 1, mipLevelCount: 1, format: "rgba16float", usage: TU.COPY_SRC, createView: () => ({}) };
        const device = {
            createTexture: () => ({ ...texture }),
            createComputePipeline: () => ({}),
            createShaderModule: () => ({}),
            createSampler: () => ({}),
            createCommandEncoder: () => ({ copyTextureToTexture, finish: () => ({}) }),
            queue: { submit: vi.fn() },
        };
        const engine = { _device: device } as unknown as EngineContext;
        const externalCube = { _texture: texture, _view: texture.createView() } as unknown as CubeTexture;
        const ownedCube = { ...externalCube, _engine: engine };
        const first = prefilterCubeTexture(engine, externalCube, { gammaSpace: false });
        const second = prefilterCubeTexture(ownedCube, { gammaSpace: false });

        expect(copyTextureToTexture).toHaveBeenNthCalledWith(1, { texture }, { texture: first._texture }, { width: 1, height: 1, depthOrArrayLayers: 6 });
        expect(copyTextureToTexture).toHaveBeenNthCalledWith(2, { texture }, { texture: second._texture }, { width: 1, height: 1, depthOrArrayLayers: 6 });
    });

    it("reports a prefiltered cube as no longer ready after disposal", () => {
        const destroy = vi.fn();
        const texture = { width: 1, mipLevelCount: 1, format: "rgba16float", usage: TU.COPY_SRC, createView: () => ({}) };
        const engine = {
            _device: {
                createTexture: () => ({ ...texture, destroy }),
                createComputePipeline: () => ({}),
                createShaderModule: () => ({}),
                createSampler: () => ({}),
                createCommandEncoder: () => ({ copyTextureToTexture: vi.fn(), finish: () => ({}) }),
                queue: { submit: vi.fn() },
            },
        } as unknown as EngineContext;
        const source = { _engine: engine, _texture: texture, _view: texture.createView() } as unknown as CubeTexture;
        const cube = prefilterCubeTexture(source, { gammaSpace: false });

        expect(isTextureReady(cube)).toBe(true);
        disposePrefilteredCubeTexture(cube);
        expect(destroy).toHaveBeenCalledOnce();
        expect(isTextureReady(cube)).toBe(false);
        expect(isTextureReady(source)).toBe(true);
    });
});
