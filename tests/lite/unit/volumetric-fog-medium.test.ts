import { describe, expect, it, vi } from "vitest";
import { createFreeCamera } from "../../../packages/babylon-lite/src/camera/free-camera";
import { createDirectionalLight } from "../../../packages/babylon-lite/src/light/directional-light";
import type { Texture3D } from "../../../packages/babylon-lite/src/texture/pixels-texture";
import { createFogVolume } from "../../../packages/babylon-lite/src/volumetric-fog/fog-volume";
import type { VolumetricFog } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog";
import { enableVolumetricFogColorField } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-color-field";
import { enableVolumetricFogEmissionField } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-emission";
import { enableVolumetricFogEnvironmentAmbient } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-environment";
import { enableVolumetricFogVolumes } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-volumes";

function fixture() {
    const sun = createDirectionalLight([0, -1, 0], 2);
    const camera = createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
    const scene = { lights: [sun], camera, _built: false, _frameGraph: { _tasks: [] } } as Record<string, unknown>;
    const fog = {
        _task: { _disposed: false, scene, _config: { rt: { _width: 128, _height: 72 } } },
        sun,
        sunRadianceScale: 1,
        density: 0.2,
        maxDensity: 0.2,
        height: 0,
        heightFalloff: 0,
        albedo: [1, 1, 1],
        ambientRadiance: [0, 0, 0],
        anisotropy: 0.3,
        rayDistanceSampling: false,
        temporalReprojection: true,
        shadowsEnabled: true,
        tileSize: 8,
        depthSlices: 32,
        maxDistance: 20,
        depthMapping: { kind: "linear" },
        _densityUniformFloatCount: 0,
        _radianceScale: 1,
        _temporalReset: false,
    } as unknown as VolumetricFog;
    const codes: string[] = [];
    const writes: { label: string; values: Float32Array }[] = [];
    const layouts: unknown[][] = [];
    const device = {
        limits: { maxUniformBufferBindingSize: 65536, maxUniformBuffersPerShaderStage: 12, maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16 },
        createBuffer: vi.fn(({ label }: GPUBufferDescriptor) => ({ label, destroy: vi.fn() })),
        createSampler: vi.fn(() => ({})),
        createShaderModule: vi.fn(({ code }: GPUShaderModuleDescriptor) => {
            codes.push(code);
            return { getCompilationInfo: async () => ({ messages: [] }) };
        }),
        createBindGroupLayout: vi.fn((descriptor: GPUBindGroupLayoutDescriptor) => descriptor),
        createBindGroup: vi.fn(() => ({})),
        createPipelineLayout: vi.fn(({ bindGroupLayouts }: GPUPipelineLayoutDescriptor) => {
            layouts.push([...bindGroupLayouts]);
            return {};
        }),
        createComputePipeline: vi.fn(() => ({})),
        queue: { writeBuffer: (buffer: { label: string }, _offset: number, values: Float32Array) => writes.push({ label: buffer.label, values: values.slice() }) },
    } as unknown as GPUDevice;
    Object.assign(fog._task, { engine: { _device: device } });
    return { fog, scene, device, codes, writes, layouts };
}

/** The fog's normalized phase, as in fogScatteringPhase. */
function phase(g: number, cosTheta: number): number {
    if (g === 0) {
        return 1 / (4 * Math.PI);
    }
    const denominator = Math.max(1 + g * g - 2 * g * cosTheta, 0.0001);
    return (0.1193662073189215 * (1 - g * g) * (1 + cosTheta * cosTheta)) / ((2 + g * g) * denominator * Math.sqrt(denominator));
}

/** Pre-scaled harmonics basis (1, y, z, x, yx, yz, 3z²-1, zx, x²-y²), evaluating to irradiance / PI. */
function basis(x: number, y: number, z: number): number[] {
    return [1, y, z, x, y * x, y * z, 3 * z * z - 1, z * x, x * x - y * y];
}

