import { describe, expect, it, vi } from "vitest";

import { createArcRotateCamera } from "../../../packages/babylon-lite/src/camera/arc-rotate.js";
import { getViewMatrix } from "../../../packages/babylon-lite/src/camera/camera.js";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine.js";
import { buildRenderTarget, createRenderTarget } from "../../../packages/babylon-lite/src/engine/render-target.js";
import type { DepthPyramid } from "../../../packages/babylon-lite/src/frame-graph/depth-pyramid.js";
import type { EnvironmentTextures } from "../../../packages/babylon-lite/src/loader-env/load-env.js";
import { createScreenSpaceReflectionTask, type ScreenSpaceReflectionTaskConfig } from "../../../packages/babylon-lite/src/post-process/screen-space-reflections.js";
import {
    enableScreenSpaceReflectionReducedResolution,
    screenSpaceReflectionUpsampleWGSL,
} from "../../../packages/babylon-lite/src/post-process/screen-space-reflections-reduced-resolution.js";
import { screenSpaceReflectionFilterWGSL, screenSpaceReflectionWGSL, SSR_UNIFORM_FLOATS } from "../../../packages/babylon-lite/src/post-process/screen-space-reflection-wgsl.js";
import type { CubeTexture } from "../../../packages/babylon-lite/src/texture/cube-texture.js";
import type { Texture2D } from "../../../packages/babylon-lite/src/texture/texture-2d.js";

function makeDevice() {
    const pass = {
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        draw: vi.fn(),
        end: vi.fn(),
    };
    const encoder = { beginRenderPass: vi.fn(() => pass) };
    const device = {
        features: new Set<string>(),
        createTexture: vi.fn((descriptor: GPUTextureDescriptor) => {
            const size = descriptor.size as GPUExtent3DDict;
            return {
                label: descriptor.label,
                width: size.width,
                height: size.height ?? 1,
                depthOrArrayLayers: size.depthOrArrayLayers ?? 1,
                format: descriptor.format,
                sampleCount: descriptor.sampleCount ?? 1,
                mipLevelCount: descriptor.mipLevelCount ?? 1,
                createView: vi.fn((view?: GPUTextureViewDescriptor) => ({ view, label: descriptor.label })),
                destroy: vi.fn(),
            } as unknown as GPUTexture;
        }),
        createSampler: vi.fn(() => ({}) as GPUSampler),
        createBuffer: vi.fn(() => ({ destroy: vi.fn() }) as unknown as GPUBuffer),
        createBindGroupLayout: vi.fn((descriptor: GPUBindGroupLayoutDescriptor) => descriptor as unknown as GPUBindGroupLayout),
        createBindGroup: vi.fn((descriptor: GPUBindGroupDescriptor) => descriptor as unknown as GPUBindGroup),
        createShaderModule: vi.fn((descriptor: GPUShaderModuleDescriptor) => descriptor as unknown as GPUShaderModule),
        createPipelineLayout: vi.fn((descriptor: GPUPipelineLayoutDescriptor) => descriptor as unknown as GPUPipelineLayout),
        createRenderPipeline: vi.fn((descriptor: GPURenderPipelineDescriptor) => descriptor as unknown as GPURenderPipeline),
        queue: { writeBuffer: vi.fn() },
    };
    return { device, encoder, pass };
}

/** A `nearestFarthest` pyramid as `createDepthPyramid` exposes it: half-size levels and the source depth it was built from;
 *  `resize` mints new wrappers like a resized depth target and the real pyramid. */
function fakePyramid(width: number, height: number) {
    const wrapper = (w: number, h: number, format: GPUTextureFormat): Texture2D =>
        ({
            texture: { format, width: w, height: h, destroy: vi.fn() } as unknown as GPUTexture,
            view: { pyramid: true } as unknown as GPUTextureView,
            sampler: {} as GPUSampler,
            width: w,
            height: h,
            _sampleType: "float",
        }) as Texture2D;
    const depth = (w: number, h: number): Texture2D =>
        ({
            texture: { format: "depth32float", width: w, height: h, destroy: vi.fn() } as unknown as GPUTexture,
            view: { depth: true } as unknown as GPUTextureView,
            sampler: {} as GPUSampler,
            width: w,
            height: h,
            _sampleType: "depth",
        }) as Texture2D;
    const pyramid = {
        format: "rg32float" as GPUTextureFormat,
        texture: wrapper(Math.max(1, width >> 1), Math.max(1, height >> 1), "rg32float"),
        width,
        height,
        source: depth(width, height) as Texture2D | null,
        mipCount: 5,
        build: vi.fn(),
        resize(w: number, h: number): void {
            pyramid.texture = wrapper(Math.max(1, w >> 1), Math.max(1, h >> 1), pyramid.format);
            pyramid.width = w;
            pyramid.height = h;
            pyramid.source = depth(w, h);
        },
        dispose: vi.fn(),
    };
    return pyramid;
}

