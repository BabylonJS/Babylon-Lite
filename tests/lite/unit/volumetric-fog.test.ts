import { describe, expect, it, vi } from "vitest";
import { createFreeCamera } from "../../../packages/babylon-lite/src/camera/free-camera";
import { enableOrthographicCamera } from "../../../packages/babylon-lite/src/camera/orthographic";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { createRenderTarget } from "../../../packages/babylon-lite/src/engine/render-target";
import { rebuildRegisteredScenes } from "../../../packages/babylon-lite/src/engine/recovery-rebuild";
import type { SurfaceContext } from "../../../packages/babylon-lite/src/engine/surface";
import type { DirectionalLight } from "../../../packages/babylon-lite/src/light/directional-light";
import type { Material } from "../../../packages/babylon-lite/src/material/material";
import { makeLinearImageProcessingExt } from "../../../packages/babylon-lite/src/material/pbr/fragments/linear-image-processing-fragment";
import { createUnlitFragment } from "../../../packages/babylon-lite/src/material/pbr/fragments/unlit-fragment";
import { createPbrTemplate, type PbrTemplateConfig } from "../../../packages/babylon-lite/src/material/pbr/pbr-template";
import type { Mesh } from "../../../packages/babylon-lite/src/mesh/mesh";
import type { DrawBinding, Renderable } from "../../../packages/babylon-lite/src/render/renderable";
import { composeShader } from "../../../packages/babylon-lite/src/shader/shader-composer";
import { createCsmShadowFragment } from "../../../packages/babylon-lite/src/shader/fragments/csm-shadow-fragment-core";
import { shadowProjectionCode } from "../../../packages/babylon-lite/src/shader/fragments/shadow-algorithms";
import { shadowAlgorithm as surfacePcfShadow } from "../../../packages/babylon-lite/src/shader/fragments/shadow-fragment-pcf";
import { addToScene, createSceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import { _t, enableSceneTransmission, executePassWithTransmission, type RenderTaskTransmissionState } from "../../../packages/babylon-lite/src/frame-graph/transmission";
import type { RenderTaskBase } from "../../../packages/babylon-lite/src/frame-graph/render-task-base";
import { beginTaskPass } from "../../../packages/babylon-lite/src/frame-graph/render-task-phase-pass";
import { isTransmissionInstalled } from "../../../packages/babylon-lite/src/frame-graph/linear-scene-color";
import { disposeVolumetricFog, enableVolumetricFog } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog";
import type { VolumetricFogDensitySource, VolumetricFogDepthMapping, VolumetricFogOptions } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog";
import { fogCompositeWgsl, fogInjectWgsl, fogIntegrateWgsl, fogTransferLookupWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-wgsl";
import { observeVolumetricFogShadow, prepareVolumetricFogShadow } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-shadow";
import { prepareVolumetricFogTemporal, volumetricFogTemporalJitter } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-temporal";
import { createRayDistanceSamplingProfile } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-ray-distance";
import type { ShadowGenerator } from "../../../packages/babylon-lite/src/shadow/shadow-generator";
import { setShadowTaskCasterMeshes } from "../../../packages/babylon-lite/src/frame-graph/shadow-inputs";
import { enableVolumetricFogTransparency } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-transparent";
import { createVolumetricFogFragment } from "../../../packages/babylon-lite/src/material/pbr/fragments/volumetric-fog-fragment";
import { createPbrMaterial } from "../../../packages/babylon-lite/src/material/pbr/pbr-material";
import { PBR_HAS_ALPHA_BLEND, PBR2_NO_COLOR_OUTPUT, PBR2_ESM_SHADOW_OUTPUT } from "../../../packages/babylon-lite/src/material/pbr/pbr-flags";
import { _resolvePbrTaskExtension } from "../../../packages/babylon-lite/src/material/pbr/pbr-renderable";
import { createPbrComposer } from "../../../packages/babylon-lite/src/material/pbr/pbr-compose";
import { createDirectionalLight } from "../../../packages/babylon-lite/src/light/directional-light";
import { enableVolumetricFogSunAttenuation } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-sun-attenuation";
import { enableLinearStandardMaterials } from "../../../packages/babylon-lite/src/material/standard/std-linear-output";
import { composeStandardShader } from "../../../packages/babylon-lite/src/material/standard/standard-pipeline";
import { STD_SCENE_FOG, STD_SCENE_LINEAR } from "../../../packages/babylon-lite/src/material/standard/standard-flags";
import { createStandardFogFragment } from "../../../packages/babylon-lite/src/material/standard/std-fog-wgsl";
import { enableVolumetricFogFarField } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-far-field";
import { enableVolumetricFogEmissionField } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-emission";
import { volumetricFogCubicSamplingWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-sampling-wgsl";

function createMockEngine(sampleCount: 1 | 4): EngineContext {
    const device = { createBuffer: vi.fn(() => ({ destroy: vi.fn() }) as unknown as GPUBuffer) } as unknown as GPUDevice;
    const scRT = createRenderTarget({ lbl: "swapchain", format: "bgra8unorm", samples: 1, size: { width: 0, height: 0 } });
    scRT._eager = true;
    const engine = {
        _device: device,
        canvas: { width: 640, height: 360 },
        format: "bgra8unorm",
        msaaSamples: sampleCount,
        scRT,
        _renderingContexts: [],
        useFloatingOrigin: false,
    } as unknown as EngineContext;
    Object.assign(engine, { engine });
    return engine;
}

function createFogScene(sampleCount: 1 | 4 = 4) {
    const engine = createMockEngine(sampleCount);
    const scene = createSceneContext(engine);
    scene.camera = createFreeCamera({ x: 0, y: 2, z: -8 }, { x: 0, y: 0, z: 0 });
    const task = scene._frameGraph._tasks[0] as RenderTaskBase;
    return { engine, scene, task };
}

function createPreparationDevice() {
    const shader = { getCompilationInfo: vi.fn(async () => ({ messages: [] })) } as unknown as GPUShaderModule;
    return {
        limits: { maxUniformBufferBindingSize: 65536 },
        pushErrorScope: vi.fn(),
        popErrorScope: vi.fn<GPUDevice["popErrorScope"]>(async () => null),
        createBindGroupLayout: vi.fn(() => ({}) as GPUBindGroupLayout),
        createShaderModule: vi.fn((_desc: GPUShaderModuleDescriptor) => shader),
        createPipelineLayout: vi.fn(() => ({}) as GPUPipelineLayout),
        createComputePipelineAsync: vi.fn(async () => ({}) as GPUComputePipeline),
    };
}

function createRecordedFog(options: VolumetricFogOptions) {
    const { engine, scene, task } = createFogScene(1);
    vi.spyOn(task, "record").mockImplementation(() => {});
    const preparation = createPreparationDevice();
    const texture = () => ({ createView: () => ({}), destroy: vi.fn() });
    const device = {
        ...preparation,
        limits: {
            ...preparation.limits,
            maxBufferSize: 1 << 28,
            maxTextureDimension3D: 2048,
            maxComputeWorkgroupsPerDimension: 65535,
            maxUniformBuffersPerShaderStage: 12,
            maxSampledTexturesPerShaderStage: 16,
            maxSamplersPerShaderStage: 16,
            maxBindingsPerBindGroup: 1000,
        },
        createTexture: vi.fn(texture),
        createSampler: vi.fn(() => ({})),
        createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
        createBindGroup: vi.fn(() => ({})),
        createComputePipeline: vi.fn(() => ({})),
        createRenderPipeline: vi.fn(() => ({})),
        queue: { writeBuffer: vi.fn() },
    };
    engine._device = device as unknown as GPUDevice;
    const fog = enableVolumetricFog(scene, engine, options);
    const prepare = async (width = 64, height = 32): Promise<void> => {
        Object.assign(task._config.rt, { _width: width, _height: height, _colorTexture: texture(), _depthTexture: texture(), _colorView: {} });
        await task._preload?.();
        task.record();
    };
    const run = (): string[] => {
        const passes: string[] = [];
        const pass = { end() {}, setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, draw() {} };
        engine._currentEncoder = {
            beginComputePass(desc: GPUComputePassDescriptor) {
                passes.push(desc.label!);
                return pass;
            },
            beginRenderPass(desc: GPURenderPassDescriptor) {
                passes.push(desc.label!);
                return pass;
            },
        } as unknown as GPUCommandEncoder;
        if (fog._phase.enabled()) {
            fog._phase.validate?.();
            fog._phase.execute(engine, 1);
        }
        return passes;
    };
    return { fog, device, prepare, run };
}

describe("fog volume updates", () => {
    it("preflights the combined temporal texture budget before allocating any replacement texture", async () => {
        const { fog, device, prepare, run } = createRecordedFog({ density: 0.1, temporalReprojection: true, depthSlices: 8 });
        await prepare(1920, 1080);
        const current = fog._gpu!;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            device.createTexture.mockClear();
            fog.tileSize = 1;
            fog.depthSlices = 256;
            run();
            await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
            expect(warn.mock.calls[0]?.[1]).toHaveProperty("message", expect.stringContaining("grid budget"));
            expect(device.createTexture).not.toHaveBeenCalled();
            expect(run()).toContain("volumetric-fog-composite");
            expect(fog._gpu).toBe(current);
            expect(current.integrated.texture).not.toBeNull();
        } finally {
            warn.mockRestore();
            disposeVolumetricFog(fog);
        }
    });

    describe("fog transfer reconstruction", () => {
        it("rejects off-viewport reprojection before padding UVs on an incomplete tile", async () => {
            const device = createPreparationDevice();
            await prepareVolumetricFogTemporal(device as unknown as GPUDevice, { kind: "linear" });
            const source = device.createShaderModule.mock.calls[0]![0].code;
            const previousUv = 1.2;
            const clipX = 2 * previousUv - 1;
            expect((previousUv * 17) / 32).toBeLessThan(1);
            expect(Math.abs(clipX)).toBeGreaterThan(1);
            expect(source).toMatch(/if\(clip\.w>0\.0&&all\(abs\(clip\.xy\)<=vec2f\(clip\.w\)\)\)\{[\s\S]*previousUv\*temporal\.previousScreen/);
        });

        it("reconstructs radial identity at the near shell and uses one cutoff for stored and analytic transfer", () => {
            const { engine, scene } = createFogScene(1);
            const fog = enableVolumetricFog(scene, engine, { density: 1, rayDistanceSampling: true, depthMapping: { kind: "linear" } });
            enableVolumetricFogFarField(fog);
            const profile = createRayDistanceSamplingProfile(fog.depthMapping);
            const code = fogTransferLookupWgsl(fog.depthMapping, null, profile, fog._farField!.shader);
            // [1,9] with four linear slices has its first center at 2; unit extinction stores tau = 1 there.
            const near = 1;
            const center = 2;
            const transfer = (distance: number): number => Math.exp(-Math.max(0, Math.min(1, (distance - near) / (center - near))));
            expect(transfer(near)).toBe(1);
            expect(transfer(1.5)).toBeCloseTo(Math.exp(-0.5));
            expect(transfer(center)).toBeCloseTo(Math.exp(-1));
            expect(code).toContain("if(distance<=fogParams.depth.x){return vec4f(0.0,0.0,0.0,1.0);}");
            expect(code).toContain("encoded*=clamp((distance-fogParams.depth.x)/(firstCenter-fogParams.depth.x),0.0,1.0)");
            // At rayZ=1 the camera clips at 8, not at the grid's 9-unit corner radius; sky extension starts at 8.
            expect(9 - Math.min(9, 8 / 1)).toBe(1);
            expect(code).toContain("let farDistance=min(fogParams.depth.y,fogParams.screen.z*invRayZ)");
            expect(code).toContain("fogStoredTransferAtDepth(coord,min(farDistance,viewDistance))");
            expect(code).toContain("fogFarTransfer(pixelUv,viewRay,farDistance,end)");
            disposeVolumetricFog(fog);
        });

        it("uses one axial sample in both XY modes, equivalent to mixing stored boundaries including the first slice", () => {
            for (const sampling of [null, volumetricFogCubicSamplingWgsl()]) {
                const code = fogTransferLookupWgsl({ kind: "linear" }, sampling);
                expect(code.match(/fogSampleIntegrated\(/g)).toHaveLength(2); // Declaration plus one lookup.
                expect(code).toContain("fogSampleIntegrated(volumeUv,(slice-0.5)/fogParams.grid.z)");
            }
            const depths = [0.801, 0.62, 0.372, 0.091, 0.035].map(Math.fround);
            const mix = (a: number, b: number, fraction: number): number => Math.fround(a + (b - a) * fraction);
            for (let step = 0; step <= 1000; step++) {
                const slice = Math.fround((step * depths.length) / 1000);
                const index = Math.min(Math.floor(slice), depths.length - 1);
                const manual = mix(index === 0 ? 1 : depths[index - 1]!, depths[index]!, slice - index);
                const textureCoordinate = Math.fround((slice - 0.5) / depths.length);
                const texel = Math.max(0, Math.min(depths.length - 1, Math.fround(textureCoordinate * depths.length) - 0.5));
                const first = Math.floor(texel);
                const sampled = mix(depths[first]!, depths[Math.min(first + 1, depths.length - 1)]!, texel - first);
                expect(Math.abs(manual - (slice < 1 ? mix(1, sampled, slice) : sampled))).toBeLessThan(2 ** -22);
            }
        });

        it("tracks only the observed shadow's publications, including clear-only spotlight redraws", () => {
            const render = vi.fn<(engine: EngineContext, state: { _lastCasterVersion: number }) => number>(() => 0);
            const generator = {
                _shadowType: "pcf",
                _light: { lightType: "spot" },
                _version: 0,
                _config: { _forceRefreshEveryFrame: false },
                _renderShadowMap: render,
            } as unknown as ShadowGenerator;
            const state = { _lastCasterVersion: 1 } as unknown as Parameters<NonNullable<ShadowGenerator["_renderShadowMap"]>>[1];
            const engine = {} as EngineContext;
            const a = observeVolumetricFogShadow(generator);
            const b = observeVolumetricFogShadow(generator);
            const initial = a.revision;
            generator._renderShadowMap!(engine, state);
            expect(a.revision).toBe(initial);
            render.mockImplementationOnce((_engine, state) => {
                state._lastCasterVersion++;
                return 0;
            });
            generator._renderShadowMap!(engine, state);
            expect(a.revision).toBeGreaterThan(initial);
            expect(b.revision).toBe(a.revision);
            a.release();
            render.mockReturnValueOnce(1);
            generator._renderShadowMap!(engine, state);
            expect(b.revision).toBeGreaterThan(initial + 1);
            b.release();
            expect(generator._renderShadowMap).toBe(render);
        });
    });

    it("retains the live volume until both scopes pass, disposing failed, superseded and replaced grids", async () => {
        const { fog, device, prepare, run } = createRecordedFog({ density: 0.1, tileSize: 8, depthSlices: 8 });
        await prepare();
        expect(run()).toContain("volumetric-fog-integrate");
        const current = fog._gpu!;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            fog.tileSize = 4;
            device.createTexture.mockClear();
            device.popErrorScope.mockResolvedValueOnce(null).mockResolvedValueOnce({ message: "simulated out of memory" });
            expect(run()).toEqual(["volumetric-fog-composite"]);
            expect(fog._gpu).toBe(current);
            await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
            const failedTextures = device.createTexture.mock.results.map((result) => result.value);
            expect(failedTextures).toHaveLength(2);
            for (const texture of failedTextures) {
                expect(texture?.destroy).toHaveBeenCalledOnce();
            }
            run();
            expect(device.createTexture).toHaveBeenCalledTimes(2);

            fog.depthSlices = 12;
            run();
            fog.depthSlices = 16;
            await vi.waitFor(() => expect(current.replacement).toBeNull());
            run();
            await vi.waitFor(() => expect(current.replacement?.next).not.toBeNull());
            expect(fog._gpu).toBe(current);
            expect(run()).toContain("volumetric-fog-integrate");
            expect(fog._gpu?.grid).toMatchObject({ tileSize: 4, depth: 16 });
            expect(current.integrated.texture).toBeNull();
            expect(device.createRenderPipeline).toHaveBeenCalledOnce();
        } finally {
            warn.mockRestore();
            disposeVolumetricFog(fog);
        }
    });

    it("composites an empty density source's far field and updates its controls without rebuilding local transfer", async () => {
        let empty = false;
        const { fog, device, prepare, run } = createRecordedFog({
            density: 0.1,
            densitySource: { shader: "fn fogDensityAt(p:vec3f)->f32{return 0.1;}", isEmpty: () => empty },
        });
        const far = enableVolumetricFogFarField(fog);
        await prepare();
        expect(run()).toContain("volumetric-fog-inject");
        device.queue.writeBuffer.mockClear();
        far.maxOpacity = 0.25;
        far.skyDistance = 35;
        expect(run()).toEqual(["volumetric-fog-composite"]);
        expect(device.queue.writeBuffer).toHaveBeenCalledOnce();
        expect(device.queue.writeBuffer).toHaveBeenCalledWith(fog._gpu!.paramsBuffer, 224, fog._gpu!.paramsData, 56);
        empty = true;
        expect(run()).toEqual(["volumetric-fog-composite"]);
        expect(fog._gpu?.localTransferEnabled).toBe(false);
        expect(fog._gpu?.transferEncoder).toBe(fog._task.engine._currentEncoder);
        empty = false;
        expect(run()).toContain("volumetric-fog-inject");
        disposeVolumetricFog(fog);
    });

    it("keeps emission integration alive at zero density without dispatching injection, temporal resolve or transport", async () => {
        const writeUniforms = vi.fn();
        const { fog, prepare, run } = createRecordedFog({
            density: 0.1,
            temporalReprojection: true,
            densitySource: {
                shader: "fn fogDensityAt(p:vec3f)->f32{return 0.0;}",
                isEmpty: () => true,
                uniformFloatCount: 4,
                writeUniforms,
            },
        });
        enableVolumetricFogEmissionField(fog, { shader: "fn fogEmissionAt(p:vec3f,extinction:f32)->vec3f{return vec3f(1.0);}" });
        await prepare();
        expect(run()).toEqual(["volumetric-fog-integrate", "volumetric-fog-composite"]);
        expect(fog._gpu?.localTransferEnabled).toBe(true);
        expect(run()).toEqual(["volumetric-fog-composite"]);
        expect(writeUniforms).not.toHaveBeenCalled();
        disposeVolumetricFog(fog);
    });
});

describe("linear PBR image processing", () => {
    it("keeps an opaque unlit assignment outside the no-IBL image-processing bypass", () => {
        const linear = makeLinearImageProcessingExt();
        const features2 = linear.detect!({ _linearImageProcessing: true }).f2;
        const fragment = linear.frag!({
            _features: 0,
            _features2: features2,
            _meshFeatures: 0,
            _hasIbl: false,
            _hasAnyNormal: false,
            _hasSpecularAA: false,
        })!;
        const config: PbrTemplateConfig = {
            _hasEmissiveTexture: false,
            _hasDoubleSided: false,
            _hasTonemap: false,
            _hasAlphaBlend: false,
            _hasSpecularAA: false,
            _hasGammaAlbedo: false,
            _hasMorph: false,
            _hasOcclusion: false,
            _hasEmissiveColor: false,
            _hasReflectanceExt: false,
            _hasIbl: false,
        };
        const source = composeShader(createPbrTemplate(config), [fragment, createUnlitFragment(false)])._fragmentWGSL;
        const unlit = source.indexOf("color = baseColor * material.unlitColor;");
        const imageStart = source.indexOf("if(scene.vImageInfos.w>=0.0){");
        const exposure = source.indexOf("color*=scene.vImageInfos.x;");
        const colorClamp = source.indexOf("color=max(color,", exposure);
        const imageEnd = source.indexOf("}", colorClamp);

        expect(unlit).toBeGreaterThanOrEqual(0);
        expect(imageStart).toBeGreaterThan(unlit);
        expect(exposure).toBeGreaterThan(imageStart);
        expect(colorClamp).toBeGreaterThan(exposure);
        expect(imageEnd).toBeGreaterThan(colorClamp);
    });
});

describe("volumetric fog installation", () => {
    it("composes opt-in sun transport with opaque and transparent PBR without changing other scenes", () => {
        const { engine, scene } = createFogScene(1);
        const sun = createDirectionalLight([0, -0.8, 0.6], 105000);
        addToScene(scene, sun);
        const fog = enableVolumetricFog(scene, engine, { density: 0.125, maxDensity: 0.125, sun, maxDistance: 35.1, rayDistanceSampling: true });
        expect(fog._lightTransport).toBeNull();
        enableVolumetricFogSunAttenuation(fog);
        const opaque = _resolvePbrTaskExtension(scene, 0, 0)!;
        expect(opaque.id).toBe("volumetric-fog-sun-attenuation");
        expect(fog._lightTransport?.shader).toContain("fogLightTransmittance");
        expect(opaque.frag!({} as Parameters<NonNullable<typeof opaque.frag>>[0])?._fragmentSlots?.AD).toContain("directSpecular*=sunTransmission");
        enableVolumetricFogTransparency(fog);
        const alpha = _resolvePbrTaskExtension(scene, PBR_HAS_ALPHA_BLEND, 0)!;
        expect(alpha.id).toContain(opaque.id);
        const fragment = alpha.frag!({} as Parameters<NonNullable<typeof alpha.frag>>[0])!;
        expect(fragment._fragmentSlots?.AD).toContain("directDiffuse*=sunTransmission");
        expect(fragment._fragmentSlots?.BC).toContain("fogTransferAtDepth");
        expect(fragment._bindings).toHaveLength(5);
        expect(_resolvePbrTaskExtension(createFogScene(1).scene, 0, 0)).toBeUndefined();
        expect(() => enableVolumetricFogSunAttenuation(fog)).toThrow("another light-transport feature");
        addToScene(scene, createDirectionalLight([0, -1, 0], 1));
        expect(() => fog._phase.validate?.()).toThrow("only light");
    });

    it("enables transparent PBR explicitly and scopes the extension to its scene and color pass", () => {
        const { engine, scene, task } = createFogScene(1);
        const fog = enableVolumetricFog(scene, engine, { density: 0.1 });
        const material = createPbrMaterial({ alphaBlend: true, alpha: 0.4 });
        expect(_resolvePbrTaskExtension(scene, PBR_HAS_ALPHA_BLEND, 0)).toBeUndefined();
        enableVolumetricFogTransparency(fog);
        const extension = _resolvePbrTaskExtension(scene, PBR_HAS_ALPHA_BLEND, 0);
        expect(extension?.id).toContain("volumetric-fog-surface:");
        expect(_resolvePbrTaskExtension(scene, 0, 0)).toBeUndefined();
        expect(_resolvePbrTaskExtension(scene, PBR_HAS_ALPHA_BLEND, PBR2_NO_COLOR_OUTPUT)).toBeUndefined();
        expect(_resolvePbrTaskExtension(scene, PBR_HAS_ALPHA_BLEND, PBR2_ESM_SHADOW_OUTPUT)).toBeUndefined();
        expect(_resolvePbrTaskExtension(createFogScene(1).scene, PBR_HAS_ALPHA_BLEND, 0)).toBeUndefined();
        const dispose = task.dispose;
        enableVolumetricFogTransparency(fog);
        expect(task.dispose).toBe(dispose);
        expect(material.alphaBlend).toBe(true);
        expect(material.alpha).toBe(0.4);
    });

    it("retains linear transparent PBR after fog disable/disposal but rejects actual refraction", () => {
        const { engine, scene, task } = createFogScene(1);
        const fog = enableVolumetricFog(scene, engine, { density: 0.1 });
        const material = createPbrMaterial({ alphaBlend: true });
        const mesh = { _gpu: {}, material } as Mesh;
        addToScene(scene, mesh);
        enableVolumetricFogTransparency(fog);
        const renderable = { mesh, isTransparent: true } as Renderable;
        task._renderables = [renderable];
        task._transparentBindings.push({ renderable } as DrawBinding);
        expect(() => task._assertLinearReady?.()).not.toThrow();
        fog.enabled = false;
        expect(() => task._assertLinearReady?.()).not.toThrow();
        disposeVolumetricFog(fog);
        expect(() => task._assertLinearReady?.()).not.toThrow();
        task._renderables = [{ ...renderable, _transmissive: true }];
        expect(() => task._assertLinearReady?.()).toThrow("refractive scene-color transmission");
    });

    it("rejects late or disposed transparency installation", () => {
        const first = createFogScene(1);
        const fog = enableVolumetricFog(first.scene, first.engine, { density: 0.1 });
        first.scene._built = true;
        expect(() => enableVolumetricFogTransparency(fog)).toThrow("unregistered scene");
        const second = createFogScene(1);
        const disposed = enableVolumetricFog(second.scene, second.engine, { density: 0.1 });
        disposeVolumetricFog(disposed);
        expect(() => enableVolumetricFogTransparency(disposed)).toThrow("live fog");
    });

    it("shares radial shader variants across history allocation without changing alpha", () => {
        const base = { depthMapping: { kind: "power", exponent: 2 } as const, rayDistanceSampling: true, temporalReprojection: false };
        const radial = createVolumetricFogFragment(base);
        expect(createVolumetricFogFragment({ ...base, temporalReprojection: true })._id).toBe(radial._id);
        expect(radial._fragmentSlots?.BC).toContain("input.clipPos.z");
        expect(radial._fragmentSlots?.BC).toContain("color=fogSurface.rgb+fogSurface.a*color");
        expect(radial._fragmentSlots?.BC).not.toContain("alpha=");
        expect(radial._helperFunctions).toContain("fogDecodeOpticalTransfer");
        expect(createVolumetricFogFragment({ ...base, rayDistanceSampling: false })._id).not.toBe(radial._id);
        expect(createVolumetricFogFragment({ ...base, depthMapping: { kind: "log" } })._id).not.toBe(radial._id);
    });

    it("keys task shader variants and appends a real 3D material binding after native bindings", () => {
        const { engine, scene } = createFogScene(1);
        const fog = enableVolumetricFog(scene, engine, { density: 0.1 });
        enableVolumetricFogTransparency(fog);
        const extension = _resolvePbrTaskExtension(scene, PBR_HAS_ALPHA_BLEND, 0)!;
        const compose = createPbrComposer({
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
        const plain = compose(PBR_HAS_ALPHA_BLEND);
        const surface = compose(PBR_HAS_ALPHA_BLEND, 0, 0, 0, 0, "", "", undefined, "", 0, 0, extension);
        expect(surface).not.toBe(plain);
        expect(compose(PBR_HAS_ALPHA_BLEND, 0, 0, 0, 0, "", "", undefined, "", 0, 0, extension)).toBe(surface);
        const entries = Array.from(surface._meshBGLDescriptor.entries);
        expect(entries.at(-3)?.texture?.viewDimension).toBe("3d");
        expect(entries.at(-2)?.sampler?.type).toBe("filtering");
        expect(surface._fragmentWGSL).toContain("var integrated:texture_3d<f32>");
        expect(surface._fragmentWGSL).toContain("fogTransferAtDepth");
        expect(plain._fragmentWGSL).not.toContain("fogTransferAtDepth");
    });

    it("accepts a new froxel resolution after installation and rejects invalid sizes", () => {
        const { engine, scene } = createFogScene(1);
        const fog = enableVolumetricFog(scene, engine, { density: 0.01, tileSize: 16, depthSlices: 64 });
        fog.tileSize = 8;
        fog.depthSlices = 128;
        expect(() => fog._phase.validate?.()).not.toThrow();
        for (const [tileSize, depthSlices] of [
            [0, 128],
            [2.5, 128],
            [8, -1],
            [8, Number.NaN],
        ]) {
            fog.tileSize = tileSize!;
            fog.depthSlices = depthSlices!;
            expect(() => fog._phase.validate?.()).toThrow("tileSize and depthSlices must be positive safe integers");
        }
        disposeVolumetricFog(fog);
    });

    it("keeps the ray-distance profile opt-in and immutable after installation", async () => {
        const { engine, scene, task } = createFogScene(1);
        const fog = enableVolumetricFog(scene, engine, { density: 0.01, rayDistanceSampling: true, depthMapping: { kind: "log", offset: 999 } });
        expect(fog.rayDistanceSampling).toBe(true);
        const device = createPreparationDevice();
        engine._device = device as unknown as GPUDevice;
        await task._preload?.();
        expect(fog._preparedInjection?.sampling?.temporalFloatCount).toBe(32);
        expect(device.createShaderModule).toHaveBeenCalled();
        (fog as { rayDistanceSampling: boolean }).rayDistanceSampling = false;
        expect(() => fog._phase.validate?.()).toThrow("cannot change after installation");
        disposeVolumetricFog(fog);
        const plain = createFogScene(1);
        expect(enableVolumetricFog(plain.scene, plain.engine, { density: 0.01 }).rayDistanceSampling).toBe(false);
    });

    it("owns radial geometry, center integration and optical-depth filtering in the optional profile", () => {
        const profile = createRayDistanceSamplingProfile({ kind: "log", offset: 999 });
        expect(fogInjectWgsl(null, { kind: "linear" }, null, null, profile)).toContain("*viewRay.z");
        expect(profile.integrationShader).toContain("centerTravel");
        expect(profile.integrationShader).toContain("fogEncodeOpticalTransfer(center.radiance,centerDepth)");
        expect(profile.integrationShader).not.toContain("/ray.z");
        expect(fogCompositeWgsl(false, { kind: "linear" }, null, profile)).toContain("fogDecodeOpticalTransfer(encoded)");
        expect(profile.temporalDepthConversion).toContain("temporal.previousCamera.xyz");
        expect(profile.temporalHistoryFilter).toContain("current.a/history.a");
        expect(profile.temporalHistoryFilter).toContain("vec3f(65504.0)");
        const data = new Float32Array(32);
        profile.writeTemporalParams(data, 37, 12, -18);
        expect(Array.from(data.slice(28))).toEqual([37, 12, -18, 0]);
        expect(() => profile.validate(1, 12, [1, 1, 1], [0.1, 0.1, 0.1], null, 0, 0)).not.toThrow();
        expect(() => profile.validate(10000, 12, [0, 0, 0], [0, 0, 0], null, 0, 0)).toThrow("FP16");
        expect(() => profile.validate(1, 12, [1, 1, 1], [10000, 0, 0], null, 0, 0)).toThrow("FP16");
    });
    it("covers the camera far-plane corners in radial distance while preserving explicit budgets", () => {
        const camera = createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.fov = 0.8;
        camera.farPlane = 60;
        const profile = createRayDistanceSamplingProfile({ kind: "linear" });
        const expected = 60 * Math.hypot(1, Math.tan(0.4) * (1280 / 720), Math.tan(0.4));
        expect(profile.farDepth?.(camera, 1280, 720, 100)).toBeCloseTo(expected, 4);
        expect(profile.farDepth?.(camera, 1280, 720, 35)).toBe(35);
        expect(profile.injectionCull).toContain("viewZ>fogParams.screen.z");
        expect(fogCompositeWgsl(false, { kind: "linear" }, null, profile)).toContain("min(farDistance,viewDistance)");
        enableOrthographicCamera(camera, { halfHeight: 5 });
        expect(profile.farDepth?.(camera, 1280, 720, 100)).toBe(60);
    });
    it("installs temporal reprojection once and validates its mutable history weight", () => {
        const { engine, scene } = createFogScene(1);
        const fog = enableVolumetricFog(scene, engine, {
            density: 0.01,
            temporalReprojection: true,
            temporalHistoryWeight: 0.8,
        });
        expect(fog.temporalReprojection).toBe(true);
        expect(fog.temporalHistoryWeight).toBe(0.8);
        fog.temporalHistoryWeight = 0.95;
        fog._phase.validate?.();
        fog.temporalHistoryWeight = 1;
        expect(() => fog._phase.validate?.()).toThrow("temporalHistoryWeight");
        fog.temporalHistoryWeight = 0.9;
        (fog as { temporalReprojection: boolean }).temporalReprojection = false;
        expect(() => fog._phase.validate?.()).toThrow("cannot change after installation");
        disposeVolumetricFog(fog);
    });

    it("uses centered, antipodal XY samples without jittering slice depth", () => {
        const phases = Array.from({ length: 8 }, (_, index) => volumetricFogTemporalJitter(index));
        expect(new Set(phases.map((phase) => phase.join(","))).size).toBe(8);
        expect(volumetricFogTemporalJitter(8)).toEqual(phases[0]);
        for (const phase of phases) {
            expect(phase[2]).toBe(0);
            for (const component of phase) {
                expect(component).toBeGreaterThanOrEqual(-0.5);
                expect(component).toBeLessThan(0.5);
            }
        }
        expect(phases.reduce((sum, phase) => sum + phase[0], 0)).toBe(0);
        expect(phases.reduce((sum, phase) => sum + phase[1], 0)).toBe(0);
        for (let phase = 0; phase < 8; phase += 2) {
            expect(phases[phase]![0] + phases[phase + 1]![0]).toBe(0);
            expect(phases[phase]![1] + phases[phase + 1]![1]).toBe(0);
        }
    });

    it("toggles volumetric shadow sampling independently of the installed grid", () => {
        const { engine, scene, task } = createFogScene(1);
        const fog = enableVolumetricFog(scene, engine, { density: 0.01, sunRadianceScale: 2, shadowsEnabled: false });
        const target = task._config.rt;
        expect(fog.sunRadianceScale).toBe(2);
        expect(fog.shadowsEnabled).toBe(false);
        fog.shadowsEnabled = true;
        fog._phase.validate?.();
        expect(task._config.rt).toBe(target);
        (fog as { shadowsEnabled: unknown }).shadowsEnabled = "off";
        expect(() => fog._phase.validate?.()).toThrow("shadowsEnabled must be boolean");
        fog.shadowsEnabled = false;
        fog.sunRadianceScale = NaN;
        expect(() => fog._phase.validate?.()).toThrow("sunRadianceScale");
        disposeVolumetricFog(fog);
    });

    it.each([{ kind: "linear" }, { kind: "log" }, { kind: "log", offset: 999 }, { kind: "power", exponent: 3 }] as const satisfies readonly VolumetricFogDepthMapping[])(
        "installs a caller-selected $kind distribution independently of its options object",
        (mapping) => {
            const { engine, scene, task } = createFogScene(1);
            const input = { ...mapping };
            const fog = enableVolumetricFog(scene, engine, { density: 0.01, tileSize: 32, depthSlices: 24, maxDistance: 250, depthMapping: input });
            expect(fog.depthMapping).toEqual(mapping);
            expect(fog.depthMapping).not.toBe(input);
            expect(Object.isFrozen(fog.depthMapping)).toBe(true);
            expect(fog.tileSize).toBe(32);
            expect(fog.depthSlices).toBe(24);
            const target = task._config.rt;
            fog.maxDistance = 500;
            fog._phase.validate?.();
            expect(task._config.rt).toBe(target);
            fog.maxDistance = scene.camera!.nearPlane;
            expect(() => fog._phase.validate?.()).toThrow("maxDistance");
            fog.maxDistance = NaN;
            expect(() => fog._phase.validate?.()).toThrow("maxDistance");
            disposeVolumetricFog(fog);
        }
    );

    it("uses the installed distribution in every shader without changing the default", () => {
        const mapping = { kind: "power", exponent: 3 } as const;
        for (const shader of [fogInjectWgsl(null, mapping), fogIntegrateWgsl(mapping), fogCompositeWgsl(false, mapping), fogCompositeWgsl(true, mapping)]) {
            expect(shader).toContain("pow(normalizedSlice,3.0)");
            expect(shader).not.toContain("pow(normalizedSlice,2.0)");
        }
        expect(fogInjectWgsl()).toContain("pow(normalizedSlice,2.0)");
    });

    it("accepts camera swaps and live off-center orthographic bounds without recreating the fog", () => {
        const { engine, scene, task } = createFogScene(1);
        const camera = scene.camera!;
        const bounds = enableOrthographicCamera(camera, { left: -7, right: 3, bottom: -2, top: 8 });
        const fog = enableVolumetricFog(scene, engine, { density: 0.1 });
        const target = task._config.rt;
        bounds.left = 4;
        expect(() => fog._phase.validate?.()).toThrow("orthographic bounds");
        bounds.left = -9;
        fog._phase.validate?.();
        scene.camera = createFreeCamera({ x: 51, y: -8, z: 42 }, { x: 48, y: -7, z: 36 });
        fog._phase.validate?.();
        expect(task._config.rt).toBe(target);
        scene.camera.fov = NaN;
        expect(() => fog._phase.validate?.()).toThrow("camera fov");
        disposeVolumetricFog(fog);
    });

    it("rejects unknown distributions and invalid orthographic inputs before installing HDR", () => {
        const { engine, scene, task } = createFogScene(1);
        const target = task._config.rt;
        expect(() => enableVolumetricFog(scene, engine, { density: 0.1, depthMapping: { kind: "power", exponent: 0 } })).toThrow("depthMapping.exponent");
        const invalid = { kind: "adaptive" } as unknown as VolumetricFogDepthMapping;
        expect(() => enableVolumetricFog(scene, engine, { density: 0.1, depthMapping: invalid })).toThrow("depthMapping");
        const bounds = enableOrthographicCamera(scene.camera!, { halfHeight: 0 });
        expect(() => enableVolumetricFog(scene, engine, { density: 0.1 })).toThrow("halfHeight");
        bounds.halfHeight = 2;
        bounds.top = Infinity;
        expect(() => enableVolumetricFog(scene, engine, { density: 0.1 })).toThrow("orthographic bounds");
        expect(task._config.rt).toBe(target);
        expect(task._afterOpaque).toBeUndefined();
    });

    it.each([1, 4] as const)("retargets the default %ix render task and preserves depth ownership", (samples) => {
        const { engine, scene, task } = createFogScene(samples);
        const original = task._config.rt;
        const originalDepth = task._config.depth;
        const fog = enableVolumetricFog(scene, engine, { density: 0.1 });

        expect(task._config.rt).not.toBe(original);
        expect(task._config.rt._descriptor.format).toBe("rgba16float");
        expect(task._config.rt._descriptor.samples).toBe(samples);
        expect(task._config.rt._descriptor.size).toBe(engine);
        expect(task._config.depth).toBe(originalDepth);
        expect(task._config.rst).toBeUndefined();
        expect(task._afterOpaque).toBe(fog._phase);
        expect(fog._densitySource).toBeNull();
        expect(scene._frameGraph._tasks).toHaveLength(2);
        expect(scene._frameGraph._tasks[1]!.name).toBe("volumetric-fog-image-processing");

        disposeVolumetricFog(fog);
        expect(task._afterOpaque).toBeUndefined();
        expect(task._executeWithTransmission).toBeDefined();
        expect(task._config.rt._descriptor.format).toBe("rgba16float");
        expect(scene._frameGraph._tasks).toHaveLength(2);
        disposeVolumetricFog(fog);
        expect(() => enableVolumetricFog(scene, engine, { density: 0.1, depthSlices: 32 })).toThrow("already installed");
    });

    it("sizes linear color from the bound auxiliary surface, not the engine's primary swapchain", () => {
        const engine = createMockEngine(1);
        const swap = createRenderTarget({ lbl: "auxiliary-swapchain", format: "bgra8unorm", samples: 1, size: { width: 0, height: 0 } });
        swap._eager = true;
        const surface = { engine, scRT: swap, msaaSamples: 1, format: "bgra8unorm", canvas: { width: 320, height: 200 }, _renderingContexts: [] } as unknown as SurfaceContext;
        const scene = createSceneContext(surface);
        scene.camera = createFreeCamera({ x: 0, y: 2, z: -8 }, { x: 0, y: 0, z: 0 });
        const task = scene._frameGraph._tasks[0] as RenderTaskBase;
        const fog = enableVolumetricFog(scene, engine, { density: 0.1 });

        expect(task._config.rt._descriptor.size).toBe(surface);
        expect(task._config.rt._descriptor.format).toBe("rgba16float");
        expect(swap._descriptor.size).toEqual({ width: 0, height: 0 });
        disposeVolumetricFog(fog);
    });

    it("marks meshes added or re-materialed after fog installation for linear PBR output", () => {
        const { engine, scene } = createFogScene();
        const fog = enableVolumetricFog(scene, engine, { density: 0.1 });
        const original = { _buildGroup: { _materialFamily: "pbr" }, _renderFeatures: { features: 0 } } as unknown as Material;
        const mesh = { _gpu: {}, material: original } as unknown as Mesh;
        addToScene(scene, mesh);
        expect((original as Material & { _linearImageProcessing?: boolean })._linearImageProcessing).toBe(true);
        expect(original._renderFeatures).toBeUndefined();

        const swapped = { _buildGroup: { _materialFamily: "pbr" }, _renderFeatures: { features: 0 } } as unknown as Material;
        mesh.material = swapped;
        expect((swapped as Material & { _linearImageProcessing?: boolean })._linearImageProcessing).toBe(true);
        expect(swapped._renderFeatures).toBeUndefined();

        disposeVolumetricFog(fog);
        const addedAfterDispose = { _buildGroup: { _materialFamily: "pbr" } } as unknown as Material;
        addToScene(scene, { _gpu: {}, material: addedAfterDispose } as unknown as Mesh);
        expect((addedAfterDispose as Material & { _linearImageProcessing?: boolean })._linearImageProcessing).toBe(true);
    });

    it("does not install a material-change hook when a transmission rebuild rolls back", () => {
        const { engine, scene } = createFogScene();
        const [, rollback] = _t(scene, engine);
        expect(scene._meshMaterialChange).toBeUndefined();
        rollback();
        expect(scene._meshMaterialChange).toBeUndefined();
    });

    it.each(["before", "after"] as const)("shares the linear target and one present when transmission is enabled %s fog", (order) => {
        const { engine, scene, task } = createFogScene();
        if (order === "before") {
            enableSceneTransmission(scene, engine);
        }
        const fog = enableVolumetricFog(scene, engine, { density: 0.1 });
        const linear = task._config.rt;
        const present = scene._frameGraph._tasks[1];
        if (order === "after") {
            enableSceneTransmission(scene, engine);
        }
        expect(isTransmissionInstalled(task)).toBe(true);
        expect(task._config.rt).toBe(linear);
        expect(task._afterOpaque).toBe(fog._phase);
        expect(scene._frameGraph._tasks).toHaveLength(2);
        expect(scene._frameGraph._tasks[1]).toBe(present);
        disposeVolumetricFog(fog);
        expect(task._executeWithTransmission).toBeDefined();
    });

    it("does not adopt another scene's transmission target or present", () => {
        const fogScene = createFogScene(1);
        const fog = enableVolumetricFog(fogScene.scene, fogScene.engine, { density: 0.1 });
        const { engine, scene, task } = createFogScene(1);
        enableSceneTransmission(scene, engine);

        expect(task._config.rt._descriptor.lbl).toBe("transmission-linear");
        expect(task._linearPresent).toBeUndefined();
        expect(scene._frameGraph._tasks[1]?.name).toBe("transmission-image-processing");
        disposeVolumetricFog(fog);
    });

    it("rejects incompatible materials before changing the render target", () => {
        const { engine, scene, task } = createFogScene();
        const oldTarget = task._config.rt;
        const material = { _buildGroup: { _materialFamily: "standard" } } as unknown as Material;
        const mesh = { material } as Mesh;
        scene._renderables.push({ order: 100, isTransparent: false, mesh, bind: vi.fn() } as unknown as Renderable);
        expect(() => enableVolumetricFog(scene, engine, { density: 0.1 })).toThrow("opaque PBR");
        expect(task._config.rt).toBe(oldTarget);
        expect(scene._frameGraph._tasks).toHaveLength(1);
    });

    it("retains a cached linear material guard when fog is disabled or disposed", () => {
        const { engine, scene, task } = createFogScene(1);
        const builder = { _materialFamily: "pbr" };
        const group = vi.fn(() => builder);
        const material = { _buildGroup: builder } as unknown as Material;
        Object.defineProperty(material, "_buildGroup", { get: group });
        const mesh = { _gpu: {}, material } as unknown as Mesh;
        addToScene(scene, mesh);
        const fog = enableVolumetricFog(scene, engine, { density: 0.1 });
        task._renderables = [{ mesh } as Renderable];
        task._lastVersion = 1;
        group.mockClear();
        task._assertLinearReady?.();
        const initialLookups = group.mock.calls.length;
        task._assertLinearReady?.();
        expect(group).toHaveBeenCalledTimes(initialLookups);

        fog.enabled = false;
        mesh.material = { _buildGroup: { _materialFamily: "standard" } } as unknown as Material;
        expect(() => task._assertLinearReady?.()).toThrow("Linear scene color requires PBR");
        disposeVolumetricFog(fog);
        expect(task._executeWithTransmission).toBeDefined();
        expect(() => task._executeWithTransmission?.(1)).toThrow("Linear scene color requires PBR");
    });

    it("accepts opaque Standard materials only after the scene opts into linear Standard output", () => {
        const { engine, scene, task } = createFogScene(1);
        const standard = { _buildGroup: { _materialFamily: "standard" } } as unknown as Material;
        const mesh = { _gpu: {}, material: standard } as unknown as Mesh;
        addToScene(scene, mesh);
        expect(() => enableVolumetricFog(scene, engine, { density: 0.1 })).toThrow("enableLinearStandardMaterials");
        enableLinearStandardMaterials(scene);
        enableVolumetricFog(scene, engine, { density: 0.1 });
        const opaque = { mesh, isTransparent: false } as Renderable;
        task._renderables = [opaque];
        task._lastVersion = 1;
        task._assertLinearReady?.();
        // Alpha-blended Standard output cannot receive the fog transfer, even with fog transparency.
        task._renderables = [opaque, { mesh, isTransparent: true } as Renderable];
        task._lastVersion = 2;
        expect(() => task._assertLinearReady?.()).toThrow("opaque Standard materials");
        scene._built = true;
        expect(() => enableLinearStandardMaterials(scene)).toThrow("before scene registration");
    });

    it("appends the runtime-gated linear Standard output after Standard scene fog", () => {
        const { scene } = createFogScene(1);
        enableLinearStandardMaterials(scene);
        const linear = scene._stdLinearOutput!;
        const plain = composeStandardShader(0)._fragmentWGSL;
        const output = composeStandardShader(0, 0, [], "", { _features: STD_SCENE_FOG | STD_SCENE_LINEAR, _fragments: [createStandardFogFragment(), linear] })._fragmentWGSL;
        expect(plain).not.toContain("linearColor");
        const fog = output.indexOf("calcFogFactor(input.vf)");
        const gate = output.indexOf("if(scene.vImageInfos.w<0.0){");
        expect(fog).toBeGreaterThan(0);
        expect(gate).toBeGreaterThan(fog);
        expect(output.indexOf("return color;")).toBeGreaterThan(gate);
    });

    it("rejects transparent PBR even after fog is disabled or disposed", () => {
        const { engine, scene, task } = createFogScene(1);
        const fog = enableVolumetricFog(scene, engine, { density: 0.1 });
        const material = { _buildGroup: { _materialFamily: "pbr" }, _linearImageProcessing: true } as unknown as Material;
        const renderable = { mesh: { material } as Mesh, isTransparent: true } as Renderable;
        task._renderables = [renderable];
        task._lastVersion = 1;
        task._assertLinearReady?.();
        task._transparentBindings.push({ renderable } as DrawBinding);

        fog.enabled = false;
        expect(() => task._assertLinearReady?.()).toThrow("transparent renderables");
        disposeVolumetricFog(fog);
        expect(() => task._executeWithTransmission?.(1)).toThrow("transparent renderables");
    });

    it("rejects another registered scene on the same surface before installing HDR", () => {
        const { engine, scene, task } = createFogScene(1);
        const oldTarget = task._config.rt;
        engine._renderingContexts.push(createSceneContext(engine));
        expect(() => enableVolumetricFog(scene, engine, { density: 0.1 })).toThrow("same surface");
        expect(task._config.rt).toBe(oldTarget);
        expect(scene._frameGraph._tasks).toHaveLength(1);
    });

    it("rejects a scene added to the same surface after installation before the next fog pass", () => {
        const { engine, scene } = createFogScene(1);
        const fog = enableVolumetricFog(scene, engine, { density: 0.1 });
        expect(() => fog._phase.validate?.()).not.toThrow();
        engine._renderingContexts.push(createSceneContext(engine));
        expect(() => fog._phase.validate?.()).toThrow("same surface");
    });

    it("requires shadow-aware registration for a shadowed sun", async () => {
        const { engine, scene, task } = createFogScene();
        const sun = { lightType: "directional", intensity: 1, diffuse: [1, 1, 1], direction: { x: 0, y: -1, z: 0 } } as DirectionalLight;
        sun.shadowGenerator = { _shadowType: "pcf", _light: sun } as unknown as ShadowGenerator;
        const fog = enableVolumetricFog(scene, engine, { density: 0.1, sun });
        engine._device = createPreparationDevice() as unknown as GPUDevice;
        await expect(task._preload?.()).rejects.toThrow("registerSceneWithShadowSupport");
        disposeVolumetricFog(fog);
    });

    it("rejects incompatible image processing before installation", () => {
        const { engine, scene, task } = createFogScene();
        const oldTarget = task._config.rt;
        scene.imageProcessing.toneMapping = { id: "custom", helpersWGSL: "", callWGSL: "" };
        scene.imageProcessing.toneMappingEnabled = true;
        expect(() => enableVolumetricFog(scene, engine, { density: 0.1 })).toThrow("standard tone mapping");
        expect(task._config.rt).toBe(oldTarget);
    });

    it("rejects non-finite sun directions both at installation and after mutation", () => {
        const { engine, scene } = createFogScene();
        const sun = { lightType: "directional", intensity: 1, diffuse: [1, 1, 1], direction: { x: NaN, y: -1, z: 0 } } as DirectionalLight;
        expect(() => enableVolumetricFog(scene, engine, { density: 0.1, sun })).toThrow("sun.direction components must be finite");
        sun.direction.x = Infinity;
        expect(() => enableVolumetricFog(scene, engine, { density: 0.1, sun })).toThrow("sun.direction components must be finite");
        sun.direction.x = 0;
        const fog = enableVolumetricFog(scene, engine, { density: 0.1, sun });
        sun.direction.z = NaN;
        expect(() => fog._phase.validate?.()).toThrow("sun.direction components must be finite");
        disposeVolumetricFog(fog);
    });

    describe("volumetric fog shadow injection", () => {
        it("retains the nine-lookup tent filters on surface receivers", () => {
            const pcf = surfacePcfShadow.shadowHelper("_surface", shadowProjectionCode());
            const csm = createCsmShadowFragment("surface-csm", [{ lightIndex: 0 }])._helperFunctions;
            expect(pcf.match(/textureSampleCompareLevel\(/g)).toHaveLength(9);
            expect(csm?.match(/textureSampleCompareLevel\(/g)).toHaveLength(9);
        });

        it.each(["esm", "pcf", "csm"] as const)("specializes the %s receiver without changing density bindings", async (shadowType) => {
            const light = { lightType: "directional" } as DirectionalLight;
            const view = {} as GPUTextureView;
            const sampler = {} as GPUSampler;
            const buffer = {} as GPUBuffer;
            const createView = vi.fn(() => view);
            const generator = {
                _shadowType: shadowType,
                _light: light,
                _depthTexture: { createView },
                _depthSampler: sampler,
                _shadowUBO: buffer,
            } as unknown as ShadowGenerator;
            setShadowTaskCasterMeshes(generator, []);
            const prepared = await prepareVolumetricFogShadow(generator);
            const shader = fogInjectWgsl(null, { kind: "linear" }, prepared.shader);

            expect(prepared.layoutEntries.map((entry) => entry.binding)).toEqual([3, 4, 5]);
            expect(shader).toContain("@group(0) @binding(1) var injected");
            expect(shader).toContain("@group(0) @binding(3)");
            expect(shader).toContain("fogDirectionalVisibility(worldPosition,viewZ)");
            expect(shader).toContain(shadowType === "csm" ? "texture_depth_2d_array" : shadowType === "pcf" ? "texture_depth_2d" : "texture_2d<f32>");
            expect(prepared.shader.match(/textureSampleCompareLevel\(/g)?.length ?? 0).toBe(shadowType === "esm" ? 0 : 1);
            expect(prepared.shader.match(/textureSampleLevel\(/g)?.length ?? 0).toBe(shadowType === "esm" ? 1 : 0);
            expect(prepared.generator).toBe(generator);
            expect(prepared.bindGroupEntries()).toEqual([
                { binding: 3, resource: view },
                { binding: 4, resource: sampler },
                { binding: 5, resource: { buffer } },
            ]);
            expect(createView).toHaveBeenCalledWith(shadowType === "csm" ? { dimension: "2d-array" } : undefined);
            if (shadowType !== "esm") {
                expect(shader).not.toContain("computeShadowPCF");
                expect(shader).not.toContain("/144.0");
            }
        });
    });
    it("allows an inactive custom tone mapper but rejects it when enabled", () => {
        const { engine, scene } = createFogScene();
        scene.imageProcessing.toneMapping = { id: "custom", helpersWGSL: "", callWGSL: "" };
        const fog = enableVolumetricFog(scene, engine, { density: 0.1 });
        scene.imageProcessing.toneMappingEnabled = true;
        expect(() => fog._task.execute?.()).toThrow("standard tone mapping");
        fog.enabled = false;
        expect(() => fog._task.execute?.()).toThrow("standard tone mapping");
        disposeVolumetricFog(fog);
        expect(() => fog._task.execute?.()).toThrow("standard tone mapping");
    });

    it("restores the task's depth-load policy after a split pass", () => {
        const { engine, task } = createFogScene(1);
        engine._currentEncoder = { beginRenderPass: vi.fn(() => ({})) } as unknown as GPUCommandEncoder;
        const depthAttachment = {
            view: {} as GPUTextureView,
            depthLoadOp: "clear" as GPULoadOp,
            depthStoreOp: "store" as GPUStoreOp,
        };
        task._renderPassDescriptor.depthStencilAttachment = depthAttachment;
        task._config.clr = false;
        beginTaskPass(task, null, 1, false);
        expect(depthAttachment.depthLoadOp).toBe("clear");
        beginTaskPass(task, null, 1, true);
        expect(depthAttachment.depthLoadOp).toBe("load");
        beginTaskPass(task, null, 1, false);
        expect(depthAttachment.depthLoadOp).toBe("clear");

        task._config.depth!._eager = true;
        beginTaskPass(task, null, 1, false);
        expect(depthAttachment.depthLoadOp).toBe("load");
        task._config.depth = undefined;
        task._config.depthClear = false;
        beginTaskPass(task, null, 1, false);
        expect(depthAttachment.depthLoadOp).toBe("load");
    });

    for (const order of ["before", "after"] as const) {
        it.each([1, 4] as const)(`does not resume an empty ${order}-transmission fog pass at %ix MSAA`, (samples) => {
            const { engine, scene, task } = createFogScene(samples);
            if (order === "before") {
                enableSceneTransmission(scene, engine);
            }
            const fog = enableVolumetricFog(scene, engine, { density: 0.1 });
            if (order === "after") {
                enableSceneTransmission(scene, engine);
            }
            const pass = { setBindGroup: vi.fn(), executeBundles: vi.fn(), end: vi.fn() };
            const beginRenderPass = vi.fn(() => pass);
            engine._currentEncoder = { beginRenderPass } as unknown as GPUCommandEncoder;
            Object.assign(engine._device, {
                createRenderBundleEncoder: vi.fn(() => ({ setBindGroup: vi.fn(), finish: vi.fn(() => ({})) })),
            });
            const composite = vi.spyOn(fog._phase, "execute").mockReturnValue(1);
            const state = { _copies: -1 } as RenderTaskTransmissionState;

            expect(executePassWithTransmission(task, engine, state, samples)).toBe(1);
            expect(composite).toHaveBeenCalledOnce();
            expect(beginRenderPass).toHaveBeenCalledOnce();
            expect(pass.end).toHaveBeenCalledOnce();
            expect(state._copies).toBe(0);
        });
    }

    it("rejects invalid medium values without installing the feature", () => {
        const { engine, scene, task } = createFogScene();
        const originalTarget = task._config.rt;
        expect(() => enableVolumetricFog(scene, engine, { density: -1 })).toThrow("density");
        expect(() => enableVolumetricFog(scene, engine, { density: 0.1, maxDistance: 0.05 })).toThrow("maxDistance");
        expect(() => enableVolumetricFog(scene, engine, { density: 0.1, albedo: [1, 2, 1] })).toThrow("albedo");
        expect(task._config.rt).toBe(originalTarget);
        expect(task._afterOpaque).toBeUndefined();
    });

    it("validates a caller-owned density source before changing the render task", () => {
        const { engine, scene, task } = createFogScene();
        const originalTarget = task._config.rt;
        const shader = "fn fogDensityAt(worldPosition:vec3f)->f32{return fogBaseDensity(worldPosition);}";
        const reject = (densitySource: VolumetricFogDensitySource, message: string): void => {
            expect(() => enableVolumetricFog(scene, engine, { density: 0.2, densitySource })).toThrow(message);
            expect(task._config.rt).toBe(originalTarget);
            expect(task._afterOpaque).toBeUndefined();
        };
        reject({ shader: "" }, "densitySource.shader");
        reject({ shader, uniformFloatCount: -4 }, "densitySource.uniformFloatCount");
        reject({ shader, uniformFloatCount: 2 }, "densitySource.uniformFloatCount");
        reject({ shader, uniformFloatCount: Infinity }, "densitySource.uniformFloatCount");
        reject({ shader, uniformFloatCount: 4 }, "densitySource.writeUniforms");
        reject(
            {
                shader,
                validate: () => {
                    throw new RangeError("invalid density inputs");
                },
            },
            "invalid density inputs"
        );
    });

    it("validates mutable density inputs but keeps the installed shader and uniform layout fixed", () => {
        const { engine, scene } = createFogScene();
        const shader = "fn fogDensityAt(worldPosition:vec3f)->f32{return fogBaseDensity(worldPosition);}";
        const source = { shader, uniformFloatCount: 4, validate: vi.fn(), writeUniforms: (data: Float32Array) => data.fill(0) };
        const fog = enableVolumetricFog(scene, engine, { density: 0.2, densitySource: source });
        expect(fog._densitySource).toBe(source);
        source.validate.mockClear();
        fog._phase.validate?.();
        expect(source.validate).toHaveBeenCalledOnce();
        source.validate.mockImplementation(() => {
            throw new RangeError("invalid density inputs");
        });
        expect(() => fog._phase.validate?.()).toThrow("invalid density inputs");
        source.validate.mockReset();
        source.shader = `${shader}\n`;
        expect(() => fog._phase.validate?.()).toThrow("shader and uniform size cannot change");
        source.shader = shader;
        source.uniformFloatCount = 8;
        expect(() => fog._phase.validate?.()).toThrow("shader and uniform size cannot change");
        disposeVolumetricFog(fog);
    });

    it("prepares injection once per device and fails recovery before recording when replacement preparation rejects", async () => {
        const { engine, scene, task } = createFogScene(1);
        const densitySource: VolumetricFogDensitySource = {
            shader: "struct Params { values:vec4f }; @group(0) @binding(2) var<uniform> params:Params; fn fogDensityAt(p:vec3f)->f32 { return params.values.x; }",
            uniformFloatCount: 4,
            writeUniforms: (data) => data.fill(0.1),
        };
        const fog = enableVolumetricFog(scene, engine, { density: 0.1, densitySource });
        const initialDevice = createPreparationDevice();
        engine._device = initialDevice as unknown as GPUDevice;

        await task._preload?.();
        await task._preload?.();
        expect(initialDevice.createComputePipelineAsync).toHaveBeenCalledOnce();
        expect(initialDevice.createBindGroupLayout).toHaveBeenCalledWith({
            entries: expect.arrayContaining([{ binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 16 } }]),
        });
        expect(fog._preparedInjection?.device).toBe(initialDevice);

        Object.assign(engine, { surfaces: [engine] });
        engine._renderingContexts.push(scene);
        const replacement = createPreparationDevice();
        replacement.createComputePipelineAsync.mockRejectedValueOnce(new Error("replacement pipeline rejected"));
        engine._device = replacement as unknown as GPUDevice;
        const build = vi.spyOn(scene._frameGraph, "build");

        await expect(rebuildRegisteredScenes(engine)).rejects.toThrow("replacement pipeline rejected");
        expect(replacement.createComputePipelineAsync).toHaveBeenCalledOnce();
        expect(replacement.popErrorScope).toHaveBeenCalledOnce();
        expect(build).not.toHaveBeenCalled();
        expect(fog._preparedInjection).toBeNull();
        expect(fog._gpu).toBeNull();

        await task._preload?.();
        expect(replacement.createComputePipelineAsync).toHaveBeenCalledTimes(2);
        expect(fog._preparedInjection?.device).toBe(replacement);
        disposeVolumetricFog(fog);
        expect(fog._preparedInjection).toBeNull();
    });
});
