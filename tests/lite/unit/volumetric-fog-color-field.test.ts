import { describe, expect, it, vi } from "vitest";
import { createDirectionalLight } from "../../../packages/babylon-lite/src/light/directional-light";
import type { VolumetricFog } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog";
import { enableVolumetricFogColorField } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-color-field";
import { fogIntegrateWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-wgsl";
import { rayDistanceIntegrationWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-ray-distance";
import { fogShadowRayIntegrationWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-shadow-ray";
import type { WgslSource } from "../../../packages/babylon-lite/src/shader/wgsl";

function fixture(withSun = true) {
    const sun = createDirectionalLight([0, -1, 0], 2);
    const fog = {
        _task: { _disposed: false, scene: { lights: withSun ? [sun] : [], _built: false, _frameGraph: { _tasks: [] } } },
        sun: withSun ? sun : null,
        sunRadianceScale: 1,
        density: 0.2,
        maxDensity: 0.2,
        height: 0,
        heightFalloff: 0,
        albedo: [1, 1, 1],
        ambientRadiance: [0.1, 0.2, 0.3],
        anisotropy: 0.3,
        rayDistanceSampling: false,
        temporalReprojection: true,
        shadowsEnabled: true,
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
        createShaderModule: vi.fn(({ code }: GPUShaderModuleDescriptor) => {
            codes.push(code);
            return { getCompilationInfo: async () => ({ messages: code.includes("broken") ? [{ type: "error", lineNum: 3, linePos: 1, message: "bad" }] : [] }) };
        }),
        createBindGroupLayout: vi.fn(() => ({})),
        createBindGroup: vi.fn(() => ({})),
        createPipelineLayout: vi.fn(({ bindGroupLayouts }: GPUPipelineLayoutDescriptor) => {
            layouts.push([...bindGroupLayouts]);
            return {};
        }),
        createComputePipeline: vi.fn(() => ({})),
        queue: { writeBuffer: (buffer: { label: string }, _offset: number, values: Float32Array) => writes.push({ label: buffer.label, values: values.slice() }) },
    } as unknown as GPUDevice;
    return { fog, sun, device, codes, writes, layouts };
}

const FIELD = "fn fogColorAt(p:vec3f)->vec3f{return fogColorUniforms[0].xyz;}";

describe("opt-in volumetric fog colour field", () => {
    it("validates installation without leaving a partial lighting selection", () => {
        for (const field of [
            { shader: "" },
            { shader: FIELD, uniformFloatCount: 3, writeUniforms: () => {} },
            { shader: FIELD, uniformFloatCount: 4 },
            { shader: FIELD, validate: 1 },
        ]) {
            const { fog } = fixture();
            expect(() => enableVolumetricFogColorField(fog, field as never)).toThrow("fogColorAt");
            expect(fog._lighting).toBeUndefined();
        }
        const built = fixture();
        built.fog._task.scene._built = true;
        expect(() => enableVolumetricFogColorField(built.fog, { shader: FIELD })).toThrow("unregistered");
        const twice = fixture();
        enableVolumetricFogColorField(twice.fog, { shader: FIELD });
        expect(() => enableVolumetricFogColorField(twice.fog, { shader: FIELD })).toThrow("another colour field");
    });

    it("decorates the selected lighting, uploads only changed uniforms and never resets history", async () => {
        const { fog, device, codes, writes, layouts } = fixture();
        const colour = [1, 0.5, 0.25, 0];
        const field = {
            shader: FIELD,
            uniformFloatCount: 4,
            writeUniforms: (data: Float32Array) => data.set(colour),
        };
        enableVolumetricFogColorField(fog, field);
        const lighting = fog._lighting!;
        expect(lighting.phaseFree).toBe(true);
        lighting.validate();
        const prepared = await lighting.prepare(device);
        expect(codes.at(-1)).toContain("@group(1)@binding(0)var<uniform> fogColorUniforms:array<vec4f,1>;");
        prepared.createIntegrationPipeline!(device, {} as GPUBindGroupLayout);
        expect(layouts.at(-1)).toHaveLength(2);
        expect(codes.at(-1)).toContain("if(cell.a>0.0){let mediumPosition=fogMediumPosition(uv,z);coefficient*=clamp(fogColorAt(mediumPosition),vec3f(0.0),vec3f(1.0));}");
        expect(codes.at(-1)).toContain("var coefficient=cell.rgb*phase+cell.a*ambientCoefficient;");
        expect(lighting.beginFrame(0, 0, 0)).toBe(true);
        expect(writes.filter((write) => write.label === "fog-color-field")).toHaveLength(1);
        expect(lighting.beginFrame(0, 0, 0)).toBe(false);
        fog._temporalReset = false;
        colour[1] = 0.75;
        expect(lighting.beginFrame(0, 0, 0)).toBe(true);
        expect(Array.from(writes.filter((write) => write.label === "fog-color-field").at(-1)!.values)).toEqual([1, 0.75, 0.25, 0]);
        expect(fog._temporalReset).toBe(false);
        colour[0] = NaN;
        expect(() => lighting.beginFrame(0, 0, 0)).toThrow("uniform[0]");
        (field as { shader: string }).shader = "fn other(){}";
        expect(() => lighting.validate()).toThrow("cannot change");
        lighting.dispose();
        expect(() => lighting.validate()).toThrow("disposed");
    });

    it("forwards phase-weighted requests and reports WGSL errors before recording", async () => {
        const { fog, device } = fixture(false);
        enableVolumetricFogColorField(fog, { shader: "fn fogColorAt(p:vec3f)->vec3f{return broken;}" });
        expect(fog._lighting!.phaseFree).toBe(false);
        await expect(fog._lighting!.prepare(device)).rejects.toThrow("colour field WGSL at 3:1");
    });

    it("adds per-cell medium terms only when requested", () => {
        const medium = { shader: "fn fogMediumMarker(){}" as WgslSource, column: "let mediumColumn=1.0;", cell: (scale: string) => `coefficient*=vec3f(0.5)${scale};` };
        for (const phaseFree of [false, true]) {
            const mapping = { kind: "linear" } as const;
            for (const plain of [fogIntegrateWgsl(mapping, phaseFree), rayDistanceIntegrationWgsl(mapping, phaseFree), fogShadowRayIntegrationWgsl(mapping, true, null, true)]) {
                expect(plain).not.toContain("fogMediumMarker");
                expect(plain).toContain("let coefficient=");
            }
            for (const shader of [
                fogIntegrateWgsl(mapping, phaseFree, medium),
                rayDistanceIntegrationWgsl(mapping, phaseFree, medium),
                fogShadowRayIntegrationWgsl(mapping, true, null, true, medium),
                fogShadowRayIntegrationWgsl(mapping, false, null, true, medium),
            ]) {
                expect(shader).toContain("fn fogMediumMarker(){}");
                expect(shader).toContain("let mediumColumn=1.0;");
                expect(shader).toMatch(/var coefficient=[^;]+;\ncoefficient\*=vec3f\(0\.5\)/);
            }
        }
    });
});