function fixture(width = 33, height = 17) {
    const gpu = makeDevice();
    const engine = { _device: gpu.device, _currentEncoder: gpu.encoder } as unknown as EngineContext;
    const source = createRenderTarget({ lbl: "source", format: "rgba16float", samples: 1, size: { width, height } });
    const normal = createRenderTarget({ lbl: "normal", format: "rgba16float", samples: 1, size: { width, height } });
    const reflectivity = createRenderTarget({ lbl: "reflectivity", format: "rgba8unorm", samples: 1, size: { width, height } });
    const pyramid = fakePyramid(width, height);
    const camera = createArcRotateCamera(0, Math.PI / 3, 5, { x: 0, y: 0, z: 0 });
    const config: ScreenSpaceReflectionTaskConfig = {
        sourceTexture: source,
        depthPyramid: pyramid as unknown as DepthPyramid,
        normalTexture: normal,
        reflectivityTexture: reflectivity,
        camera,
    };
    function allocateInputs(): void {
        buildRenderTarget(source, engine);
        buildRenderTarget(normal, engine);
        buildRenderTarget(reflectivity, engine);
    }
    /** Replace the source color with a texture of `mips` levels, as a mipmapped render target holds. */
    function mipmapSource(mips: number, format: GPUTextureFormat = "rgba16float"): void {
        source._colorTexture = gpu.device.createTexture({ size: { width: source._width, height: source._height }, format, mipLevelCount: mips, usage: 0 });
    }
    const uniforms = (): Float32Array => gpu.device.queue.writeBuffer.mock.calls.at(-1)![2] as Float32Array;
    const bindGroups = (suffix: string): GPUBindGroupDescriptor[] =>
        gpu.device.createBindGroup.mock.calls.map(([descriptor]) => descriptor).filter((descriptor) => descriptor.label?.endsWith(suffix));
    const traceLayout = (): GPUBindGroupLayoutDescriptor =>
        gpu.device.createBindGroupLayout.mock.calls
            .map(([descriptor]) => descriptor)
            .filter((descriptor) => [...descriptor.entries].some((entry) => entry.binding === 5 && entry.sampler))
            .at(-1)!;
    return { ...gpu, engine, config, source, normal, reflectivity, pyramid, camera, allocateInputs, mipmapSource, uniforms, bindGroups, traceLayout };
}

const resourceOf = (group: GPUBindGroupDescriptor, binding: number): unknown => [...group.entries].find((entry) => entry.binding === binding)!.resource;

describe("SSR input/settings contract", () => {
    it("defers GPU allocation and exposes an owned radiance/confidence target", () => {
        const f = fixture();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        expect(f.device.createTexture).not.toHaveBeenCalled();
        expect(f.device.createBuffer).not.toHaveBeenCalled();
        expect(task.outputTexture._descriptor.format).toBe("rgba16float");
        expect(task.depthPyramid).toBe(f.pyramid);
        expect(task.maxSteps).toBe(128);
        expect(task.maxRoughness).toBe(0.6);
        expect(task.roughnessFadeStart).toBe(0.4);
        expect(task.roughnessBlur).toBe(1);
        expect([task.environment, task.environmentIntensity, task.environmentRotationY]).toEqual([null, 1, 0]);
        expect(task.outputTexture).not.toBe(f.source);
        expect(task._resolution).toBeNull();
        task.dispose();
    });

    it.each([
        { maxSteps: 0 },
        { maxSteps: 513 },
        { maxSteps: 1.5 },
        { maxDistance: 0 },
        { maxDistance: NaN },
        { maxDistance: 1e100 },
        { maxDistance: 1e-100 },
        { thickness: Infinity },
        { thickness: -1 },
        { bias: -0.1 },
        { edgeFade: 0.6 },
        { maxRoughness: 1.1 },
        { roughnessFadeStart: 0.2, maxRoughness: 0.1 },
        { roughnessBlur: -0.5 },
        { roughnessBlur: NaN },
        { roughnessBlur: 17 },
        { environmentIntensity: -1 },
        { environmentIntensity: NaN },
        { environmentRotationY: Infinity },
    ])("rejects invalid controls rather than silently clamping: %j", (controls) => {
        const f = fixture();
        expect(() => createScreenSpaceReflectionTask({ ...f.config, ...controls }, f.engine)).toThrow(/supported range/);
    });

    it("allows a zero-roughness hard cutoff and a disabled edge fade", () => {
        const f = fixture();
        const task = createScreenSpaceReflectionTask({ ...f.config, maxRoughness: 0, edgeFade: 0 }, f.engine);
        expect(task.roughnessFadeStart).toBe(0);
        task.dispose();
    });

    it("rejects display-format source color, packed normals, and multisampling", () => {
        const f = fixture();
        f.source._descriptor.format = "bgra8unorm";
        expect(() => createScreenSpaceReflectionTask(f.config, f.engine)).toThrow(/linear HDR/);
        f.source._descriptor.format = "rgba16float";
        f.normal._descriptor.format = "rgba8unorm";
        expect(() => createScreenSpaceReflectionTask(f.config, f.engine)).toThrow(/signed view normals/);
        f.normal._descriptor.format = "rgba16float";
        f.reflectivity._descriptor.samples = 4;
        expect(() => createScreenSpaceReflectionTask(f.config, f.engine)).toThrow(/single-sample/);
    });

    it("rejects partial camera viewports", () => {
        const f = fixture();
        f.camera.viewport = { x: 0, y: 0, width: 0.5, height: 1 };
        expect(() => createScreenSpaceReflectionTask(f.config, f.engine)).toThrow(/full camera viewport/);
    });

    it("requires allocated, same-sized inputs and rejects execution before recording", () => {
        const f = fixture();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        expect(() => task.execute?.()).toThrow(/record SSR/);
        expect(() => task.record()).toThrow(/producers before SSR/);
        f.allocateInputs();
        f.normal._width++;
        expect(() => task.record()).toThrow(/same nonzero dimensions/);
        task.dispose();
    });

    it("requires a nearest/farthest pyramid that matches the inputs once its own task has run", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        f.pyramid.format = "r32float";
        f.pyramid.resize(33, 17);
        expect(() => task.record()).toThrow(/nearestFarthest/);
        f.pyramid.format = "rg32float";
        // A render-target-driven pyramid task resizes the pyramid during the frame, after SSR is recorded.
        f.pyramid.resize(1, 1);
        task.record();
        expect(() => task.execute?.()).toThrow(/depthPyramid must match/);
        f.pyramid.resize(33, 17);
        expect(task.execute?.()).toBe(7);
        task.dispose();
    });

    it("rejects a mipmapped source the device cannot filter", () => {
        const f = fixture();
        f.source._descriptor.format = "rgba32float";
        f.allocateInputs();
        f.mipmapSource(6, "rgba32float");
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        expect(() => task.record()).toThrow(/filterable format/);
        f.device.features.add("float32-filterable");
        task.record();
        task.dispose();
    });
});

