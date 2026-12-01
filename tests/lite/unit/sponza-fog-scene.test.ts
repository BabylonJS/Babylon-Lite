import { afterEach, describe, expect, it, vi } from "vitest";
import { SPONZA_ARCADE_INPUTS, SPONZA_ARCADE_SKY_URL, SPONZA_GALLERY_CAMERA } from "../../../lab/lite/src/shared/sponza-arcade-preset";
import { fetchSponzaBytes } from "../../../lab/lite/src/shared/sponza-fog-scene";
import { SPONZA_SOURCE_COMMIT } from "../../../lab/lite/src/shared/sponza-fog-inputs";

afterEach(() => vi.unstubAllGlobals());

describe("shared Sponza scene assets", () => {
    const source = { url: "https://example.com/sponza", bytes: 3, sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" };

    it("verifies the fetched bytes and passes cancellation to the original request", async () => {
        const fetch = vi.fn().mockResolvedValue(new Response("abc"));
        vi.stubGlobal("fetch", fetch);
        const controller = new AbortController();
        const bytes = await fetchSponzaBytes(source, "model", controller.signal);
        expect(new TextDecoder().decode(bytes)).toBe("abc");
        expect(fetch).toHaveBeenCalledExactlyOnceWith(source.url, { signal: controller.signal });
    });

    it("rejects unavailable, truncated and same-length corrupted assets without fallback", async () => {
        for (const response of [new Response("", { status: 404 }), new Response("ab"), new Response("abd")]) {
            const fetch = vi.fn().mockResolvedValue(response);
            vi.stubGlobal("fetch", fetch);
            await expect(fetchSponzaBytes(source, "environment")).rejects.toThrow("Sponza: environment");
            expect(fetch).toHaveBeenCalledTimes(1);
        }
    });

    it("pins the original unmodified HDR independently of local fixture availability", () => {
        expect(SPONZA_ARCADE_SKY_URL).toContain(`/Classic-Sponza/${SPONZA_SOURCE_COMMIT}/`);
        expect(SPONZA_ARCADE_INPUTS.environment.sha256).toBe("5032ce832b9ae614cc67f48da88432d0c889b1d0b1f787bb174f9385739307f5");
    });

    it("looks along the left first-floor arcade with the gallery on the left and the courtyard on the right", () => {
        const camera = SPONZA_GALLERY_CAMERA;
        const eye = [
            camera.target[0] + camera.radius * Math.cos(camera.alpha) * Math.sin(camera.beta),
            camera.target[1] + camera.radius * Math.cos(camera.beta),
            camera.target[2] + camera.radius * Math.sin(camera.alpha) * Math.sin(camera.beta),
        ] as const;
        expect(eye[0]).toBeCloseTo(-2.3, 2);
        expect(eye[1]).toBeCloseTo(5.7, 2);
        expect(eye[2]).toBeCloseTo(-5, 2);
        expect(camera.fovRadians).toBeCloseTo(Math.PI / 3);
        // Camera basis looking from the eye to the target (left-handed, Y up), then 16:9 normalized device coordinates.
        const forward = camera.target.map((value, axis) => value - eye[axis]!);
        const length = Math.hypot(...forward);
        const f = forward.map((value) => value / length);
        const right = [f[2]!, 0, -f[0]!].map((value, _, all) => value / Math.hypot(all[0]!, all[2]!));
        const up = [f[1]! * right[2]! - f[2]! * right[1]!, f[2]! * right[0]! - f[0]! * right[2]!, f[0]! * right[1]! - f[1]! * right[0]!];
        const tanY = Math.tan(camera.fovRadians / 2);
        const project = (point: readonly number[]): [number, number] => {
            const d = point.map((value, axis) => value - eye[axis]!);
            const z = d[0]! * f[0]! + d[1]! * f[1]! + d[2]! * f[2]!;
            expect(z, point.join(",")).toBeGreaterThan(0);
            const x = d[0]! * right[0]! + d[1]! * right[1]! + d[2]! * right[2]!;
            const y = d[0]! * up[0]! + d[1]! * up[1]! + d[2]! * up[2]!;
            return [x / z / (tanY * (16 / 9)), y / z / tanY];
        };
        // Gallery walkway near and far on the left; the far courtyard arcade on the right.
        for (const [point, side] of [
            [[-4, 4.4, 2], -1],
            [[-4, 4.5, 10], -1],
            [[2, 4, 6], 1],
            [[3, 3.5, 4], 1],
        ] as const) {
            const [x, y] = project(point);
            expect(Math.abs(x), point.join(",")).toBeLessThan(1);
            expect(Math.abs(y), point.join(",")).toBeLessThan(1);
            expect(Math.sign(x), point.join(",")).toBe(side);
        }
    });
});
