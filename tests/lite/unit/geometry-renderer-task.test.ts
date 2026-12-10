import { describe, expect, it, vi } from "vitest";

// Lets one test hold the Standard family's optional-feature preload open; every other test runs the real one.
const standardFeaturePreload = vi.hoisted(() => ({ override: null as null | (() => Promise<void>) }));
vi.mock("../../../packages/babylon-lite/src/material/standard/geometry-view", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../packages/babylon-lite/src/material/standard/geometry-view")>();
    return {
        ...actual,
        preloadStandardGeometryFeatures: (...args: Parameters<typeof actual.preloadStandardGeometryFeatures>) =>
            standardFeaturePreload.override ? standardFeaturePreload.override() : actual.preloadStandardGeometryFeatures(...args),
    };
});

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { createRenderTarget, type RenderTarget, type RenderTargetSignature } from "../../../packages/babylon-lite/src/engine/render-target";
import { _installMeshBlendingGeometrySupport } from "../../../packages/babylon-lite/src/frame-graph/geometry-mesh-blending";
import { createGeometryRendererTask, type GeometryRendererTaskConfig } from "../../../packages/babylon-lite/src/frame-graph/geometry-renderer-task";
import { enableGeometryVelocity } from "../../../packages/babylon-lite/src/frame-graph/enable-geometry-velocity";
import { _computeMeshFeatures } from "../../../packages/babylon-lite/src/material/mesh-features";
import { GeometryTextureType, _geometryColorTargets } from "../../../packages/babylon-lite/src/frame-graph/geometry-types";
import { buildNodeGeometryRenderable } from "../../../packages/babylon-lite/src/material/node/node-geometry-renderable";
import { loadNodeBlockEmitterWithGeometry } from "../../../packages/babylon-lite/src/material/node/node-geometry-block-loader";
import { createNodeGeometryMaterialView } from "../../../packages/babylon-lite/src/material/node/node-geometry-view";
import { parseNodeMaterialFromSnippet, type NodeMaterial } from "../../../packages/babylon-lite/src/material/node/node-material";
import { createPbrComposer } from "../../../packages/babylon-lite/src/material/pbr/pbr-compose";
import { PBR_HAS_ALPHA_TEST } from "../../../packages/babylon-lite/src/material/pbr/pbr-flags";
import { composePbrGeometryShader } from "../../../packages/babylon-lite/src/material/pbr/pbr-geometry-output-shader";
import { _setActivePbrGeometryAttachments, createPbrGeometryMaterialView } from "../../../packages/babylon-lite/src/material/pbr/pbr-geometry-view";
import { composeStandardGeometryShader } from "../../../packages/babylon-lite/src/material/standard/standard-geometry-output-shader";
import { buildStandardGeometryRenderable } from "../../../packages/babylon-lite/src/material/standard/standard-geometry-renderable";
import { createStandardGeometryMaterialView } from "../../../packages/babylon-lite/src/material/standard/geometry-view";
import { HAS_DIFFUSE_TEXTURE } from "../../../packages/babylon-lite/src/material/standard/standard-flags";
import type { Mesh } from "../../../packages/babylon-lite/src/mesh/mesh";
import { createSceneContext } from "../../../packages/babylon-lite/src/scene/scene";
import { addToScene, buildScene, type SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import { processMaterialSwaps } from "../../../packages/babylon-lite/src/scene/scene-material-swap";
import { markMeshRenderableDirty } from "../../../packages/babylon-lite/src/scene/mesh-scene-registry";
import { rebuildMaterial } from "../../../packages/babylon-lite/src/material/material-rebuild";
import type { MeshRebuilder, MeshRebuildResources, Renderable } from "../../../packages/babylon-lite/src/render/renderable";
import { createSurfaceRenderTargetTexture } from "../../../packages/babylon-lite/src/texture/rtt-surface";
import { disposeRenderTargetTexture } from "../../../packages/babylon-lite/src/texture/rtt";
import { withSampledDepthTexture } from "../../../packages/babylon-lite/src/texture/rtt-depth";

_installMeshBlendingGeometrySupport();
function makeMockEngine(): EngineContext {
    const device = {
        features: new Set<GPUFeatureName>(),
        createBindGroupLayout: (d: GPUBindGroupLayoutDescriptor) => d as unknown as GPUBindGroupLayout,
        createBindGroup: (d: GPUBindGroupDescriptor) => d as unknown as GPUBindGroup,
        createPipelineLayout: (d: GPUPipelineLayoutDescriptor) => d as unknown as GPUPipelineLayout,
        createRenderPipeline: (d: GPURenderPipelineDescriptor) => d as unknown as GPURenderPipeline,
        createShaderModule: (d: GPUShaderModuleDescriptor) => d as unknown as GPUShaderModule,
        createSampler: (d: GPUSamplerDescriptor) => d as unknown as GPUSampler,
        createBuffer: (d: GPUBufferDescriptor) => ({ descriptor: d, destroy: () => undefined }) as unknown as GPUBuffer,
        createTexture: (d: GPUTextureDescriptor) =>
            ({
                descriptor: d,
                format: d.format,
                sampleCount: d.sampleCount ?? 1,
                mipLevelCount: d.mipLevelCount ?? 1,
                createView: () => ({}) as GPUTextureView,
                destroy: () => undefined,
            }) as unknown as GPUTexture,
        queue: { writeBuffer: () => undefined, onSubmittedWorkDone: async () => undefined },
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
        _currentEncoder: {} as unknown as GPUCommandEncoder,
        scRT: {
            _colorView: { id: "swap" },
            _colorTexture: {},
            _depthTexture: null,
            _depthView: null,
            _descriptor: { format: "bgra8unorm", samples: 1, size: { width: 800, height: 600 } },
            _width: 0,
            _height: 0,
            _eager: true,
        } as unknown as import("../../../packages/babylon-lite/src/engine/render-target").RenderTarget,
        _currentDelta: 0,
        _cbs: [],
    } as unknown as EngineContext;
    const _surfaces = [eng];
    Object.assign(eng, { engine: eng, surfaces: _surfaces, _surfaces });
    return eng;
}

describe("GeometryRendererTask", () => {
    it("keeps explicitly enabled PBR velocity views local to their task", async () => {
        const { createPbrMaterial } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-material");
        const engine = makeMockEngine(),
            scene = createSceneContext(engine) as SceneContext,
            material = createPbrMaterial();
        scene.meshes.push({ material } as Mesh);
        const config = { textureDescriptions: [{ type: GeometryTextureType.LINEAR_VELOCITY }] };
        const plain = createGeometryRendererTask(config, engine, scene),
            extended = createGeometryRendererTask(config, engine, scene);
        enableGeometryVelocity(extended);
        await Promise.all([plain._preload!(), extended._preload!()]);
        const viewConfig = { attachments: [GeometryTextureType.LINEAR_VELOCITY], emitColor: false };
        expect(plain._createPbrGeometryView!(material, viewConfig)._geometryVelocity).toBeUndefined();
        expect(extended._createPbrGeometryView!(material, viewConfig)._geometryVelocity).toBe(true);
        await extended._preload!();
        expect(plain._createPbrGeometryView!(material, viewConfig)._geometryVelocity).toBeUndefined();
        expect(extended._createPbrGeometryView!(material, viewConfig)._geometryVelocity).toBe(true);
        plain.dispose();
        extended.dispose();
    });
    it("requires an explicit floating-point RGBA velocity attachment for previous depth", () => {
        const engine = makeMockEngine(),
            scene = createSceneContext(engine) as SceneContext;
        for (const textureDescriptions of [
            [{ type: GeometryTextureType.WORLD_POSITION }],
            [{ type: GeometryTextureType.LINEAR_VELOCITY, format: "rg32float" as const }],
            [{ type: GeometryTextureType.LINEAR_VELOCITY, format: "rgba8unorm" as const }],
        ]) {
            const task = createGeometryRendererTask({ textureDescriptions }, engine, scene);
            expect(() => enableGeometryVelocity(task, { previousDepth: true })).toThrow(/velocity requires|velocity attachment/);
            task.dispose();
        }
        const plain = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.LINEAR_VELOCITY }] }, engine, scene);
        const extended = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.LINEAR_VELOCITY }] }, engine, scene);
        enableGeometryVelocity(extended, { previousDepth: true });
        expect(plain._paramsData![18]).toBe(0);
        expect(extended._paramsData![18]).toBe(1);
        expect(() => enableGeometryVelocity(extended, { previousDepth: true })).not.toThrow();
        expect(() => enableGeometryVelocity(extended)).toThrow("different previous-depth contract");
        plain.dispose();
        extended.dispose();
    });
    it("throws when textureDescriptions is empty", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        expect(() => createGeometryRendererTask({ textureDescriptions: [] }, engine, scene)).toThrow(/at least one/);
    });

    it("throws when textureDescriptions exceeds 8 attachments", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const tooMany = Array.from({ length: 9 }, () => ({ type: GeometryTextureType.VIEW_NORMAL }));
        expect(() => createGeometryRendererTask({ textureDescriptions: tooMany }, engine, scene)).toThrow(/too many color attachments/);
    });

    it("counts targetTexture against the 8-color-attachment limit", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const eight = Array.from({ length: 8 }, () => ({ type: GeometryTextureType.VIEW_NORMAL }));
        const target = {
            _descriptor: { format: "bgra8unorm" as const, samples: 1 as const, size: { width: 800, height: 600 } as const },
        } as unknown as import("../../../packages/babylon-lite/src/engine/render-target").RenderTarget;

        expect(() => createGeometryRendererTask({ textureDescriptions: eight, targetTexture: target }, engine, scene)).toThrow(/too many color attachments/);
    });

    it("exposes per-type accessors only for requested types", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const task = createGeometryRendererTask(
            {
                textureDescriptions: [
                    { type: GeometryTextureType.VIEW_DEPTH },
                    { type: GeometryTextureType.VIEW_NORMAL },
                    { type: GeometryTextureType.REFLECTIVITY },
                    { type: GeometryTextureType.LINEAR_VELOCITY },
                ],
            },
            engine,
            scene
        );

        expect(task.geometryViewDepthTexture).not.toBeNull();
        expect(task.geometryViewNormalTexture).not.toBeNull();
        expect(task.geometryReflectivityTexture).not.toBeNull();
        expect(task.geometryLinearVelocityTexture).not.toBeNull();

        expect(task.geometryWorldNormalTexture).toBeNull();
        expect(task.geometryWorldPositionTexture).toBeNull();
        expect(task.geometryLocalPositionTexture).toBeNull();
        expect(task.geometryAlbedoTexture).toBeNull();
        expect(task.geometryIrradianceTexture).toBeNull();
        expect(task.geometryNormalizedViewDepthTexture).toBeNull();
        expect(task.geometryScreenspaceDepthTexture).toBeNull();
    });

    it("creates the scene bind group only when the task records", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const createBindGroup = vi.spyOn(engine._device, "createBindGroup");
        const task = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }] }, engine, scene);

        expect(createBindGroup).not.toHaveBeenCalled();
        task.record();
        expect(createBindGroup).toHaveBeenCalledOnce();
    });

    it("outputTarget MRT colorFormats matches textureDescriptions order and length", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const task = createGeometryRendererTask(
            {
                textureDescriptions: [
                    { type: GeometryTextureType.VIEW_DEPTH },
                    { type: GeometryTextureType.VIEW_NORMAL },
                    { type: GeometryTextureType.REFLECTIVITY },
                    // Format override:
                    { type: GeometryTextureType.WORLD_POSITION, format: "rgba32float" },
                ],
            },
            engine,
            scene
        ) as unknown as { _mrt: { _descriptor: { colorFormats: GPUTextureFormat[] } } };
        const formats = task._mrt._descriptor.colorFormats;
        expect(formats).toHaveLength(4);
        expect(formats[0]).toBe("r32float"); // VIEW_DEPTH default
        expect(formats[1]).toBe("rgba16float"); // VIEW_NORMAL default
        expect(formats[2]).toBe("rgba8unorm"); // REFLECTIVITY default
        expect(formats[3]).toBe("rgba32float"); // override
    });

    it("wrapper RT exposes single-attachment format matching the underlying MRT slot", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const task = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.VIEW_DEPTH }, { type: GeometryTextureType.VIEW_NORMAL }] }, engine, scene);
        const wrapper = task.geometryViewNormalTexture!;
        expect(wrapper._descriptor.format).toBe("rgba16float");
        expect(wrapper._descriptor.samples).toBe(1);
        expect(wrapper._eager).toBe(true);
    });

    it("exposes an exact r8uint mesh-tag attachment with an unsigned-zero clear in any MRT slot", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const task = createGeometryRendererTask(
            {
                textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }, { type: GeometryTextureType.MESH_BLEND_TAG }, { type: GeometryTextureType.ALBEDO }],
            },
            engine,
            scene
        ) as unknown as {
            geometryMeshBlendTagTexture: RenderTarget;
            _mrt: { _descriptor: { colorFormats: GPUTextureFormat[] } };
            _colorAttachments: GPURenderPassColorAttachment[];
        };

        expect(task.geometryMeshBlendTagTexture._descriptor.format).toBe("r8uint");
        expect(task.geometryMeshBlendTagTexture._descriptor.samples).toBe(1);
        expect(task._mrt._descriptor.colorFormats).toEqual(["rgba16float", "r8uint", "rgba8unorm"]);
        expect(task._colorAttachments[1]!.clearValue).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    });

    it("rejects multisampled, reformatted, or nonzero-cleared mesh-tag attachments during preload", async () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const preload = (textureDescription: { type: GeometryTextureType; format?: GPUTextureFormat; clearValue?: GPUColor }, samples?: 1 | 4) =>
            (
                createGeometryRendererTask({ textureDescriptions: [textureDescription], samples }, engine, scene) as unknown as {
                    _preload(): Promise<void>;
                }
            )._preload();

        await expect(preload({ type: GeometryTextureType.MESH_BLEND_TAG }, 4)).rejects.toThrow(/requires samples: 1/);
        await expect(preload({ type: GeometryTextureType.MESH_BLEND_TAG, format: "r8unorm" })).rejects.toThrow(/format must be r8uint/);
        await expect(preload({ type: GeometryTextureType.MESH_BLEND_TAG, clearValue: { r: 1, g: 0, b: 0, a: 0 } })).rejects.toThrow(/clearValue must be unsigned integer zero/);
    });

    it("excludeFromVelocity and includeInVelocity toggle membership", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const task = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.LINEAR_VELOCITY }] }, engine, scene);
        const mesh = { name: "mesh-1" } as unknown as import("../../../packages/babylon-lite/src/mesh/mesh").Mesh;

        // Toggle without exception.
        task.excludeFromVelocity(mesh);
        task.includeInVelocity(mesh);
        // Idempotency:
        task.includeInVelocity(mesh);
    });

    it("throws when depthTexture sampleCount mismatches samples", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const depth = {
            _descriptor: { dFormat: "depth32float" as const, samples: 4 as const, size: { width: 800, height: 600 } as const },
            _colorTexture: null,
            _colorView: null,
            _depthTexture: null,
            _depthView: null,
            _width: 0,
            _height: 0,
        } as unknown as import("../../../packages/babylon-lite/src/engine/render-target").RenderTarget;
        expect(() => createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.VIEW_DEPTH }], samples: 1, depthTexture: depth }, engine, scene)).toThrow(
            /sampleCount/
        );
    });

    it("exposes its owned depth as `geometryDepthTexture` for downstream tasks", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const task = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }], samples: 1, size: { width: 32, height: 24 } }, engine, scene);
        const internal = task as unknown as {
            record(): void;
            _mrt: { _depthTexture: GPUTexture | null; _depthView: GPUTextureView | null };
            _signature: { _depthCompare?: GPUCompareFunction };
        };

        const depthRt = task.geometryDepthTexture;
        expect(depthRt).toBeTruthy();
        expect(depthRt._descriptor.dFormat).toBe("depth32float");
        expect(depthRt._descriptor.depthClearValue).toBeUndefined();
        expect(depthRt._descriptor.depthCompare).toBeUndefined();
        expect(depthRt._descriptor.samples).toBe(1);
        expect(depthRt._eager).toBe(true);

        internal.record();

        // After record(): wrapper slots populated from the MRT.
        expect(depthRt._depthTexture).toBe(internal._mrt._depthTexture);
        expect(depthRt._depthView).toBe(internal._mrt._depthView);
        expect(depthRt._width).toBe(32);
        expect(depthRt._height).toBe(24);
        expect(internal._signature._depthCompare).toBe("greater-equal");
        const sampled = withSampledDepthTexture(depthRt);
        expect(sampled._engine).toBe(engine);
        expect(sampled.texture).toBe(internal._mrt._depthTexture);
    });

    it("propagates an explicit target depth convention to owned geometry depth", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const target = {
            _descriptor: {
                format: "bgra8unorm" as const,
                depthClearValue: 1,
                depthCompare: "less-equal" as const,
                samples: 1 as const,
                size: { width: 32, height: 24 } as const,
            },
            _colorTexture: null,
            _colorView: null,
            _depthTexture: null,
            _depthView: null,
            _width: 0,
            _height: 0,
        } as unknown as import("../../../packages/babylon-lite/src/engine/render-target").RenderTarget;
        const task = createGeometryRendererTask(
            {
                textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }],
                samples: 1,
                size: { width: 32, height: 24 },
                targetTexture: target,
            },
            engine,
            scene
        );
        const internal = task as unknown as {
            record(): void;
            _mrt: { _depthTexture: GPUTexture | null; _depthView: GPUTextureView | null };
            _renderPassDescriptor: GPURenderPassDescriptor;
            _signature: { _depthCompare?: GPUCompareFunction };
        };

        const depthRt = task.geometryDepthTexture;
        expect(depthRt).toBeTruthy();
        expect(depthRt._descriptor.dFormat).toBe("depth32float");
        expect(depthRt._descriptor.depthClearValue).toBe(1);
        expect(depthRt._descriptor.depthCompare).toBe("less-equal");
        expect(depthRt._descriptor.samples).toBe(1);
        expect(depthRt._eager).toBe(true);

        // Before record(): no GPU resources yet.
        expect(depthRt._depthView).toBeNull();

        internal.record();

        // After record(): wrapper slots populated from the MRT.
        expect(depthRt._depthTexture).toBe(internal._mrt._depthTexture);
        expect(depthRt._depthView).toBe(internal._mrt._depthView);
        expect(depthRt._width).toBe(32);
        expect(depthRt._height).toBe(24);
        expect(internal._signature._depthCompare).toBe("less-equal");
        expect(internal._renderPassDescriptor.depthStencilAttachment?.depthClearValue).toBe(1);
    });

    it("returns the externally-supplied depthTexture from `geometryDepthTexture`", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const external = {
            _descriptor: {
                dFormat: "depth32float" as const,
                depthClearValue: 1,
                depthCompare: "less-equal" as const,
                samples: 1 as const,
                size: { width: 800, height: 600 } as const,
            },
            _colorTexture: null,
            _colorView: null,
            _depthTexture: null,
            _depthView: null,
            _width: 0,
            _height: 0,
        } as unknown as import("../../../packages/babylon-lite/src/engine/render-target").RenderTarget;
        const task = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }], samples: 1, depthTexture: external }, engine, scene);
        // The accessor returns the same object the caller passed in.
        expect(task.geometryDepthTexture).toBe(external);
        const signature = (task as unknown as { _signature: { _depthCompare?: GPUCompareFunction } })._signature;
        expect(signature._depthCompare).toBe("less-equal");
    });

    it("outputTexture is undefined when targetTexture is not provided", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const task = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }], samples: 1 }, engine, scene);
        expect(task.outputTexture).toBeUndefined();
    });

    it("outputTexture is set to the targetTexture when provided", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const target = {
            _descriptor: { format: "bgra8unorm" as const, samples: 1 as const, size: { width: 800, height: 600 } as const },
            _colorTexture: null,
            _colorView: null,
            _depthTexture: null,
            _depthView: null,
            _width: 0,
            _height: 0,
        } as unknown as import("../../../packages/babylon-lite/src/engine/render-target").RenderTarget;
        const task = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }], samples: 1, targetTexture: target }, engine, scene);
        expect(task.outputTexture).toBe(target);
    });

    it("synchronizes sampled eager color and depth targets before recording", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const target = createRenderTarget({ format: "bgra8unorm", samples: 1, size: { width: 32, height: 24 } });
        target._eager = true;
        target._engine = engine;
        target._colorTexture = engine._device.createTexture({
            size: { width: 32, height: 24 },
            format: "bgra8unorm",
            usage: GPUTextureUsage.RENDER_ATTACHMENT,
        });
        target._colorView = target._colorTexture.createView();
        target._syncEager = vi.fn();
        const depth = createRenderTarget({ dFormat: "depth32float", samples: 1, size: { width: 32, height: 24 } });
        depth._eager = true;
        depth._engine = engine;
        depth._depthTexture = engine._device.createTexture({
            size: { width: 32, height: 24 },
            format: "depth32float",
            usage: GPUTextureUsage.RENDER_ATTACHMENT,
        });
        depth._depthView = depth._depthTexture.createView();
        depth._syncEager = vi.fn();
        const task = createGeometryRendererTask(
            {
                textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }],
                samples: 1,
                size: { width: 32, height: 24 },
                targetTexture: target,
                depthTexture: depth,
            },
            engine,
            scene
        );

        task.record();

        expect(target._syncEager).toHaveBeenCalledWith(engine);
        expect(depth._syncEager).toHaveBeenCalledWith(engine);
    });

    it("keeps a scaled geometry MRT aligned with its external target across surface resize", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const size = { surface: engine, scale: 0.5 } as const;
        const target = createSurfaceRenderTargetTexture(engine, { format: "bgra8unorm", samples: 1, size });
        const task = createGeometryRendererTask(
            {
                textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }],
                samples: 1,
                size,
                targetTexture: target.rt,
            },
            engine,
            scene
        );
        const internal = task as unknown as { _mrt: { _width: number; _height: number } };

        task.record();
        expect([internal._mrt._width, internal._mrt._height]).toEqual([400, 300]);
        expect([target.rt._width, target.rt._height]).toEqual([400, 300]);

        engine.canvas.width = 66;
        engine.canvas.height = 34;
        task.record();
        expect([internal._mrt._width, internal._mrt._height]).toEqual([33, 17]);
        expect([target.rt._width, target.rt._height]).toEqual([33, 17]);

        task.dispose();
        disposeRenderTargetTexture(target);
    });

    it("throws when targetTexture sampleCount mismatches samples", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const target = {
            _descriptor: { format: "bgra8unorm" as const, samples: 4 as const, size: { width: 800, height: 600 } as const },
            _colorTexture: null,
            _colorView: null,
            _depthTexture: null,
            _depthView: null,
            _width: 0,
            _height: 0,
        } as unknown as import("../../../packages/babylon-lite/src/engine/render-target").RenderTarget;
        expect(() => createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }], samples: 1, targetTexture: target }, engine, scene)).toThrow(
            /sampleCount/
        );
    });

    it("throws when targetTexture has no format", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const target = {
            _descriptor: { samples: 1 as const, size: { width: 800, height: 600 } as const },
            _colorTexture: null,
            _colorView: null,
            _depthTexture: null,
            _depthView: null,
            _width: 0,
            _height: 0,
        } as unknown as import("../../../packages/babylon-lite/src/engine/render-target").RenderTarget;
        expect(() => createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }], samples: 1, targetTexture: target }, engine, scene)).toThrow(
            /format/
        );
    });

    it("retires task-owned bound resources after task disposal using a detached generation", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const task = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }] }, engine, scene);

        const disposeSpy = vi.fn();
        const mesh = { name: "geo-mesh" } as unknown as import("../../../packages/babylon-lite/src/mesh/mesh").Mesh;
        const lifetime = [disposeSpy];
        const internal = task as unknown as {
            _bound: Array<{ _mesh: unknown; _binding: { renderable: object }; _view: unknown; _lifetimeDisposers: (() => void)[] }>;
        };
        internal._bound.push({ _mesh: mesh, _binding: { renderable: {} }, _view: {}, _lifetimeDisposers: lifetime });

        const eng = engine as unknown as { _retirements: Array<() => void> | null };
        eng._retirements = [];

        task.dispose();
        // Deferred — not run synchronously at dispose time.
        expect(disposeSpy).not.toHaveBeenCalled();
        expect(eng._retirements!.length).toBe(1);

        // Drain retirements (simulating the next submitted frame).
        eng._retirements!.forEach((r) => r());
        expect(disposeSpy).toHaveBeenCalledOnce();
        expect(lifetime).toHaveLength(0);
    });

    it("removes and retires every matching bound entry immediately when the scene removes a mesh", () => {
        const engine = makeMockEngine();
        const scene = createSceneContext(engine) as SceneContext;
        const task = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }] }, engine, scene);
        const removedMesh = { name: "removed" };
        const keptMesh = { name: "kept" };
        const firstFree = vi.fn();
        const secondFree = vi.fn();
        const keptFree = vi.fn();
        const internal = task as unknown as {
            _removeMesh(mesh: object): void;
            _bound: Array<{ _mesh: object; _binding: { renderable: object }; _view: object; _lifetimeDisposers: (() => void)[] }>;
        };
        internal._bound.push(
            { _mesh: removedMesh, _binding: { renderable: {} }, _view: {}, _lifetimeDisposers: [firstFree] },
            { _mesh: keptMesh, _binding: { renderable: {} }, _view: {}, _lifetimeDisposers: [keptFree] },
            { _mesh: removedMesh, _binding: { renderable: {} }, _view: {}, _lifetimeDisposers: [secondFree] }
        );
        const eng = engine as unknown as { _retirements: Array<() => void> | null };
        eng._retirements = [];

        internal._removeMesh(removedMesh);

        expect(internal._bound.map((entry) => entry._mesh)).toEqual([keptMesh]);
        expect(firstFree).not.toHaveBeenCalled();
        expect(secondFree).not.toHaveBeenCalled();
        expect(keptFree).not.toHaveBeenCalled();
        expect(eng._retirements!.length).toBe(1);

        eng._retirements!.forEach((r) => r());
        expect(firstFree).toHaveBeenCalledOnce();
        expect(secondFree).toHaveBeenCalledOnce();
        expect(keptFree).not.toHaveBeenCalled();
    });

    it("executes an override-camera FO pass with coherent world / view / positional-light origins", async () => {
        const { makePackMeshWorld } = await import("../../../packages/babylon-lite/src/large-world/pack-mat4-with-offset");
        const { wrapRenderableForFO, applyLightFoOffset } = await import("../../../packages/babylon-lite/src/large-world/floating-origin");
        const { createStandardMaterial } = await import("../../../packages/babylon-lite/src/material/standard/create-standard-material");
        const { GeometryTextureType: GTT } = await import("../../../packages/babylon-lite/src/frame-graph/geometry-types");

        const makeWorld = (x: number, y: number, z: number): Float32Array => {
            const m = new Float32Array(16);
            m[0] = m[5] = m[10] = m[15] = 1;
            m[12] = x;
            m[13] = y;
            m[14] = z;
            return m;
        };
        const makeCam = (x: number, y: number, z: number) =>
            ({
                worldMatrix: makeWorld(x, y, z),
                worldMatrixVersion: 1,
                fov: 0.8,
                nearPlane: 0.1,
                farPlane: 1000,
                _viewCache: new Float32Array(16),
                _viewVer: -1,
                _projCache: new Float32Array(16),
                _projVer: -1,
                _projAspect: -1,
                _vpCache: new Float32Array(16),
                _vpVer: -1,
                _vpAspect: -1,
            }) as unknown as import("../../../packages/babylon-lite/src/camera/camera").Camera;

        // Capture every writeBuffer as a float copy so we can read back the mesh UBO world.
        const writes: Float32Array[] = [];
        const toFloats = (data: ArrayBuffer | ArrayBufferView, dataOff = 0, size?: number): Float32Array => {
            if (ArrayBuffer.isView(data)) {
                return new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
            }
            const ab = data as ArrayBuffer;
            const byteLen = size ?? ab.byteLength - dataOff;
            return new Float32Array(ab.slice(dataOff, dataOff + byteLen));
        };
        const passEncoder = {
            setBindGroup: () => undefined,
            setPipeline: () => undefined,
            setVertexBuffer: () => undefined,
            setIndexBuffer: () => undefined,
            drawIndexed: () => undefined,
            drawIndexedIndirect: () => undefined,
            end: () => undefined,
        };
        const engine = makeMockEngine();
        (engine._device as unknown as { queue: { writeBuffer: (...a: unknown[]) => void; writeTexture: () => void } }).queue = {
            writeBuffer: (...a: unknown[]) => {
                writes.push(toFloats(a[2] as ArrayBuffer | ArrayBufferView, a[3] as number | undefined, a[4] as number | undefined));
            },
            writeTexture: () => undefined,
        };
        Object.assign(engine, {
            useFloatingOrigin: true,
            _currentEncoder: { beginRenderPass: () => passEncoder } as unknown as GPUCommandEncoder,
            _makePackMeshWorld: makePackMeshWorld,
            _wrapRenderableForFO: wrapRenderableForFO,
            _applyLightFoOffset: applyLightFoOffset,
        });

        const scene = createSceneContext(engine, { defaultRenderTask: false }) as SceneContext;
        // Scene's active camera sits at a DIFFERENT large origin than the task override —
        // if the task incorrectly used scene.camera, the assertions below would fail.
        (scene as { camera?: unknown }).camera = makeCam(9000, 0, 0);
        const overrideCamera = makeCam(5000, 0, 0);
        // A point light (type 0) at world X=5000, Z=3.
        const light = {
            worldMatrix: makeWorld(5000, 0, 3),
            _lightVersion: 1,
            _writeLightUbo: (d: Float32Array, o: number) => {
                d[o + 3] = 0; // type tag 0 = point → applyLightFoOffset rewrites the position
            },
        };
        (scene as { lights: unknown[] }).lights = [light];

        const mesh = {
            material: createStandardMaterial(),
            worldMatrix: makeWorld(5000, 2, 0), // large absolute coords
            worldMatrixVersion: 1,
            hasVertexAlpha: false,
            skeleton: null,
            thinInstances: null,
            morphTargets: null,
            visible: true,
            _gpu: { positionBuffer: {}, normalBuffer: {}, indexBuffer: {}, indexCount: 3, indexFormat: "uint32" },
        } as unknown as import("../../../packages/babylon-lite/src/mesh/mesh").Mesh;

        const task = createGeometryRendererTask({ textureDescriptions: [{ type: GTT.WORLD_POSITION }], camera: overrideCamera, meshes: [mesh] }, engine, scene);
        const internal = task as unknown as {
            _preload(): Promise<void>;
            record(): void;
            execute(): number;
            _sceneData: Float32Array;
            _ownLightsScratch: Float32Array | null;
        };
        await internal._preload();
        internal.record();
        internal.execute();

        // (1) Mesh world packed origin-relative to the OVERRIDE camera: (5000,2,0) - (5000,0,0) = (0,2,0).
        const meshWorld = writes.find((f) => f.length >= 16 && f[13] === 2 && f[12] === 0 && f[14] === 0);
        expect(meshWorld, "mesh UBO world should be origin-relative to the override camera").toBeTruthy();
        // No write should contain the ABSOLUTE mesh translation (5000,2,0).
        expect(writes.some((f) => f.length >= 16 && f[12] === 5000 && f[13] === 2 && f[14] === 0)).toBe(false);

        // (2) Scene view matrix (data[16..31]) is origin-relative → translation column (28..30) zeroed.
        const sd = internal._sceneData;
        expect(sd[28]).toBe(0);
        expect(sd[29]).toBe(0);
        expect(sd[30]).toBe(0);
        // Eye position also zeroed under FO.
        expect(sd[32]).toBe(0);
        expect(sd[33]).toBe(0);
        expect(sd[34]).toBe(0);

        // (3) Positional light offset by the OVERRIDE origin: (5000,0,3) - (5000,0,0) = (0,0,3).
        // (If it had used scene.camera at X=9000, this would be -4000.)
        const ls = internal._ownLightsScratch!;
        expect(ls).toBeTruthy();
        expect(ls[4]).toBe(0);
        expect(ls[5]).toBe(0);
        expect(ls[6]).toBe(3);
    });

    it("uses the camera viewport's effective aspect ratio for geometry projection", async () => {
        const { createArcRotateCamera } = await import("../../../packages/babylon-lite/src/camera/arc-rotate");
        const { getViewProjectionMatrix } = await import("../../../packages/babylon-lite/src/camera/camera");
        const engine = makeMockEngine();
        const setViewport = vi.fn();
        const setScissorRect = vi.fn();
        engine._currentEncoder = {
            beginRenderPass: () =>
                ({
                    setViewport,
                    setScissorRect,
                    setBindGroup: () => undefined,
                    setPipeline: () => undefined,
                    end: () => undefined,
                }) as unknown as GPURenderPassEncoder,
        } as unknown as GPUCommandEncoder;
        const scene = createSceneContext(engine, { defaultRenderTask: false }) as SceneContext;
        const camera = createArcRotateCamera(0, Math.PI / 2, 5, { x: 0, y: 0, z: 0 });
        camera.viewport = { x: 0, y: 0, width: 0.5, height: 1 };
        scene.camera = camera;
        const task = createGeometryRendererTask(
            {
                textureDescriptions: [{ type: GeometryTextureType.WORLD_POSITION }],
                size: { width: 200, height: 100 },
                meshes: [],
            },
            engine,
            scene
        ) as unknown as {
            _preload(): Promise<void>;
            record(): void;
            execute(): number;
            _sceneData: Float32Array;
        };

        await task._preload();
        task.record();
        task.execute();
        const effective = Array.from(getViewProjectionMatrix(camera, 1));
        const raw = Array.from(getViewProjectionMatrix(camera, 2));

        expect(Array.from(task._sceneData.subarray(0, 16))).toEqual(effective);
        expect(effective).not.toEqual(raw);
        expect(setViewport).toHaveBeenCalledExactlyOnceWith(0, 0, 100, 100, 0, 1);
        expect(setScissorRect).toHaveBeenCalledExactlyOnceWith(0, 0, 100, 100);
    });

    // ── Scene-mutation re-sync (stale `_bound` after removal / material swap) ──────
    // `execute()` re-syncs `_bound` when `scene._renderableVersion` advances so a
    // removed mesh is never drawn against destroyed UBOs/vertex buffers and a swapped
    // material's view is rebuilt make-before-break. Uses real Standard geometry
    // renderables (like the FO test) so the binding/view/disposer wiring is exercised.
    // `forward` gives the scene meshes forward renderables, which lets the task tell the entries a
    // mutation touched apart: "stub" pushes the renderable a scene build would track for each mesh
    // (mutations are then simulated with `replaceForward` / `addMesh`), while "scene" adds the meshes
    // with `addToScene` and boots the real Standard group build, so later mutations go through the
    // scene's own producers.
    async function setupGeoTask(
        meshCount: number,
        explicitMeshes = false,
        forward: "none" | "stub" | "scene" = "none",
        type = GeometryTextureType.WORLD_POSITION,
        prepareEngine?: (engine: EngineContext) => void
    ) {
        const { createStandardMaterial } = await import("../../../packages/babylon-lite/src/material/standard/create-standard-material");
        const makeWorld = (x: number): Float32Array => {
            const m = new Float32Array(16);
            m[0] = m[5] = m[10] = m[15] = 1;
            m[12] = x;
            return m;
        };
        const drawnIndexCounts: number[] = [];
        const passEncoder = {
            setBindGroup: () => undefined,
            setPipeline: () => undefined,
            setVertexBuffer: () => undefined,
            setIndexBuffer: () => undefined,
            drawIndexed: (indexCount: number) => drawnIndexCounts.push(indexCount),
            drawIndexedIndirect: () => undefined,
            end: () => undefined,
        };
        const engine = makeMockEngine();
        (engine._device as unknown as { queue: { writeBuffer: () => void; writeTexture: () => void } }).queue = {
            writeBuffer: () => undefined,
            writeTexture: () => undefined,
        };
        Object.assign(engine, {
            _currentEncoder: { beginRenderPass: () => passEncoder } as unknown as GPUCommandEncoder,
            _retirements: [] as Array<() => void>,
        });
        prepareEngine?.(engine);
        const scene = createSceneContext(engine, { defaultRenderTask: false }) as SceneContext;
        (scene as { camera?: unknown }).camera = {
            worldMatrix: makeWorld(0),
            worldMatrixVersion: 1,
            fov: 0.8,
            nearPlane: 0.1,
            farPlane: 1000,
            _viewCache: new Float32Array(16),
            _viewVer: -1,
            _projCache: new Float32Array(16),
            _projVer: -1,
            _projAspect: -1,
            _vpCache: new Float32Array(16),
            _vpVer: -1,
            _vpAspect: -1,
        };
        type M = import("../../../packages/babylon-lite/src/mesh/mesh").Mesh;
        const makeMesh = (i: number, material = createStandardMaterial()): M => {
            material.alpha = 1;
            return {
                material,
                worldMatrix: makeWorld(i),
                worldMatrixVersion: 1,
                hasVertexAlpha: false,
                skeleton: null,
                thinInstances: null,
                morphTargets: null,
                visible: true,
                // Distinct indexCount per mesh so a draw can be attributed to a mesh.
                _gpu: { positionBuffer: {}, normalBuffer: {}, indexBuffer: {}, indexCount: 10 + i, indexFormat: "uint32" },
            } as unknown as M;
        };
        const meshes: M[] = [];
        for (let i = 0; i < meshCount; i++) {
            meshes.push(makeMesh(i));
        }
        const forwardRenderable = (mesh: M): Renderable => ({ mesh, order: 100, isTransparent: false }) as unknown as Renderable;
        if (forward === "scene") {
            for (const mesh of meshes) {
                addToScene(scene, mesh);
            }
            await buildScene(scene);
        } else {
            scene.meshes.push(...meshes);
        }
        if (forward === "stub") {
            scene._renderables.push(...meshes.map(forwardRenderable));
        }
        /** "stub": a forward rebuild of `mesh` (material swap or rebuild, new capability) — the scene tracks a new renderable. */
        const replaceForward = (mesh: M): void => {
            scene._renderables.splice(
                scene._renderables.findIndex((renderable) => renderable.mesh === mesh),
                1,
                forwardRenderable(mesh)
            );
            scene._renderableVersion++;
        };
        /** "stub": a Standard mesh added to the running scene and forward-built (with its own material by default). */
        const addMesh = (material?: ReturnType<typeof createStandardMaterial>): M => {
            const mesh = makeMesh(scene.meshes.length, material);
            scene.meshes.push(mesh);
            scene._renderables.push(forwardRenderable(mesh));
            scene._renderableVersion++;
            return mesh;
        };
        const config: GeometryRendererTaskConfig = {
            textureDescriptions: [{ type }],
            ...(explicitMeshes ? { meshes } : {}),
        };
        const task = createGeometryRendererTask(config, engine, scene);
        const internal = task as unknown as {
            _preload(): Promise<void>;
            record(): void;
            execute(): number;
            dispose(): void;
            _removeMesh(mesh: object): void;
            _bound: Array<{
                _mesh: M;
                _view: { source: unknown; _buildGroup: { _rebuildSingle?: MeshRebuilder } };
                _binding: { renderable: object };
                _lifetimeDisposers: (() => void)[];
            }>;
            _views: Map<unknown, unknown>;
            _sceneUBO: GPUBuffer;
            _paramsUBO: GPUBuffer | null;
            _sceneBG: GPUBindGroupDescriptor;
            _createNodeGeometryView: ((source: unknown, config: unknown) => unknown) | null;
        };
        await internal._preload();
        internal.record();
        return { scene, internal, config, meshes, drawnIndexCounts, engine, createStandardMaterial, makeMesh, replaceForward, addMesh };
    }

    /** Device and retirement probes for the reuse assertions below. */
    function probeGpu(engine: EngineContext) {
        const device = engine._device;
        return {
            createShaderModule: vi.spyOn(device, "createShaderModule"),
            createRenderPipeline: vi.spyOn(device, "createRenderPipeline"),
            createBindGroup: vi.spyOn(device, "createBindGroup"),
            retirements: (engine as unknown as { _retirements: Array<() => void> })._retirements,
        };
    }

    const idxCount = (m: Mesh): number => (m as unknown as { _gpu: { indexCount: number } })._gpu.indexCount;

    function simulateMeshRemoval(scene: SceneContext, task: { _removeMesh(mesh: object): void }, mesh: Mesh): void {
        // Simulate removeFromScene: evict task-owned geometry resources first, then
        // drop the mesh from the scene and bump the mutation version.
        task._removeMesh(mesh);
        scene.meshes.splice(scene.meshes.indexOf(mesh), 1);
        scene._renderableVersion++;
    }

    it("drops a removed mesh from _bound on the next execute so it is not drawn against destroyed resources", async () => {
        const { scene, internal, meshes, drawnIndexCounts } = await setupGeoTask(2);
        expect(internal._bound.map((b) => b._mesh)).toEqual(meshes);

        const removed = meshes[1]!;
        simulateMeshRemoval(scene, internal, removed);
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0]]);

        drawnIndexCounts.length = 0;
        const draws = internal.execute();

        // Removed mesh is no longer bound → not drawn (its distinct indexCount absent),
        // and execute completed without touching its destroyed UBOs (no throw).
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0]]);
        expect(drawnIndexCounts).toContain(idxCount(meshes[0]!));
        expect(drawnIndexCounts).not.toContain(idxCount(removed));
        expect(draws).toBe(1);
    });

    it("drops a removed mesh even when the task was created with an explicit mesh list", async () => {
        const { scene, internal, meshes, drawnIndexCounts } = await setupGeoTask(2, true);
        const removed = meshes[1]!;
        simulateMeshRemoval(scene, internal, removed);

        drawnIndexCounts.length = 0;
        const draws = internal.execute();

        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0]]);
        expect(drawnIndexCounts).not.toContain(idxCount(removed));
        expect(draws).toBe(1);
    });

    it("rebuilds a swapped mesh's geometry view on the next execute (make-before-break, no use-after-free)", async () => {
        const { scene, internal, meshes, engine, createStandardMaterial } = await setupGeoTask(1);
        const mesh = meshes[0]!;
        const oldView = internal._bound[0]!._view;
        expect(oldView.source).toBe(mesh.material);
        const oldLifetime = internal._bound[0]!._lifetimeDisposers;
        expect(oldLifetime.length).toBeGreaterThan(0);

        // Swap the material and bump the mutation version, mirroring processMaterialSwaps.
        const newMat = createStandardMaterial();
        (mesh as unknown as { material: unknown }).material = newMat;
        scene._renderableVersion++;

        const retirements = (engine as unknown as { _retirements: Array<() => void> })._retirements;
        retirements.length = 0;
        internal.execute();

        // The mesh's view is rebuilt to wrap the NEW material...
        expect(internal._bound).toHaveLength(1);
        const newView = internal._bound[0]!._view;
        expect(newView).not.toBe(oldView);
        expect(newView.source).toBe(newMat);
        // ...and the old binding is retired make-before-break (deferred GPU free queued),
        // not destroyed synchronously under a possibly-in-flight frame.
        expect(retirements.length).toBeGreaterThan(0);
        expect(oldLifetime.length).toBeGreaterThan(0);
        retirements.forEach((r) => r());
        expect(oldLifetime).toHaveLength(0);
    });

    // ── Incremental re-sync: an entry lives as long as the forward build it was made alongside ──────
    // Every scene mutation used to rebuild the whole pass: new views (so every variant recompiled), new
    // per-mesh UBOs and bind groups, and the whole previous generation retired — for one added mesh, a
    // resize, or an unrelated material swap. These pin which entries a sync may keep and which it rebuilds.

    it("rebuilds only the entry each scene producer touched: material setter, markMeshRenderableDirty, rebuildMaterial, addToScene", async () => {
        // Real producers over a real Standard group build. A carried entry relies on each of them replacing the
        // one scene renderable of the mesh it touched and leaving every other mesh's renderable alone.
        const { scene, internal, meshes, engine, createStandardMaterial, makeMesh } = await setupGeoTask(3, false, "scene");
        const forwardOf = (mesh: Mesh): Renderable | undefined => scene._renderables.find((renderable) => renderable.mesh === mesh);
        expect(internal._bound.map((entry) => entry._mesh)).toEqual(meshes);
        const [a, b, c] = internal._bound;
        const rebuild = vi.spyOn(a!._view._buildGroup, "_rebuildSingle");
        const createShaderModule = vi.spyOn(engine._device, "createShaderModule");
        /** Run one producer, drain the swap queue like the render loop, then re-sync the geometry pass. */
        const sync = async (produce: () => unknown): Promise<{ forward: Mesh[]; geometry: unknown[] }> => {
            const before = scene.meshes.map(forwardOf);
            const version = scene._renderableVersion;
            await produce();
            await processMaterialSwaps(scene);
            expect(scene._renderableVersion).toBeGreaterThan(version);
            rebuild.mockClear();
            createShaderModule.mockClear();
            internal.execute();
            return { forward: scene.meshes.filter((mesh, index) => forwardOf(mesh) !== before[index]), geometry: rebuild.mock.calls.map((call) => call[1]) };
        };
        try {
            // Material setter, drained by processMaterialSwaps: the entry follows the new material.
            const swapped = createStandardMaterial();
            swapped.alpha = 1;
            expect(await sync(() => ((meshes[1] as unknown as { material: unknown }).material = swapped))).toEqual({ forward: [meshes[1]], geometry: [meshes[1]] });
            const b2 = internal._bound[1]!;
            expect(b2).not.toBe(b);
            expect(b2._view.source).toBe(swapped);
            expect(internal._bound[0]).toBe(a);
            expect(internal._bound[2]).toBe(c);

            // markMeshRenderableDirty: a new entry on the same view, nothing compiled.
            expect(await sync(() => markMeshRenderableDirty(meshes[2]!))).toEqual({ forward: [meshes[2]], geometry: [meshes[2]] });
            const c2 = internal._bound[2]!;
            expect(c2).not.toBe(c);
            expect(c2._view).toBe(c!._view);
            expect(createShaderModule).not.toHaveBeenCalled();
            expect(internal._bound[0]).toBe(a);
            expect(internal._bound[1]).toBe(b2);

            // rebuildMaterial: the material's render features are recomputed, so its mesh gets a fresh view.
            const material = meshes[0]!.material!;
            expect(await sync(() => rebuildMaterial(scene, material))).toEqual({ forward: [meshes[0]], geometry: [meshes[0]] });
            const a2 = internal._bound[0]!;
            expect(a2).not.toBe(a);
            expect(a2._view).not.toBe(a!._view);
            expect(a2._view.source).toBe(material);
            expect(internal._bound[1]).toBe(b2);
            expect(internal._bound[2]).toBe(c2);

            // addToScene on the running scene: only the newcomer is built, on the drawn material's cached view.
            const sibling = makeMesh(3, material as Parameters<typeof makeMesh>[1]);
            expect(await sync(() => addToScene(scene, sibling))).toEqual({ forward: [sibling], geometry: [sibling] });
            expect(internal._bound[0]).toBe(a2);
            expect(internal._bound[1]).toBe(b2);
            expect(internal._bound[2]).toBe(c2);
            expect(internal._bound[3]!._mesh).toBe(sibling);
            expect(internal._bound[3]!._view).toBe(a2._view);
            expect(createShaderModule).not.toHaveBeenCalled();
        } finally {
            rebuild.mockRestore();
        }
    });

    it("keeps unchanged meshes' geometry entries when another mesh joins the scene", async () => {
        const { internal, engine, addMesh } = await setupGeoTask(2, false, "stub");
        const [a, b] = internal._bound;
        const gpu = probeGpu(engine);
        const rebuild = vi.spyOn(a!._view._buildGroup, "_rebuildSingle");
        try {
            const added = addMesh();
            internal.execute();

            expect(rebuild.mock.calls.map((call) => call[1])).toEqual([added]);
            expect(internal._bound).toHaveLength(3);
            expect(internal._bound[0]).toBe(a);
            expect(internal._bound[1]).toBe(b);
            expect(internal._bound[2]!._mesh).toBe(added);
            // Only the newcomer composes (one variant, one pipeline) and binds. Its WGSL equals the kept entries',
            // so the shared shader modules compile nothing.
            expect(gpu.createRenderPipeline).toHaveBeenCalledOnce();
            expect(gpu.createShaderModule).not.toHaveBeenCalled();
            expect(gpu.createBindGroup).toHaveBeenCalledOnce();
            // Nothing was superseded, so nothing is retired and the kept entries still own their resources.
            expect(gpu.retirements).toHaveLength(0);
            expect(a!._lifetimeDisposers.length).toBeGreaterThan(0);
            expect(b!._lifetimeDisposers.length).toBeGreaterThan(0);
        } finally {
            rebuild.mockRestore();
        }
    });

    it("rebuilds only the mesh whose forward renderable was replaced, retiring its old entry make-before-break", async () => {
        const { internal, meshes, engine, replaceForward } = await setupGeoTask(2, false, "stub");
        const [a, b] = internal._bound;
        const gpu = probeGpu(engine);
        const rebuild = vi.spyOn(a!._view._buildGroup, "_rebuildSingle");
        try {
            replaceForward(meshes[1]!);
            internal.execute();

            expect(rebuild.mock.calls.map((call) => call[1])).toEqual([meshes[1]]);
            expect(internal._bound[0]).toBe(a);
            const rebuilt = internal._bound[1]!;
            expect(rebuilt).not.toBe(b);
            expect(rebuilt._mesh).toBe(meshes[1]);
            // Same material: the replacement reuses the view and its compiled variant.
            expect(rebuilt._view).toBe(b!._view);
            expect(gpu.createShaderModule).not.toHaveBeenCalled();
            // The superseded entry stays intact until the submitted frame drains; the kept one is never touched.
            expect(gpu.retirements).toHaveLength(1);
            expect(b!._lifetimeDisposers.length).toBeGreaterThan(0);
            gpu.retirements.forEach((retire) => retire());
            expect(b!._lifetimeDisposers).toHaveLength(0);
            expect(a!._lifetimeDisposers.length).toBeGreaterThan(0);
            expect(rebuilt._lifetimeDisposers.length).toBeGreaterThan(0);
        } finally {
            rebuild.mockRestore();
        }
    });

    it("keeps a shared Standard variant's material UBO alive across deferred retirements until its last owner is released", async () => {
        // Two meshes of one material share one compiled variant and its material UBO, which now outlive the entries
        // that created them. A replacement retains the variant before the superseded entry's deferred release, so
        // the UBO is never destroyed while an entry still draws with it.
        const { internal, meshes, engine, replaceForward, addMesh } = await setupGeoTask(1, false, "stub");
        addMesh(meshes[0]!.material as Parameters<typeof addMesh>[0]);
        internal.execute();
        const [a, b] = internal._bound;
        expect(b!._view).toBe(a!._view);
        const variants = (a!._view as unknown as { _geometry: Map<string, { _matUBO: GPUBuffer }> })._geometry;
        expect(variants.size).toBe(1);
        const [key, variant] = [...variants][0]!;
        const destroy = vi.spyOn(variant._matUBO, "destroy");
        const retirements = (engine as unknown as { _retirements: Array<() => void> })._retirements;
        const drain = (): void => retirements.splice(0).forEach((retire) => retire());
        drain(); // settle whatever the setup retired, so each step below counts only its own retirement

        for (const entry of [b!, a!]) {
            replaceForward(entry._mesh);
            internal.execute();
            expect(retirements).toHaveLength(1);
            drain();
            expect(entry._lifetimeDisposers).toHaveLength(0);
            expect(destroy).not.toHaveBeenCalled();
            expect(variants.get(key)).toBe(variant);
        }
        expect(internal._bound).not.toContain(a);
        expect(internal._bound).not.toContain(b);
        expect(internal._bound).toHaveLength(2);
        internal._bound.forEach((entry) => expect(entry._view).toBe(a!._view));

        // Only the last owner's release destroys it.
        internal.dispose();
        drain();
        expect(destroy).toHaveBeenCalledOnce();
        expect(variants.has(key)).toBe(false);
    });

    it("shares the cached view and compiled variant with a later mesh of the same material", async () => {
        const { internal, meshes, engine, addMesh } = await setupGeoTask(1, false, "stub");
        const [a] = internal._bound;
        const gpu = probeGpu(engine);

        const sibling = addMesh(meshes[0]!.material as Parameters<typeof addMesh>[0]);
        internal.execute();

        expect(internal._bound[0]).toBe(a);
        expect(internal._bound[1]!._mesh).toBe(sibling);
        expect(internal._bound[1]!._view).toBe(a!._view);
        expect(gpu.createShaderModule).not.toHaveBeenCalled();
        expect(gpu.createRenderPipeline).not.toHaveBeenCalled();
    });

    it("keeps every current entry when the task re-records (resize / frame-graph rebuild), and still retires them on dispose", async () => {
        const { internal, engine } = await setupGeoTask(2, false, "stub");
        const before = [...internal._bound];
        const gpu = probeGpu(engine);
        const rebuild = vi.spyOn(before[0]!._view._buildGroup, "_rebuildSingle");
        try {
            internal.record();

            expect(internal._bound).toHaveLength(2);
            internal._bound.forEach((entry, index) => expect(entry).toBe(before[index]));
            expect(rebuild).not.toHaveBeenCalled();
            expect(gpu.createShaderModule).not.toHaveBeenCalled();
            // The scene bind group is the only one a re-record creates.
            expect(gpu.createBindGroup).toHaveBeenCalledOnce();
            expect(gpu.retirements).toHaveLength(0);
        } finally {
            rebuild.mockRestore();
        }

        internal.dispose();
        expect(gpu.retirements).toHaveLength(1);
        gpu.retirements.forEach((retire) => retire());
        for (const entry of before) {
            expect(entry._lifetimeDisposers).toHaveLength(0);
        }
    });

    // Views and entries capture the task camera, the culling direction and the device, none of which the forward
    // renderable they are carried by reflects: changing any of them must rebuild the whole pass, as before.
    type GeoEntry = Awaited<ReturnType<typeof setupGeoTask>>["internal"]["_bound"][number];
    const viewOf = (entry: GeoEntry) => entry._view as unknown as { _camera: unknown; _reverseCulling: boolean; _gpUBO: GPUBuffer | null };
    const pipelineOf = (entry: GeoEntry) => (entry._binding as unknown as { pipeline: GPURenderPipelineDescriptor }).pipeline;

    /** Every entry and its view were replaced, and the superseded generation is retired make-before-break. */
    function expectRebuiltPass(bound: readonly GeoEntry[], before: readonly GeoEntry[], retirements: Array<() => void>): void {
        expect(bound).toHaveLength(before.length);
        bound.forEach((entry, index) => {
            expect(entry).not.toBe(before[index]);
            expect(entry._view).not.toBe(before[index]!._view);
        });
        expect(retirements).toHaveLength(1);
        before.forEach((entry) => expect(entry._lifetimeDisposers.length).toBeGreaterThan(0));
        retirements.splice(0).forEach((retire) => retire());
        before.forEach((entry) => expect(entry._lifetimeDisposers).toHaveLength(0));
    }

    it("rebuilds every entry and view against a replaced config.camera on the next record", async () => {
        const { scene, internal, config, engine } = await setupGeoTask(2, false, "stub");
        const before = [...internal._bound];
        expect(before.map((entry) => viewOf(entry)._camera)).toEqual([null, null]);
        // An omitted and a null override are the same choice: moving between them carries every entry.
        config.camera = null;
        internal.record();
        internal._bound.forEach((entry, index) => expect(entry).toBe(before[index]));
        delete config.camera;
        internal.record();
        internal._bound.forEach((entry, index) => expect(entry).toBe(before[index]));
        const gpu = probeGpu(engine);
        const camera = { ...(scene.camera as object) } as GeometryRendererTaskConfig["camera"];

        config.camera = camera;
        internal.record();

        expectRebuiltPass(internal._bound, before, gpu.retirements);
        expect(internal._bound.map((entry) => viewOf(entry)._camera)).toEqual([camera, camera]);
        // Unchanged again: the next re-record carries the rebuilt entries.
        const rebuilt = [...internal._bound];
        internal.record();
        internal._bound.forEach((entry, index) => expect(entry).toBe(rebuilt[index]));
    });

    /** One tracked Standard mesh at world X = 0 on a floating-origin engine, recorded without `config.camera`.
     *  `cameraAt` copies the scene camera to world X = `x` with the given world-matrix counter (and its own matrix
     *  caches); `uploadedX` tells whether any buffer upload in `uploads` (since setup, or since a test emptied it)
     *  carries a world translation X of `x`, so -9000 is the mesh packed against a camera at X = 9000. */
    async function setupFloatingOriginTask() {
        const { makePackMeshWorld } = await import("../../../packages/babylon-lite/src/large-world/pack-mat4-with-offset");
        const { wrapRenderableForFO, applyLightFoOffset } = await import("../../../packages/babylon-lite/src/large-world/floating-origin");
        const setup = await setupGeoTask(1, false, "stub", GeometryTextureType.WORLD_POSITION, (eng) =>
            Object.assign(eng, {
                useFloatingOrigin: true,
                _makePackMeshWorld: makePackMeshWorld,
                _wrapRenderableForFO: wrapRenderableForFO,
                _applyLightFoOffset: applyLightFoOffset,
            })
        );
        const uploads: Float32Array[] = [];
        (setup.engine._device.queue as unknown as { writeBuffer: (...a: unknown[]) => void }).writeBuffer = (...a: unknown[]) => {
            const data = a[2] as ArrayBuffer | ArrayBufferView;
            uploads.push(new Float32Array(ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data.slice(0)));
        };
        type TaskCamera = NonNullable<GeometryRendererTaskConfig["camera"]>;
        const cameraAt = (x: number, worldMatrixVersion: number): TaskCamera => {
            const camera = setup.scene.camera as unknown as { worldMatrix: Float32Array };
            const copy = {
                ...camera,
                worldMatrix: Float32Array.from(camera.worldMatrix),
                worldMatrixVersion,
                _viewCache: new Float32Array(16),
                _viewVer: -1,
                _projCache: new Float32Array(16),
                _projVer: -1,
                _vpCache: new Float32Array(16),
                _vpVer: -1,
            };
            copy.worldMatrix[12] = x;
            return copy as unknown as TaskCamera;
        };
        const uploadedX = (x: number): boolean => uploads.some((f) => f.length >= 16 && f[12] === x);
        return { ...setup, cameraAt, uploads, uploadedX };
    }

    it("re-packs a tracked floating-origin entry against a replaced scene camera when the task has no camera of its own", async () => {
        const { scene, internal, config, engine, cameraAt, uploadedX } = await setupFloatingOriginTask();
        expect(config.camera).toBeUndefined();
        internal.execute();
        const before = [...internal._bound];
        const gpu = probeGpu(engine);

        // A different scene camera, far from the old origin, whose world-matrix counter happens to equal the old one.
        (scene as { camera?: unknown }).camera = cameraAt(9000, scene.camera!.worldMatrixVersion);
        internal.record();
        internal.execute();

        // The mesh (world X = 0) is packed relative to the new camera: 0 - 9000.
        expect(uploadedX(-9000)).toBe(true);
        expectRebuiltPass(internal._bound, before, gpu.retirements);
    });

    it("pins a tracked floating-origin entry to config.camera once it overrides the scene camera the entry was built for", async () => {
        const { scene, internal, config, engine, meshes, cameraAt, uploadedX } = await setupFloatingOriginTask();
        internal.execute();
        const before = [...internal._bound];
        const gpu = probeGpu(engine);
        const first = scene.camera!;

        // The pass keeps drawing with the same camera, now as an override: the entry built without one follows
        // `scene.camera`, so the switch must rebuild it against the override.
        config.camera = first;
        internal.record();
        const pinned = [...internal._bound];
        // `scene.camera` moves on to a far camera with another world-matrix counter while the override stays.
        (scene as { camera?: unknown }).camera = cameraAt(9000, first.worldMatrixVersion + 1);
        internal.record();
        internal.execute();

        // The pass draws with the override (origin X = 0): the mesh at X = 0 is never packed as 0 - 9000.
        expect(uploadedX(-9000)).toBe(false);
        expectRebuiltPass(pinned, before, gpu.retirements);
        expect(viewOf(pinned[0]!)._camera).toBe(first);
        // Neither the override nor the effective camera changed with `scene.camera`: the pinned entry was carried.
        expect(internal._bound).toHaveLength(1);
        expect(internal._bound[0]).toBe(pinned[0]);
        // A later move of the mesh is packed against the override as well: X = 5, not 5 - 9000.
        const mesh = meshes[0] as unknown as { worldMatrix: Float32Array; worldMatrixVersion: number };
        expect(uploadedX(5)).toBe(false);
        mesh.worldMatrix[12] = 5;
        mesh.worldMatrixVersion++;
        internal.execute();
        expect(uploadedX(5)).toBe(true);
        expect(uploadedX(5 - 9000)).toBe(false);
    });

    it("lets a tracked floating-origin entry follow scene.camera once config.camera no longer overrides the camera it was built for", async () => {
        const { scene, internal, config, engine, cameraAt, uploadedX } = await setupFloatingOriginTask();
        const override = cameraAt(0, 1);
        config.camera = override;
        internal.record();
        internal.execute();
        const gpu = probeGpu(engine);
        gpu.retirements.splice(0).forEach((retire) => retire());
        const before = [...internal._bound];
        expect(viewOf(before[0]!)._camera).toBe(override);

        // The override becomes the scene camera and leaves the config: the pass keeps drawing with the same camera,
        // but from now on with whatever `scene.camera` is, so the switch must rebuild the entry to follow it.
        (scene as { camera?: unknown }).camera = override;
        delete config.camera;
        internal.record();
        const following = [...internal._bound];
        // The next frame after `scene.camera` moves on to a far camera with another world-matrix counter, before any
        // rebuild.
        (scene as { camera?: unknown }).camera = cameraAt(9000, override.worldMatrixVersion + 1);
        internal.execute();

        // The pass draws with the new scene camera: the mesh at X = 0 is packed against it, 0 - 9000.
        expect(uploadedX(-9000)).toBe(true);
        expectRebuiltPass(following, before, gpu.retirements);
        expect(viewOf(following[0]!)._camera).toBeNull();
    });

    it("rebuilds a tracked floating-origin entry on the next record once frames drew with other scene cameras, even with the stamped camera back", async () => {
        const { scene, internal, engine, cameraAt, uploads, uploadedX } = await setupFloatingOriginTask();
        const home = cameraAt(100, 1);
        (scene as { camera?: unknown }).camera = home;
        internal.record();
        internal.execute();
        expect(uploadedX(-100)).toBe(true);
        const gpu = probeGpu(engine);
        gpu.retirements.splice(0).forEach((retire) => retire());
        const before = [...internal._bound];

        // Frames without a rebuild. The entry re-packs whenever the scene camera's identity or world-matrix counter
        // differs from the one it compared last, so it ends packed against the camera at X = -500 (0 + 500), even
        // though that camera's counter equals `home`'s: per-object counters start equal.
        (scene as { camera?: unknown }).camera = cameraAt(9000, 2);
        internal.execute();
        (scene as { camera?: unknown }).camera = cameraAt(-500, 1);
        internal.execute();
        expect(uploadedX(500)).toBe(true);
        // `home` is drawn again with an equal counter: the camera identity change alone re-packs the entry against it.
        (scene as { camera?: unknown }).camera = home;
        uploads.length = 0;
        internal.execute();
        expect(uploadedX(-100)).toBe(true);
        uploads.length = 0;

        // A record (a resize or `frameGraph.build()`) sees the stamped camera again, but must not carry the entry.
        internal.record();
        internal.execute();

        // The rebuilt entry is packed against `home`: 0 - 100.
        expect(uploadedX(-100)).toBe(true);
        expectRebuiltPass(internal._bound, before, gpu.retirements);
    });

    it("rebuilds every entry, view and pipeline with the flipped culling once config.reverseCulling changes", async () => {
        const { internal, config, engine } = await setupGeoTask(2, false, "stub");
        const before = [...internal._bound];
        expect(before.map((entry) => pipelineOf(entry).primitive?.cullMode)).toEqual(["back", "back"]);
        const gpu = probeGpu(engine);

        config.reverseCulling = true;
        internal.record();

        expectRebuiltPass(internal._bound, before, gpu.retirements);
        expect(internal._bound.map((entry) => viewOf(entry)._reverseCulling)).toEqual([true, true]);
        expect(internal._bound.map((entry) => pipelineOf(entry).primitive?.cullMode)).toEqual(["front", "front"]);
        expect(gpu.createRenderPipeline).toHaveBeenCalledTimes(2);
    });

    it("rebuilds the task's buffers, views and entries on a replacement device without reusing a lost-device object", async () => {
        // NORMALIZED_VIEW_DEPTH gives the task a params UBO, which every view binds.
        const { internal, meshes, engine, replaceForward } = await setupGeoTask(2, false, "stub", GeometryTextureType.NORMALIZED_VIEW_DEPTH);
        const before = [...internal._bound];
        const lostSceneUBO = internal._sceneUBO;
        const lostParamsUBO = internal._paramsUBO;
        expect(lostParamsUBO).not.toBeNull();
        before.forEach((entry) => expect(viewOf(entry)._gpUBO).toBe(lostParamsUBO));
        const lost = probeGpu(engine);

        // Device-loss recovery: a replacement device, the scene's forward renderables rebuilt on it, then
        // `frameGraph.build()` records the task again.
        const device = makeMockEngine()._device;
        (device as unknown as { queue: object }).queue = { writeBuffer: () => undefined, writeTexture: () => undefined };
        engine._device = device;
        const made = (method: "createBuffer" | "createBindGroupLayout" | "createShaderModule" | "createRenderPipeline") => {
            const spy = vi.spyOn(device, method);
            return () => spy.mock.results.map((result) => result.value as unknown);
        };
        const [buffers, layouts, modules, pipelines] = [made("createBuffer"), made("createBindGroupLayout"), made("createShaderModule"), made("createRenderPipeline")];
        meshes.forEach(replaceForward);
        internal.record();

        // The task's own buffers and scene bind group live on the replacement device...
        expect(internal._sceneUBO).not.toBe(lostSceneUBO);
        expect(internal._paramsUBO).not.toBe(lostParamsUBO);
        expect(buffers()).toContain(internal._sceneUBO);
        expect(buffers()).toContain(internal._paramsUBO);
        expect(((internal._sceneBG.entries as GPUBindGroupEntry[])[0]!.resource as GPUBufferBinding).buffer).toBe(internal._sceneUBO);
        expect(layouts()).toContain(internal._sceneBG.layout);
        // ...and so does every entry: fresh views whose variants composed their modules, layouts and pipelines on it.
        expectRebuiltPass(internal._bound, before, lost.retirements);
        for (const entry of internal._bound) {
            expect(viewOf(entry)._gpUBO).toBe(internal._paramsUBO);
            const pipeline = pipelineOf(entry);
            expect(pipelines()).toContain(pipeline);
            expect(modules()).toContain(pipeline.vertex.module);
            expect(modules()).toContain(pipeline.fragment!.module);
            const bindGroupLayouts = [...(pipeline.layout as unknown as GPUPipelineLayoutDescriptor).bindGroupLayouts];
            expect(bindGroupLayouts.length).toBeGreaterThan(1);
            bindGroupLayouts.forEach((layout) => expect(layouts()).toContain(layout));
        }
        expect(lost.createShaderModule).not.toHaveBeenCalled();
        expect(lost.createRenderPipeline).not.toHaveBeenCalled();
        expect(lost.createBindGroup).not.toHaveBeenCalled();
    });

    it("keeps every carried entry when a replacement fails, and rebuilds only that mesh on retry", async () => {
        const { internal, meshes, engine, replaceForward } = await setupGeoTask(2, false, "stub");
        const previousBound = internal._bound;
        const [a, b] = previousBound;
        const gpu = probeGpu(engine);
        const buildGroup = a!._view._buildGroup;
        const originalRebuild = buildGroup._rebuildSingle;
        const staged = vi.fn();
        const attempted: unknown[] = [];
        buildGroup._rebuildSingle = (_scene, mesh, _material, resources) => {
            attempted.push(mesh);
            resources!._lifetimeDisposers.push(staged);
            throw new Error("replacement build failed");
        };
        replaceForward(meshes[1]!);
        try {
            expect(() => internal.execute()).toThrow("replacement build failed");
            expect(internal._bound).toBe(previousBound);
            expect(attempted).toEqual([meshes[1]]);
            expect(staged).toHaveBeenCalledOnce();
            expect(gpu.retirements).toHaveLength(0);
            expect(a!._lifetimeDisposers.length).toBeGreaterThan(0);
            expect(b!._lifetimeDisposers.length).toBeGreaterThan(0);
        } finally {
            buildGroup._rebuildSingle = originalRebuild;
        }

        internal.execute();
        expect(internal._bound[0]).toBe(a);
        expect(internal._bound[1]).not.toBe(b);
        expect(internal._bound[1]!._mesh).toBe(meshes[1]);
    });

    // A failed sync must leave the view cache exactly as the last publish left it: a view it created was built
    // against that sync's configuration and material, and must not be picked up by a later sync.
    /** `_views` still maps every published material to its published view, and nothing else. */
    function expectPublishedViews(views: Map<unknown, unknown>, published: ReadonlyArray<readonly [unknown, unknown]>): void {
        expect(views.size).toBe(published.length);
        published.forEach(([material, view]) => expect(views.get(material)).toBe(view));
    }

    /** Makes the second mesh's rebuild throw, after the first one built its candidate entry and view. */
    function failSecondRebuild(entry: GeoEntry, meshes: readonly Mesh[]) {
        const buildGroup = entry._view._buildGroup;
        const originalRebuild = buildGroup._rebuildSingle!;
        const candidates: Array<{ view: unknown; resources: MeshRebuildResources }> = [];
        buildGroup._rebuildSingle = (candidateScene, mesh, view, resources) => {
            if (mesh === meshes[1]) {
                throw new Error("replacement build failed");
            }
            candidates.push({ view, resources: resources! });
            return originalRebuild(candidateScene, mesh, view, resources);
        };
        const restore = (): void => {
            buildGroup._rebuildSingle = originalRebuild;
        };
        return { candidates, restore };
    }

    it("keeps the published views when a camera and culling switch fails, so a refresh after restoring them rebuilds on the restored view", async () => {
        const { scene, internal, config, meshes, engine, replaceForward } = await setupGeoTask(2, false, "stub");
        const previousBound = internal._bound;
        const [a, b] = previousBound;
        const published = [...internal._views];
        const gpu = probeGpu(engine);

        // Configuration B: the first mesh builds a B entry and view, then the second mesh's rebuild throws.
        const camera = { ...(scene.camera as object) } as GeometryRendererTaskConfig["camera"];
        config.camera = camera;
        config.reverseCulling = true;
        const failing = failSecondRebuild(a!, meshes);
        try {
            expect(() => internal.record()).toThrow("replacement build failed");
        } finally {
            failing.restore();
        }
        expect(failing.candidates).toHaveLength(1);
        const [candidate] = failing.candidates;
        const candidateView = candidate!.view as ReturnType<typeof viewOf> & { source: unknown };
        expect(candidateView.source).toBe(meshes[0]!.material);
        expect(candidateView._camera).toBe(camera);
        expect(candidateView._reverseCulling).toBe(true);
        expect(candidate!.resources._lifetimeDisposers).toHaveLength(0);
        expect(gpu.retirements).toHaveLength(0);
        expect(internal._bound).toBe(previousBound);
        expectPublishedViews(internal._views, published);

        // Configuration A again: the published entries are carried with their views.
        delete config.camera;
        delete config.reverseCulling;
        internal.record();
        expect(internal._bound[0]).toBe(a);
        expect(internal._bound[1]).toBe(b);
        expectPublishedViews(internal._views, published);

        // A forward refresh of the first mesh rebuilds its entry on A's view: A's camera packing and culling.
        replaceForward(meshes[0]!);
        internal.execute();
        const rebuilt = internal._bound[0]!;
        expect(rebuilt).not.toBe(a);
        expect(rebuilt._view).toBe(a!._view);
        expect(rebuilt._view).not.toBe(candidateView);
        expect(viewOf(rebuilt)._camera).toBeNull();
        expect(viewOf(rebuilt)._reverseCulling).toBe(false);
        expect(pipelineOf(rebuilt).primitive?.cullMode).toBe("back");
        expect(internal._bound[1]).toBe(b);
    });

    it("keeps the published views when an incremental sync fails after creating a candidate view", async () => {
        const { internal, meshes, engine, createStandardMaterial, replaceForward } = await setupGeoTask(2, false, "stub");
        const previousBound = internal._bound;
        const [a, b] = previousBound;
        const published = [...internal._views];
        const gpu = probeGpu(engine);

        // Same camera, culling and device: the first mesh takes a new material, so the sync creates a view for it,
        // then the second mesh's replacement throws.
        const swapped = createStandardMaterial();
        swapped.alpha = 1;
        (meshes[0] as unknown as { material: unknown }).material = swapped;
        replaceForward(meshes[0]!);
        replaceForward(meshes[1]!);
        const failing = failSecondRebuild(a!, meshes);
        try {
            expect(() => internal.execute()).toThrow("replacement build failed");
        } finally {
            failing.restore();
        }
        expect(failing.candidates).toHaveLength(1);
        const [candidate] = failing.candidates;
        expect((candidate!.view as { source: unknown }).source).toBe(swapped);
        expect(candidate!.resources._lifetimeDisposers).toHaveLength(0);
        expect(gpu.retirements).toHaveLength(0);
        expect(internal._bound).toBe(previousBound);
        expectPublishedViews(internal._views, published);
        expect(internal._views.has(swapped)).toBe(false);

        // The retry publishes its own view for the new material and reuses the published one of the other.
        internal.execute();
        expect(internal._bound[0]!._view.source).toBe(swapped);
        expect(internal._bound[1]).not.toBe(b);
        expect(internal._bound[1]!._view).toBe(b!._view);
        expect(internal._views.get(swapped)).toBe(internal._bound[0]!._view);
        expect(internal._views.has(a!._view.source)).toBe(false);
    });

    it("rebuilds a swapped mesh against its new material while its neighbours keep their entries", async () => {
        const { scene, internal, meshes, engine, createStandardMaterial, replaceForward } = await setupGeoTask(2, false, "stub");
        const [a, b] = internal._bound;
        const gpu = probeGpu(engine);

        // processMaterialSwaps: the mesh takes the new material and its forward renderable is rebuilt.
        const swapped = createStandardMaterial();
        (meshes[1] as unknown as { material: unknown }).material = swapped;
        replaceForward(meshes[1]!);
        internal.execute();

        expect(internal._bound[0]).toBe(a);
        const rebuilt = internal._bound[1]!;
        expect(rebuilt._view.source).toBe(swapped);
        expect(rebuilt._view).not.toBe(b!._view);
        expect(internal._views.get(meshes[0]!.material)).toBe(a!._view);
        expect(internal._views.has(b!._view.source)).toBe(false);
        gpu.retirements.forEach((retire) => retire());
        expect(b!._lifetimeDisposers).toHaveLength(0);
        expect(a!._lifetimeDisposers.length).toBeGreaterThan(0);

        // A swap seen before its forward rebuild still rebuilds the entry: it must not draw the old material.
        const original = b!._view.source;
        (meshes[1] as unknown as { material: unknown }).material = original;
        scene._renderableVersion++;
        internal.execute();
        expect(internal._bound[0]).toBe(a);
        expect(internal._bound[1]!._view.source).toBe(original);
    });

    it("gives a material a fresh view once its render-feature object is replaced, keeping other materials' entries", async () => {
        const { internal, meshes, replaceForward } = await setupGeoTask(2, false, "stub");
        const [a, b] = internal._bound;

        // `rebuildMaterial`: the render-feature object is dropped and the forward renderable rebuilt.
        (meshes[1]!.material as { _renderFeatures?: unknown })._renderFeatures = undefined;
        replaceForward(meshes[1]!);
        internal.execute();

        expect(internal._bound[0]).toBe(a);
        const rebuilt = internal._bound[1]!;
        expect(rebuilt).not.toBe(b);
        expect(rebuilt._view.source).toBe(meshes[1]!.material);
        expect(rebuilt._view).not.toBe(b!._view);
        expect(internal._views.get(meshes[1]!.material)).toBe(rebuilt._view);
        expect(internal._views.get(meshes[0]!.material)).toBe(a!._view);
    });

    it("retires the entry of a mesh that leaves the pass make-before-break, keeping the others", async () => {
        for (const explicitMeshes of [false, true]) {
            const { scene, internal, meshes, engine } = await setupGeoTask(3, explicitMeshes, "stub");
            const [a, b, c] = internal._bound;
            const gpu = probeGpu(engine);
            // Material cleared (unresolvable) on one mesh; with an explicit list, another one leaves the list.
            (meshes[1] as unknown as { material: unknown }).material = null;
            if (explicitMeshes) {
                meshes.splice(2, 1);
            } else {
                (meshes[2] as unknown as { material: unknown }).material = null;
            }
            scene._renderableVersion++;
            internal.execute();

            expect(internal._bound).toHaveLength(1);
            expect(internal._bound[0]).toBe(a);
            expect(gpu.retirements).toHaveLength(1);
            expect(b!._lifetimeDisposers.length).toBeGreaterThan(0);
            expect(c!._lifetimeDisposers.length).toBeGreaterThan(0);
            gpu.retirements.forEach((retire) => retire());
            expect(b!._lifetimeDisposers).toHaveLength(0);
            expect(c!._lifetimeDisposers).toHaveLength(0);
            expect(a!._lifetimeDisposers.length).toBeGreaterThan(0);
        }
    });

    it("keeps rebuilding Node entries and views on every sync while carrying its Standard neighbours", async () => {
        // A Node geometry resource snapshots the material's uniforms once; only a rebuild picks up later
        // changes, so Node entries must not be carried even when the mesh has a forward renderable of its own.
        const { scene, internal, meshes } = await setupGeoTask(1, false, "stub");
        const [standard] = internal._bound;
        const nodeMaterial = { _buildGroup: { _materialFamily: "node" }, _renderFeatures: { features: 0 } };
        const nodeMesh = { ...(meshes[0] as unknown as Record<string, unknown>), material: nodeMaterial } as unknown as Mesh;
        const views: unknown[] = [];
        internal._createNodeGeometryView = (source) => {
            const view = {
                source,
                _buildGroup: {
                    _rebuildSingle: (_scene: unknown, mesh: unknown) => {
                        const renderable = { mesh, isTransparent: false, order: 0, bind: () => ({ renderable, pipeline: {}, draw: () => 1 }) };
                        return renderable;
                    },
                },
            };
            views.push(view);
            return view;
        };
        scene.meshes.push(nodeMesh);
        scene._renderables.push({ mesh: nodeMesh, order: 100, isTransparent: false } as unknown as Renderable);
        scene._renderableVersion++;
        internal.execute();
        const first = internal._bound.find((entry) => entry._mesh === nodeMesh)!;

        scene._renderableVersion++;
        internal.execute();
        const second = internal._bound.find((entry) => entry._mesh === nodeMesh)!;

        expect(views).toHaveLength(2);
        expect(second).not.toBe(first);
        expect(second._view).not.toBe(first._view);
        expect(internal._bound[0]).toBe(standard);
    });

    it("does not keep earlier Node materials or views alive through the stamps of the published views", async () => {
        // A Node view is stamped with the sync that created it. A stamp that held that sync's view cache would keep
        // the previous Node view, its stamp, and so every earlier material and view alive after each swap.
        const { scene, internal, meshes } = await setupGeoTask(1, false, "stub");
        const nodeMesh = { ...(meshes[0] as unknown as Record<string, unknown>) } as unknown as Mesh;
        const swap = nodeMesh as unknown as { material: unknown };
        internal._createNodeGeometryView = (source) => ({
            source,
            _buildGroup: {
                _rebuildSingle: (_scene: unknown, mesh: unknown) => {
                    const renderable = { mesh, isTransparent: false, order: 0, bind: () => ({ renderable, pipeline: {}, draw: () => 1 }) };
                    return renderable;
                },
            },
        });
        scene.meshes.push(nodeMesh);
        /** Every view and material the published cache reaches through its views' stamps and sources. */
        const reachable = (): Set<unknown> => {
            const seen = new Set<unknown>();
            const visit = (value: unknown): void => {
                if (typeof value !== "object" || value === null || seen.has(value)) {
                    return;
                }
                seen.add(value);
                if (value instanceof Map) {
                    value.forEach((item, key) => {
                        visit(key);
                        visit(item);
                    });
                } else if (Array.isArray(value)) {
                    value.forEach(visit);
                } else {
                    visit((value as { _rf?: unknown })._rf);
                    visit((value as { source?: unknown }).source);
                }
            };
            internal._views.forEach(visit);
            return seen;
        };

        const earlier: unknown[] = [];
        for (let sync = 0; sync < 4; sync++) {
            swap.material = { _buildGroup: { _materialFamily: "node" }, _renderFeatures: { features: 0 } };
            scene._renderableVersion++;
            internal.execute();
            const entry = internal._bound.find((bound) => bound._mesh === nodeMesh)!;
            expect(entry._view.source).toBe(swap.material);
            expect(internal._views.size).toBe(2);
            const kept = reachable();
            expect(earlier.flatMap((value, index) => (kept.has(value) ? [index] : []))).toEqual([]);
            earlier.push(swap.material, entry._view);
        }
    });

    it("binds a mesh whose material family first appears after the task was preloaded", async () => {
        // `_preload` imports a family bridge only for families present at that moment. A PBR mesh
        // added to a Standard-only scene later used to reach an unloaded bridge and throw on every
        // frame, from `execute()` and from every `frameGraph.build()`.
        const { scene, internal, meshes } = await setupGeoTask(1);
        const { createPbrMaterial } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-material");
        type M = import("../../../packages/babylon-lite/src/mesh/mesh").Mesh;
        const late = { ...(meshes[0] as unknown as Record<string, unknown>), material: createPbrMaterial() } as unknown as M;
        scene.meshes.push(late);
        scene._renderableVersion++;

        expect(() => internal.execute()).not.toThrow();
        // The Standard mesh keeps rendering while the PBR bridge loads.
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0]]);

        // Once the bridge is in, the bound list is marked stale so the next execute binds the late mesh.
        const lateState = internal as unknown as { _lateLoad?: Promise<void>; _createPbrGeometryView: unknown; _boundVer: number };
        expect(lateState._lateLoad).toBeInstanceOf(Promise);
        await lateState._lateLoad;
        expect(lateState._createPbrGeometryView).toBeTypeOf("function");
        expect(lateState._boundVer).toBe(-1);
        expect(lateState._lateLoad).toBeUndefined();
    });

    // A late PBR mesh is forward-built asynchronously. These drive the geometry task through that pending
    // window with the REAL PBR geometry builder, which throws on a missing or unusable context — so binding
    // the mesh too early fails the test the same way it stops the render loop.
    type LateMesh = import("../../../packages/babylon-lite/src/mesh/mesh").Mesh;
    type LateState = {
        _lateLoad?: Promise<void>;
        _createPbrGeometryView: ((source: unknown, config: unknown) => { _buildGroup: { _rebuildSingle?: unknown } }) | null;
    };

    type ForwardRenderable = Pick<Renderable, "mesh" | "_gen">;
    type PbrContext = { _shadowLights: unknown[] };
    type PbrScene = { _pbrGeomContext?: PbrContext };

    /** A forward PBR context as far as the task can tell them apart: an identity plus its shadow lights. */
    const pbrContext = (shadowLights: unknown[] = []): PbrContext => ({ _shadowLights: shadowLights });

    /** What the forward PBR build tracks for a mesh when it completes: a renderable stamped with the request
     *  the build made of its context — the context itself, the mesh feature bits (receive-shadows included),
     *  the light mode, the single-light type — and the material render-feature object. Written out the way
     *  `rebuildSingle` derives it (every light of these scenes affects every mesh). */
    function forwardRenderableFor(scene: { lights: readonly { lightType: string }[] }, mesh: LateMesh): ForwardRenderable {
        const context = (scene as unknown as PbrScene)._pbrGeomContext!;
        const receiveShadows = mesh.receiveShadows && context._shadowLights.length > 0;
        const lightMode = scene.lights.length === 0 ? 0 : scene.lights.length === 1 && !receiveShadows ? 1 : 2;
        const singleLightType = lightMode === 1 ? scene.lights[0]!.lightType : "";
        return { mesh, _gen: [context, _computeMeshFeatures(mesh, receiveShadows), lightMode, singleLightType, (mesh.material as { _renderFeatures?: unknown })._renderFeatures] };
    }

    /** Swap the PBR view's renderable builder for a recording one: the real PBR geometry renderable needs the
     *  composed scene shader, which the mocked device cannot provide. */
    function recordPbrGeometryBuilds(state: LateState): unknown[] {
        const realFactory = state._createPbrGeometryView!;
        const builtFor: unknown[] = [];
        // The views get a recording builder of their own: the real one is a module singleton, so patching it
        // would leak the stub into every later test of this file.
        const builder = {
            _rebuildSingle: (_scene: unknown, mesh: unknown) => {
                builtFor.push(mesh);
                const renderable = { mesh, isTransparent: false, order: 0, bind: () => ({ renderable, pipeline: {}, draw: () => 1 }) };
                return renderable;
            },
        };
        state._createPbrGeometryView = (source, viewConfig) => Object.create(realFactory(source, viewConfig), { _buildGroup: { value: builder } });
        return builtFor;
    }

    async function addLatePbrMesh(existingContext: boolean) {
        const setup = await setupGeoTask(1);
        const { scene, internal, meshes } = setup;
        const { createPbrMaterial } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-material");
        const material = createPbrMaterial();
        const late = { ...(meshes[0] as unknown as Record<string, unknown>), material, thinInstances: { count: 4 } } as unknown as LateMesh;
        const pbrScene = scene as unknown as PbrScene;
        // The PBR group as the runtime build leaves it while pending: the mesh has joined the group, but the
        // group's tracked output holds no renderable for it yet.
        const group = Object.assign([late], { o: [] as ForwardRenderable[] });
        scene._groups.set((material as unknown as { _buildGroup: never })._buildGroup, group as never);
        if (existingContext) {
            // An existing PBR scene: this context was composed before the late mesh existed (no thin-instance
            // helpers, no morph declarations) and is NOT sufficient to render it.
            pbrScene._pbrGeomContext = pbrContext();
        }
        scene.meshes.push(late);
        scene._renderableVersion++;

        const state = internal as unknown as LateState;
        internal.execute();
        await state._lateLoad;
        expect(state._createPbrGeometryView).toBeTypeOf("function");

        const completeForwardBuild = (): unknown[] => {
            const builtFor = recordPbrGeometryBuilds(state);
            // What the forward build does when it completes: publish the context, track the mesh's renderable
            // (stamped with the generation it was built for) in its group's output, bump the scene version.
            pbrScene._pbrGeomContext = pbrContext();
            group.o.push(forwardRenderableFor(scene, late));
            scene._renderableVersion++;
            return builtFor;
        };
        return { ...setup, late, completeForwardBuild };
    }

    it("keeps a late PBR mesh deferred while the scene has no PBR context yet", async () => {
        // First PBR mesh in a running Standard-only scene: the geometry bridge import can win the race against
        // the forward build, and `buildPbrGeometryRenderable()` then threw "scene has no PBR context"
        // synchronously out of `execute()` — outside the late-load rejection path.
        const { scene, internal, meshes, late, completeForwardBuild } = await addLatePbrMesh(false);

        expect(() => internal.execute()).not.toThrow();
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0]]);
        // Unrelated scene mutations and re-records in that window keep skipping it as well.
        scene._renderableVersion++;
        expect(() => internal.execute()).not.toThrow();
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0]]);

        const builtFor = completeForwardBuild();
        expect(() => internal.execute()).not.toThrow();
        expect(builtFor).toEqual([late]);
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0], late]);
    });

    it("keeps a late PBR mesh deferred while an existing PBR context cannot render it yet", async () => {
        // Existing PBR scene, first thin-instanced PBR mesh added at runtime, resize / re-record while its
        // forward build is pending. Any context used to be treated as sufficient, so the mesh was bound
        // against the old scene-wide composer: no thin-instance helpers (every instance at the base
        // transform) and, with morph targets, an invalid shader. It has to wait for ITS forward build.
        const { scene, internal, meshes, late, completeForwardBuild } = await addLatePbrMesh(true);

        expect(() => internal.execute()).not.toThrow();
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0]]);
        scene._renderableVersion++;
        expect(() => internal.execute()).not.toThrow();
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0]]);

        const builtFor = completeForwardBuild();
        expect(() => internal.execute()).not.toThrow();
        expect(builtFor).toEqual([late]);
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0], late]);
    });

    it("keeps an already-built PBR mesh out while a forward rebuild for its current generation is pending", async () => {
        // The retained-old-output window. An already forward-built PBR mesh gains thin instances and its
        // material goes through a same-group rebuild. Forward rebuilds are make-before-break, so until the
        // rebuild completes the group still tracks the OLD renderable. Historical membership in `group.o`
        // therefore proves nothing: if the geometry bridge finishes loading in that window, binding the mesh
        // pairs its new state with the old context — an instanced draw without the instance-matrix buffer.
        const { scene, internal, meshes } = await setupGeoTask(1);
        const { createPbrMaterial } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-material");
        const { _computePbrMaterialFeatures } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-flags");
        const material = createPbrMaterial() as unknown as { _buildGroup: never; _renderFeatures?: unknown };
        material._renderFeatures = _computePbrMaterialFeatures(material as never);
        const built = { ...(meshes[0] as unknown as Record<string, unknown>), material } as unknown as LateMesh;
        // Forward state of an existing PBR scene: context published, the mesh's renderable tracked by its group.
        (scene as unknown as PbrScene)._pbrGeomContext = pbrContext();
        const group = Object.assign([built], { o: [forwardRenderableFor(scene, built)] });
        scene._groups.set(material._buildGroup, group as never);
        scene.meshes.push(built);
        scene._renderableVersion++;

        // The mesh changes generation twice over before the geometry bridge is even in: first thin instances...
        (built as unknown as { thinInstances: unknown }).thinInstances = { count: 4 };
        // ...and a material rebuild request, which drops the render-feature object (`rebuildMaterial`).
        material._renderFeatures = undefined;

        const state = internal as unknown as LateState;
        internal.execute();
        await state._lateLoad;
        const builtFor = recordPbrGeometryBuilds(state);

        // Late bridge completion inside the window: the old forward output is still tracked, the mesh stays out.
        expect(() => internal.execute()).not.toThrow();
        expect(builtFor).toEqual([]);
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0]]);

        // Each change alone is enough to keep it out. Material generation current again, capability still stale:
        const current = forwardRenderableFor(scene, built)._gen!;
        group.o[0] = { mesh: built, _gen: [current[0], _computeMeshFeatures(meshes[0]!), current[2], current[3], current[4]] };
        scene._renderableVersion++;
        internal.execute();
        expect(builtFor).toEqual([]);
        // Capability current, material generation stale:
        group.o[0] = { mesh: built, _gen: [current[0], current[1], current[2], current[3], {}] };
        scene._renderableVersion++;
        internal.execute();
        expect(builtFor).toEqual([]);
        // Everything about the mesh current, but built against another PBR context than the published one:
        group.o[0] = { mesh: built, _gen: [pbrContext(), current[1], current[2], current[3], current[4]] };
        scene._renderableVersion++;
        internal.execute();
        expect(builtFor).toEqual([]);

        // The forward rebuild completes: the group tracks a renderable built for the mesh as it is now.
        group.o[0] = forwardRenderableFor(scene, built);
        scene._renderableVersion++;
        expect(() => internal.execute()).not.toThrow();
        expect(builtFor).toEqual([built]);
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0], built]);
    });

    /** An existing single-light PBR scene whose mesh is forward-built, current, and bound by the geometry task. */
    async function setupBoundSingleLightPbrMesh(shadowLights: unknown[], withForward = false) {
        const setup = await setupGeoTask(1, false, withForward ? "stub" : "none");
        const { scene, internal, meshes } = setup;
        const { createPbrMaterial } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-material");
        const { _computePbrMaterialFeatures } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-flags");
        const { createDirectionalLight } = await import("../../../packages/babylon-lite/src/light/directional-light");
        const material = createPbrMaterial() as unknown as { _buildGroup: never; _renderFeatures?: unknown };
        material._renderFeatures = _computePbrMaterialFeatures(material as never);
        const built = { ...(meshes[0] as unknown as Record<string, unknown>), material, receiveShadows: false } as unknown as LateMesh;
        scene.lights.push(createDirectionalLight([0, -1, 0]));
        // The forward build saw one light and no shadow receiver: a single-light composer, nothing else.
        (scene as unknown as PbrScene)._pbrGeomContext = pbrContext(shadowLights);
        const group = Object.assign([built], { o: [forwardRenderableFor(scene, built)] });
        expect(group.o[0]!._gen!.slice(2, 4)).toEqual([1, "directional"]);
        scene._groups.set(material._buildGroup, group as never);
        scene.meshes.push(built);
        scene._renderableVersion++;

        const state = internal as unknown as LateState;
        internal.execute();
        await state._lateLoad;
        const builtFor = recordPbrGeometryBuilds(state);
        internal.execute();
        expect(builtFor).toEqual([built]);
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0], built]);
        builtFor.length = 0;

        /** The forward rebuild completes: a new context, and the group tracks a renderable built against it. */
        const completeForwardRebuild = (): void => {
            (scene as unknown as PbrScene)._pbrGeomContext = pbrContext(shadowLights);
            group.o[0] = forwardRenderableFor(scene, built);
            scene._renderableVersion++;
        };
        return { ...setup, built, builtFor, completeForwardRebuild };
    }

    it("keeps a single-light PBR mesh out once it starts receiving shadows, until its forward rebuild completes", async () => {
        // The geometry task re-derives every binding on each scene mutation. `receiveShadows` turns a
        // mono-light mesh into a multi-light-path one, so re-binding it while its forward rebuild is pending
        // asked the retained single-light composer for the multi-light path: WGSL with undeclared light
        // symbols. No material change and no mesh capability bit is involved.
        const { scene, internal, meshes, built, builtFor, completeForwardRebuild } = await setupBoundSingleLightPbrMesh([{}]);

        built.receiveShadows = true;
        scene._renderableVersion++;
        expect(() => internal.execute()).not.toThrow();
        expect(builtFor).toEqual([]);
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0]]);
        // Further mutations and re-records inside the window keep it out as well.
        scene._renderableVersion++;
        internal.execute();
        expect(builtFor).toEqual([]);

        completeForwardRebuild();
        expect(() => internal.execute()).not.toThrow();
        expect(builtFor).toEqual([built]);
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0], built]);
    });

    it("keeps a single-light PBR mesh out once a second light reaches it, until its forward rebuild completes", async () => {
        // Same window, opened from the scene side: a second light changes the light mode the geometry pass
        // derives for the mesh, while the mesh, its material and its capability bits are all untouched.
        const { scene, internal, meshes, built, builtFor, completeForwardRebuild } = await setupBoundSingleLightPbrMesh([]);
        const { createHemisphericLight } = await import("../../../packages/babylon-lite/src/light/hemispheric");

        scene.lights.push(createHemisphericLight([0, 1, 0]));
        scene._renderableVersion++;
        expect(() => internal.execute()).not.toThrow();
        expect(builtFor).toEqual([]);
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0]]);

        completeForwardRebuild();
        expect(() => internal.execute()).not.toThrow();
        expect(builtFor).toEqual([built]);
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0], built]);

        // Back to a single light of another type: that single-light block is not in the context either.
        scene.lights.shift();
        scene._renderableVersion++;
        builtFor.length = 0;
        internal.execute();
        expect(builtFor).toEqual([]);
        completeForwardRebuild();
        internal.execute();
        expect(builtFor).toEqual([built]);
    });

    it("keeps a forward-current PBR entry across unrelated scene mutations and re-records", async () => {
        const { scene, internal, late, completeForwardBuild } = await addLatePbrMesh(true);
        internal.execute(); // the pending forward build keeps it out
        // The factory runs once per cached view, so this first recorder sees every PBR build of the task.
        const builtFor = completeForwardBuild();
        internal.execute();
        expect(builtFor).toEqual([late]);
        const entry = internal._bound.find((bound) => bound._mesh === late);

        scene._renderableVersion++;
        internal.execute();
        internal.record();

        expect(builtFor).toEqual([late]);
        expect(internal._bound.find((bound) => bound._mesh === late)).toBe(entry);
    });

    it("rebuilds a PBR entry once its forward renderable is superseded, carrying its Standard neighbour", async () => {
        // A per-mesh forward refresh (material swap through the group's rebuild, markMeshRenderableDirty) or a
        // group rebuild tracks a new renderable for the mesh: its geometry entry follows, nothing else does.
        const { internal, built, builtFor, completeForwardRebuild } = await setupBoundSingleLightPbrMesh([], true);
        const [standard, pbr] = internal._bound;

        completeForwardRebuild();
        internal.execute();

        expect(builtFor).toEqual([built]);
        expect(internal._bound[0]).toBe(standard);
        expect(internal._bound[1]).not.toBe(pbr);
        expect(internal._bound[1]!._mesh).toBe(built);
    });

    it.each([
        { change: "starts receiving shadows", shadowLights: [{}] },
        { change: "is reached by a second light", shadowLights: [] },
        { change: "gains thin instances", shadowLights: [] },
    ])("rebuilds a PBR entry whose mesh $change once its forward rebuild completes, carrying its Standard neighbour", async ({ change, shadowLights }) => {
        const { scene, internal, built, builtFor, completeForwardRebuild } = await setupBoundSingleLightPbrMesh(shadowLights, true);
        const { createHemisphericLight } = await import("../../../packages/babylon-lite/src/light/hemispheric");
        const [standard, pbr] = internal._bound;

        if (change === "starts receiving shadows") {
            built.receiveShadows = true;
        } else if (change === "is reached by a second light") {
            scene.lights.push(createHemisphericLight([0, 1, 0]));
        } else {
            (built as unknown as { thinInstances: unknown }).thinInstances = { count: 4 };
        }
        scene._renderableVersion++;
        internal.execute();
        // Pending forward rebuild: the PBR entry is dropped, never carried with its stale request.
        expect(builtFor).toEqual([]);
        expect(internal._bound).toHaveLength(1);
        expect(internal._bound[0]).toBe(standard);

        completeForwardRebuild();
        internal.execute();
        expect(builtFor).toEqual([built]);
        expect(internal._bound[0]).toBe(standard);
        expect(internal._bound[1]).not.toBe(pbr);
        expect(internal._bound[1]!._mesh).toBe(built);
    });

    it("keeps a PBR view's variants per forward context, so meshes on per-mesh and scene contexts do not recompose each other's", async () => {
        // Several meshes of a never-built PBR group runtime-built in one drain, before the scene's first build
        // completes: the first builds the group and publishes the scene context, every later one is built into
        // the now-built group and keeps its OWN forward context (`_pbrMeshGeomContexts`) until the next full PBR
        // rebuild. Driven by the real producers (material setter, processMaterialSwaps, markMeshRenderableDirty)
        // and the real PBR forward and geometry builders.
        const { scene, internal, meshes, engine, makeMesh } = await setupGeoTask(1, false, "stub");
        const { createPbrMaterial } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-material");
        const material = createPbrMaterial();
        const pbr = [1, 2, 3].map((i) => makeMesh(i));
        for (const mesh of pbr) {
            addToScene(scene, mesh);
            (mesh as unknown as { material: unknown }).material = material;
        }
        await processMaterialSwaps(scene);
        scene._runtimeBuilds?._e();
        const pbrScene = scene as unknown as { _pbrGeomContext: object; _pbrMeshGeomContexts: WeakMap<Mesh, object> };
        expect(pbrScene._pbrMeshGeomContexts.has(pbr[0]!)).toBe(false);
        expect(new Set(pbr.map((mesh) => pbrScene._pbrMeshGeomContexts.get(mesh) ?? pbrScene._pbrGeomContext)).size).toBe(3);

        const state = internal as unknown as LateState;
        internal.execute();
        await state._lateLoad;
        const gpu = probeGpu(engine);
        internal.execute();
        expect(internal._bound.map((b) => b._mesh)).toEqual([meshes[0], ...pbr]);
        const firstSyncPipelines = gpu.createRenderPipeline.mock.calls.length;
        const firstSyncModules = gpu.createShaderModule.mock.calls.length;
        /** Per-mesh forward refresh of `refresh`, then a re-sync; returns the refreshed meshes bound again. */
        const sync = async (refresh: Mesh[]): Promise<Mesh[]> => {
            const before = [...internal._bound];
            gpu.createShaderModule.mockClear();
            gpu.createRenderPipeline.mockClear();
            refresh.forEach(markMeshRenderableDirty);
            await processMaterialSwaps(scene);
            internal.execute();
            // Every entry but the refreshed ones is carried.
            internal._bound.forEach((entry, i) => expect(entry === before[i]).toBe(!refresh.includes(entry._mesh)));
            return internal._bound.filter((entry) => refresh.includes(entry._mesh)).map((entry) => entry._mesh);
        };

        // A per-mesh refresh of the scene-context mesh, after the per-mesh contexts were composed last.
        expect(await sync([pbr[0]!])).toEqual([pbr[0]]);
        expect(gpu.createShaderModule).not.toHaveBeenCalled();
        expect(gpu.createRenderPipeline).not.toHaveBeenCalled();
        // ...of a per-mesh-context mesh right after it...
        expect(await sync([pbr[1]!])).toEqual([pbr[1]]);
        expect(gpu.createShaderModule).not.toHaveBeenCalled();
        // ...and a batch refresh of all of them.
        expect(await sync(pbr)).toEqual(pbr);
        expect(gpu.createShaderModule).not.toHaveBeenCalled();
        expect(gpu.createRenderPipeline).not.toHaveBeenCalled();

        // The batch that first binds them composes one variant (one pipeline) per forward context, as their
        // forward builds did: a variant is never shared across contexts. The three variants compose identical
        // WGSL, so they share one vertex + fragment module pair.
        expect(firstSyncPipelines).toBe(3);
        expect(firstSyncModules).toBe(2);
    });

    it("still binds an off-scene PBR mesh of an explicit list against the scene-level context", async () => {
        // Caller-supplied off-scene meshes are never forward-built, so the deferral must not apply to them.
        const { scene, internal, meshes } = await setupGeoTask(1, true);
        const { createPbrMaterial } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-material");
        const offScene = { ...(meshes[0] as unknown as Record<string, unknown>), material: createPbrMaterial() } as unknown as LateMesh;
        (meshes as LateMesh[]).push(offScene);
        (scene as unknown as PbrScene)._pbrGeomContext = pbrContext();
        scene._renderableVersion++;

        const state = internal as unknown as LateState;
        internal.execute();
        await state._lateLoad;
        const builtFor = recordPbrGeometryBuilds(state);
        expect(() => internal.execute()).not.toThrow();
        expect(builtFor).toEqual([offScene]);
    });

    it("exposes a late Standard family only after its optional feature helpers have loaded", async () => {
        // `_preload` used to install the Standard factory BEFORE awaiting the skeletal-velocity / thin-instance
        // helpers. A resize or scene mutation landing in that window passed the readiness guard and threw
        // "... was not preloaded", stopping the render loop although the import completed a moment later.
        const { scene, internal } = await setupGeoTask(1);
        const state = internal as unknown as { _lateLoad?: Promise<void>; _createStandardGeometryView: unknown; _computeStandardFeatures: unknown; _boundVer: number };
        state._createStandardGeometryView = null; // the family has not been seen by `_preload` yet
        state._computeStandardFeatures = null;
        let release!: () => void;
        standardFeaturePreload.override = () => new Promise<void>((resolve) => (release = resolve));
        try {
            scene._renderableVersion++;
            expect(() => internal.execute()).not.toThrow();
            // Let the bridge import settle; the feature preload is still held open.
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(state._createStandardGeometryView).toBeNull();
            // A frame-graph rebuild / execute in that window must keep skipping the family, not throw.
            scene._renderableVersion++;
            expect(() => internal.execute()).not.toThrow();
            expect(internal._bound).toEqual([]);

            release();
            await state._lateLoad;
            expect(state._createStandardGeometryView).toBeTypeOf("function");
            expect(state._boundVer).toBe(-1);
        } finally {
            standardFeaturePreload.override = null;
        }
    });

    it("reports a rejected late bridge load and retries on a later frame", async () => {
        const { scene, internal, meshes } = await setupGeoTask(1);
        const { createPbrMaterial } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-material");
        type M = import("../../../packages/babylon-lite/src/mesh/mesh").Mesh;
        const late = { ...(meshes[0] as unknown as Record<string, unknown>), material: createPbrMaterial() } as unknown as M;
        scene.meshes.push(late);
        scene._renderableVersion++;

        const state = internal as unknown as { _preload(): Promise<void>; _lateLoad?: Promise<void>; _createPbrGeometryView: unknown; _boundVer: number };
        const realPreload = state._preload.bind(state);
        const failure = new Error("chunk failed to load");
        state._preload = vi.fn().mockRejectedValueOnce(failure).mockImplementation(realPreload);
        const reported = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            internal.execute();
            await state._lateLoad;
            // Reported, not swallowed and not left as an unhandled rejection...
            expect(reported).toHaveBeenCalledWith(failure);
            // ...and neither the cached promise nor the bound list keeps the family locked out.
            expect(state._lateLoad).toBeUndefined();
            expect(state._boundVer).toBe(-1);
            expect(state._createPbrGeometryView).toBeNull();

            // The next frame starts a fresh attempt, which now succeeds.
            expect(() => internal.execute()).not.toThrow();
            expect(state._lateLoad).toBeInstanceOf(Promise);
            await state._lateLoad;
            expect(state._preload).toHaveBeenCalledTimes(2);
            expect(state._createPbrGeometryView).toBeTypeOf("function");
        } finally {
            reported.mockRestore();
        }
    });

    it("keeps previous bindings active and rolls back every staged resource when a later replacement fails", async () => {
        const { scene, internal, meshes } = await setupGeoTask(2);
        const previousBound = internal._bound;
        const buildGroup = previousBound[0]!._view._buildGroup;
        const originalRebuild = buildGroup._rebuildSingle;
        const firstDispose = vi.fn();
        const failingDispose = vi.fn();
        buildGroup._rebuildSingle = (candidateScene, mesh, material, resources) => {
            resources!._lifetimeDisposers.push(mesh === meshes[0] ? firstDispose : failingDispose);
            if (mesh === meshes[1]) {
                throw new Error("replacement build failed");
            }
            return originalRebuild!(candidateScene, mesh, material, resources);
        };
        scene._renderableVersion++;

        try {
            expect(() => internal.execute()).toThrow("replacement build failed");
            expect(internal._bound).toBe(previousBound);
            expect(firstDispose).toHaveBeenCalledOnce();
            expect(failingDispose).toHaveBeenCalledOnce();
        } finally {
            buildGroup._rebuildSingle = originalRebuild;
        }
    });

    it("stamps and rolls back the staged lifetime sink when replacement binding fails", async () => {
        const { scene, internal } = await setupGeoTask(1);
        const previousBound = internal._bound;
        const buildGroup = previousBound[0]!._view._buildGroup;
        const originalRebuild = buildGroup._rebuildSingle;
        const dispose = vi.fn();
        buildGroup._rebuildSingle = (candidateScene, mesh, material, resources) => {
            resources!._lifetimeDisposers.push(dispose);
            const renderable = originalRebuild!(candidateScene, mesh, material, resources);
            renderable.bind = () => {
                expect(renderable._lifetimeDisposers).toBe(resources!._lifetimeDisposers);
                throw new Error("replacement bind failed");
            };
            return renderable;
        };
        scene._renderableVersion++;

        try {
            expect(() => internal.execute()).toThrow("replacement bind failed");
            expect(internal._bound).toBe(previousBound);
            expect(dispose).toHaveBeenCalledOnce();
        } finally {
            buildGroup._rebuildSingle = originalRebuild;
        }
    });

    // A re-sync rebuilds the entries of meshes the forward pass does not track (here every mesh: no forward
    // renderables) on the views the task keeps, and a sync against a changed camera or culling direction builds
    // NEW views, so a module cached per view would be compiled again for byte-identical WGSL. The Standard
    // geometry family shares one module per device and code.
    describe("geometry shader module sharing", () => {
        type BoundEntry = { _binding: object; _view: { source: unknown } };

        /** The vertex and fragment modules a bound geometry pipeline was created with (the mock device hands
         *  descriptors back as GPU objects, so a module is its `{ code }` descriptor). */
        function boundModules(entry: BoundEntry): [GPUShaderModuleDescriptor, GPUShaderModuleDescriptor] {
            const pipeline = (entry._binding as { pipeline: GPURenderPipelineDescriptor }).pipeline;
            return [pipeline.vertex.module as unknown as GPUShaderModuleDescriptor, pipeline.fragment!.module as unknown as GPUShaderModuleDescriptor];
        }

        it("reuses its geometry shader modules when the task re-records", async () => {
            const { internal, config, engine } = await setupGeoTask(2);
            const previous = internal._bound.slice();
            const createShaderModule = vi.spyOn(engine._device, "createShaderModule");
            const [vertex, fragment] = boundModules(previous[0]!);
            const expectSharedModules = (): void => {
                expect(createShaderModule).not.toHaveBeenCalled();
                for (const entry of internal._bound) {
                    expect(boundModules(entry)[0]).toBe(vertex);
                    expect(boundModules(entry)[1]).toBe(fragment);
                }
            };

            internal.record();

            // The bindings really were rebuilt, on the kept views...
            expect(internal._bound).toHaveLength(2);
            for (const entry of internal._bound) {
                expect(previous.map((p) => p._binding)).not.toContain(entry._binding);
                expect(previous.map((p) => p._view)).toContain(entry._view);
            }
            // ...yet no module was compiled again for the same WGSL.
            expectSharedModules();

            // A re-record against a flipped culling direction builds new views as well; culling changes only the
            // pipeline, not the WGSL, so it still compiles no module.
            config.reverseCulling = true;
            internal.record();

            expect(internal._bound).toHaveLength(2);
            for (const entry of internal._bound) {
                expect(previous.map((p) => p._view)).not.toContain(entry._view);
            }
            expectSharedModules();
        });

        it("does not recompile geometry shader modules on a renderable-version rebuild", async () => {
            const { scene, internal, engine } = await setupGeoTask(2);
            const previous = internal._bound.slice();
            const createShaderModule = vi.spyOn(engine._device, "createShaderModule");

            scene._renderableVersion++;
            internal.execute();

            expect(internal._bound).toHaveLength(2);
            for (const entry of internal._bound) {
                expect(previous.map((p) => p._binding)).not.toContain(entry._binding);
                expect(previous.map((p) => p._view)).toContain(entry._view);
            }
            expect(createShaderModule).not.toHaveBeenCalled();
            const [vertex, fragment] = boundModules(previous[0]!);
            for (const entry of internal._bound) {
                expect(boundModules(entry)[0]).toBe(vertex);
                expect(boundModules(entry)[1]).toBe(fragment);
            }
        });

        it("shares one module pair between Standard materials that compose identical WGSL", async () => {
            const { internal } = await setupGeoTask(2);
            const [first, second] = internal._bound;

            expect(first!._view.source).not.toBe(second!._view.source);
            expect(first!._binding).not.toBe(second!._binding);
            const [vertexA, fragmentA] = boundModules(first!);
            const [vertexB, fragmentB] = boundModules(second!);
            expect(vertexB).toBe(vertexA);
            expect(fragmentB).toBe(fragmentA);
        });

        it("a task writing a different attachment compiles only its new fragment stage and shares the identical vertex module", async () => {
            const { scene, internal, engine } = await setupGeoTask(1);
            const [positionVertex, positionFragment] = boundModules(internal._bound[0]!);
            const createShaderModule = vi.spyOn(engine._device, "createShaderModule");

            // Another task on the same device writing WORLD_NORMAL instead of WORLD_POSITION.
            const normals = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.WORLD_NORMAL }] }, engine, scene) as unknown as typeof internal;
            await normals._preload();
            normals.record();
            const [normalVertex, normalFragment] = boundModules(normals._bound[0]!);

            // The attachment set only changes the fragment outputs: the vertex stage composes the same code and
            // reuses the first task's module.
            expect(normalVertex.code).toBe(positionVertex.code);
            expect(normalVertex).toBe(positionVertex);
            // The different fragment code gets its own module, and it is the only module compiled.
            expect(normalFragment.code).not.toBe(positionFragment.code);
            expect(normalFragment).not.toBe(positionFragment);
            expect(createShaderModule).toHaveBeenCalledTimes(1);
            expect(createShaderModule).toHaveBeenCalledWith({ code: normalFragment.code });
        });

        it("compiles fresh modules on a renewed device and never hands it the previous device's modules", async () => {
            const { internal, engine } = await setupGeoTask(2);
            const previous = internal._bound.map((entry) => boundModules(entry));
            const createShaderModule = vi.fn((descriptor: GPUShaderModuleDescriptor) => descriptor as unknown as GPUShaderModule);
            // What device-lost recovery does: the engine's device is replaced in place, then the task re-records.
            engine._device = { ...(engine._device as unknown as Record<string, unknown>), createShaderModule } as unknown as GPUDevice;

            internal.record();

            // One shared pair for both materials, created by the new device.
            expect(internal._bound).toHaveLength(2);
            expect(createShaderModule).toHaveBeenCalledTimes(2);
            const created = createShaderModule.mock.results.map((result) => result.value as unknown);
            for (const entry of internal._bound) {
                for (const module of boundModules(entry)) {
                    expect(created).toContain(module);
                    expect(previous.flat()).not.toContain(module);
                }
            }
        });

        /** Run the retirements a submitted frame would release: every generation retired so far. */
        function drainRetirements(engine: EngineContext): void {
            (engine as unknown as { _retirements: Array<() => void> })._retirements.splice(0).forEach((retire) => retire());
        }

        it("evicts the modules of a retired Standard variant while the live generation keeps its own", async () => {
            const { scene, internal, meshes, engine, createStandardMaterial } = await setupGeoTask(1);
            const mesh = meshes[0]! as unknown as { material: unknown };
            const untextured = mesh.material;
            const textured = Object.assign(createStandardMaterial(), {
                diffuseTexture: { texture: { createView: () => ({}), destroy: () => undefined }, sampler: {} },
            });
            const [untexturedVertex, untexturedFragment] = boundModules(internal._bound[0]!);
            /** Swap the material, rebuild the task, and retire the previous generation as the next frame would. */
            const swapTo = (material: unknown): [GPUShaderModuleDescriptor, GPUShaderModuleDescriptor] => {
                mesh.material = material;
                scene._renderableVersion++;
                internal.execute();
                drainRetirements(engine);
                return boundModules(internal._bound[0]!);
            };

            // The diffuse texture changes both stages (UV varyings), so the variants share no module.
            const [texturedVertex, texturedFragment] = swapTo(textured);
            expect(texturedVertex.code).not.toBe(untexturedVertex.code);
            expect(texturedFragment.code).not.toBe(untexturedFragment.code);
            const createShaderModule = vi.spyOn(engine._device, "createShaderModule");

            // Re-recording keeps the live variant shared across generations...
            internal.record();
            drainRetirements(engine);
            expect(boundModules(internal._bound[0]!)[0]).toBe(texturedVertex);
            expect(boundModules(internal._bound[0]!)[1]).toBe(texturedFragment);
            expect(createShaderModule).not.toHaveBeenCalled();

            // ...while the retired variant left the cache: swapping back compiles both of its stages again.
            const [vertex, fragment] = swapTo(untextured);
            expect([vertex.code, fragment.code]).toEqual([untexturedVertex.code, untexturedFragment.code]);
            expect(vertex).not.toBe(untexturedVertex);
            expect(fragment).not.toBe(untexturedFragment);
            expect(createShaderModule).toHaveBeenCalledTimes(2);
        });

        it("releases the modules of a disposed task once its last generation retires", async () => {
            const { scene, internal, engine } = await setupGeoTask(2);
            const [vertex, fragment] = boundModules(internal._bound[0]!);
            const createShaderModule = vi.spyOn(engine._device, "createShaderModule");

            (internal as unknown as { dispose(): void }).dispose();
            drainRetirements(engine);
            const next = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.WORLD_POSITION }] }, engine, scene) as unknown as typeof internal;
            await next._preload();
            next.record();

            // Nothing held the pair after the disposal, so the new task compiles it again, once for both materials.
            expect(createShaderModule).toHaveBeenCalledTimes(2);
            for (const entry of next._bound) {
                expect(boundModules(entry)[0]).not.toBe(vertex);
                expect(boundModules(entry)[1]).not.toBe(fragment);
                expect(boundModules(entry)[0]).toBe(boundModules(next._bound[0]!)[0]);
                expect(boundModules(entry)[1]).toBe(boundModules(next._bound[0]!)[1]);
            }
        });

        it("a disposed task releases only the modules no other task draws with", async () => {
            const { scene, internal, engine } = await setupGeoTask(1);
            const [positionVertex] = boundModules(internal._bound[0]!);
            const createNormals = async (): Promise<typeof internal> => {
                const task = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.WORLD_NORMAL }] }, engine, scene) as unknown as typeof internal;
                await task._preload();
                task.record();
                return task;
            };
            const normals = await createNormals();
            const [, normalFragment] = boundModules(normals._bound[0]!);

            (normals as unknown as { dispose(): void }).dispose();
            drainRetirements(engine);
            const createShaderModule = vi.spyOn(engine._device, "createShaderModule");
            const again = await createNormals();

            // The vertex module stays with the live WORLD_POSITION task; the disposed task's fragment was released.
            const [vertex, fragment] = boundModules(again._bound[0]!);
            expect(vertex).toBe(positionVertex);
            expect(fragment.code).toBe(normalFragment.code);
            expect(fragment).not.toBe(normalFragment);
            expect(createShaderModule).toHaveBeenCalledTimes(1);
            expect(createShaderModule).toHaveBeenCalledWith({ code: normalFragment.code });
        });

        /** Give every buffer the device creates from now on a destroy spy, and return them in creation order. */
        function trackBuffers(engine: EngineContext): { destroy: ReturnType<typeof vi.fn> }[] {
            const device = engine._device as unknown as { createBuffer(descriptor: GPUBufferDescriptor): object };
            const create = device.createBuffer;
            const buffers: { destroy: ReturnType<typeof vi.fn> }[] = [];
            device.createBuffer = (descriptor) => {
                const buffer = { ...create(descriptor), destroy: vi.fn() };
                buffers.push(buffer);
                return buffer;
            };
            return buffers;
        }

        it("a candidate whose fragment module fails to compile releases its vertex acquisition and creates no fragment entry", async () => {
            const { scene, internal, engine } = await setupGeoTask(1);
            const [positionVertex] = boundModules(internal._bound[0]!);
            const normals = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.WORLD_NORMAL }] }, engine, scene) as unknown as typeof internal;
            await normals._preload();
            const buffers = trackBuffers(engine);
            // The vertex stage hits the live task's entry, so the only compile, the new fragment stage, throws once.
            const createShaderModule = vi.spyOn(engine._device, "createShaderModule").mockImplementationOnce(() => {
                throw new Error("fragment compile failed");
            });

            expect(() => normals.record()).toThrow("fragment compile failed");
            expect(normals._bound).toHaveLength(0);
            // The rollback destroyed the candidate's mesh UBO and compiled nothing for the stage it never acquired.
            expect(buffers.length).toBeGreaterThan(0);
            for (const buffer of buffers) {
                expect(buffer.destroy).toHaveBeenCalledOnce();
            }
            expect(createShaderModule).toHaveBeenCalledTimes(1);

            // The vertex entry still has the live task's hold: a re-record keeps sharing it...
            internal.record();
            drainRetirements(engine);
            expect(boundModules(internal._bound[0]!)[0]).toBe(positionVertex);
            expect(createShaderModule).toHaveBeenCalledTimes(1);
            // ...and only that hold: once the live task is disposed, the retried candidate compiles both stages.
            (internal as unknown as { dispose(): void }).dispose();
            drainRetirements(engine);
            normals.record();
            const [vertex, fragment] = boundModules(normals._bound[0]!);
            expect(vertex).not.toBe(positionVertex);
            expect(createShaderModule.mock.calls.slice(1)).toEqual([[{ code: positionVertex.code }], [{ code: fragment.code }]]);

            // Both stages are held normally from then on: the next generation shares them.
            normals.record();
            drainRetirements(engine);
            expect(boundModules(normals._bound[0]!)[0]).toBe(vertex);
            expect(boundModules(normals._bound[0]!)[1]).toBe(fragment);
            expect(createShaderModule).toHaveBeenCalledTimes(3);
        });

        it("a candidate whose vertex module fails to compile acquires nothing and still destroys its mesh UBO", async () => {
            const { scene, internal, meshes, engine, createStandardMaterial } = await setupGeoTask(1);
            const previous = internal._bound;
            // The diffuse texture changes both stages, so the candidate's first acquisition compiles a new vertex module.
            (meshes[0] as unknown as { material: unknown }).material = Object.assign(createStandardMaterial(), {
                diffuseTexture: { texture: { createView: () => ({}), destroy: () => undefined }, sampler: {} },
            });
            scene._renderableVersion++;
            const buffers = trackBuffers(engine);
            let failing = true;
            const createShaderModule = vi.spyOn(engine._device, "createShaderModule").mockImplementation((descriptor) => {
                if (failing) {
                    throw new Error("vertex compile failed");
                }
                return descriptor as unknown as GPUShaderModule;
            });
            const reported = vi.spyOn(console, "error").mockImplementation(() => undefined);

            try {
                // Compiling keeps failing, so releasing a stage the candidate never acquired would throw again.
                expect(() => internal.execute()).toThrow("vertex compile failed");
                expect(internal._bound).toBe(previous);
                expect(buffers.length).toBeGreaterThan(0);
                for (const buffer of buffers) {
                    expect(buffer.destroy).toHaveBeenCalledOnce();
                }
                expect(reported).not.toHaveBeenCalled();
                expect(createShaderModule).toHaveBeenCalledTimes(1);
            } finally {
                reported.mockRestore();
            }

            // Nothing was cached: the retried candidate compiles both stages once, and the next generation shares them.
            failing = false;
            internal.execute();
            drainRetirements(engine);
            const [vertex, fragment] = boundModules(internal._bound[0]!);
            expect(createShaderModule.mock.calls.slice(1)).toEqual([[{ code: vertex.code }], [{ code: fragment.code }]]);
            internal.record();
            drainRetirements(engine);
            expect(boundModules(internal._bound[0]!)[0]).toBe(vertex);
            expect(boundModules(internal._bound[0]!)[1]).toBe(fragment);
            expect(createShaderModule).toHaveBeenCalledTimes(3);
        });

        it("a candidate whose vertex module fails to compile takes no count from the live generation's fragment module", async () => {
            const { scene, internal, meshes, engine } = await setupGeoTask(1);
            const live = internal._bound;
            const [liveVertex, liveFragment] = boundModules(live[0]!);
            // Thin instances only add per-instance attributes to the vertex stage: the candidate's first acquisition
            // compiles a new vertex stage, and its fragment code is the one the live generation holds.
            (meshes[0] as unknown as { thinInstances: unknown }).thinInstances = { count: 4 };
            await internal._preload();
            const buffers = trackBuffers(engine);
            const createShaderModule = vi.spyOn(engine._device, "createShaderModule").mockImplementationOnce(() => {
                throw new Error("vertex compile failed");
            });

            expect(() => internal.record()).toThrow("vertex compile failed");
            expect(internal._bound).toBe(live);
            expect(buffers.length).toBeGreaterThan(0);
            for (const buffer of buffers) {
                expect(buffer.destroy).toHaveBeenCalledOnce();
            }
            expect(createShaderModule).toHaveBeenCalledTimes(1);

            // The live fragment entry kept its count, so the retried candidate shares it and compiles only its vertex stage...
            internal.record();
            const [vertex, fragment] = boundModules(internal._bound[0]!);
            expect(vertex.code).not.toBe(liveVertex.code);
            expect(fragment).toBe(liveFragment);
            expect(createShaderModule.mock.calls.slice(1)).toEqual([[{ code: vertex.code }]]);
            // ...the entry outlives the retired live generation while the retried one still holds it...
            drainRetirements(engine);
            internal.record();
            drainRetirements(engine);
            expect(boundModules(internal._bound[0]!)[0]).toBe(vertex);
            expect(boundModules(internal._bound[0]!)[1]).toBe(liveFragment);
            expect(createShaderModule).toHaveBeenCalledTimes(2);
            // ...and leaves with its last holder: once the task is disposed, a new task compiles both stages again.
            (internal as unknown as { dispose(): void }).dispose();
            drainRetirements(engine);
            const next = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.WORLD_POSITION }] }, engine, scene) as unknown as typeof internal;
            await next._preload();
            next.record();
            expect(boundModules(next._bound[0]!)[1]).not.toBe(liveFragment);
            expect(createShaderModule.mock.calls.slice(2)).toEqual([[{ code: vertex.code }], [{ code: liveFragment.code }]]);
        });
    });
});

