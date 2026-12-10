import { beforeEach, describe, expect, it, vi } from "vitest";

const pool = vi.hoisted(() => ({
    acquireTexture: vi.fn(),
    releaseTexture: vi.fn(),
    getOrCreateSampler: vi.fn(() => ({}) as GPUSampler),
}));

vi.mock("../../../packages/babylon-lite/src/resource/texture-acquire.js", () => ({ acquireTexture: pool.acquireTexture }));
vi.mock("../../../packages/babylon-lite/src/resource/texture-release.js", () => ({ releaseTexture: pool.releaseTexture }));
vi.mock("../../../packages/babylon-lite/src/resource/texture-sampler-pool.js", () => ({ getOrCreateSampler: pool.getOrCreateSampler }));

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { createRenderTarget, type RenderTarget } from "../../../packages/babylon-lite/src/engine/render-target";
import { createDepthPyramid, createDepthPyramidTask, type DepthPyramid } from "../../../packages/babylon-lite/src/frame-graph/depth-pyramid";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";

function makeEngine(): { engine: EngineContext; createShaderModule: ReturnType<typeof vi.fn> } {
    const createShaderModule = vi.fn((descriptor: GPUShaderModuleDescriptor) => descriptor as unknown as GPUShaderModule);
    const texture = {
        createView: vi.fn(() => ({}) as GPUTextureView),
    } as unknown as GPUTexture;
    const device = {
        createBindGroupLayout: vi.fn(() => ({}) as GPUBindGroupLayout),
        createPipelineLayout: vi.fn(() => ({}) as GPUPipelineLayout),
        createShaderModule,
        createRenderPipeline: vi.fn(() => ({}) as GPURenderPipeline),
        createTexture: vi.fn(() => texture),
        createBindGroup: vi.fn(() => ({}) as GPUBindGroup),
    } as unknown as GPUDevice;
    return { engine: { _device: device } as unknown as EngineContext, createShaderModule };
}

describe("depth pyramid reduction", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it.each(["min", "max"] as const)("includes odd source rows and columns for %s reduction", (reduce) => {
        const { engine, createShaderModule } = makeEngine();

        const pyramid = createDepthPyramid(engine, { width: 5, height: 3, reduce });
        const shader = createShaderModule.mock.calls.map(([descriptor]) => (descriptor as GPUShaderModuleDescriptor).code).find((code) => code.includes("extraX"));

        expect(shader).toContain("let extraX=(sd.x&1)==1");
        expect(shader).toContain("let extraY=(sd.y&1)==1");
        expect(shader).toContain(`r=${reduce}(r,`);

        pyramid.dispose();
        expect(pool.acquireTexture).toHaveBeenCalledOnce();
        expect(pool.releaseTexture).toHaveBeenCalledOnce();
        expect(pool.getOrCreateSampler).toHaveBeenCalledOnce();
    });

    it("rebuilds its pipelines and texture on a replaced device, which consumers see as a new texture", () => {
        const first = makeEngine();
        const engine = first.engine as unknown as { _device: GPUDevice };
        const pyramid = createDepthPyramid(first.engine, { width: 8, height: 4, reduce: "nearestFarthest" });
        const before = pyramid.texture;
        const second = makeEngine();
        const replacement = (second.engine as unknown as { _device: GPUDevice })._device;
        engine._device = replacement;
        const encoder = { beginRenderPass: vi.fn(() => ({ setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() })) } as unknown as GPUCommandEncoder;
        pyramid.build({ view: {} } as never, encoder);

        expect(vi.mocked(replacement.createRenderPipeline)).toHaveBeenCalledTimes(2);
        expect(vi.mocked(replacement.createTexture)).toHaveBeenCalledOnce();
        expect(pyramid.texture).not.toBe(before);
        expect(pool.releaseTexture).toHaveBeenCalledWith(before);
        expect(pool.getOrCreateSampler).toHaveBeenCalledTimes(2);
        pyramid.dispose();
    });

    it("stores nearest and farthest non-background depth in an rg32float pyramid that starts at half the source size", () => {
        const { engine, createShaderModule } = makeEngine();

        const pyramid = createDepthPyramid(engine, { width: 5, height: 3, reduce: "nearestFarthest" });
        const codes = createShaderModule.mock.calls.map(([descriptor]) => (descriptor as GPUShaderModuleDescriptor).code);
        const reduces = codes.filter((code) => code.includes("extraX"));
        const device = (engine as unknown as { _device: { createTexture: ReturnType<typeof vi.fn> } })._device;

        // The full-resolution level would duplicate the source in both channels: consumers read the source itself.
        expect(device.createTexture).toHaveBeenCalledWith(expect.objectContaining({ format: "rg32float", size: { width: 2, height: 1 }, mipLevelCount: 2 }));
        expect([pyramid.width, pyramid.height, pyramid.texture.width, pyramid.texture.height, pyramid.source]).toEqual([5, 3, 2, 1, null]);
        // The first level reduces the source depth itself, folding its odd row and column like every level.
        const first = reduces.find((code) => code.includes("texture_depth_2d"));
        expect(first).toContain("let a=vec2f(textureLoad(src,vec2<i32>(c.x,c.y),0));");
        expect(first).toContain("let extraX=(sd.x&1)==1");
        expect(reduces.some((code) => code.includes("texture_2d<f32>") && code.includes("textureLoad(src,vec2<i32>(c.x,c.y),0).rg"))).toBe(true);
        expect(reduces.every((code) => code.includes("select(lo,max(a.y,b.y),lo<=0)") && code.includes("r=nf(r,nf("))).toBe(true);
        expect(codes.some((code) => code.includes("textureLoad(src,vec2<i32>(fc.xy),0)"))).toBe(false);
        const encoder = { beginRenderPass: vi.fn(() => ({ setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() })) } as unknown as GPUCommandEncoder;
        const depth = { view: {} } as never;
        pyramid.build(depth, encoder);
        expect(pyramid.source).toBe(depth);
        expect(encoder.beginRenderPass).toHaveBeenCalledTimes(2);
        pyramid.dispose();
    });
});

