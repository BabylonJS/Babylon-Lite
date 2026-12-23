import { describe, expect, it, vi } from "vitest";
import { createDirectionalLight } from "../../../packages/babylon-lite/src/light/directional-light";
import type { ShadowGenerator } from "../../../packages/babylon-lite/src/shadow/shadow-generator";
import type { VolumetricFog } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog";
import { enableVolumetricFogShadowControls } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-shadow-controls";

vi.mock("../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-shadow", () => ({
    prepareVolumetricFogShadow: vi.fn(async (shadow: ShadowGenerator) => ({
        shader: "fn fogStyledVisibility(p:vec3f,z:f32)->f32{return 0.25;}",
        layoutEntries: [
            { binding: 5, visibility: 4, texture: { sampleType: "depth" } },
            { binding: 6, visibility: 4, sampler: { type: "comparison" } },
            { binding: 7, visibility: 4, buffer: { type: "uniform" } },
        ],
        bindGroupEntries: () => [],
        observe: () => ({
            get revision() {
                return shadow._version;
            },
            release() {},
        }),
    })),
}));

function fixture() {
    const sun = createDirectionalLight([0, -1, 0], 2);
    const shadow = { _light: sun, _shadowType: "csm", _version: 1 } as unknown as ShadowGenerator;
    sun.shadowGenerator = shadow;
    const fog = {
        _task: { _config: {}, scene: { lights: [sun], _built: false, _frameGraph: { _tasks: [{ name: "shadow" }] } } },
        sun,
        sunRadianceScale: 1,
        density: 0.2,
        maxDensity: 0.2,
        height: 0,
        heightFalloff: 0,
        albedo: [1, 1, 1],
        ambientRadiance: [0.1, 0.2, 0.3],
        anisotropy: 0.55,
        rayDistanceSampling: true,
        temporalReprojection: true,
        shadowsEnabled: true,
        _densityUniformFloatCount: 0,
        _radianceScale: 1,
    } as unknown as VolumetricFog;
    const writes: { buffer: GPUBuffer; values: Float32Array }[] = [];
    const destroys: ReturnType<typeof vi.fn>[] = [];
    const device = {
        limits: {
            maxUniformBufferBindingSize: 65536,
            maxUniformBuffersPerShaderStage: 12,
            maxSampledTexturesPerShaderStage: 16,
            maxSamplersPerShaderStage: 16,
            maxBindingsPerBindGroup: 1000,
        },
        createBuffer: vi.fn(({ label }: GPUBufferDescriptor) => {
            const destroy = vi.fn();
            destroys.push(destroy);
            return { label, destroy };
        }),
        queue: { writeBuffer: (buffer: GPUBuffer, _offset: number, values: Float32Array) => writes.push({ buffer, values: values.slice() }) },
    } as unknown as GPUDevice;
    return { fog, sun, shadow, device, writes, destroys };
}

