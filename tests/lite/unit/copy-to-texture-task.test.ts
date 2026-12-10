import { describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { createRenderTarget, disposeRenderTarget, type RenderTarget } from "../../../packages/babylon-lite/src/engine/render-target";
import { createCopyToTextureTask } from "../../../packages/babylon-lite/src/frame-graph/copy-to-texture-task";
import { presentRenderTarget } from "../../../packages/babylon-lite/src/frame-graph/present-render-target";
import type { SurfaceContext } from "../../../packages/babylon-lite/src/engine/surface";
import { releaseTexture } from "../../../packages/babylon-lite/src/resource/texture-release";
import { createSceneContext } from "../../../packages/babylon-lite/src/scene/scene";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import { createTexture2DArray } from "../../../packages/babylon-lite/src/texture/texture-array";
import { createTextureRenderTarget } from "../../../packages/babylon-lite/src/texture/texture-render-target";
import { createSurfaceRenderTargetTexture } from "../../../packages/babylon-lite/src/texture/rtt-surface";

interface BeginPassCapture {
    descriptors: GPURenderPassDescriptor[];
    viewports: Array<{ x: number; y: number; w: number; h: number }>;
    scissors: Array<{ x: number; y: number; w: number; h: number }>;
    draws: number;
    copies: Array<{ source: GPUImageCopyTexture; target: GPUImageCopyTexture; size: GPUExtent3DStrict }>;
    pipelines: GPURenderPipelineDescriptor[];
}

function makeMockEngine(capture: BeginPassCapture): EngineContext {
    const pass = {
        setViewport: (x: number, y: number, w: number, h: number) => {
            capture.viewports.push({ x, y, w, h });
        },
        setScissorRect: (x: number, y: number, w: number, h: number) => {
            capture.scissors.push({ x, y, w, h });
        },
        setBindGroup: () => undefined,
        setPipeline: () => undefined,
        draw: () => {
            capture.draws++;
        },
        end: () => undefined,
    } as unknown as GPURenderPassEncoder;
    const device = {
        createBindGroupLayout: (d: GPUBindGroupLayoutDescriptor) => d as unknown as GPUBindGroupLayout,
        createBindGroup: (d: GPUBindGroupDescriptor) => d as unknown as GPUBindGroup,
        createPipelineLayout: (d: GPUPipelineLayoutDescriptor) => d as unknown as GPUPipelineLayout,
        createRenderPipeline: (d: GPURenderPipelineDescriptor) => {
            capture.pipelines.push(d);
            return {
                ...d,
                getBindGroupLayout: (index: number) => Array.from((d.layout as unknown as GPUPipelineLayoutDescriptor).bindGroupLayouts)[index],
            } as unknown as GPURenderPipeline;
        },
        createShaderModule: (d: GPUShaderModuleDescriptor) => d as unknown as GPUShaderModule,
        createSampler: (d: GPUSamplerDescriptor) => d as unknown as GPUSampler,
        createBuffer: (d: GPUBufferDescriptor) => ({ descriptor: d, destroy: () => undefined }) as unknown as GPUBuffer,
        createTexture: (d: GPUTextureDescriptor) => {
            const size = d.size as GPUExtent3DDict;
            return {
                descriptor: d,
                label: d.label ?? "",
                width: size.width,
                height: size.height ?? 1,
                depthOrArrayLayers: size.depthOrArrayLayers ?? 1,
                dimension: d.dimension ?? "2d",
                format: d.format,
                sampleCount: d.sampleCount ?? 1,
                mipLevelCount: d.mipLevelCount ?? 1,
                usage: d.usage,
                createView: () => ({}) as GPUTextureView,
                destroy: () => undefined,
            } as unknown as GPUTexture;
        },
        queue: { writeBuffer: () => undefined },
    } as unknown as GPUDevice;
    const eng = {
        canvas: { width: 800, height: 600 } as HTMLCanvasElement,
        msaaSamples: 1,
        drawCallCount: 0,
        maxDevicePixelRatio: Infinity,
        useHighPrecisionMatrix: false,
        useFloatingOrigin: false,
        _device: device,
        _context: { configure: () => undefined } as unknown as GPUCanvasContext,
        format: "bgra8unorm",
        _alphaMode: "opaque",
        _animFrameId: 0,
        _renderFn: null,
        _renderingContexts: [],
        _currentEncoder: {
            beginRenderPass: (d: GPURenderPassDescriptor) => {
                capture.descriptors.push(d);
                return pass;
            },
            copyTextureToTexture: (source: GPUImageCopyTexture, target: GPUImageCopyTexture, size: GPUExtent3DStrict) => {
                capture.copies.push({ source, target, size });
            },
        } as unknown as GPUCommandEncoder,
        scRT: {
            _colorTexture: { id: "swap-tex" },
            _colorView: { id: "swap" },
            _depthTexture: null,
            _depthView: null,
            _descriptor: { format: "bgra8unorm", samples: 1, size: { width: 800, height: 600 } },
            _width: 800,
            _height: 600,
            _eager: true,
        } as unknown as RenderTarget,
        _currentDelta: 0,
        _cbs: [],
    } as unknown as EngineContext;
    const _surfaces = [eng];
    Object.assign(eng, { engine: eng, surfaces: _surfaces, _surfaces });
    eng.scRT._engine = eng;
    return eng;
}

function makeOffscreenRT(format: GPUTextureFormat, width: number, height: number, sampleCount: 1 | 4 = 1) {
    return createRenderTarget({
        lbl: `rt-${format}-${width}x${height}-${sampleCount}`,
        format: format,
        samples: sampleCount,
        size: { width, height },
    });
}

function buildColor(rt: ReturnType<typeof makeOffscreenRT>, engine: EngineContext, mipLevelCount = 1, copyDestination = true, copySource = true): void {
    rt._engine = engine;
    const tex = engine._device.createTexture({
        size: { width: (rt._descriptor.size as { width: number }).width, height: (rt._descriptor.size as { height: number }).height },
        format: rt._descriptor.format!,
        sampleCount: rt._descriptor.samples,
        mipLevelCount,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | (copySource ? GPUTextureUsage.COPY_SRC : 0) | (copyDestination ? GPUTextureUsage.COPY_DST : 0),
    });
    rt._colorTexture = tex;
    rt._colorView = tex.createView();
    const size = rt._descriptor.size as { width: number; height: number };
    rt._width = size.width;
    rt._height = size.height;
}

describe("CopyToTextureTask", () => {
    it("presents a borrowed target to the auxiliary surface's current view, not the primary or recorded swapchain", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const swap = { ...engine.scRT, _colorView: {} as GPUTextureView };
        const surface = { engine, scRT: swap, format: "rgba8unorm" } as SurfaceContext;
        engine._surfaces.push(surface);
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        buildColor(source, engine);
        const bind = vi.spyOn(engine._device, "createBindGroup");
        const task = presentRenderTarget(surface, source);
        task.record();
        const nextView = { label: "next auxiliary swapchain" } as GPUTextureView;
        swap._colorView = nextView;
        expect(task.execute!()).toBe(1);
        expect(Array.from(capture.descriptors[0]!.colorAttachments)[0]!.view).toBe(nextView);
        expect(capture.viewports).toEqual([]);
        expect(bind).toHaveBeenCalledOnce();
        buildColor(source, engine);
        task.execute!();
        expect(bind).toHaveBeenCalledTimes(2);
        expect(Array.from(bind.mock.lastCall![0].entries)[0]!.resource).toBe(source._colorView);
        task.dispose();
        expect(source._colorTexture).not.toBeNull();
        expect(() => presentRenderTarget(surface, engine.scRT)).toThrow("offscreen");
    });

    it("rejects a foreign eager source without mutating its owner or attachments", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const owner = makeMockEngine(capture);
        const other = makeMockEngine(capture);
        const { rt, texture } = createSurfaceRenderTargetTexture(owner, { format: "rgba8unorm", samples: 1, size: owner });
        const original = texture.texture;
        const view = texture.view;

        expect(() => presentRenderTarget(other, rt).record()).toThrow("foreign owning engine");
        expect(rt._engine).toBe(owner);
        expect(rt._colorTexture).toBe(original);
        expect(rt._colorView).toBe(view);
        expect(presentRenderTarget(owner, rt).execute!()).toBe(1);
    });

    it("uses the encoder-copy fast path when source/target match", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const target = makeOffscreenRT("rgba8unorm", 64, 32);
        buildColor(source, engine);
        buildColor(target, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(0);
        expect(capture.copies).toHaveLength(1);
        expect(capture.copies[0]!.source.texture).toBe(source._colorTexture);
        expect(capture.copies[0]!.source.mipLevel).toBe(0);
        expect(capture.copies[0]!.target).toEqual({ texture: target._colorTexture });
        expect(capture.copies[0]!.size).toEqual({ width: 64, height: 32 });
        expect(capture.descriptors).toHaveLength(0);
        expect(capture.draws).toBe(0);
    });

    it.each([
        { layer: 5, mipLevel: 1, lodLevel: 0 },
        { layer: 5, mipLevel: 0, lodLevel: 0 },
        { layer: 0, mipLevel: 1, lodLevel: 0 },
        { layer: 0, mipLevel: 0, lodLevel: 0 },
        { layer: 5, mipLevel: 1, lodLevel: 2 },
    ])("copies into wrapper layer $layer mip $mipLevel from source LOD $lodLevel", ({ layer, mipLevel, lodLevel }) => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine);
        const width = 256 >> mipLevel;
        const height = 128 >> mipLevel;
        const source = makeOffscreenRT("rgba16float", width << lodLevel, height << lodLevel);
        buildColor(source, engine, lodLevel + 1);
        const tiles = createTexture2DArray(engine, 256, 128, 8, { format: "rgba16float" });
        const target = createTextureRenderTarget(tiles, { layer, mipLevel });
        const view = target._colorView;
        const destroy = vi.spyOn(tiles.texture, "destroy");
        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target, lodLevel }, engine, scene);

        for (let record = 0; record < 2; record++) {
            task.record();
            expect(task.execute!()).toBe(0);
            expect(capture.copies[record]).toEqual({
                source: { texture: source._colorTexture, mipLevel: lodLevel },
                target: { texture: tiles.texture, mipLevel, origin: { x: 0, y: 0, z: layer } },
                size: { width, height },
            });
        }
        expect(capture.copies).toHaveLength(2);
        expect(capture.descriptors).toHaveLength(0);
        expect(capture.pipelines).toHaveLength(0);
        expect(capture.draws).toBe(0);
        task.dispose();
        expect(target._colorTexture).toBe(tiles.texture);
        expect(target._colorView).toBe(view);
        expect(destroy).not.toHaveBeenCalled();
        expect(releaseTexture(tiles)).toBe(false);
        disposeRenderTarget(target);
        disposeRenderTarget(target);
        expect(destroy).toHaveBeenCalledTimes(1);
        disposeRenderTarget(source);
    });

    it.each([
        { layer: 5, mipLevel: 1, lodLevel: 0 },
        { layer: 5, mipLevel: 0, lodLevel: 0 },
        { layer: 0, mipLevel: 1, lodLevel: 0 },
        { layer: 0, mipLevel: 0, lodLevel: 0 },
        { layer: 5, mipLevel: 1, lodLevel: 2 },
        { layer: 5, mipLevel: 1, lodLevel: 99 },
    ])("copies from wrapper layer $layer mip $mipLevel at view-relative LOD $lodLevel", ({ layer, mipLevel, lodLevel }) => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine);
        // The array factory does not request COPY_SRC; model a copy-capable source allocation.
        const createTexture = engine._device.createTexture.bind(engine._device);
        const copySource = vi
            .spyOn(engine._device, "createTexture")
            .mockImplementation((descriptor) => createTexture({ ...descriptor, usage: descriptor.usage | GPUTextureUsage.COPY_SRC }));
        const tiles = createTexture2DArray(engine, 256, 128, 8, { format: "rgba16float" });
        copySource.mockRestore();
        const createView = vi.spyOn(tiles.texture, "createView");
        const source = createTextureRenderTarget(tiles, { layer, mipLevel });
        const width = 256 >> mipLevel;
        const height = 128 >> mipLevel;
        const target = makeOffscreenRT("rgba16float", width, height);
        buildColor(target, engine);
        const view = source._colorView;
        const destroy = vi.spyOn(tiles.texture, "destroy");
        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target, lodLevel }, engine, scene);
        try {
            expect(createView).toHaveBeenLastCalledWith({ dimension: "2d", baseArrayLayer: layer, arrayLayerCount: 1, baseMipLevel: mipLevel, mipLevelCount: 1 });
            for (let record = 0; record < 2; record++) {
                task.record();
                expect(task.execute!()).toBe(0);
                expect(capture.copies[record]).toEqual({
                    source: { texture: tiles.texture, mipLevel, origin: { x: 0, y: 0, z: layer } },
                    target: { texture: target._colorTexture },
                    size: { width, height },
                });
            }
            expect(capture.descriptors).toHaveLength(0);
            expect(capture.pipelines).toHaveLength(0);
            expect(capture.draws).toBe(0);
            task.dispose();
            expect(source._colorView).toBe(view);
            expect(source._colorSubresource).toEqual({ layer, mipLevel });
            expect(destroy).not.toHaveBeenCalled();
        } finally {
            task.dispose();
            disposeRenderTarget(source);
            releaseTexture(tiles);
            disposeRenderTarget(target);
        }
        expect(destroy).toHaveBeenCalledTimes(1);
    });

    it("samples the selected source wrapper view when its dimensions require a blit", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine);
        const tiles = createTexture2DArray(engine, 256, 128, 8, { format: "rgba16float" });
        const source = createTextureRenderTarget(tiles, { layer: 5, mipLevel: 1 });
        const target = makeOffscreenRT("rgba16float", 64, 32);
        buildColor(target, engine);
        const createBindGroup = vi.spyOn(engine._device, "createBindGroup");
        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target, lodLevel: 1 }, engine, scene);
        try {
            task.record();
            expect(task.execute!()).toBe(1);
            expect(capture.copies).toHaveLength(0);
            const entries = Array.from(createBindGroup.mock.calls[0]![0].entries);
            expect(entries.find((entry) => entry.binding === 0)!.resource).toBe(source._colorView);
        } finally {
            task.dispose();
            disposeRenderTarget(source);
            releaseTexture(tiles);
            disposeRenderTarget(target);
        }
    });

    it("synchronizes sampled eager source and target textures before recording", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const target = makeOffscreenRT("rgba8unorm", 64, 32);
        buildColor(source, engine);
        buildColor(target, engine);
        source._eager = true;
        target._eager = true;
        source._syncEager = vi.fn();
        target._syncEager = vi.fn();
        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target }, engine, scene);

        task.record();

        expect(source._syncEager).toHaveBeenCalledWith(engine);
        expect(target._syncEager).toHaveBeenCalledWith(engine);
    });

    it("falls back to the blit path when the target was not created as a copy destination", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const target = makeOffscreenRT("rgba8unorm", 64, 32);
        buildColor(source, engine);
        buildColor(target, engine, 1, false);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(1);
        expect(capture.copies).toHaveLength(0);
        expect(capture.draws).toBe(1);
    });

    it("falls back to the blit path when the source was not created as a copy source", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const target = makeOffscreenRT("rgba8unorm", 64, 32);
        buildColor(source, engine, 1, true, false);
        buildColor(target, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(1);
        expect(capture.copies).toHaveLength(0);
        expect(capture.draws).toBe(1);
    });

    it("auto-builds the target with COPY_DST and uses the encoder-copy path", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const target = createRenderTarget({
            lbl: "copy-destination",
            format: "rgba8unorm",
            samples: 1,
            size: { width: 64, height: 32 },
        });
        buildColor(source, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(target._colorTexture!.usage & GPUTextureUsage.COPY_DST).toBe(GPUTextureUsage.COPY_DST);
        expect(drawCount).toBe(0);
        expect(capture.copies).toHaveLength(1);
        expect(capture.draws).toBe(0);
    });

    it("rebuilds and disposes an owned target across the frame-graph lifecycle", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const target = createRenderTarget({
            lbl: "owned-copy-destination",
            format: "rgba8unorm",
            samples: 1,
            size: { width: 64, height: 32 },
        });
        buildColor(source, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target, ownsTargetTexture: true }, engine, scene);
        task.record();
        const firstTexture = target._colorTexture;
        task.record();

        expect(target._colorTexture).not.toBe(firstTexture);
        task.dispose();
        expect(target._colorTexture).toBeNull();
        expect(target._colorView).toBeNull();
    });

    it("disposes the previous owned target when targetTexture changes before a rebuild", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const firstTarget = makeOffscreenRT("rgba8unorm", 64, 32);
        const secondTarget = makeOffscreenRT("rgba8unorm", 64, 32);
        buildColor(source, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: firstTarget, ownsTargetTexture: true }, engine, scene);
        task.record();
        task.targetTexture = secondTarget;
        task.record();

        expect(firstTarget._colorTexture).toBeNull();
        expect(firstTarget._colorView).toBeNull();
        expect(secondTarget._colorTexture).not.toBeNull();

        task.dispose();
        expect(secondTarget._colorTexture).toBeNull();
        expect(secondTarget._colorView).toBeNull();
    });

    it("falls back to the blit path when a viewport is supplied", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const target = makeOffscreenRT("rgba8unorm", 64, 32);
        buildColor(source, engine);
        buildColor(target, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target, viewport: { x: 0.25, y: 0.75, width: 0.25, height: 0.25 } }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(1);
        expect(capture.copies).toHaveLength(0);
        expect(capture.descriptors).toHaveLength(1);
        expect(capture.draws).toBe(1);
        // All RTs render upright (row 0 = top of scene), so the BJS-space viewport
        // (y=0 = bottom of target) is converted to pixel-y-top for both offscreen
        // and swapchain targets:
        // x = floor(0.25*64) = 16; yTop = floor(0.75*32) = 24;
        // w = floor(0.50*64) - 16 = 16; h = floor(1.00*32) - 24 = 8;
        // y = h - yTop - vh = 32 - 24 - 8 = 0.
        expect(capture.viewports[0]).toEqual({ x: 16, y: 0, w: 16, h: 8 });
        expect(capture.scissors[0]).toEqual({ x: 16, y: 0, w: 16, h: 8 });
    });

    it("falls back to the blit path when format or size differ", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba16float", 64, 32);
        const target = makeOffscreenRT("bgra8unorm", 64, 32);
        buildColor(source, engine);
        buildColor(target, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(1);
        expect(capture.copies).toHaveLength(0);
        expect(capture.descriptors).toHaveLength(1);
    });

    it("falls back to the blit path when source and target sampleCount differ", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32, 4);
        const target = makeOffscreenRT("rgba8unorm", 64, 32);
        buildColor(source, engine);
        buildColor(target, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(1);
        expect(capture.copies).toHaveLength(0);
        expect(capture.draws).toBe(1);
        // Pipeline's multisample count must match the (single-sampled) target.
        const pipeline = capture.pipelines.at(-1)!;
        expect(pipeline.multisample?.count ?? 1).toBe(1);
    });

    it("falls back to the blit path when source and target are both MSAA", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32, 4);
        const target = makeOffscreenRT("rgba8unorm", 64, 32, 4);
        buildColor(source, engine);
        buildColor(target, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(1);
        expect(capture.copies).toHaveLength(0);
        expect(capture.draws).toBe(1);
        expect(capture.pipelines.at(-1)!.multisample?.count).toBe(4);
    });

    it("falls back to the blit path with a single-sample source and MSAA target", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const target = makeOffscreenRT("rgba8unorm", 64, 32, 4);
        buildColor(source, engine);
        buildColor(target, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(1);
        // Pipeline's multisample count must match the MSAA target.
        const pipeline = capture.pipelines.at(-1)!;
        expect(pipeline.multisample?.count).toBe(4);
    });

    it("blits to the swapchain view when target is the engine scRT", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("bgra8unorm", 64, 32);
        const swapTarget = engine.scRT;
        buildColor(source, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: swapTarget }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(1);
        const desc = capture.descriptors[0]!;
        const att = (desc.colorAttachments as GPURenderPassColorAttachment[])[0]!;
        // sampleCount=1 scRT: view re-read from scRT._colorView per frame
        expect(att.view).toBe(engine.scRT._colorView);
    });

    it("rejects the engine scRT as a source because its texture changes every frame", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const target = makeOffscreenRT("bgra8unorm", 64, 32);

        const task = createCopyToTextureTask({ sourceTexture: engine.scRT, targetTexture: target }, engine, scene);

        expect(() => task.record()).toThrow(/sourceTexture cannot be the engine scRT/);
    });

    it("exposes targetTexture as outputTexture", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const target = makeOffscreenRT("rgba8unorm", 64, 32);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target }, engine, scene);
        expect(task.outputTexture).toBe(target);
    });

    it("falls back to the blit path when lodLevel'd source mip size doesn't match target", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const target = makeOffscreenRT("rgba8unorm", 64, 32);
        buildColor(source, engine);
        buildColor(target, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target, lodLevel: 2 }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(1);
        expect(capture.copies).toHaveLength(0);
    });

    it("uses the encoder-copy fast path with lodLevel > 0 when the source mip size matches the target", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const target = makeOffscreenRT("rgba8unorm", 16, 8);
        buildColor(source, engine, 4);
        buildColor(target, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target, lodLevel: 2 }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(0);
        expect(capture.copies).toHaveLength(1);
        expect(capture.copies[0]!.source.texture).toBe(source._colorTexture);
        expect(capture.copies[0]!.source.mipLevel).toBe(2);
        expect(capture.copies[0]!.target.texture).toBe(target._colorTexture);
        expect(capture.copies[0]!.size).toEqual({ width: 16, height: 8 });
        expect(capture.pipelines).toHaveLength(0);
    });

    it("falls back to the blit path when lodLevel is out of source mip range", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 16, 8);
        const target = makeOffscreenRT("rgba8unorm", 16, 8);
        buildColor(source, engine, 1);
        buildColor(target, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target, lodLevel: 1 }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(1);
        expect(capture.copies).toHaveLength(0);
    });

    it("hardware-resolves MSAA source into resolveTexture via a draw-less render pass", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32, 4);
        const resolve = makeOffscreenRT("rgba8unorm", 64, 32, 1);
        buildColor(source, engine);
        buildColor(resolve, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, resolveTexture: resolve }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(0);
        expect(capture.copies).toHaveLength(0);
        expect(capture.descriptors).toHaveLength(1);
        expect(capture.pipelines).toHaveLength(0);
        expect(capture.draws).toBe(0);

        const att = (capture.descriptors[0]!.colorAttachments as GPURenderPassColorAttachment[])[0]!;
        expect(att.view).toBe(source._colorView);
        expect(att.resolveTarget).toBe(resolve._colorView);
        expect(att.loadOp).toBe("load");
        expect(att.storeOp).toBe("store");

        expect(task.outputTexture).toBe(resolve);
    });

    it("hardware-resolves MSAA source into the scRT resolveTexture, re-reading the swap view per frame", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("bgra8unorm", 64, 32, 4);
        const swap = engine.scRT;
        buildColor(source, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, resolveTexture: swap }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(0);
        const att = (capture.descriptors[0]!.colorAttachments as GPURenderPassColorAttachment[])[0]!;
        expect(att.view).toBe(source._colorView);
        expect(att.resolveTarget).toBe(engine.scRT._colorView);
    });

    it("rejects resolveTexture when the source is single-sampled", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const resolve = makeOffscreenRT("rgba8unorm", 64, 32);
        buildColor(source, engine);
        buildColor(resolve, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, resolveTexture: resolve }, engine, scene);
        expect(() => task.record()).toThrow(/multisampled sourceTexture/);
    });

    it("rejects resolveTexture when source/resolve dimensions mismatch", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32, 4);
        const resolve = makeOffscreenRT("rgba8unorm", 32, 16);
        buildColor(source, engine);
        buildColor(resolve, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, resolveTexture: resolve }, engine, scene);
        expect(() => task.record()).toThrow(/matching dimensions/);
    });

    it("throws when neither targetTexture nor resolveTexture is provided", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);

        expect(() => createCopyToTextureTask({ sourceTexture: source }, engine, scene)).toThrow(/targetTexture or resolveTexture/);
    });

    it("blits to MSAA target and end-of-pass resolves into the SS resolveTexture", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const target = makeOffscreenRT("rgba8unorm", 64, 32, 4);
        const resolve = makeOffscreenRT("rgba8unorm", 64, 32, 1);
        buildColor(source, engine);
        buildColor(target, engine);
        buildColor(resolve, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target, resolveTexture: resolve }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        // Blit still draws (1 fullscreen triangle), and the resolve fires at end-of-pass.
        expect(drawCount).toBe(1);
        expect(capture.draws).toBe(1);
        expect(capture.copies).toHaveLength(0);
        expect(capture.descriptors).toHaveLength(1);

        const att = (capture.descriptors[0]!.colorAttachments as GPURenderPassColorAttachment[])[0]!;
        expect(att.view).toBe(target._colorView);
        expect(att.resolveTarget).toBe(resolve._colorView);

        // The pipeline's multisample count must match the MSAA target.
        const pipeline = capture.pipelines.at(-1)!;
        expect(pipeline.multisample?.count).toBe(4);

        // outputTexture should expose the (post-resolve) single-sample texture.
        expect(task.outputTexture).toBe(resolve);
    });

    it("blits to MSAA target and end-of-pass resolves into the scRT resolveTexture", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("bgra8unorm", 64, 32);
        const target = makeOffscreenRT("bgra8unorm", 64, 32, 4);
        const swap = engine.scRT;
        buildColor(source, engine);
        buildColor(target, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target, resolveTexture: swap }, engine, scene);
        task.record();
        const drawCount = task.execute!();

        expect(drawCount).toBe(1);
        const att = (capture.descriptors[0]!.colorAttachments as GPURenderPassColorAttachment[])[0]!;
        expect(att.view).toBe(target._colorView);
        expect(att.resolveTarget).toBe(engine.scRT._colorView);
    });

    it("rejects targetTexture+resolveTexture when target is single-sampled", () => {
        const capture: BeginPassCapture = { descriptors: [], viewports: [], scissors: [], draws: 0, copies: [], pipelines: [] };
        const engine = makeMockEngine(capture);
        const scene = createSceneContext(engine) as SceneContext;
        const source = makeOffscreenRT("rgba8unorm", 64, 32);
        const target = makeOffscreenRT("rgba8unorm", 64, 32, 1);
        const resolve = makeOffscreenRT("rgba8unorm", 64, 32, 1);
        buildColor(source, engine);
        buildColor(target, engine);
        buildColor(resolve, engine);

        const task = createCopyToTextureTask({ sourceTexture: source, targetTexture: target, resolveTexture: resolve }, engine, scene);
        expect(() => task.record()).toThrow(/multisampled targetTexture/);
    });
});
