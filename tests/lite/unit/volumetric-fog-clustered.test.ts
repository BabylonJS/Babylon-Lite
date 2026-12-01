import { describe, expect, it, vi } from "vitest";
import { enableVolumetricFogClusteredLights } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-clustered";
import { enableVolumetricFogLights } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-lights";
import { enableVolumetricFogSunAttenuation } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-sun-attenuation";
import {
    createClusteredLightContainer,
    createClusteredPointLight,
    createClusteredSpotLight,
    markClusteredLightContainerDirty,
} from "../../../packages/babylon-lite/src/light/clustered";
import { createDirectionalLight } from "../../../packages/babylon-lite/src/light/directional-light";
import { createFreeCamera } from "../../../packages/babylon-lite/src/camera/free-camera";
import type { VolumetricFog } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog";

function fixture(withSun = true) {
    const writes: Float32Array[] = [];
    const buffers: { label?: string; destroy: ReturnType<typeof vi.fn> }[] = [];
    const device = {
        limits: {
            maxUniformBufferBindingSize: 65536,
            maxUniformBuffersPerShaderStage: 12,
            maxSampledTexturesPerShaderStage: 16,
            maxSamplersPerShaderStage: 16,
            maxBindingsPerBindGroup: 1000,
        },
        createBuffer: ({ label }: GPUBufferDescriptor) => {
            const buffer = { label, destroy: vi.fn() };
            buffers.push(buffer);
            return buffer;
        },
        queue: { writeBuffer: (_buffer: GPUBuffer, _offset: number, data: Float32Array) => writes.push(data.slice()) },
    } as unknown as GPUDevice;
    const container = createClusteredLightContainer();
    const sun = withSun ? createDirectionalLight([0, -1, 0], 1) : null;
    const shared = {
        _device: device,
        paramsBuffer: {} as GPUBuffer,
        lightsView: {} as GPUTextureView,
        cellsView: {} as GPUTextureView,
        indicesView: {} as GPUTextureView,
        refresh: vi.fn(),
        dispose: vi.fn(),
    };
    const fog = {
        _task: {
            scene: {
                lights: sun ? [sun] : [],
                _built: false,
                _frameGraph: { _tasks: [] },
                camera: createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }),
                _clusteredLightContainer: container,
                _clusteredLightGpuState: shared,
            },
            _config: { rt: { _width: 17, _height: 17 } },
        },
        _disposed: false,
        _preparedInjection: null,
        _lightTransport: null,
        sun,
        sunRadianceScale: 2,
        maxDensity: 0.2,
        density: 0.2,
        height: 0,
        heightFalloff: 0,
        albedo: [1, 1, 1],
        ambientRadiance: [0, 0, 0],
        anisotropy: 0.6,
        rayDistanceSampling: true,
        temporalReprojection: true,
        shadowsEnabled: true,
        _densityUniformFloatCount: 0,
        _temporalReset: false,
        _radianceScale: 1,
    } as unknown as VolumetricFog;
    return { fog, container, shared, device, writes, buffers, sun };
}