describe("Mesh-blending geometry shader contracts", () => {
    describe.each(["standard", "pbr"] as const)("%s geometry transparency", (family) => {
        it.each([
            ["opaque", 1, false, 1],
            ["faded", 0.5, false, 0],
            ["BLEND", 1, true, 0],
        ] as const)("binds %s meshes in a pass without real color only when they write depth", async (_name, opacity, blend, bound) => {
            const { createStandardMaterial } = await import("../../../packages/babylon-lite/src/material/standard/create-standard-material");
            const { createPbrMaterial } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-material");
            const { createTransformNode } = await import("../../../packages/babylon-lite/src/scene/transform-node");
            const { setMeshOpacity } = await import("../../../packages/babylon-lite/src/mesh/opacity/mesh-opacity");
            const engine = makeMockEngine();
            Object.assign(engine._device.queue, { writeTexture: vi.fn() });
            const scene = createSceneContext(engine, { defaultRenderTask: false }) as SceneContext;
            const material = family === "standard" ? Object.assign(createStandardMaterial(), { alpha: blend ? 0.5 : 1 }) : createPbrMaterial({ alphaBlend: blend });
            const mesh = Object.assign(createTransformNode("geometry-format"), {
                material,
                visible: true,
                receiveShadows: false,
                _gpu: { positionBuffer: {}, normalBuffer: {}, uvBuffer: {}, indexBuffer: {}, indexCount: 3, indexFormat: "uint16" },
            }) as Mesh;
            setMeshOpacity(mesh, opacity);
            scene._groups.set(material._buildGroup, [mesh]);
            if (family === "pbr") {
                const { buildPbrRenderables } = await import("../../../packages/babylon-lite/src/material/pbr/pbr-renderable");
                await buildPbrRenderables(scene, [mesh], undefined);
            }
            // Default r32float VIEW_DEPTH without float32-blendable: transparent meshes never blend geometry outputs.
            const task = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.VIEW_DEPTH }], meshes: [mesh] }, engine, scene) as unknown as {
                _preload(): Promise<void>;
                record(): void;
                dispose(): void;
                _bound: unknown[];
            };
            try {
                await task._preload();
                expect(() => task.record()).not.toThrow();
                expect(task._bound).toHaveLength(bound);
            } finally {
                task.dispose();
            }
        });
    });

    it("blends only the real color of a transparent geometry pipeline and validates its format", () => {
        const engine = makeMockEngine();
        const blend: GPUBlendState = {
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
        };
        expect(_geometryColorTargets(["r32float", "r8uint", "rgba8unorm"], 2, blend, engine._device)).toEqual([
            { format: "r32float", writeMask: 0 },
            { format: "r8uint", writeMask: 0 },
            { format: "rgba8unorm", blend },
        ]);
        expect(_geometryColorTargets(["r32float", "rgba8unorm"], 1, undefined, engine._device)).toEqual([{ format: "r32float" }, { format: "rgba8unorm" }]);
        expect(() => _geometryColorTargets(["rgba8unorm", "rgba32float"], 1, blend, engine._device)).toThrow(
            'Transparent geometry color output format "rgba32float" requires the float32-blendable WebGPU feature.'
        );
        (engine._device.features as Set<GPUFeatureName>).add("float32-blendable");
        expect(_geometryColorTargets(["rgba32float"], 0, blend, engine._device)).toEqual([{ format: "rgba32float", blend }]);
    });

    it("emits a u32 Standard tag output after the existing alpha/discard path", () => {
        const composed = composeStandardGeometryShader(HAS_DIFFUSE_TEXTURE, 0, [], [GeometryTextureType.VIEW_NORMAL, GeometryTextureType.MESH_BLEND_TAG]);

        expect(composed._fragmentWGSL).toContain("@location(0) f0: vec4<f32>,");
        expect(composed._fragmentWGSL).toContain("@location(1) meshBlendTag1: u32,");
        expect(composed._fragmentWGSL).toContain("out.meshBlendTag1 = select(select(0u, mesh.lc >> 8u, alpha > 0.4), mesh.lc >> 8u, mat.aCut > 0.0);");
        expect(composed._meshUboSpec._offsets.has("meshBlendTag")).toBe(false);
        expect(composed._meshUboSpec._offsets.has("lc")).toBe(true);
    });

    it("validates the resolved raw Standard mesh tag before its geometry UBO upload", async () => {
        const { createStandardMaterial } = await import("../../../packages/babylon-lite/src/material/standard/create-standard-material");
        const engine = makeMockEngine();
        const scene = createSceneContext(engine, { defaultRenderTask: false }) as SceneContext;
        const material = createStandardMaterial();
        const view = createStandardGeometryMaterialView(material, {
            attachments: [GeometryTextureType.MESH_BLEND_TAG],
            emitColor: false,
        });
        const clone = {
            material,
            meshBlendingTag: 64,
            worldMatrix: new Float32Array(16),
            worldMatrixVersion: 1,
            hasVertexAlpha: false,
            skeleton: null,
            thinInstances: null,
            morphTargets: null,
            visible: true,
            _gpu: {
                positionBuffer: {} as GPUBuffer,
                normalBuffer: {} as GPUBuffer,
                indexBuffer: {} as GPUBuffer,
                indexCount: 3,
                indexFormat: "uint32",
            },
        } as unknown as Mesh;
        const resources: MeshRebuildResources = { _lifetimeDisposers: [] };

        expect(() => buildStandardGeometryRenderable(scene, clone, view, resources)).toThrow(/group ID/);
        resources._lifetimeDisposers.forEach((dispose) => dispose());
    });

    it("emits a corrected u32 PBR tag output and preserves the alpha-tested raw-tag contract", async () => {
        const { _installMeshBlendingPbrSupport } = await import("../../../packages/babylon-lite/src/post-process/mesh-blending-pbr-support");
        _installMeshBlendingPbrSupport();
        const attachments = [GeometryTextureType.ALBEDO, GeometryTextureType.MESH_BLEND_TAG] as const;
        const source = { _renderFeatures: { features: PBR_HAS_ALPHA_TEST, features2: 0 } };
        const view = createPbrGeometryMaterialView(source as never, { attachments, emitColor: false });
        const composePbr = createPbrComposer({
            _singleLightWGSL: "",
            _getSingleLightBlock: null,
            _multiLightWGSL: "",
            _multiLightLoop: "",
            _tm: undefined,
            _fogHelper: "",
            _fogBlock: "",
            _createPbrTemplateExt: null,
            _flatNormalWgsl: "",
            _createPbrShadowFragment: null,
            _shadowLights: [],
            _createThinInstanceFragment: null,
        });
        const previousAttachments = _setActivePbrGeometryAttachments(attachments);
        const composed = (() => {
            try {
                return composePbrGeometryShader(composePbr, view._renderFeatures.features, view._renderFeatures.features2 ?? 0, 0, 0, 0, "", "", undefined, "", attachments, false);
            } finally {
                _setActivePbrGeometryAttachments(previousAttachments);
            }
        })();

        expect(composed._fragmentWGSL).toContain("@location(0) f0: vec4<f32>,");
        expect(composed._fragmentWGSL).toContain("@location(1) meshBlendTag1: u32,");
        expect(composed._fragmentWGSL).toContain("out.meshBlendTag1 = mesh.lc >> 8u;");
        expect(composed._vertexWGSL).toContain("meshBlendNormalWorld=transposeMat3(inverseMat3(meshBlendNormalWorld));");
        expect(composed._materialUboSpec!._offsets.has("meshBlendTag")).toBe(false);
        expect(composed._meshUboSpec._offsets.has("lc")).toBe(true);
    });

    it("re-emits a Node geometry graph with an engine-owned u32 mesh-tag slot and masks a transparent graph's geometry outputs", async () => {
        const engine = makeMockEngine();
        const graph = {
            blocks: [
                { customType: "BABYLON.InputBlock", id: 1, name: "position", mode: 1, type: 0x8, inputs: [], outputs: [{ name: "output" }] },
                { customType: "BABYLON.InputBlock", id: 2, name: "wvp", mode: 0, type: 0x80, inputs: [], outputs: [{ name: "output" }] },
                {
                    customType: "BABYLON.TransformBlock",
                    id: 3,
                    name: "transform",
                    complementW: 1,
                    inputs: [
                        { name: "vector", targetBlockId: 1, targetConnectionName: "output" },
                        { name: "transform", targetBlockId: 2, targetConnectionName: "output" },
                    ],
                    outputs: [{ name: "output" }],
                },
                {
                    customType: "BABYLON.VertexOutputBlock",
                    id: 4,
                    name: "vertexOutput",
                    inputs: [{ name: "vector", targetBlockId: 3, targetConnectionName: "output" }],
                    outputs: [],
                },
                { customType: "BABYLON.InputBlock", id: 5, name: "color", mode: 0, type: 0x8, value: [1, 1, 1], inputs: [], outputs: [{ name: "output" }] },
                {
                    customType: "BABYLON.FragmentOutputBlock",
                    id: 6,
                    name: "fragmentOutput",
                    inputs: [{ name: "rgb", targetBlockId: 5, targetConnectionName: "output" }],
                    outputs: [],
                },
                { customType: "BABYLON.GeometryTextureOutputBlock", id: 7, name: "geometryOutput", inputs: [], outputs: [] },
            ],
            outputNodes: [4, 6, 7],
        };
        const material = await parseNodeMaterialFromSnippet(engine, "", { json: graph, blockLoader: loadNodeBlockEmitterWithGeometry });
        const view = createNodeGeometryMaterialView(material, {
            attachments: [GeometryTextureType.WORLD_NORMAL, GeometryTextureType.MESH_BLEND_TAG],
            emitColor: false,
        });
        const scene = createSceneContext(engine, { defaultRenderTask: false }) as SceneContext;
        const mesh = {
            material,
            worldMatrix: new Float32Array(16),
            worldMatrixVersion: 1,
            receiveShadows: false,
            visible: true,
            children: [],
            _gpu: {
                positionBuffer: {} as GPUBuffer,
                indexBuffer: {} as GPUBuffer,
                indexCount: 3,
                indexFormat: "uint32",
            },
        } as unknown as Mesh;
        const resources: MeshRebuildResources = { _lifetimeDisposers: [] };

        buildNodeGeometryRenderable(scene, mesh, view, resources);
        const geometry = view._geometry as {
            _struct: string;
            _fsReturn: string;
        };
        expect(geometry._struct).toContain("@location(0) f0: vec4<f32>,");
        expect(geometry._struct).toContain("@location(1) meshBlendTag1: u32,");
        expect(geometry._fsReturn).toContain("out.meshBlendTag1 = u32(meshU.receivesShadow.x);");
        resources._lifetimeDisposers.forEach((dispose) => dispose());

        (material as NodeMaterial & { _needsAlphaBlending: boolean })._needsAlphaBlending = true;
        (material._graph as { alphaMode: number }).alphaMode = 1;

        const transparentView = createNodeGeometryMaterialView(material, {
            attachments: [GeometryTextureType.VIEW_DEPTH, GeometryTextureType.ALBEDO],
            emitColor: false,
        });
        const transparentResources: MeshRebuildResources = { _lifetimeDisposers: [] };
        const transparentRenderable = buildNodeGeometryRenderable(scene, mesh, transparentView, transparentResources);
        const createPipeline = vi.spyOn(engine._device, "createRenderPipeline");
        // r32float without float32-blendable: a transparent graph writes no geometry output, so nothing blends.
        transparentRenderable.bind(engine, {
            _colorFormat: "r32float",
            _colorFormats: ["r32float", "rgba8unorm"],
            _depthStencilFormat: "depth32float",
            _depthCompare: "greater-equal",
            _sampleCount: 1,
        } as unknown as RenderTargetSignature);
        const transparentPipeline = createPipeline.mock.calls.at(-1)![0];
        expect(transparentPipeline.fragment!.targets[0]).toEqual({ format: "r32float", writeMask: 0 });
        expect(transparentPipeline.fragment!.targets[1]).toEqual({ format: "rgba8unorm", writeMask: 0 });
        expect(transparentPipeline.depthStencil!.depthWriteEnabled).toBe(false);
        transparentResources._lifetimeDisposers.forEach((dispose) => dispose());

        // Without a real-color target a transparent graph draws nothing, so it is not bound, mesh tag included.
        const taggedTask = createGeometryRendererTask({ textureDescriptions: [{ type: GeometryTextureType.MESH_BLEND_TAG }], meshes: [mesh] }, engine, scene) as unknown as {
            _preload(): Promise<void>;
            record(): void;
            dispose(): void;
            _bound: unknown[];
        };
        await taggedTask._preload();
        expect(() => taggedTask.record()).not.toThrow();
        expect(taggedTask._bound).toHaveLength(0);
        taggedTask.dispose();
    });

    it("masks every geometry output of a transparent Standard MRT pipeline and blends only its real color", async () => {
        const { createStandardMaterial } = await import("../../../packages/babylon-lite/src/material/standard/create-standard-material");
        const engine = makeMockEngine();
        const scene = createSceneContext(engine, { defaultRenderTask: false }) as SceneContext;
        const material = createStandardMaterial();
        material.alpha = 0.5;
        const view = createStandardGeometryMaterialView(material, {
            attachments: [GeometryTextureType.MESH_BLEND_TAG, GeometryTextureType.ALBEDO],
            emitColor: true,
        });
        const mesh = {
            material,
            worldMatrix: new Float32Array(16),
            worldMatrixVersion: 1,
            hasVertexAlpha: false,
            skeleton: null,
            thinInstances: null,
            morphTargets: null,
            visible: true,
            _gpu: {
                positionBuffer: {} as GPUBuffer,
                normalBuffer: {} as GPUBuffer,
                indexBuffer: {} as GPUBuffer,
                indexCount: 3,
                indexFormat: "uint32",
            },
        } as unknown as Mesh;
        const resources: MeshRebuildResources = { _lifetimeDisposers: [] };
        const renderable = buildStandardGeometryRenderable(scene, mesh, view, resources);
        const createPipeline = vi.spyOn(engine._device, "createRenderPipeline");

        renderable.bind(engine, {
            _colorFormat: "r8uint",
            _colorFormats: ["r8uint", "rgba8unorm", "rgba8unorm"],
            _depthStencilFormat: "depth32float",
            _depthCompare: "greater-equal",
            _sampleCount: 1,
        } as unknown as RenderTargetSignature);

        const descriptor = createPipeline.mock.calls.at(-1)![0];
        const targets = descriptor.fragment!.targets as GPUColorTargetState[];
        expect(targets[0]).toEqual({ format: "r8uint", writeMask: 0 });
        expect(targets[1]).toEqual({ format: "rgba8unorm", writeMask: 0 });
        expect(targets[2]).toMatchObject({ format: "rgba8unorm", blend: expect.any(Object) });
        expect(targets[2]!.writeMask).toBeUndefined();
        expect(descriptor.depthStencil!.depthWriteEnabled).toBe(false);
        resources._lifetimeDisposers.forEach((dispose) => dispose());
    });
});