describe("opt-in volumetric fog environment ambient and emission", () => {
    it("convolves the scene environment with the fog phase", async () => {
        const { fog, scene, device, writes } = fixture();
        // Radiance L(w) = 1 + 0.6 w.y + 0.5 (3 w.z² - 1): its pre-scaled irradiance harmonics are band-scaled by 1, 2/3, 1/4.
        const harmonics = new Float32Array(36);
        harmonics.set([1, 1, 1], 0);
        harmonics.set([0.4, 0.4, 0.4], 4);
        harmonics.set([0.125, 0.125, 0.125], 24);
        scene._envTextures = { sphericalHarmonics: harmonics };
        const ambient = enableVolumetricFogEnvironmentAmbient(fog, { intensity: 2 });
        const lighting = fog._lighting!;
        await lighting.prepare(device);
        for (const g of [0, 0.3, -0.5, 0.8]) {
            (fog as { anisotropy: number }).anisotropy = g;
            lighting.beginFrame(0, 0, 0);
            const uniforms = writes.filter((write) => write.label === "fog-environment-ambient").at(-1)!.values;
            for (const view of [
                [0, 1, 0],
                [0.6, 0, 0.8],
                [0, -0.6, -0.8],
            ]) {
                let expected = 0;
                const steps = 400;
                for (let i = 0; i < steps; i++) {
                    const z = -1 + ((i + 0.5) * 2) / steps;
                    for (let j = 0; j < steps; j++) {
                        const angle = ((j + 0.5) * 2 * Math.PI) / steps;
                        const r = Math.sqrt(1 - z * z);
                        const x = r * Math.cos(angle);
                        const y = r * Math.sin(angle);
                        const radiance = 1 + 0.6 * y + 0.5 * (3 * z * z - 1);
                        expected += radiance * phase(g, x * view[0]! + y * view[1]! + z * view[2]!) * ((4 * Math.PI) / (steps * steps));
                    }
                }
                const b = basis(view[0]!, view[1]!, view[2]!);
                const actual = b.reduce((sum, value, index) => sum + value * uniforms[index * 4]!, 0);
                expect(actual).toBeCloseTo(2 * expected, 3);
            }
        }
        expect(lighting.beginFrame(0, 0, 0)).toBe(false);
        fog._temporalReset = false;
        ambient.intensity = 1;
        expect(lighting.beginFrame(0, 0, 0)).toBe(true);
        expect(fog._temporalReset).toBe(false);
        ambient.intensity = -1;
        expect(() => lighting.validate()).toThrow("intensity");
    });

    it("composes colour, environment ambient and emission in one integration group", async () => {
        const { fog, scene, device, codes, layouts } = fixture();
        scene._envTextures = { sphericalHarmonics: new Float32Array(36).fill(1) };
        scene._environmentRotation = 0.5;
        enableVolumetricFogColorField(fog, { shader: "fn fogColorAt(p:vec3f)->vec3f{return vec3f(1.0,0.5,0.25);}" });
        enableVolumetricFogEnvironmentAmbient(fog);
        enableVolumetricFogEmissionField(fog, {
            shader: "fn fogEmissionAt(p:vec3f,extinction:f32)->vec3f{return fogEmissionUniforms[0].xyz*extinction;}",
            uniformFloatCount: 4,
            writeUniforms: (data) => data.set([1, 2, 3, 0]),
        });
        expect(() => enableVolumetricFogEnvironmentAmbient(fog)).toThrow("another environment ambient");
        const prepared = await fog._lighting!.prepare(device);
        prepared.createIntegrationPipeline!(device, {} as GPUBindGroupLayout);
        const shader = codes.at(-1)!;
        expect(layouts.at(-1)).toHaveLength(2);
        expect((layouts.at(-1)![1] as GPUBindGroupLayoutDescriptor).entries).toHaveLength(2);
        expect(shader).toContain("@group(1)@binding(0)var<uniform> fogEnvironmentSh:array<vec4f,9>;");
        expect(shader).toContain("@group(1)@binding(1)var<uniform> fogEmissionUniforms:array<vec4f,1>;");
        expect(shader).toContain("let mediumAmbient=fogParams.scatter.xyz*max((fogEnvironmentAmbient(mediumRay)),vec3f(0.0))/fogParams.radiance.x;");
        // Ambient is tinted with scattering; emission is added after the tint.
        expect(shader).toContain(`coefficient+=cell.a*mediumAmbient;
let mediumPosition=fogMediumPosition(uv,z);
if(cell.a>0.0){coefficient*=clamp(fogColorAt(mediumPosition),vec3f(0.0),vec3f(1.0));}
coefficient+=(max(fogEmissionAt(mediumPosition,cell.a),vec3f(0.0)))/fogParams.radiance.x;`);
        expect(fog._lighting!.beginFrame(0, 0, 0)).toBe(true);
        expect(fog._lighting!.beginFrame(0, 0, 0)).toBe(false);
    });

    it("keeps environment radiance within half-float integrated storage", async () => {
        const { fog, scene, device } = fixture();
        const harmonics = new Float32Array(36);
        harmonics.set([200000, 1, 1], 0);
        scene._envTextures = { sphericalHarmonics: harmonics };
        enableVolumetricFogEnvironmentAmbient(fog);
        const lighting = fog._lighting!;
        await lighting.prepare(device);
        lighting.validateRange(100, null);
        expect(200000 * fog._radianceScale).toBeLessThanOrEqual(65504);
        expect(fog._radianceScale).toBeGreaterThan(0.125);
    });

    it("normalizes the sum of selected light and environment ambient, even when each fits alone", async () => {
        const { fog, scene, device } = fixture();
        fog.sun!.intensity = 500000;
        fog.anisotropy = 0;
        fog.density = fog.maxDensity = 0.1;
        const harmonics = new Float32Array(36);
        harmonics[0] = 40000;
        scene._envTextures = { sphericalHarmonics: harmonics };
        enableVolumetricFogEnvironmentAmbient(fog);
        const lighting = fog._lighting!;
        await lighting.prepare(device);
        lighting.validateRange(100, null);
        expect(fog._radianceScale).toBe(0.5);
        expect((40000 + fog.sun!.intensity / (4 * Math.PI)) * fog._radianceScale).toBeLessThanOrEqual(65504);
    });

    it("can retry the first medium enabler after its implicit sun selection fails", async () => {
        const { fog, device, codes } = fixture();
        const sun = fog._task.scene.lights.pop()!;
        expect(() => enableVolumetricFogEnvironmentAmbient(fog)).toThrow("owning scene");
        expect(fog._mediumTerms).toBeUndefined();
        expect(fog._lighting).toBeUndefined();
        fog._task.scene.lights.push(sun);
        enableVolumetricFogEnvironmentAmbient(fog);
        const prepared = await fog._lighting!.prepare(device);
        prepared.createIntegrationPipeline!(device, {} as GPUBindGroupLayout);
        expect(codes.at(-1)).toContain("coefficient+=cell.a*mediumAmbient;");
    });

    it("rejects environment ambient with absorbing local volumes in either installation order", () => {
        for (const environmentFirst of [true, false]) {
            const { fog } = fixture();
            fog.density = 0;
            const volume = createFogVolume({ density: 0.1, maxDensity: 0.1, albedo: [0, 0, 0] });
            if (environmentFirst) {
                enableVolumetricFogEnvironmentAmbient(fog);
                expect(() => enableVolumetricFogVolumes(fog, [volume])).toThrow("cannot be combined with independent fog volumes");
                expect(fog._densitySource).toBeUndefined();
            } else {
                enableVolumetricFogVolumes(fog, [volume]);
                expect(() => enableVolumetricFogEnvironmentAmbient(fog)).toThrow("cannot be combined with independent fog volumes");
                expect(fog._mediumTerms).toBeUndefined();
            }
        }
    });

    it("rejects masked replacement-device preparation before creating or binding GPU resources", async () => {
        const { fog, device } = fixture();
        fog.density = 0;
        const view = {} as GPUTextureView;
        const texture = { texture: { dimension: "3d" }, view } as Texture3D;
        enableVolumetricFogVolumes(fog, [createFogVolume({ density: 0.1, maxDensity: 0.1, densityMask: { texture } })]);
        await fog._lighting!.prepare(device);
        expect(fog._densitySource!._bindGroupEntries!(device).at(-1)?.resource).toBe(view);
        const replacement = fixture().device;
        await expect(fog._lighting!.prepare(replacement)).rejects.toThrow("density masks do not support device-loss recovery");
        expect(() => fog._densitySource!._bindGroupEntries!(replacement)).toThrow("density masks do not support device-loss recovery");
        expect(replacement.createBuffer).not.toHaveBeenCalled();
        expect(replacement.createSampler).not.toHaveBeenCalled();
    });

    it("only updates emission uniforms without a scattering medium", async () => {
        const { fog, device, writes } = fixture();
        const ambient = enableVolumetricFogEnvironmentAmbient(fog);
        let intensity = 1;
        enableVolumetricFogEmissionField(fog, {
            shader: "fn fogEmissionAt(p:vec3f,extinction:f32)->vec3f{return fogEmissionUniforms[0].xyz;}",
            uniformFloatCount: 4,
            writeUniforms: (data) => data.set([intensity, 0, 0, 0]),
        });
        const lighting = fog._lighting!;
        await lighting.prepare(device);
        expect(lighting.beginEmissionFrame!()).toBe(true);
        expect(writes.map((write) => write.label)).toEqual(["fog-emission-field"]);
        ambient.intensity = 2;
        expect(lighting.beginEmissionFrame!()).toBe(false);
        intensity = 3;
        expect(lighting.beginEmissionFrame!()).toBe(true);
        expect(writes.at(-1)!.values[0]).toBe(3);
    });
});
