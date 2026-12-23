import { describe, expect, it } from "vitest";
import {
    createRayDistanceTemporalSampling,
    homogeneousImportanceOffset,
    rayDistanceTemporalJitter,
} from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-ray-distance-temporal";
import { createRayDistanceSamplingProfile } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-ray-distance";
import { fogInjectWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-wgsl";
import { volumetricFogTemporalJitter, volumetricFogTemporalSamplingWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-temporal";

describe("Ray-distance temporal lighting", () => {
    it("uses seven coherent opposite-paired phases without column staggering, starting at the centre", () => {
        const expected = [
            [0, 0, 0.5],
            [-0.3294593, -0.08827835, 0.214285716],
            [0.3294593, 0.08827835, 0.785714269],
            [-0.08827836, -0.32945928, 0.357142866],
            [0.08827836, 0.32945928, 0.642857134],
            [0.241180956, -0.241180941, 0.0714285746],
            [-0.241180956, 0.241180941, 0.928571403],
        ];
        for (let phase = 0; phase < 7; phase++) {
            const actual = rayDistanceTemporalJitter(phase);
            actual.forEach((component, axis) => expect(component).toBeCloseTo(expected[phase]![axis]!, 7));
            expect(rayDistanceTemporalJitter(phase + 7)).toEqual(actual);
        }
        for (const [a, b] of [
            [1, 2],
            [3, 4],
            [5, 6],
        ]) {
            const first = rayDistanceTemporalJitter(a!),
                second = rayDistanceTemporalJitter(b!);
            expect(first[0] + second[0]).toBe(0);
            expect(first[1] + second[1]).toBe(0);
            expect(first[2] + second[2]).toBeCloseTo(1, 7);
        }
        const sampling = createRayDistanceTemporalSampling();
        expect(sampling.phaseCount).toBe(7);
        expect(sampling.injectionSampling).not.toContain("+id.x+2u*id.y");
        expect(sampling.lightingSetup).toContain("fogLightingImportanceOffset");
    });

    it("samples the transmittance PDF with a finite uniform-density limit", () => {
        for (const extinction of [0, 1e-12, 0.2, 1, 100]) {
            for (const distance of [0, 1e-6, 0.1, 4]) {
                for (const fraction of [0, 0.1, 0.5, 0.9, 1]) {
                    const offset = homogeneousImportanceOffset(extinction, distance, fraction);
                    expect(Number.isFinite(offset)).toBe(true);
                    expect(offset).toBeGreaterThanOrEqual(0);
                    expect(offset).toBeLessThanOrEqual(distance);
                    if (extinction * distance < 1e-9) {
                        expect(offset).toBeCloseTo(fraction * distance, 9);
                    } else if (fraction < 1) {
                        const cdf = -Math.expm1(-extinction * offset) / -Math.expm1(-extinction * distance);
                        expect(cdf).toBeCloseTo(fraction, 10);
                    }
                }
            }
        }
        expect(() => homogeneousImportanceOffset(-1, 1, 0.5)).toThrow("finite");
        expect(() => homogeneousImportanceOffset(1, 1, NaN)).toThrow("finite");
    });

    it("keeps density stable and installs lighting semantics only through the opt-in profile", async () => {
        const profile = createRayDistanceSamplingProfile({ kind: "log", offset: 999 });
        const temporal = await profile.prepareTemporalSampling!();
        const shader = fogInjectWgsl(null, { kind: "log", offset: 999 }, null, temporal.injectionSampling, profile, temporal.lightingSetup);
        expect(shader.indexOf("let density=")).toBeLessThan(shader.indexOf("let jitter="));
        expect(shader).toContain("fogIncidentLighting(lightingPosition,lightingViewZ,lightingRay)");
        const plain = fogInjectWgsl(null, { kind: "log", offset: 999 }, null, null, profile);
        expect(plain).not.toContain("fogLightingImportanceOffset");
        expect(plain).toContain("fogIncidentLighting(worldPosition,viewZ,worldRay)");
        expect(volumetricFogTemporalJitter(0)).toEqual([-0.4375, -0.4375, 0]);
        expect(volumetricFogTemporalSamplingWgsl()).toContain("+id.x+2u*id.y");
    });
});
