import { describe, expect, it, vi } from "vitest";
import { enableVolumetricFogLights, hemisphericFogPhaseMoment, type VolumetricFogLightSource } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-lights";
import type { VolumetricFog } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog";
import { createDirectionalLight } from "../../../packages/babylon-lite/src/light/directional-light";
import { createPointLight } from "../../../packages/babylon-lite/src/light/point-light";
import { createSpotLight } from "../../../packages/babylon-lite/src/light/spot-light";
import { createHemisphericLight } from "../../../packages/babylon-lite/src/light/hemispheric";
import { createFreeCamera } from "../../../packages/babylon-lite/src/camera/free-camera";
import { enableOrthographicCamera } from "../../../packages/babylon-lite/src/camera/orthographic";
import type { LightCookie } from "../../../packages/babylon-lite/src/light/light-cookie";
import { setShadowTaskCasterMeshes } from "../../../packages/babylon-lite/src/frame-graph/shadow-inputs";
import type { ShadowGenerator } from "../../../packages/babylon-lite/src/shadow/shadow-generator";

function fogFor(lights: VolumetricFogLightSource[]): VolumetricFog {
    return {
        _task: { _config: {}, scene: { lights, _built: false, _frameGraph: { _tasks: [] } } },
        _disposed: false,
        _preparedInjection: null,
        _lightTransport: null,
        sun: null,
        sunRadianceScale: 1,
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
}

function fakeDevice() {
    const writes: Float32Array[] = [];
    const destroys: ReturnType<typeof vi.fn>[] = [];
    const createBuffer = vi.fn(() => {
        const destroy = vi.fn();
        destroys.push(destroy);
        return { destroy } as unknown as GPUBuffer;
    });
    const device = {
        limits: { maxUniformBufferBindingSize: 65536, maxUniformBuffersPerShaderStage: 12, maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16 },
        createBuffer,
        queue: { writeBuffer: (_buffer: GPUBuffer, _offset: number, data: Float32Array) => writes.push(data.slice()) },
    } as unknown as GPUDevice;
    return { device, writes, destroys, createBuffer };
}

describe("explicit volumetric fog light selection", () => {
    it("owns one buffer and emits only the selected types, preserving the sole-directional phase-free path", async () => {
        const sun = createDirectionalLight([0, 0, 1], 2);
        const ignored = createPointLight([1, 2, 3], 1000);
        const fog = fogFor([sun, ignored]);
        const contribution = { light: sun, radianceScale: 0.5 };
        enableVolumetricFogLights(fog, [contribution]);
        expect(fog.sun).toBe(sun);
        expect(fog._lighting!.phaseFree).toBe(true);
        const gpu = fakeDevice();
        const prepared = await fog._lighting!.prepare(gpu.device);
        expect(prepared.layoutEntries).toHaveLength(1);
        expect(prepared.shader).not.toContain("distanceSquared");
        expect(prepared.shader).not.toContain("fogScatteringPhase(");
        fog._lighting!.validateRange(10, null);
        fog._lighting!.beginFrame(0, 0, 0);
        expect(gpu.writes.at(-1)![8]).toBe(1);
        contribution.radianceScale = 2;
        fog._lighting!.validate();
        fog._lighting!.validateRange(10, null);
        fog._lighting!.beginFrame(0, 0, 0);
        expect(gpu.writes.at(-1)![8]).toBe(4);
        expect(gpu.createBuffer).toHaveBeenCalledOnce();
        fog._lighting!.dispose();
        fog._lighting!.dispose();
        expect(gpu.destroys[0]).toHaveBeenCalledOnce();
    });

    it("rejects duplicate, foreign, malformed and late sources without installing an extension", () => {
        const point = createPointLight([0, 0, 0]);
        const foreign = createPointLight([0, 0, 0]);
        const fog = fogFor([point]);
        expect(() => enableVolumetricFogLights(fog, [])).toThrow();
        expect(() => enableVolumetricFogLights(fog, [{ light: point }, { light: point }])).toThrow("once");
        expect(() => enableVolumetricFogLights(fog, [{ light: foreign }])).toThrow("owning scene");
        expect(() => enableVolumetricFogLights(fog, [{ light: point, radianceScale: NaN }])).toThrow("radianceScale");
        expect(() => enableVolumetricFogLights(fog, [{ light: point, shadows: true }])).toThrow("compatible");
        expect(fog._lighting).toBeUndefined();
        fog._injectionStarted = true;
        expect(() => enableVolumetricFogLights(fog, [{ light: point }])).toThrow("unregistered");
        fog._injectionStarted = false;
        fog._task.scene._built = true;
        expect(() => enableVolumetricFogLights(fog, [{ light: point }])).toThrow("unregistered");
    });

    it("keeps a non-temporal sole sun's phase-free injection within half-float range", async () => {
        const sun = createDirectionalLight([0, 0, 1], 100000);
        const fog = fogFor([sun]);
        Object.assign(fog, { anisotropy: 0, density: 2, maxDensity: 2, rayDistanceSampling: false, temporalReprojection: false });
        enableVolumetricFogLights(fog, [{ light: sun }]);
        const gpu = fakeDevice();
        const lighting = fog._lighting!;
        await lighting.prepare(gpu.device);
        lighting.validateRange(10, null);
        lighting.beginFrame(0, 0, 0);
        expect(fog._radianceScale).toBe(0.25);
        expect(gpu.writes.at(-1)![8]! * fog.density).toBe(50000);
    });

    it("bounds compound cookie gain and revalidates it when the uploaded cookie colors change", async () => {
        const sun = createDirectionalLight([0, 0, 1], 20000);
        const fog = fogFor([sun]);
        Object.assign(fog, { anisotropy: 0, density: 1, maxDensity: 1, rayDistanceSampling: false });
        const cookies = [
            { light: sun, color: [2, 0.1, 1] },
            { light: sun, color: [2, 2, 1] },
        ] as LightCookie[];
        const cookieState = {
            cookies,
            _data: 0,
            _structure: 0,
            _generation: {},
            _lightIndex: () => 0,
            _fog: () => ({ shader: "", layoutEntries: [], bindGroupEntries: () => [] }),
        };
        Object.assign(fog._task.scene, { _lightCookies: cookieState });
        enableVolumetricFogLights(fog, [{ light: sun }]);
        const lighting = fog._lighting!;
        await lighting.prepare(fakeDevice().device);
        lighting.validateRange(10, null);
        expect(fog._radianceScale).toBe(0.5);
        cookies[1]!.color[0] = 1;
        cookieState._data++;
        lighting.validate();
        lighting.validateRange(10, null);
        expect(fog._radianceScale).toBe(1);
    });

    it("invalidates full-radiance history on anisotropic translation or changes, not isotropic translation", async () => {
        const sun = createDirectionalLight([0, -1, 0], 1);
        const point = createPointLight([1, 2, 3], 1);
        const fog = fogFor([sun, point]);
        enableVolumetricFogLights(fog, [{ light: sun }, { light: point }]);
        expect(fog._lighting!.phaseFree).toBe(false);
        const gpu = fakeDevice();
        await fog._lighting!.prepare(gpu.device);
        fog._lighting!.validateRange(10, null);
        fog._lighting!.beginFrame(0, 0, 0);
        fog._temporalReset = false;
        fog._lighting!.validate();
        fog._lighting!.beginFrame(0, 0, 0);
        expect(fog._temporalReset).toBe(false);
        fog._lighting!.beginFrame(0.1, 0, 0);
        expect(fog._temporalReset).toBe(true);
        fog.anisotropy = 0;
        fog._lighting!.beginFrame(0.1, 0, 0);
        fog._temporalReset = false;
        fog._lighting!.beginFrame(0.2, 0, 0);
        expect(fog._temporalReset).toBe(false);
        point.intensity = 2;
        fog._lighting!.validate();
        fog._lighting!.beginFrame(0.2, 0, 0);
        expect(fog._temporalReset).toBe(true);
        fog._lighting!.dispose();
    });

    it("keeps phase-free sole-sun history while the sun direction animates, but not when its radiance changes", async () => {
        const sun = createDirectionalLight([0, -1, 2], 1);
        const fog = fogFor([sun]);
        enableVolumetricFogLights(fog, [{ light: sun }]);
        expect(fog._lighting!.phaseFree).toBe(true);
        const gpu = fakeDevice();
        await fog._lighting!.prepare(gpu.device);
        fog._lighting!.validateRange(10, null);
        fog._lighting!.beginFrame(0, 0, 0);
        fog._temporalReset = false;
        sun.direction.set(0.5, -0.5, 2);
        fog._lighting!.validate();
        fog._lighting!.beginFrame(0, 0, 0);
        expect(fog._temporalReset).toBe(false);
        expect(gpu.writes.at(-1)![12]).toBeCloseTo(0.5 / Math.hypot(0.5, 0.5, 2), 6);
        sun.intensity = 2;
        fog._lighting!.validate();
        fog._lighting!.beginFrame(0, 0, 0);
        expect(fog._temporalReset).toBe(true);
        fog._lighting!.dispose();
    });

    it("invalidates anisotropic orthographic history on forward-axis changes but preserves perspective rotation reuse", async () => {
        const point = createPointLight([1, 2, 3], 1);
        const fog = fogFor([point]);
        const camera = createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        fog._task.scene.camera = camera;
        enableVolumetricFogLights(fog, [{ light: point }]);
        const lighting = fog._lighting!;
        await lighting.prepare(fakeDevice().device);
        lighting.validateRange(10, null);
        lighting.beginFrame(0, 0, 0);
        fog._temporalReset = false;
        camera.target.x = 1;
        lighting.beginFrame(0, 0, 0);
        expect(fog._temporalReset).toBe(false);
        enableOrthographicCamera(camera);
        lighting.beginFrame(0, 0, 0);
        fog._temporalReset = false;
        expect(lighting.beginFrame(0, 0, 0)).toBe(false);
        camera.target.y = 1;
        expect(lighting.beginFrame(0, 0, 0)).toBe(true);
        expect(fog._temporalReset).toBe(true);
    });

    it("invalidates selected-light history after a shadow redraw without a matrix version change", async () => {
        const sun = createDirectionalLight([0, -1, 0], 1);
        const point = createPointLight([1, 2, 3], 1);
        const renderShadowMap = vi.fn(() => 1);
        const shadow = { _light: sun, _shadowType: "pcf", _version: 1, _renderShadowMap: renderShadowMap } as unknown as ShadowGenerator;
        sun.shadowGenerator = shadow;
        setShadowTaskCasterMeshes(shadow, []);
        const fog = fogFor([sun, point]);
        Object.assign(fog._task.scene._frameGraph, { _tasks: [{ name: "shadow" }] });
        enableVolumetricFogLights(fog, [{ light: sun }, { light: point }]);
        const lighting = fog._lighting!;
        await lighting.prepare(fakeDevice().device);
        lighting.beginFrame(0, 0, 0);
        fog._temporalReset = false;
        expect(lighting.beginFrame(0, 0, 0)).toBe(false);
        shadow._renderShadowMap!({} as never, {} as never);
        expect(shadow._version).toBe(1);
        expect(lighting.beginFrame(0, 0, 0)).toBe(true);
        expect(fog._temporalReset).toBe(true);
        lighting.dispose();
        expect(shadow._renderShadowMap).toBe(renderShadowMap);
    });

    it("validates runtime topology, world parameters, device limits and buffer replacement", async () => {
        const a = createSpotLight([1, 2, 3], [0, -1, 0], 1, 2);
        const b = createSpotLight([0, 0, 0], [0, 0, 1], 1, 2);
        const entry = { light: a, shadows: false };
        const fog = fogFor([a, b]);
        enableVolumetricFogLights(fog, [entry]);
        entry.light = b;
        expect(() => fog._lighting!.validate()).toThrow("topology");
        entry.light = a;
        a.direction.set(0, 0, 0);
        expect(() => fog._lighting!.validate()).toThrow("direction");
        a.direction.set(0, -1, 0);
        const first = fakeDevice(),
            second = fakeDevice();
        await fog._lighting!.prepare(first.device);
        await fog._lighting!.prepare(second.device);
        expect(first.destroys[0]).toHaveBeenCalledOnce();
        fog._lighting!.dispose();
        expect(second.destroys[0]).toHaveBeenCalledOnce();
        expect(() => fog._lighting!.validate()).toThrow("disposed");
        const small = fakeDevice();
        Object.defineProperty(small.device.limits, "maxUniformBufferBindingSize", { value: 16 });
        const other = fogFor([b]);
        enableVolumetricFogLights(other, [{ light: b }]);
        await expect(other._lighting!.prepare(small.device)).rejects.toThrow("limits");
        expect(small.createBuffer).not.toHaveBeenCalled();
    });

    it("refuses point/hemispheric shadow requests and wrong shadow ownership", () => {
        const point = createPointLight([0, 0, 0]);
        const hemi = createHemisphericLight();
        const sun = createDirectionalLight([0, -1, 0], 1);
        sun.shadowGenerator = { _light: point, _shadowType: "pcf" } as unknown as ShadowGenerator;
        for (const light of [point, hemi, sun]) {
            expect(() => enableVolumetricFogLights(fogFor([light]), [{ light, shadows: true }])).toThrow("compatible");
        }
    });
});

describe("hemispheric angular scattering", () => {
    it("matches the first moment of the normalized Cornette-Shanks phase", () => {
        for (const g of [-0.8, -0.6, 0, 0.6, 0.8]) {
            let integral = 0;
            const samples = 20000;
            for (let i = 0; i <= samples; i++) {
                const cosine = -1 + (2 * i) / samples;
                const phase = ((3 / (8 * Math.PI)) * ((1 - g * g) / (2 + g * g)) * (1 + cosine * cosine)) / (1 + g * g - 2 * g * cosine) ** 1.5;
                const weight = i === 0 || i === samples ? 1 : i % 2 ? 4 : 2;
                integral += cosine * phase * ((4 * Math.PI) / (3 * samples)) * weight;
            }
            expect(hemisphericFogPhaseMoment(g)).toBeCloseTo(integral, 6);
        }
        expect(hemisphericFogPhaseMoment(0)).toBe(0);
    });
});