describe("SSR ownership and frame lifecycle", () => {
    it("reuses GPU state across records/frames and uploads the documented uniform layout", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        task.record();
        task.execute?.();
        const shaderCount = f.device.createShaderModule.mock.calls.length;
        const bindCount = f.device.createBindGroup.mock.calls.length;
        const textureCount = f.device.createTexture.mock.calls.length;
        task.record();
        task.execute?.();
        expect(f.device.createShaderModule.mock.calls.length).toBe(shaderCount);
        expect(f.device.createBindGroup.mock.calls.length).toBe(bindCount);
        expect(f.device.createTexture.mock.calls.length).toBe(textureCount);
        const data = f.uniforms();
        expect(data.length).toBe(SSR_UNIFORM_FLOATS);
        expect(Array.from(data.slice(32, 48))).toEqual(Array.from(getViewMatrix(f.camera) as ArrayLike<number>, (value) => Math.fround(value)));
        expect(Array.from(data.slice(48, 52))).toEqual([33, 17, 33, 17]);
        expect(data[53]).toBe(128);
        expect(data[59]).toBe(0);
        // Roughness cone scale, then no source mips to read; no environment.
        expect(Array.from(data.slice(60, 62))).toEqual([1, 0]);
        expect(Array.from(data.slice(64, 68))).toEqual([0, 0, 0, 0]);
        // Every reflective pixel is traced by default.
        expect(data[68]).toBe(0);
        task.minReflectance = 0.04;
        task.execute?.();
        expect(f.uniforms()[68]).toBe(Math.fround(0.04));
        task.minReflectance = 1.5;
        expect(() => task.record()).toThrow(/minReflectance is outside/);
        task.dispose();
    });

    it("reads a mipmapped source through a filterable binding, up to a capped LOD", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        task.record();
        task.execute?.();
        const plain = [...f.traceLayout().entries];
        expect([plain[4]!.texture!.sampleType, plain[5]!.sampler!.type]).toEqual(["unfilterable-float", "non-filtering"]);
        f.mipmapSource(6);
        task.execute?.();
        const mipmapped = [...f.traceLayout().entries];
        expect([mipmapped[4]!.texture!.sampleType, mipmapped[5]!.sampler!.type]).toEqual(["float", "filtering"]);
        expect(f.uniforms()[61]).toBe(5);
        f.mipmapSource(12);
        task.execute?.();
        expect(f.uniforms()[61]).toBe(8);
        task.dispose();
    });

    it("runs the receiver filter only while rough reflections are blurred", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        task.record();
        // Trace, 5 mip blits that downsample its radiance and spread together (33×17 → 6 levels), then the filter; the
        // depth pyramid and source mips are other tasks' work.
        expect(task.execute?.()).toBe(7);
        f.encoder.beginRenderPass.mockClear();
        task.roughnessBlur = 0;
        expect(task.execute?.()).toBe(1);
        expect(f.encoder.beginRenderPass).toHaveBeenCalledTimes(1);
        task.roughnessBlur = 1;
        task.maxRoughness = task.roughnessFadeStart = 0;
        expect(task.execute?.()).toBe(1);
        expect(f.pyramid.build).not.toHaveBeenCalled();
        task.dispose();
    });

    it("never allocates receiver-filter targets for mirror-only reflections", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask({ ...f.config, roughnessBlur: 0 }, f.engine);
        task.record();
        expect(task.execute?.()).toBe(1);
        expect(f.device.createTexture.mock.calls.some(([descriptor]) => descriptor.label?.endsWith("-lobe"))).toBe(false);
        expect(f.device.createShaderModule.mock.calls.some(([descriptor]) => descriptor.label?.endsWith("-filter"))).toBe(false);
        task.dispose();
    });

    it("filters rough reflections through mip chains of the trace radiance and spread, without a size cap", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        task.record();
        task.execute?.();
        const created = (suffix: string): GPUTextureDescriptor => f.device.createTexture.mock.calls.find(([descriptor]) => descriptor.label?.endsWith(suffix))![0];
        expect([created("-raw").format, created("-raw").mipLevelCount]).toEqual(["rgba16float", 6]);
        // The spread's mip means hold each footprint's traced coverage and mean lobe σ, which need float precision.
        expect([created("-spread").format, created("-spread").mipLevelCount]).toEqual(["rgba16float", 6]);
        expect(created("-lobe").mipLevelCount).toBe(1);
        // Receiver σ cap (half the output height) and the chains' coarsest level.
        expect(Array.from(f.uniforms().slice(62, 64))).toEqual([8.5, 5]);
        // Binomial downsampling: box levels read between texels show their grid and shimmer under camera motion.
        const blits = f.device.createShaderModule.mock.calls.filter(([descriptor]) => descriptor.label === "tent-mipmaps");
        expect(blits).toHaveLength(1);
        expect(String(blits[0]![0].code)).toContain("let d=.75/vec2f(textureDimensions(t));");
        // One pass per level downsamples both chains.
        const pair = f.device.createRenderPipeline.mock.calls.filter(([descriptor]) => descriptor.label === "tent-mipmaps");
        expect(pair.map(([descriptor]) => [descriptor.fragment!.entryPoint, descriptor.fragment!.targets.length])).toEqual([["fsPair", 2]]);
        task.dispose();
    });

    it.each(["source", "normal", "reflectivity"] as const)("refreshes trace bindings after same-size %s replacement", (input) => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        task.record();
        task.execute?.();
        const count = f.device.createBindGroup.mock.calls.length;
        buildRenderTarget(f[input], f.engine);
        task.execute?.();
        expect(f.device.createBindGroup.mock.calls.length).toBeGreaterThan(count);
        task.dispose();
    });

    it("rebinds the trace and the filter when the depth pyramid mints a new texture", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        task.record();
        task.execute?.();
        const count = f.device.createBindGroup.mock.calls.length;
        f.pyramid.resize(33, 17);
        task.execute?.();
        expect(f.device.createBindGroup.mock.calls.length).toBe(count + 2);
        task.dispose();
    });

    it("keeps the managed full-resolution output stable while resizing its attachments and the reduced target", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        enableScreenSpaceReflectionReducedResolution(task);
        task.record();
        const output = task.outputTexture;
        expect([output._width, output._height]).toEqual([33, 17]);
        const reduced = (): GPUTexture[] => f.device.createTexture.mock.results.map((result) => result.value as GPUTexture).filter((texture) => texture.label.endsWith("-reduced"));
        expect(reduced().map((texture) => [texture.width, texture.height])).toEqual([[17, 9]]);
        const oldTexture = output._colorTexture!;
        for (const target of [f.source, f.normal, f.reflectivity]) {
            target._descriptor.size = { width: 7, height: 3 };
            buildRenderTarget(target, f.engine);
        }
        f.pyramid.resize(7, 3);
        task.execute?.();
        expect(task.outputTexture).toBe(output);
        expect([output._width, output._height]).toEqual([7, 3]);
        expect(output._colorTexture).not.toBe(oldTexture);
        expect(oldTexture.destroy).toHaveBeenCalledOnce();
        expect(reduced().map((texture) => [texture.width, texture.height])).toEqual([
            [17, 9],
            [4, 2],
        ]);
        expect(reduced()[0]!.destroy).toHaveBeenCalledOnce();
        task.dispose();
        expect(reduced()[1]!.destroy).toHaveBeenCalledOnce();
    });

    it("traces and filters at half resolution, then upsamples into the full-resolution output, while enabled", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        const half = enableScreenSpaceReflectionReducedResolution(task);
        expect(enableScreenSpaceReflectionReducedResolution(task)).toBe(half);
        task.record();
        // Trace, 4 mip blits of the 17×9 chains, filter, upsample.
        expect(task.execute?.()).toBe(7);
        const created = (suffix: string): GPUTextureDescriptor => f.device.createTexture.mock.calls.find(([descriptor]) => descriptor.label?.endsWith(suffix))![0];
        expect([created("-raw").size, created("-raw").mipLevelCount]).toEqual([{ width: 17, height: 9 }, 5]);
        expect(Array.from(f.uniforms().slice(48, 52))).toEqual([33, 17, 17, 9]);
        expect(Array.from(f.uniforms().slice(62, 64))).toEqual([4.5, 4]);
        const upsample = f.bindGroups("-upsample").at(-1)!;
        expect([...upsample.entries].map((entry) => entry.binding)).toEqual([0, 1, 2, 3, 4, 6, 7]);
        const renderPasses = (): GPURenderPassDescriptor[] => (f.encoder.beginRenderPass.mock.calls as unknown as [GPURenderPassDescriptor][]).map(([descriptor]) => descriptor);
        expect([...renderPasses().at(-1)!.colorAttachments][0]!.view).toBe(task.outputTexture._colorView);
        // Mirror-only frames trace straight into the reduced target, then upsample.
        task.roughnessBlur = 0;
        expect(task.execute?.()).toBe(2);
        // Turned off, every pixel is traced again into the output and the reduced target is released.
        half.enabled = false;
        expect(task.execute?.()).toBe(1);
        expect(Array.from(f.uniforms().slice(48, 52))).toEqual([33, 17, 33, 17]);
        const reduced = f.device.createTexture.mock.results.map((result) => result.value as GPUTexture).find((texture) => texture.label.endsWith("-reduced"))!;
        expect(reduced.destroy).toHaveBeenCalledOnce();
        half.enabled = true;
        expect(task.execute?.()).toBe(2);
        // A quarter traces one ray per 4×4 pixels into a new reduced target, and only 0.5 or 0.25 are accepted.
        half.scale = 0.25;
        expect(task.execute?.()).toBe(2);
        expect(Array.from(f.uniforms().slice(48, 52))).toEqual([33, 17, 9, 5]);
        const reducedSizes = f.device.createTexture.mock.results.map((result) => result.value as GPUTexture).filter((texture) => texture.label.endsWith("-reduced"));
        expect([reducedSizes.at(-1)!.width, reducedSizes.at(-1)!.height]).toEqual([9, 5]);
        half.scale = 0.3 as 0.25;
        expect(() => task.execute?.()).toThrow(/scale must be 0.5 or 0.25/);
        half.scale = 0.5;
        // Disabled output clears the full-resolution target once.
        f.encoder.beginRenderPass.mockClear();
        task.enabled = false;
        expect(task.execute?.()).toBe(0);
        expect([...renderPasses()[0]!.colorAttachments][0]!.view).toBe(task.outputTexture._colorView);
        task.dispose();
    });

    it("rejects a non-finite camera projection at the upload boundary", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        task.record();
        f.camera.fov = NaN;
        expect(() => task.execute?.()).toThrow(/camera projection/);
        task.dispose();
    });

    it("clears disabled output once, skips tracing, and resumes without recompiling", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        task.record();
        task.execute?.();
        f.encoder.beginRenderPass.mockClear();
        f.pass.draw.mockClear();
        const shaderCount = f.device.createShaderModule.mock.calls.length;
        task.enabled = false;
        expect(task.execute?.()).toBe(0);
        expect(task.execute?.()).toBe(0);
        expect(f.encoder.beginRenderPass).toHaveBeenCalledOnce();
        expect(f.pass.draw).not.toHaveBeenCalled();
        task.enabled = true;
        expect(task.execute?.()).toBeGreaterThan(1);
        expect(f.pass.draw).toHaveBeenCalled();
        expect(f.device.createShaderModule.mock.calls.length).toBe(shaderCount);
        task.maxSteps = NaN;
        expect(() => task.execute?.()).toThrow(/maxSteps/);
        task.dispose();
    });

    it("clears a disabled output without reading the depth pyramid, which its disabled producer may leave unbuilt or stale", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        task.record();
        task.enabled = false;
        f.pyramid.source = null;
        expect(task.execute?.()).toBe(0);
        // A resize while disabled resizes the output even though the pyramid keeps its previous size.
        for (const target of [f.source, f.normal, f.reflectivity]) {
            target._descriptor.size = { width: 7, height: 3 };
            buildRenderTarget(target, f.engine);
        }
        expect(task.execute?.()).toBe(0);
        expect([task.outputTexture._width, task.outputTexture._height]).toEqual([7, 3]);
        // Re-enabled, the trace requires this frame's pyramid again.
        task.enabled = true;
        expect(() => task.execute?.()).toThrow(/depthPyramid must match/);
        f.pyramid.resize(7, 3);
        expect(task.execute?.()).toBeGreaterThan(1);
        task.dispose();
    });

    it("keeps the receiver filter's targets only while frames blur, and reallocates them at a new traced size", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        task.record();
        const raws = (): GPUTexture[] => f.device.createTexture.mock.results.map((result) => result.value as GPUTexture).filter((texture) => texture.label.endsWith("-raw"));
        task.execute?.();
        expect(raws()).toHaveLength(1);
        task.roughnessBlur = 0;
        expect(task.execute?.()).toBe(1);
        expect(raws()[0]!.destroy).toHaveBeenCalledOnce();
        task.roughnessBlur = 1;
        task.execute?.();
        expect(raws()).toHaveLength(2);
        task.enabled = false;
        task.execute?.();
        expect(raws()[1]!.destroy).toHaveBeenCalledOnce();
        task.enabled = true;
        task.execute?.();
        // A resize reallocates them at the new traced size.
        for (const target of [f.source, f.normal, f.reflectivity]) {
            target._descriptor.size = { width: 7, height: 3 };
            buildRenderTarget(target, f.engine);
        }
        f.pyramid.resize(7, 3);
        task.execute?.();
        expect(raws()[2]!.destroy).toHaveBeenCalledOnce();
        expect(raws().map((texture) => [texture.width, texture.height])).toEqual([
            [33, 17],
            [33, 17],
            [33, 17],
            [7, 3],
        ]);
        task.dispose();
    });

    it("recreates owned resources after device replacement and never disposes borrowed inputs", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        task.record();
        task.execute?.();
        const oldOutput = task.outputTexture._colorTexture!;
        const replacement = makeDevice();
        f.engine._device = replacement.device as unknown as GPUDevice;
        f.allocateInputs();
        const borrowed = [f.source._colorTexture!, f.normal._colorTexture!, f.reflectivity._colorTexture!, f.pyramid.texture.texture];
        task.execute?.();
        expect(oldOutput.destroy).toHaveBeenCalledOnce();
        // Tracer, receiver filter and the binomial mip blit.
        expect(replacement.device.createShaderModule).toHaveBeenCalledTimes(3);
        expect(task.outputTexture._colorTexture).not.toBe(oldOutput);
        task.dispose();
        task.dispose();
        for (const texture of borrowed) {
            expect(texture.destroy).not.toHaveBeenCalled();
        }
        expect(f.pyramid.dispose).not.toHaveBeenCalled();
        expect(() => task.record()).toThrow(/disposed/);
        expect(() => task.execute?.()).toThrow(/disposed/);
    });
});

