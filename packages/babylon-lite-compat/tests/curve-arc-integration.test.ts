import { describe, expect, it } from "vitest";

import { Curve3 } from "../src/math/curve";
import { Vector3 } from "../src/math/vector";

describe("Curve3 ArcThru3Points integration", () => {
    it("retains samples until the ordered angular endpoint", () => {
        const point = (angle: number) => new Vector3(Math.cos(angle), Math.sin(angle), 0);

        const points = Curve3.ArcThru3Points(point(0), point(0.55), point(1.1), 2).getPoints();

        expect(points).toHaveLength(4);
        for (const [index, angle] of [0, 0.5, 1, 1.1].entries()) {
            expect(points[index]!.x).toBeCloseTo(Math.cos(angle), 14);
            expect(points[index]!.y).toBeCloseTo(Math.sin(angle), 14);
            expect(points[index]!.z).toBe(0);
        }
    });

    it("returns an empty curve for collinear geometry whose squared lengths overflow", () => {
        const curve = Curve3.ArcThru3Points(new Vector3(0, 0, 0), new Vector3(1e155, 0, 0), new Vector3(2e155, 0, 0));

        expect(curve.getPoints()).toEqual([]);
        expect(curve.length()).toBe(0);
    });
});
