import { describe, expect, it } from "vitest";
import { _writePointLightShadowMatrices, createPcfPointLightShadowGenerator } from "../../../packages/babylon-lite/src/shadow/pcf-point-light-shadow-generator";
import { createPointLight } from "../../../packages/babylon-lite/src/light/point-light";
import { OMNI_FACE_BASES } from "../../../packages/babylon-lite/src/shader/fragments/shadow-fragment-omni";
import { loadShadowFragmentFactory } from "../../../packages/babylon-lite/src/shader/fragments/shadow-fragment-builder";
import { emitPreparedShadow } from "../../../packages/babylon-lite/src/material/node/node-shadow-emitter";
import { shadowVariantKey } from "../../../packages/babylon-lite/src/shadow/material-shadow-bindings";
import type { ShadowLightSlot } from "../../../packages/babylon-lite/src/shader/fragments/shadow-algorithms";
import type { ShadowGenerator } from "../../../packages/babylon-lite/src/shadow/shadow-generator";

/** The receiver's face selection (`computeShadowOmni`): layer and the face-local `(right, up, forward)` vector. */
function receiverFace([x, y, z]: number[]): [number, number, number, number] {
    const [ax, ay, az] = [Math.abs(x!), Math.abs(y!), Math.abs(z!)];
    if (ax >= ay && ax >= az) {
        return [x! > 0 ? 0 : 1, x! > 0 ? -z! : z!, y!, ax];
    }
    if (ay >= az) {
        return [y! > 0 ? 2 : 3, x!, y! > 0 ? -z! : z!, ay];
    }
    return [z! > 0 ? 4 : 5, z! > 0 ? x! : -x!, y!, az];
}

function transform(m: Float32Array, p: number[]): number[] {
    return [0, 1, 2, 3].map((row) => m[row]! * p[0]! + m[4 + row]! * p[1]! + m[8 + row]! * p[2]! + m[12 + row]!);
}

function faceMatrices(light: number[], near: number, far: number, focal: number) {
    const lightMatrix = new Float32Array(16);
    const views = Array.from({ length: 6 }, () => new Float32Array(16));
    const viewProjs = Array.from({ length: 6 }, () => new Float32Array(16));
    _writePointLightShadowMatrices(lightMatrix, views, viewProjs, light[0]!, light[1]!, light[2]!, near, far, focal);
    return { lightMatrix, viewProjs };
}

/** Directions toward every face centre, edge and corner, plus off-axis ones near the seams. */
const DIRECTIONS: number[][] = [];
for (const x of [-1, -0.999, -0.4, 0, 0.4, 0.999, 1]) {
    for (const y of [-1, -0.7, 0, 0.3, 1]) {
        for (const z of [-1, -0.2, 0, 0.6, 1.001]) {
            if (x || y || z) {
                DIRECTIONS.push([x, y, z]);
            }
        }
    }
}

describe("point-light shadow face matrices", () => {
    it("project each receiver into the face, texel and depth its receiver lookup computes", () => {
        const light = [0.7, 1.9, -2.3];
        const near = 0.25;
        const far = 30;
        const focal = 250 / 256;
        const { lightMatrix, viewProjs } = faceMatrices(light, near, far, focal);
        const depthScale = far / (far - near);
        const depthOffset = (-far * near) / (far - near);
        for (const direction of DIRECTIONS) {
            for (const distance of [0.5, 4, 29]) {
                const point = direction.map((component, axis) => light[axis]! + component * distance);
                const [layer, x, y, z] = receiverFace(transform(lightMatrix, point));
                const clip = transform(viewProjs[layer]!, point);
                expect(clip[0]! / clip[3]!).toBeCloseTo((focal * x) / z, 5);
                expect(clip[1]! / clip[3]!).toBeCloseTo((focal * y) / z, 5);
                expect(clip[2]! / clip[3]!).toBeCloseTo(depthScale + depthOffset / z, 5);
                // The selected face holds the receiver inside its 90° part, so the guard band holds its PCF footprint.
                expect(Math.abs(clip[0]! / clip[3]!)).toBeLessThanOrEqual(focal + 1e-6);
                expect(Math.abs(clip[1]! / clip[3]!)).toBeLessThanOrEqual(focal + 1e-6);
            }
        }
    });
});

const device = {
    createTexture: () => ({ createView: () => ({}) }),
    createSampler: () => ({}),
    createBuffer: (descriptor: GPUBufferDescriptor) => ({ size: descriptor.size, destroy: () => undefined }),
    queue: { writeBuffer: () => undefined },
};

function createGenerator(cfg: Parameters<typeof createPcfPointLightShadowGenerator>[2] = {}) {
    return createPcfPointLightShadowGenerator({ _device: device } as never, createPointLight([0, 0, 0]), cfg);
}

