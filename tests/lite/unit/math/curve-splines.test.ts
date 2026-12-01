import { describe, expect, it } from "vitest";

import { sampleArcThroughThreePoints, sampleCatmullRomSpline, sampleHermiteSpline } from "../../../../packages/babylon-lite/src/math/curve-splines";
import { ObservableVec3 } from "../../../../packages/babylon-lite/src/math/observable-vec3";

describe("curve spline sampling", () => {
    it("samples Hermite endpoints and tangents", () => {
        const points = sampleHermiteSpline({ x: 0, y: 0, z: 0 }, { x: 2, y: 4, z: 0 }, { x: 4, y: 0, z: 2 }, { x: 2, y: -4, z: 0 }, 2);

        expect(points).toEqual([
            { x: 0, y: 0, z: 0 },
            { x: 2, y: 1, z: 1 },
            { x: 4, y: 0, z: 2 },
        ]);
    });

    it("samples an open Catmull-Rom spline through every control point", () => {
        const controls = [
            { x: 0, y: 0, z: 0 },
            { x: 1, y: 2, z: 0 },
            { x: 3, y: 2, z: 1 },
            { x: 4, y: 0, z: 1 },
        ];
        const points = sampleCatmullRomSpline(controls, 2);

        expect(points).toHaveLength(7);
        expect(points[0]).toEqual(controls[0]);
        expect(points[2]).toEqual(controls[1]);
        expect(points[4]).toEqual(controls[2]);
        expect(points[6]).toEqual(controls[3]);
        expect(points[3]).toEqual({ x: 2, y: 2.25, z: 0.5 });
    });

    it("wraps closed Catmull-Rom control points and repeats the first sample", () => {
        const controls = [
            { x: 0, y: 0, z: 0 },
            { x: 2, y: 0, z: 0 },
            { x: 2, y: 2, z: 0 },
            { x: 0, y: 2, z: 0 },
        ];
        const points = sampleCatmullRomSpline(controls, 2, true);

        expect(points).toHaveLength(9);
        expect(points[0]).toEqual(controls[1]);
        expect(points[2]).toEqual(controls[2]);
        expect(points[4]).toEqual(controls[3]);
        expect(points[6]).toEqual(controls[0]);
        expect(points[8]).toEqual(points[0]);
        expect(points[7]).toEqual({ x: 1, y: -0.25, z: 0 });
    });

    it("samples full circles with exactly the requested number of equal segments", () => {
        const first = { x: 1, y: 0, z: 0 };
        const second = { x: 0, y: 1, z: 0 };
        const third = { x: -1, y: 0, z: 0 };

        for (let steps = 3; steps <= 64; steps++) {
            const points = sampleArcThroughThreePoints(first, second, third, steps, false, true);
            expect(points).toHaveLength(steps + 1);
            expect(points[0]).toEqual(first);
            expect(points[steps]).toEqual(first);
            expect(points[0]).not.toBe(first);
            expect(points[steps]).not.toBe(points[0]);

            const segmentLength = 2 * Math.sin(Math.PI / steps);
            for (let index = 1; index < points.length; index++) {
                const dx = points[index]!.x - points[index - 1]!.x;
                const dy = points[index]!.y - points[index - 1]!.y;
                const dz = points[index]!.z - points[index - 1]!.z;
                expect(Math.hypot(dx, dy, dz)).toBeCloseTo(segmentLength, 10);
            }
        }
    });

    it("matches Babylon.js full-circle edge cases and partial-arc endpoint identity", () => {
        const first = { x: 1, y: 0, z: 0 };
        const second = { x: 0, y: 1, z: 0 };
        const third = { x: -1, y: 0, z: 0 };

        const zero = sampleArcThroughThreePoints(first, second, third, 0, false, true);
        expect(zero).toEqual([first]);
        expect(zero[0]).not.toBe(first);
        const fractional = sampleArcThroughThreePoints(first, second, third, 0.5, false, true);
        expect(fractional).toEqual([first, first]);
        expect(fractional[0]).not.toBe(first);
        expect(fractional[1]).not.toBe(first);
        expect(fractional[0]).not.toBe(fractional[1]);

        const partial = sampleArcThroughThreePoints(first, second, third, 8, true);
        expect(partial.at(-2)).toBe(third);
        expect(partial.at(-1)).toBe(first);
        expect(sampleArcThroughThreePoints(first, { x: 2, y: 0, z: 0 }, { x: 3, y: 0, z: 0 })).toEqual([]);
    });

    it("rejects invalid or unbounded resolutions", () => {
        const first = { x: 1, y: 0, z: 0 };
        const second = { x: 0, y: 1, z: 0 };
        const third = { x: -1, y: 0, z: 0 };

        expect(() => sampleArcThroughThreePoints(first, second, third, Number.NaN)).toThrow(RangeError);
        expect(() => sampleArcThroughThreePoints(first, second, third, Number.POSITIVE_INFINITY)).toThrow(RangeError);
        expect(() => sampleArcThroughThreePoints(first, second, third, 0)).toThrow(RangeError);
        expect(() => sampleArcThroughThreePoints(first, second, third, 30_000)).toThrow(RangeError);
        expect(() => sampleArcThroughThreePoints(first, second, third, 65_536, false, true)).toThrow(RangeError);
        expect(() => sampleArcThroughThreePoints({ x: Number.NaN, y: 0, z: 0 }, second, third)).toThrow(RangeError);
        expect(() => sampleArcThroughThreePoints({ x: 0, y: 0, z: 0 }, { x: 1e100, y: 0, z: 0 }, { x: 0, y: 1e100, z: 0 })).toThrow(RangeError);
    });

    it("returns no points for collinear geometry whose squared lengths overflow", () => {
        expect(sampleArcThroughThreePoints({ x: 0, y: 0, z: 0 }, { x: 1e155, y: 0, z: 0 }, { x: 2e155, y: 0, z: 0 })).toEqual([]);
    });

    it("returns no points for collinear geometry with a subnormal edge", () => {
        expect(sampleArcThroughThreePoints({ x: 0, y: 0, z: 0 }, { x: Number.MIN_VALUE, y: 0, z: 0 }, { x: 1, y: 0, z: 0 })).toEqual([]);
    });

    it("keeps the opening point for extremely small positive partial resolutions", () => {
        const first = { x: 1, y: 0, z: 0 };
        const third = { x: -1, y: 0, z: 0 };
        const points = sampleArcThroughThreePoints(first, { x: 0, y: 1, z: 0 }, third, 1e-309);

        expect(points).toEqual([first, third]);
        expect(points[0]).not.toBe(first);
        expect(points[1]).toBe(third);
    });

    it("samples a major arc through the ordered middle point even when its endpoints are nearby", () => {
        const degrees = (value: number) => (value * Math.PI) / 180;
        const point = (angle: number) => ({ x: Math.cos(degrees(angle)), y: Math.sin(degrees(angle)), z: 0 });
        const points = sampleArcThroughThreePoints(point(0), point(180), point(350));

        expect(points.length).toBeGreaterThan(180);
        expect(points.some((value) => value.x < -0.999)).toBe(true);
        expect(points.at(-1)).toEqual(point(350));
    });

    it("keeps small and far-translated well-conditioned circles finite", () => {
        const small = sampleArcThroughThreePoints({ x: 1e-6, y: 0, z: 0 }, { x: 0, y: 1e-6, z: 0 }, { x: -1e-6, y: 0, z: 0 }, 4, false, true);
        expect(small).toHaveLength(5);
        expect(small[1]!.x).toBeCloseTo(0, 20);
        expect(small[1]!.y).toBeCloseTo(1e-6, 16);
        expect(small[2]!.x).toBeCloseTo(-1e-6, 16);
        expect(small[2]!.y).toBeCloseTo(0, 20);
        expect(small[3]!.x).toBeCloseTo(0, 20);
        expect(small[3]!.y).toBeCloseTo(-1e-6, 16);

        const offset = 1e9;
        const translated = sampleArcThroughThreePoints(
            { x: offset + 1, y: offset, z: offset },
            { x: offset, y: offset + 1e-4, z: offset },
            { x: offset - 1, y: offset, z: offset }
        );
        expect(translated.length).toBeGreaterThan(0);
        expect(translated.flatMap((value) => [value.x, value.y, value.z]).every(Number.isFinite)).toBe(true);
    });

    it("keeps interior samples distinct for a far-translated tilted circle", () => {
        const offset = 3 * 2 ** 51;
        const first = { x: offset, y: offset, z: offset };
        const points = sampleArcThroughThreePoints(first, { x: offset + 1, y: offset + 1, z: offset }, { x: offset + 1, y: offset, z: offset + 1 }, 7, false, true);

        expect(points).toHaveLength(8);
        expect(points[1]).not.toEqual(first);
    });

    it("copies accessor-backed coordinates at both full-circle endpoints", () => {
        const first = new ObservableVec3(1, 0, 0, () => undefined);
        const points = sampleArcThroughThreePoints(first, { x: 0, y: 1, z: 0 }, { x: -1, y: 0, z: 0 }, 4, false, true);

        expect(points[0]).toEqual({ x: 1, y: 0, z: 0 });
        expect(points.at(-1)).toEqual({ x: 1, y: 0, z: 0 });
        expect(points[0]).not.toBe(first);
        expect(points.at(-1)).not.toBe(first);
        expect(points[0]).not.toBe(points.at(-1));
    });
});