describe("opt-in directional fog shadow controls", () => {
    it("validates installation and mutable controls without leaving a partial selection", () => {
        for (const value of [-0.1, 1.1, NaN, Infinity]) {
            const { fog } = fixture();
            expect(() => enableVolumetricFogShadowControls(fog, { shadowDarkening: value })).toThrow("shadowDarkening");
            expect(() => enableVolumetricFogShadowControls(fog, { shadowHardness: value })).toThrow("shadowHardness");
            expect(() => enableVolumetricFogShadowControls(fog, { shadowedRayIntensity: value })).toThrow("shadowedRayIntensity");
            expect(fog._lighting).toBeUndefined();
        }
        const { fog, sun } = fixture();
        sun.shadowGenerator = undefined;
        expect(() => enableVolumetricFogShadowControls(fog)).toThrow("attached");
        const other = fixture();
        other.fog._task.scene._built = true;
        expect(() => enableVolumetricFogShadowControls(other.fog)).toThrow("unregistered");
        const active = fixture();
        const controls = enableVolumetricFogShadowControls(active.fog);
        expect(() => enableVolumetricFogShadowControls(active.fog)).toThrow("another");
        controls.shadowHardness = NaN;
        expect(() => active.fog._lighting!.validate()).toThrow("shadowHardness");
        controls.shadowHardness = 0;
        active.sun.shadowGenerator = undefined;
        expect(() => active.fog._lighting!.validate()).toThrow("shadow generator");
    });

    it("owns one receiver, preserves medium state, follows the existing gain and keeps phase-free history while moving", async () => {
        const { fog, sun, shadow, device, writes } = fixture();
        const ambient = fog.ambientRadiance;
        const albedo = fog.albedo;
        const controls = enableVolumetricFogShadowControls(fog);
        const lighting = fog._lighting!;
        expect(lighting.phaseFree).toBe(true);
        const prepared = await lighting.prepare(device);
        expect(prepared.shader.match(/fogStyledVisibility\(worldPosition,viewZ\)/g)).toHaveLength(1);
        expect(prepared.shader).not.toContain("fogLightVisibility0");
        expect(prepared.shader).not.toContain("fogParams.ambient");
        expect(prepared.layoutEntries.map((entry) => entry.binding)).toEqual([3, 4, 5, 6, 7]);
        lighting.validateRange(10, null);
        lighting.beginFrame(0, 0, 0);
        expect(Array.from(writes.at(-1)!.values)).toEqual([0, 0, 1, 1, 2, 2, 2, 0]);
        const initialWrites = writes.length;
        fog._temporalReset = false;
        lighting.validate();
        lighting.beginFrame(0, 0, 0);
        expect(writes).toHaveLength(initialWrites);
        expect(fog._temporalReset).toBe(false);
        lighting.beginFrame(3, 0, 1);
        shadow._version++;
        lighting.beginFrame(4, 0, 1);
        expect(fog._temporalReset).toBe(false);
        controls.shadowDarkening = 1;
        controls.shadowedRayIntensity = 0.1;
        lighting.validate();
        lighting.beginFrame(4, 0, 1);
        expect(fog._temporalReset).toBe(false);
        expect(writes.at(-1)!.values[0]).toBe(1);
        expect(writes.at(-1)!.values[3]).toBeCloseTo(0.1, 6);
        controls.shadowHardness = 0.75;
        lighting.validate();
        lighting.beginFrame(4, 0, 1);
        expect(fog._temporalReset).toBe(true);
        expect(writes.at(-1)!.values[1]).toBe(0.75);
        fog.sunRadianceScale = 3.5;
        lighting.validate();
        lighting.beginFrame(0, 0, 0);
        expect(writes.filter((write) => write.buffer.label === "fog-selected-lights").at(-1)!.values[8]).toBe(7);
        // The history-visibility reference follows the same fog-only gain as the injected sun.
        expect(
            Array.from(
                writes
                    .filter((write) => write.buffer.label === "fog-shadow-controls")
                    .at(-1)!
                    .values.slice(4, 7)
            )
        ).toEqual([7, 7, 7]);
        fog.shadowsEnabled = false;
        lighting.beginFrame(0, 0, 0);
        expect(writes.at(-1)!.values[2]).toBe(0);
        fog.shadowsEnabled = true;
        sun.intensity = 0;
        lighting.validate();
        lighting.beginFrame(0, 0, 0);
        expect(writes.at(-1)!.values[2]).toBe(0);
        expect(fog.density).toBe(0.2);
        expect(fog.albedo).toBe(albedo);
        expect(fog.ambientRadiance).toBe(ambient);
        expect(() => lighting.append!({} as never)).toThrow("only the directional");
        lighting.dispose();
    });

    it("switches to phase-weighted history only on request, restoring its documented resets", async () => {
        const { fog, shadow, device } = fixture();
        const controls = enableVolumetricFogShadowControls(fog);
        const lighting = fog._lighting!;
        lighting.requirePhaseWeighted!();
        expect(lighting.phaseFree).toBe(false);
        const prepared = await lighting.prepare(device);
        expect(prepared.shader).toContain("fogParams.ambient");
        lighting.validateRange(10, null);
        lighting.beginFrame(0, 0, 0);
        fog._temporalReset = false;
        shadow._version++;
        lighting.beginFrame(0, 0, 0);
        expect(fog._temporalReset).toBe(true);
        fog._temporalReset = false;
        controls.shadowDarkening = 0.5;
        lighting.validate();
        lighting.beginFrame(0, 0, 0);
        expect(fog._temporalReset).toBe(true);
        fog._task.scene._built = true;
        expect(() => lighting.requirePhaseWeighted!()).toThrow("before registration");
        lighting.dispose();
    });

    it("rejects binding limits and frees only owned buffers on device replacement and disposal", async () => {
        const first = fixture();
        enableVolumetricFogShadowControls(first.fog);
        const lighting = first.fog._lighting!;
        Object.defineProperty(first.device.limits, "maxUniformBuffersPerShaderStage", { value: 3, configurable: true });
        await expect(lighting.prepare(first.device)).rejects.toThrow("binding limits");
        Object.defineProperty(first.device.limits, "maxUniformBuffersPerShaderStage", { value: 12 });
        await lighting.prepare(first.device);
        const second = fixture();
        await lighting.prepare(second.device);
        expect(first.destroys.every((destroy) => destroy.mock.calls.length === 1)).toBe(true);
        lighting.dispose();
        lighting.dispose();
        expect(second.destroys.every((destroy) => destroy.mock.calls.length === 1)).toBe(true);
        expect(() => lighting.validate()).toThrow("disposed");
    });
});
