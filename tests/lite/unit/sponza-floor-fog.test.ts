import { describe, expect, it } from "vitest";
import { createSponzaFloorFogDensitySource } from "../../../lab/lite/src/shared/sponza-floor-fog";

describe("Sponza floor fog density", () => {
    it("samples the bounded floor bank independently of the global height medium", () => {
        const source = createSponzaFloorFogDensitySource({ time: 0 });
        expect(source.shader).toContain("sponzaFloorMask(p,fogVolumeUniform(offset))");
        expect(source.shader).not.toContain("fogBaseDensity");
        expect(source.shader.indexOf("return 0.0;")).toBeLessThan(source.shader.indexOf("let coarse="));
    });

    it("morphs noise at fixed positions smoothly and wraps the seed cycle", () => {
        const state = { time: 0 };
        const source = createSponzaFloorFogDensitySource(state);
        const data = new Float32Array(4).fill(NaN);
        for (const [time, frame, blend] of [
            [0, 0, 0],
            [2, 0, 0.5],
            [4, 1, 0],
            [1048576 * 4, 0, 0],
        ]) {
            state.time = time!;
            source.validate?.();
            source.writeUniforms?.(data);
            expect(Array.from(data)).toEqual([frame, blend, 0, 0]);
        }
    });

    it("rejects invalid time before rendering", () => {
        const state = { time: 0 };
        const source = createSponzaFloorFogDensitySource(state);
        for (const invalid of [-1, NaN, Infinity, Number.MAX_VALUE]) {
            state.time = invalid;
            expect(() => source.validate?.()).toThrow("floor fog");
        }
    });
});