describe("SSR environment fallback", () => {
    it("binds an empty cube and disables the lookup without an environment", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask({ ...f.config, environmentIntensity: 2 }, f.engine);
        task.record();
        task.execute?.();
        const empty = f.device.createTexture.mock.calls.find(([descriptor]) => descriptor.label?.endsWith("-no-environment"))![0];
        expect(empty.size).toEqual({ width: 1, height: 1, depthOrArrayLayers: 6 });
        for (const group of [f.bindGroups("-inputs").at(-1)!, f.bindGroups("-filter").at(-1)!]) {
            expect(resourceOf(group, 6)).toEqual({ view: { dimension: "cube" }, label: empty.label });
        }
        expect(f.uniforms()[66]).toBe(0);
        task.dispose();
    });

    it("reads an environment's LOD mapping, intensity and rotation, and swaps environments without recompiling", () => {
        const f = fixture();
        f.allocateInputs();
        const task = createScreenSpaceReflectionTask(f.config, f.engine);
        task.record();
        task.execute?.();
        const shaderCount = f.device.createShaderModule.mock.calls.length;
        const textures = {
            specularCubeView: { cube: 1 } as unknown as GPUTextureView,
            cubeSampler: { sampler: 1 } as unknown as GPUSampler,
            lodGenerationScale: 0.75,
            lodGenerationOffset: 0.5,
        } as EnvironmentTextures;
        task.environment = textures;
        task.environmentIntensity = 1.5;
        task.environmentRotationY = 0.25;
        task.execute?.();
        for (const group of [f.bindGroups("-inputs").at(-1)!, f.bindGroups("-filter").at(-1)!]) {
            expect([resourceOf(group, 6), resourceOf(group, 7)]).toEqual([textures.specularCubeView, textures.cubeSampler]);
        }
        expect(Array.from(f.uniforms().slice(64, 68))).toEqual([0.75, 0.5, 1.5, 0.25]);
        // A prefiltered CubeTexture is read with Babylon.js's default mapping (scale 0.8, no offset).
        const cube = { _texture: {}, _view: { cube: 2 }, _sampler: { sampler: 2 } } as unknown as CubeTexture;
        task.environment = cube;
        task.execute?.();
        expect(resourceOf(f.bindGroups("-inputs").at(-1)!, 6)).toBe(cube._view);
        expect(Array.from(f.uniforms().slice(64, 66))).toEqual([Math.fround(0.8), 0]);
        task.environment = null;
        task.execute?.();
        expect(f.uniforms()[66]).toBe(0);
        expect(f.device.createShaderModule.mock.calls.length).toBe(shaderCount);
        task.dispose();
    });
});