describe("clustered volumetric lighting", () => {
    it("composes with ordinary lights and reuses scene-owned cluster resources", async () => {
        const f = fixture();
        createClusteredPointLight(f.container, { position: [1, 1, 2], diffuse: [1, 0, 0], intensity: 1, range: 3 });
        enableVolumetricFogLights(f.fog, [{ light: f.sun!, radianceScale: 0.5 }]);
        expect(f.fog._lighting!.phaseFree).toBe(true);
        enableVolumetricFogClusteredLights(f.fog, f.container, { falloff: "standard" });
        expect(f.fog._lighting!.phaseFree).toBe(false);
        expect(f.fog.sun).toBe(f.sun);
        const prepared = await f.fog._lighting!.prepare(f.device);
        expect(prepared.shader).toContain("fogClusteredLighting");
        expect(prepared.shader).toContain("firstTrailingBit");
        expect(prepared.layoutEntries).toHaveLength(6);
        expect(prepared.bindGroupEntries().some((entry) => "buffer" in entry.resource! && entry.resource.buffer === f.shared.paramsBuffer)).toBe(true);
        f.fog._lighting!.validateRange(10, null);
        f.fog._lighting!.beginFrame(0, 0, 0);
        expect(f.shared.refresh).toHaveBeenCalledOnce();
        expect(f.buffers).toHaveLength(2);
        f.fog._lighting!.dispose();
        f.fog._lighting!.dispose();
        expect(f.buffers.every((buffer) => buffer.destroy.mock.calls.length === 1)).toBe(true);
        expect(f.shared.dispose).not.toHaveBeenCalled();
    });

    it("supports cluster-only and empty containers, preserving the legacy sun when present", async () => {
        for (const withSun of [true, false]) {
            const f = fixture(withSun);
            enableVolumetricFogClusteredLights(f.fog, f.container);
            const prepared = await f.fog._lighting!.prepare(f.device);
            expect(prepared.shader).toContain("lightCount==0u");
            expect(f.fog.sun).toBe(f.sun);
            f.fog._lighting!.dispose();
        }
    });

    it("invalidates and normalizes changed cluster-only lighting after convergence, not redundant dirty notifications", async () => {
        const f = fixture(false);
        const light = createClusteredPointLight(f.container, { position: [1, 1, 2], diffuse: [1, 1, 1], intensity: 1, range: 3 });
        const options = { radianceScale: 1, falloff: "standard" as const };
        enableVolumetricFogClusteredLights(f.fog, f.container, options);
        await f.fog._lighting!.prepare(f.device);
        f.fog._lighting!.validateRange(10, null);
        expect(f.fog._lighting!.beginFrame(0, 0, 0)).toBe(true);
        f.fog._temporalReset = false;
        markClusteredLightContainerDirty(f.container);
        f.fog._lighting!.validate();
        expect(f.fog._lighting!.beginFrame(0, 0, 0)).toBe(false);
        expect(f.fog._temporalReset).toBe(false);
        light.position = [2, 1, 2];
        light.intensity = 1e6;
        markClusteredLightContainerDirty(f.container);
        f.fog._lighting!.validate();
        f.fog._lighting!.validateRange(10, null);
        expect(f.fog._lighting!.beginFrame(0, 0, 0)).toBe(true);
        expect(f.fog._temporalReset).toBe(true);
        expect(f.fog._radianceScale).toBeLessThan(1);
        f.fog._temporalReset = false;
        options.radianceScale = 0;
        f.fog._lighting!.validate();
        f.fog._lighting!.beginFrame(0, 0, 0);
        expect(f.fog._temporalReset).toBe(true);
        f.fog._lighting!.dispose();
    });

    it("counts the clustered bound once even with two ordinary lights", () => {
        const f = fixture();
        const second = createDirectionalLight([0, 1, 0], 100);
        f.fog._task.scene.lights.push(second);
        f.fog.anisotropy = 0;
        createClusteredPointLight(f.container, { position: [1, 1, 2], diffuse: [1, 1, 1], intensity: 250000, range: 3 });
        enableVolumetricFogLights(f.fog, [{ light: f.sun!, radianceScale: 100 }, { light: second }]);
        enableVolumetricFogClusteredLights(f.fog, f.container, { falloff: "standard" });
        f.fog._lighting!.validateRange(10, null);
        // (250000 + 200) * phase * optical depth fits, but including the cluster twice does not.
        expect(f.fog._radianceScale).toBe(1);
    });

    it("recreates control bindings and uploads when the scene rebuilds its shared resources on a replacement device", async () => {
        const f = fixture(false);
        const replacement = fixture(false);
        createClusteredPointLight(f.container, { position: [1, 1, 2], diffuse: [1, 1, 1], range: 3 });
        enableVolumetricFogClusteredLights(f.fog, f.container, { falloff: "standard" });
        const lighting = f.fog._lighting!;
        await lighting.prepare(f.device);
        lighting.beginFrame(0, 0, 0);
        await expect(lighting.prepare(replacement.device)).rejects.toThrow("current-device scene cluster resources");
        Object.assign(f.shared, replacement.shared);
        const prepared = await lighting.prepare(replacement.device);
        expect(f.buffers.find((buffer) => buffer.label === "fog-cluster-control")!.destroy).toHaveBeenCalledOnce();
        const entries = prepared.bindGroupEntries();
        expect((entries.at(-1)!.resource as GPUBufferBinding).buffer).toBe(replacement.buffers.find((buffer) => buffer.label === "fog-cluster-control"));
        expect(entries[2]!.resource).toBe(replacement.shared.lightsView);
        lighting.beginFrame(0, 0, 0);
        expect(replacement.writes.some((data) => data.length === 20 && data[16] === 1)).toBe(true);
    });

    it("keeps bounds aligned with uploaded lights until their required dirty notification", () => {
        const f = fixture();
        const light = createClusteredPointLight(f.container, { position: [1, 1, 2], diffuse: [1, 1, 1], intensity: 1, range: 3 });
        const options = { radianceScale: 1, falloff: "standard" as const };
        enableVolumetricFogClusteredLights(f.fog, f.container, options);
        f.fog._lighting!.validateRange(10, null);
        expect(f.fog._radianceScale).toBe(1);
        light.intensity = 1e20;
        options.radianceScale = 0.5;
        f.fog._lighting!.validate();
        f.fog._lighting!.validateRange(10, null);
        expect(f.fog._radianceScale).toBe(1);
        markClusteredLightContainerDirty(f.container);
        f.fog._lighting!.validate();
        f.fog._lighting!.validateRange(10, null);
        expect(f.fog._radianceScale).toBeLessThan(1);
    });

    it("guards ownership, topology, finite inputs, preparation and atmosphere incompatibility", () => {
        const foreign = fixture();
        expect(() => enableVolumetricFogClusteredLights(foreign.fog, createClusteredLightContainer())).toThrow("scene first");
        const f = fixture();
        const light = createClusteredSpotLight(f.container, { position: [1, 1, 2], direction: [0, 0, 1], diffuse: [1, 1, 1] });
        enableVolumetricFogClusteredLights(f.fog, f.container);
        expect(() => enableVolumetricFogClusteredLights(f.fog, f.container)).toThrow("once");
        expect(() => enableVolumetricFogSunAttenuation(f.fog)).toThrow("only light");
        light.intensity = NaN;
        markClusteredLightContainerDirty(f.container);
        expect(() => f.fog._lighting!.validate()).toThrow("finite");
        light.intensity = 1;
        light.direction = [0, 0, 0];
        markClusteredLightContainerDirty(f.container);
        expect(() => f.fog._lighting!.validate()).toThrow("direction");
        f.container.zSlices++;
        expect(() => f.fog._lighting!.validate()).toThrow("fixed");
        const late = fixture();
        late.fog._injectionStarted = true;
        expect(() => enableVolumetricFogClusteredLights(late.fog, late.container)).toThrow("unregistered");
    });
});
