import { describe, expect, it } from "vitest";
import { volumetricFogPhaseMaximum, volumetricFogRadianceScale } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-radiance";

describe("volumetric fog radiance storage units", () => {
    it("preserves ordinary scale-one lighting and the exact isotropic phase", () => {
        expect(volumetricFogPhaseMaximum(0)).toBe(1 / (4 * Math.PI));
        expect(volumetricFogPhaseMaximum(0.6)).toBe(volumetricFogPhaseMaximum(-0.6));
        expect(volumetricFogRadianceScale(0.1, 35, [1, 1, 1], [0.1, 0.1, 0.1], [1, 1, 1], 30, 0, true, true)).toBe(1);
        expect(volumetricFogRadianceScale(0.1, 35, [1, 1, 1], [0, 0, 0], null, 0, 0, true, true)).toBe(1);
    });

    it("keeps dense physical sun injection and radial encoded radiance within half-float range", () => {
        const density = 0.125;
        const range = 35;
        const incident = 105000 * volumetricFogPhaseMaximum(0.6);
        const scale = volumetricFogRadianceScale(density, range, [0.9, 0.9, 0.9], [0, 0, 0], [1, 1, 1], 105000, 0.6, true, true);
        expect(scale).toBeLessThan(1);
        expect(Math.log2(scale)).toBe(Math.floor(Math.log2(scale)));
        expect(density * 0.9 * 105000 * scale).toBeLessThanOrEqual(65504);
        expect(density * range * 0.9 * incident * scale).toBeLessThanOrEqual(65504);
        expect(density * range * 0.9 * incident * scale * 2).toBeGreaterThan(65504);
        expect((density * 0.9 * 105000 * scale) / scale).toBe(density * 0.9 * 105000);
    });

    it("bounds ambient RGB even when temporal history stores directional light alone", () => {
        for (const temporal of [false, true]) {
            const scale = volumetricFogRadianceScale(1, 40, [0.5, 1, 0.25], [1000, 100000, 100], null, 0, 0, temporal, true);
            expect(100000 * 40 * scale).toBeLessThanOrEqual(65504);
            expect(100000 * 40 * scale * 2).toBeGreaterThan(65504);
        }
    });

    it("distinguishes axial radiance from radial optical-depth encoding", () => {
        const axial = volumetricFogRadianceScale(0.125, 35, [1, 1, 1], [20000, 0, 0], null, 0, 0, false, false);
        const radial = volumetricFogRadianceScale(0.125, 35, [1, 1, 1], [20000, 0, 0], null, 0, 0, false, true);
        expect(axial).toBe(1);
        expect(radial).toBe(0.5);
    });

    it("does not conceal unrepresentable extinction, optical depth or physical radiance", () => {
        expect(() => volumetricFogRadianceScale(65505, 1, [1, 1, 1], [0, 0, 0], null, 0, 0, true, false)).toThrow("extinction or optical depth");
        expect(() => volumetricFogRadianceScale(1000, 1000, [1, 1, 1], [0, 0, 0], null, 0, 0, false, true)).toThrow("extinction or optical depth");
        expect(() => volumetricFogRadianceScale(1, 1, [1, 1, 1], [0, 0, 0], [1, 1, 1], Infinity, 0, false, false)).toThrow("finite storage units");
        expect(() => volumetricFogRadianceScale(1, 1, [1, 1, 1], [1e100, 0, 0], null, 0, 0, false, false)).toThrow("finite storage units");
    });
});