describe("SSR shader contract", () => {
    it("uses bounded hierarchical traversal with NPOT cell bounds, explicit-LOD source mips and no temporal/compositing code", () => {
        const code = screenSpaceReflectionWGSL();
        expect(code).toContain("iteration<u32(ssr.trace.y)");
        expect(code).toContain("textureNumLevels(ssrHiZ)");
        // Level sizes and cells by shifts (the pyramid's mip 0 matches the inputs); the last cell of an odd-sized level
        // reaches the screen edge.
        expect(code).toContain("max(vec2i(ssr.dimensions.xy)>>vec2u(u32(mip)),vec2i(1))");
        expect(code).toContain("ssrBaseCoord(p)>>vec2u(u32(mip))");
        expect(code).toContain("select(vec2f(cell+1)*texel,vec2f(1),cell==size-1)");
        expect(code).not.toContain("textureDimensions(ssrHiZ");
        expect(code).toContain("mip=min(climb,lastMip)");
        expect(code).not.toContain("history");
        // Binomial mips read trilinearly blur by σ ≈ 0.62·2^lod; without mips the receiver filter takes the whole lobe.
        expect(code).toContain("lod=min(log2(max(sigma,1e-6)*1.6),ssr.blur.y)");
        expect(code).toContain("textureSampleLevel(ssrColor,ssrColorSampler");
        expect(code).toContain("select(0.0,0.49*across*across,ssr.blur.y>0)");
        // GGX as a core + tail mixture with source mips; the single median-matched Gaussian without them.
        expect(code).toContain("mix(ssrSourceAt(coord,sigma*4.19),ssrSourceAt(coord,sigma),0.61)");
        expect(code).toContain("select(1.7,1.22,ssr.blur.y>0)*alpha*ssr.blur.x");
        // The hit distance, which sizes the lobe, is where the ray crosses the texel's plane rather than where it enters
        // the texel: per-texel hit distances would step the receiver filter's σ between rows.
        // Perspective-correct: the plane distance times the homogeneous w is linear in the screen-space parameter.
        expect(code).toContain("let u0=s0*(ray[0].w+ray[1].w*t0);");
        expect(code).toContain("tHit=mix(t0,t1,saturate(u0/select(u0-u1,1e-12,abs(u0-u1)<1e-12)));");
        expect(code).toContain("let hit=ssrRayView(ray,texelHit.y);");
        // Implicit derivatives are invalid in the loop.
        expect(code).not.toContain("textureSample(");
        expect(code).not.toContain("fresnel");
        // Pixels the roughness fade hides, or below minReflectance, are not traced; confidence fades in up to twice it.
        expect(code).toContain("let fade=ssrTraceFade(reflectivity,dot(n,-incident));");
        expect(code).toContain("fade*=saturate((f0+(1-f0)*pow(1-saturate(nDotV),5.0))/ssr.reflectance.x-1);");
        // The trace returns the hit's own confidence and the receiver's fade separately: the mirror path applies the fade,
        // the blurred path writes unfaded signals for the filter, which applies each pixel's fade once.
        expect(code).toContain("vec4f(ssrHitColor(cell,hit,travelled,angle,cosine),texelHit.x)");
        expect(code).toContain("let confidence=max(result.color.a,0)*result.fade;");
        expect(screenSpaceReflectionFilterWGSL()).toContain("let fade=ssrTraceFade(textureLoad(ssrReflectivity,ssrInputCoord(c),0),dot(n,-ssrIncident(p.xyz)));");
        expect(screenSpaceReflectionFilterWGSL()).toContain("let confidence=clamp(filtered.a,0,1)*fade;");
        expect(SSR_UNIFORM_FLOATS * 4).toBe(288);
    });

    it("resolves missing confidence to the environment at the GGX LOD in the final pass of both paths", () => {
        for (const code of [screenSpaceReflectionWGSL(), screenSpaceReflectionFilterWGSL()]) {
            expect(code).toContain("if(ssr.environment.z<=0){return vec3f(0);}");
            expect(code).toContain("log2(max(f32(textureDimensions(ssrEnvironment).x)*alpha,1e-6))*ssr.environment.x+ssr.environment.y");
            // Rough lobes are looked up along their dominant direction, the mirror direction at roughness 0.
            expect(code).toContain("let r=(vec4f(ssrDominantDirection(n,incident,alpha),0)*ssr.view).xyz;");
            expect(code).toContain("mix(mix(n,mirror,(sqrt(a)+alpha)*saturate(a*a+a*nDotV*nDotV)),mirror,smoothstep(0,1,alpha*alpha))");
        }
        expect(screenSpaceReflectionWGSL()).toContain("color.rgb*confidence+ssrEnvironmentRadiance(ssrBaseCoord(position.xy/ssr.dimensions.zw))*(1-confidence)");
        expect(screenSpaceReflectionFilterWGSL()).toContain("max(filtered.rgb,vec3f(0))*fade+environment*(1-confidence)");
    });

    it("upsamples reduced reflections onto each pixel's own plane and normal, falling back to the environment", () => {
        const code = screenSpaceReflectionUpsampleWGSL();
        // Non-reflective pixels stay zero; the four reduced texels around the pixel are those traced from ssrInputCoord.
        expect(code).toContain("if(!ssrSpecular(reflectivity)){return vec4f(0);}");
        expect(code).toContain("if(!ssrReflective(depth,normal,reflectivity)){return vec4f(0);}");
        expect(code).toContain("let f=(vec2f(c)+vec2f(0.5))*ssr.dimensions.zw/ssr.dimensions.xy-vec2f(0.5);");
        expect(code).toContain("let r=ssrInputCoord(q);");
        expect(code).toContain("if(!ssrReflective(rd,rn,rr)){continue;}");
        // Pixels the full-resolution tracer skips keep the environment alone, and texels traced from such pixels do not count.
        expect(code).toContain("let fade=ssrTraceFade(reflectivity,dot(n,-ssrIncident(p)));");
        expect(code).toContain("if(fade<=0){return vec4f(ssrEnvironmentRadiance(c),0);}");
        expect(code).toContain("let tapFade=ssrTraceFade(rr,dot(rnn,-ssrIncident(rp)));");
        expect(code).toContain("if(tapFade<=0){continue;}");
        // Bilinear weights times the receiver filter's plane and normal similarity.
        expect(code).toContain("let distance=abs(dot(plane,rp-p))/tolerance;");
        expect(code).toContain("let w=bilinear*saturate(1-distance)*pow(saturate(facing),8.0);");
        // Where no texel lies on its plane, those facing the same way blend by their normal similarity, else the
        // environment alone.
        expect(code).toContain("let similar=bilinear*pow(saturate(facing*2-1),8.0);");
        expect(code).toContain("if(weights.x<=0){return vec4f(ssrEnvironmentRadiance(c),0);}");
        // Uniformly unfaded texels around an unfaded pixel are blended as is; otherwise the texels' fades are divided out
        // and the pixel's own applied.
        expect(code).toContain("if(fade>=1&&weights.y>=weights.x){return blended/weights.x;}");
        expect(code).toContain("let hit=max(blended.rgb-environment*(weights.x-blended.a),vec3f(0))/weights.y;");
        expect(code).toContain("return vec4f(fade*hit+environment*(1-faded),faded);");
        expect(code).not.toContain("textureSample(");
    });

    it("filters rough reflections in receiver space, spreading every neighbour by its own lobe, from traced pixels only", () => {
        const code = screenSpaceReflectionFilterWGSL();
        // Scatter-as-gather: a tap weighs its footprint's own normalized Gaussian, and the gather reaches neighbours
        // whose footprints are wider than the receiver's. The reach follows the neighbourhood's footprints, never the
        // receiver's own (which jumps between a hit and a neighbouring miss), and the outermost taps fade in with the
        // fractional tap count, so the tap layout varies continuously from row to row (no steps).
        expect(code).toContain("ssrLod(2*select(own.x,coarse.y/coarse.x,coarse.x>1e-3))");
        expect(code).toContain("let reach=select(own,max(near.yz/near.x,select(vec2f(0),coarse.yz/coarse.x,coarse.x>1e-3)),near.x>1e-3);");
        expect(code).toContain("let spacing=max(2.0,reach.x/3);");
        expect(code).toContain("var w=saturate(count+1-f32(abs(k)));");
        expect(code).not.toContain("ceil(reach.x)");
        expect(code).toContain("w*=exp(-0.5*offset*offset/(along*along))/(along*max(across,blur));");
        // Off-centre taps read mips blurred by at least their spacing, and clamp at the screen edge instead of dropping
        // out, so the weights vary continuously from row to row (no banding).
        expect(code).toContain("let blur=select(max(reach.y,spacing),own.y,k==0);");
        expect(code).toContain("let q=clamp(center+lobe.zw*offset,vec2f(0.5),dims-0.5);");
        expect(code).not.toContain("q>=dims");
        // Binomial mip levels blur by σ ≈ 0.62·2^lod: the LOD of a blur σ is log2(1.6σ).
        expect(code).toContain("return clamp(log2(max(blur,1e-6)*1.6),0,ssr.blur.w);");
        // Normalized convolution by the footprint's traced coverage: untraced pixels neither receive nor contribute.
        expect(code).toContain("sum+=textureSampleLevel(ssrRaw,ssrFilterSampler,uv,lod)*w;");
        expect(code).toContain("total+=spread.x*w;");
        expect(code).toContain("if(lobe.x<0){return vec4f(environment,0);}");
        expect(code).not.toContain("textureSample(");
    });
});

