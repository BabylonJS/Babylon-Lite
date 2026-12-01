import { describe, expect, it } from "vitest";
import { FOG_BOUNDS_SAMPLES, fogBoundsFromGltfOutline } from "../../../lab/lite/src/demos/fog/fog-bounds";

describe("fogBoundsFromGltfOutline", () => {
    it("mirrors an asymmetric glTF outline across X, keeping every outline point", () => {
        const n = FOG_BOUNDS_SAMPLES;
        const radii = Array.from({ length: n }, (_, i) => 10 + i);
        const bounds = fogBoundsFromGltfOutline({ center: [3, -2], radii }, 8);
        expect(bounds.center).toEqual([-3, -2]);
        for (let i = 0; i < n; i++) {
            const angle = (2 * Math.PI * i) / n;
            const gltf = [3 + radii[i]! * Math.cos(angle), -2 + radii[i]! * Math.sin(angle)];
            // The same point in the mirrored world, seen from the mirrored center.
            const [dx, dz] = [-gltf[0]! - bounds.center[0], gltf[1]! - bounds.center[1]];
            const j = Math.round(((Math.atan2(dz, dx) + 2 * Math.PI) % (2 * Math.PI)) / ((2 * Math.PI) / n)) % n;
            expect(bounds.radii[j]).toBeCloseTo(Math.hypot(dx, dz), 9);
        }
    });

    it("rejects outlines with the wrong sample count", () => {
        expect(() => fogBoundsFromGltfOutline({ center: [0, 0], radii: [1, 2, 3, 4] }, 8)).toThrow(RangeError);
    });
});