describe("point-light shadow generator", () => {
    it("applies the bias on the comparison side, so casters reach the far plane of every face", () => {
        const near = 1;
        const far = 10000;
        const bias = 0.00005;
        const sg = createGenerator({ near, far, bias });
        const [depthScale, depthOffset] = sg._depthValues;
        const { viewProjs } = faceMatrices([0, 0, 0], near, far, 2 * sg._shadowsInfo[3]!);
        // A caster-side bias would move the far plane in to ~8000: a caster at depth 9000 would be clipped from its face.
        const z = 9000;
        for (let face = 0; face < 6; face++) {
            const forward = OMNI_FACE_BASES[face]![2]!;
            const clip = transform(viewProjs[face]!, [forward[0]! * z, forward[1]! * z, forward[2]! * z]);
            // A caster just inside the far plane is rendered, and the receiver compares its depth minus half the bias.
            expect(clip[2]! / clip[3]!).toBeLessThan(1);
            expect(depthScale! + depthOffset! / z).toBeCloseTo(clip[2]! / clip[3]! - bias * 0.5, 6);
        }
    });

    // Reach of each kernel's taps (bilinear footprint included) beyond the texel of a fragment on a 90° face boundary.
    it.each([
        ["low", 1, 0.5],
        ["medium", 3, 11 / 6],
        ["high", 5, 2.75],
    ] as const)("%s filtering selects the %i-texel kernel and keeps its reach inside the face's guard band", (filteringQuality, kernelSize, reach) => {
        const mapSize = 256;
        const sg = createGenerator({ mapSize, filteringQuality });
        const [, , kernel, uvScale] = sg._shadowsInfo;
        expect(kernel).toBe(kernelSize);
        // A boundary fragment projects to uv = 0.5 + uvScale; the texels left before the map edge must hold the kernel.
        expect((0.5 - uvScale!) * mapSize).toBeGreaterThanOrEqual(reach);
    });
});

describe("point-light shadow receivers", () => {
    it("Standard/PBR receivers sample a point-light slot with its generator's cube-face algorithm next to ESM/PCF slots", async () => {
        const slots: (ShadowLightSlot & { gen?: ShadowGenerator })[] = [
            { lightIndex: 0, shadowType: "pcf" },
            { lightIndex: 2, shadowType: "omni", gen: createGenerator() },
        ];
        const fragment = (await loadShadowFragmentFactory(slots))("std-shadow", slots);
        expect(fragment._bindings!.map((binding) => [binding._name, binding._type])).toEqual([
            ["shadowTex_0", { _kind: "texture", _textureType: "texture_depth_2d", _sampleType: "depth" }],
            ["shadowComp_0", { _kind: "sampler", _samplerType: "sampler_comparison" }],
            ["shadowInfo_0", { _kind: "uniform-buffer" }],
            ["shadowTex_2", { _kind: "texture", _textureType: "texture_depth_2d_array", _sampleType: "depth" }],
            ["shadowComp_2", { _kind: "sampler", _samplerType: "sampler_comparison" }],
            ["shadowInfo_2", { _kind: "uniform-buffer" }],
        ]);
        expect(fragment._fragmentSlots!.AD).toContain("shadowFactors[0] = computeShadowPCF_0(");
        expect(fragment._fragmentSlots!.AD).toContain("shadowFactors[2] = computeShadowOmni_2(input.vPosFromLight_2.xyz, shadowInfo_2.depthValues.xy, shadowInfo_2.shadowsInfo);");
        expect(fragment._helperFunctions).toMatchSnapshot();
    });

    it("Node receivers bind a point-light shadow map as a depth 2D array with a comparison sampler", () => {
        const emit = emitPreparedShadow([{ lightIndex: 1, shadowType: "omni", gen: createGenerator() }], 4, [], { esm: undefined, pcf: undefined });
        expect(emit._bglEntries.slice(0, 2)).toEqual([
            { binding: 4, visibility: 2, texture: { sampleType: "depth", viewDimension: "2d-array" } },
            { binding: 5, visibility: 2, sampler: { type: "comparison" } },
        ]);
        expect(emit._wgslDecls).toContain("var shadowTex_1: texture_depth_2d_array;");
        expect(emit._fragmentHelper).toContain("_sf[1] = computeShadowOmni_1(");
    });

    it("keys omni receiver layouts apart from PCF ones", () => {
        expect(shadowVariantKey([{ lightIndex: 0, shadowType: "omni" }])).not.toBe(shadowVariantKey([{ lightIndex: 0, shadowType: "pcf" }]));
    });
});