describe("depth pyramid task", () => {
    it("samples the selected mip and switches views when the same allocation changes layers", () => {
        const engine = { _currentEncoder: {} } as EngineContext;
        const build = vi.fn();
        const pyramid = { texture: { sampler: {} }, mipCount: 1, build, resize: vi.fn() } as unknown as DepthPyramid;
        const depth = { sampleCount: 1, createView: vi.fn(() => ({}) as GPUTextureView) } as unknown as GPUTexture;
        const createTarget = (layer: number): RenderTarget =>
            Object.assign(createRenderTarget({ dFormat: "depth32float", samples: 1, size: { width: 8, height: 4 } }), {
                _engine: engine,
                _depthTexture: depth,
                _depthView: {} as GPUTextureView,
                _sampledDepthViewDescriptor: {
                    aspect: "depth-only",
                    dimension: "2d",
                    baseArrayLayer: layer,
                    arrayLayerCount: 1,
                    baseMipLevel: 2,
                    mipLevelCount: 1,
                } as const,
                _width: 8,
                _height: 4,
            });
        let target = createTarget(1);
        const task = createDepthPyramidTask(engine, {} as SceneContext, { pyramid, source: () => target });
        task.execute!();
        target = createTarget(2);
        task.execute!();
        expect(depth.createView).toHaveBeenNthCalledWith(1, { ...target._sampledDepthViewDescriptor, baseArrayLayer: 1 });
        expect(depth.createView).toHaveBeenNthCalledWith(2, target._sampledDepthViewDescriptor);
        expect(build.mock.calls[0]![0]).not.toBe(build.mock.calls[1]![0]);
    });

    it("builds from a render target's depth attachment and follows its size", () => {
        const encoder = {} as GPUCommandEncoder;
        const engine = { _device: {}, _currentEncoder: encoder } as unknown as EngineContext;
        const pyramid = { texture: { sampler: {} }, mipCount: 4, build: vi.fn(), resize: vi.fn(), dispose: vi.fn() };
        const createView = vi.fn(() => ({}) as GPUTextureView);
        const depth = { createView } as unknown as GPUTexture;
        const target = Object.assign(createRenderTarget({ format: "rgba16float", dFormat: "depth32float", samples: 1, size: { width: 8, height: 4 } }), {
            _engine: engine,
            _depthTexture: depth as GPUTexture | null,
            _width: 8,
            _height: 4,
        });
        let source: RenderTarget | null = null;
        const scene = {} as SceneContext;
        expect(createDepthPyramidTask(engine, scene, { pyramid: pyramid as unknown as DepthPyramid, source: () => null }).name).toBe("depth-pyramid");
        const task = createDepthPyramidTask(engine, scene, { name: "ssr-hiz", pyramid: pyramid as unknown as DepthPyramid, source: () => source });
        expect(task.name).toBe("ssr-hiz");
        expect(task.execute!()).toBe(0);
        expect(pyramid.build).not.toHaveBeenCalled();
        source = target;
        expect(task.execute!()).toBe(4);
        task.execute!();
        expect(pyramid.resize).toHaveBeenCalledWith(8, 4);
        // One depth-only view per attachment texture, reused across frames.
        expect(createView).toHaveBeenCalledOnce();
        expect(createView).toHaveBeenCalledWith({ aspect: "depth-only" });
        expect(pyramid.build.mock.calls[0]![0]).toMatchObject({ texture: depth, width: 8, height: 4, _sampleType: "depth" });
        expect(pyramid.build.mock.calls[1]![0]).toBe(pyramid.build.mock.calls[0]![0]);
        expect(pyramid.build.mock.calls[0]![1]).toBe(encoder);
        target._depthTexture = { sampleCount: 4, createView } as unknown as GPUTexture;
        expect(() => task.execute!()).toThrow(/must be single-sample/);
        target._depthTexture = null;
        expect(() => task.execute!()).toThrow(/no depth attachment/);
        task.dispose();
        expect(pyramid.dispose).toHaveBeenCalledOnce();
    });

    it("rejects a sampled depth texture of another size than the pyramid", () => {
        const engine = { _device: {}, _currentEncoder: {} } as unknown as EngineContext;
        const pyramid = { texture: { width: 4, height: 2 }, width: 8, height: 4, mipCount: 4, build: vi.fn(), resize: vi.fn(), dispose: vi.fn() };
        let width = 4;
        const task = createDepthPyramidTask(engine, {} as SceneContext, { pyramid: pyramid as unknown as DepthPyramid, source: () => ({ width, height: 4 }) as never });
        expect(() => task.execute!()).toThrow(/must match the pyramid/);
        expect(pyramid.build).not.toHaveBeenCalled();
        width = 8;
        expect(task.execute!()).toBe(4);
        expect(pyramid.build).toHaveBeenCalledOnce();
    });

    it("assigns the owning engine to the sampled render-target depth facade", () => {
        const engine = { _device: {}, _currentEncoder: {} } as unknown as EngineContext;
        const build = vi.fn();
        const pyramid = { texture: { sampler: {} }, mipCount: 1, build, resize: vi.fn() } as unknown as DepthPyramid;
        const target = Object.assign(createRenderTarget({ dFormat: "depth32float", samples: 1, size: { width: 1, height: 1 } }), {
            _engine: engine,
            _depthTexture: { sampleCount: 1, createView: vi.fn() },
        });
        createDepthPyramidTask(engine, {} as SceneContext, { pyramid, source: () => target }).execute!();
        expect(build.mock.calls[0]![0]._engine).toBe(engine);
    });

    it("rejects a foreign depth target before resizing the pyramid or creating a view", () => {
        const owner = { _device: {} } as EngineContext;
        const engine = { _device: {} } as EngineContext;
        const resize = vi.fn();
        const build = vi.fn();
        const createView = vi.fn();
        const pyramid = { texture: { sampler: {} }, mipCount: 1, build, resize } as unknown as DepthPyramid;
        const target = Object.assign(createRenderTarget({ dFormat: "depth32float", samples: 1, size: { width: 16, height: 8 } }), {
            _engine: owner,
            _depthTexture: { sampleCount: 1, createView },
            _width: 16,
            _height: 8,
        });
        const task = createDepthPyramidTask(engine, {} as SceneContext, { pyramid, source: () => target });

        expect(() => task.execute!()).toThrow(/foreign owning engine/);
        expect(resize).not.toHaveBeenCalled();
        expect(createView).not.toHaveBeenCalled();
        expect(build).not.toHaveBeenCalled();
        expect(target._engine).toBe(owner);
    });
});
