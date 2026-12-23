import { describe, expect, it } from "vitest";
import { heightFogSunTransmittance } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-sun-attenuation";

describe("height-atmosphere directional transmission", () => {
    it("matches the observed native Arcade physical inputs at camera, floor and base heights", () => {
        for (const [height, expected] of [
            [4.95000029, 0.680727243],
            [3.69407034, 0.560697556],
            [4, 0.59115696],
            [6, 0.7616474],
        ]) {
            expect(heightFogSunTransmittance(height!, 0.125, 4, 0.328940332, 0.7228974)).toBeCloseTo(expected!, 6);
        }
    });

    it("includes the homogeneous path below base and approaches clear air above the layer", () => {
        const base = heightFogSunTransmittance(4, 0.125, 4, 0.328940332, 0.8);
        const below = heightFogSunTransmittance(0, 0.125, 4, 0.328940332, 0.8);
        expect(below / base).toBeCloseTo(Math.exp((-0.125 * 4) / 0.8), 12);
        expect(heightFogSunTransmittance(100, 0.125, 4, 0.328940332, 0.8)).toBeCloseTo(1, 12);
    });

    it("handles zero extinction, an infinite homogeneous atmosphere and a grazing sun", () => {
        expect(heightFogSunTransmittance(4, 0, 4, 0, 1)).toBe(1);
        expect(heightFogSunTransmittance(4, 0.125, 4, 0, 1)).toBe(0);
        expect(heightFogSunTransmittance(4, 0.125, 4, 0.328940332, 0)).toBe(heightFogSunTransmittance(4, 0.125, 4, 0.328940332, 0.001));
    });
});