describe("SSR PBR composite", () => {
    const compact = (source: string): string => source.replace(/\s+/g, "");

    it("installs the environment-specular geometry output, PBR only, when enabled", async () => {
        vi.resetModules();
        const flags = await import("../../../packages/babylon-lite/src/material/pbr/pbr-flags.js");
        const types = await import("../../../packages/babylon-lite/src/frame-graph/geometry-types.js");
        const { createRenderTarget: target } = await import("../../../packages/babylon-lite/src/engine/render-target.js");
        const composite = await import("../../../packages/babylon-lite/src/post-process/screen-space-reflection-composite.js");
        const rt = (format: GPUTextureFormat) => target({ format, samples: 1, size: { width: 4, height: 4 } });
        const reflections = { sourceTexture: rt("rgba16float"), normalTexture: rt("rgba16float"), reflectivityTexture: rt("rgba8unorm"), outputTexture: rt("rgba16float") };

        // The composite alone installs nothing; ordinary geometry passes know no such type.
        const task = composite.createScreenSpaceReflectionCompositeTask({ reflections: reflections as never, specularTexture: rt("rgba8unorm") }, {} as EngineContext);
        expect(task.colorTexture).toBe(reflections.sourceTexture);
        expect(() => composite.createScreenSpaceReflectionCompositeTask({ reflections: reflections as never, specularTexture: rt("r8unorm") }, {} as EngineContext)).toThrow(
            "specularTexture"
        );
        expect(types.GEOMETRY_TEXTURE_DESCRIPTIONS).toHaveLength(12);
        expect(flags._getPbrExts().has("ssr-environment-specular")).toBe(false);

        const description = composite.createEnvironmentSpecularTextureDescription();
        expect(composite.createEnvironmentSpecularTextureDescription()).toEqual(description);
        expect(description).toEqual({ type: 12 });
        expect(types.GEOMETRY_TEXTURE_DESCRIPTIONS[description.type]).toEqual({ name: "EnvironmentSpecular", defaultFormat: "rgba8unorm", clearValue: { r: 0, g: 0, b: 0, a: 0 } });
        expect(flags._getPbrExts().has("ssr-environment-specular")).toBe(true);
        const writer = types._geometryOutputWriters[description.type]!;
        expect(compact(writer.pbrWrite(2, 0))).toBe("out.f2=ssrEnvironmentSpecular;");
        expect(() => writer.standardWrite(2, 0)).toThrow("PBR materials only");
        expect(() => writer.nodeWrite(2)).toThrow("PBR materials only");
    });

    it("keeps the PBR color linear and writes its exact environment-specular share in the requesting geometry passes", async () => {
        vi.resetModules();
        const flags = await import("../../../packages/babylon-lite/src/material/pbr/pbr-flags.js");
        const { GeometryTextureType } = await import("../../../packages/babylon-lite/src/frame-graph/geometry-types.js");
        const { createEnvironmentSpecularTextureDescription } = await import("../../../packages/babylon-lite/src/post-process/screen-space-reflection-composite.js");
        const { _setActivePbrGeometryAttachments } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-geometry-view.js");
        const { composePbrGeometryShader } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-geometry-output-shader.js");
        const { createPbrComposer } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-compose.js");
        const { pbrExt: iblExt } = await import("../../../packages/babylon-lite/src/material/pbr/fragments/ibl-fragment.js");
        const environmentSpecular = createEnvironmentSpecularTextureDescription().type;
        flags._registerPbrExt(iblExt);
        const extension = flags._getPbrExts().get("ssr-environment-specular")!;
        const geometryOutput = 1 << 21;
        const context = { _features: 0, _features2: geometryOutput, _meshFeatures: 0, _hasIbl: true, _hasAnyNormal: false, _hasSpecularAA: false };
        const share = (overrides: Partial<typeof context>): string => compact(String(extension.frag!({ ...context, ...overrides })!._fragmentSlots!.BC));
        const attachments = [GeometryTextureType.VIEW_NORMAL, environmentSpecular];

        // Only geometry passes requesting the output.
        expect(extension.frag!(context)).toBeNull();
        const previous = _setActivePbrGeometryAttachments(attachments);
        try {
            expect(extension.frag!({ ...context, _features2: 0 })).toBeNull();
            expect(share({})).toContain("letssrEnvironmentSpecular=vec4f(select(vec3f(0),saturate(finalRadianceScaled/color),color>vec3f(0)),seo*eho);");
            // Sheen's albedo scaling scales the base layer's environment specular; without IBL there is none.
            expect(share({ _features: 1 << 30 })).toContain("saturate(finalRadianceScaled*sheenAlbedoScaling/color),color>vec3f(0)),seo*eho*sheenAlbedoScaling);");
            expect(share({ _hasIbl: false })).toContain("letssrEnvironmentSpecular=vec4f(0,0,0,1);");
            // Clearcoat, lightmap and skybox materials, unlit and shadow-only ones keep their IBL.
            for (const excluded of [
                { _features: 1 << 20 },
                { _features: 1 << 24 },
                { _features: flags.PBR_HAS_SKYBOX },
                { _features2: geometryOutput | (1 << 8) },
                { _features2: geometryOutput | (1 << 30) },
            ]) {
                expect(share(excluded)).toContain("letssrEnvironmentSpecular=vec4f(0);");
            }
            // A shadow catcher keeps the tint it sets after image processing: no capture, no restore.
            const shadowOnly = extension.frag!({ ...context, _features2: geometryOutput | (1 << 30) })!;
            expect(Object.keys(shadowOnly._fragmentSlots!)).toEqual(["BC"]);
            expect(share({ _features2: geometryOutput | (1 << 30) })).not.toContain("color=ssrLinearColor");

            const composer = createPbrComposer({
                _singleLightWGSL: "",
                _getSingleLightBlock: null,
                _multiLightWGSL: "",
                _multiLightLoop: "",
                _fogHelper: "",
                _fogBlock: "",
                _createPbrTemplateExt: null,
                _flatNormalWgsl: "",
                _createPbrShadowFragment: null,
                _shadowLights: [],
                _createThinInstanceFragment: null,
            });
            const code = compact(composePbrGeometryShader(composer, 0, 0, 0, flags.PBR_HAS_ENV, 0, "", "", undefined, "", attachments, true)._fragmentWGSL);
            const order = [
                "color=finalIrradiance+finalRadianceScaled+finalSpecularScaled+directDiffuse+emissive;",
                "ssrLinearColor=color;",
                "color=pow(color,vec3<f32>(1.0/2.2));",
                "color=ssrLinearColor;",
                "out.f1=ssrEnvironmentSpecular;",
                "out.color=vec4<f32>(color,alpha*material.materialAlpha);",
            ].map((statement) => code.indexOf(statement));
            expect(order.every((index, i) => index >= 0 && (i === 0 || index > order[i - 1]!))).toBe(true);
            expect(code).toContain("varssrLinearColor=vec3f(0);");
        } finally {
            _setActivePbrGeometryAttachments(previous);
        }
    });
});
