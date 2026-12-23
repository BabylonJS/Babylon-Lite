import { describe, expect, it } from "vitest";
import { createArcRotateCamera } from "../../../packages/babylon-lite/src/camera/arc-rotate";
import { moveSponzaCamera } from "../../../lab/lite/src/shared/sponza-camera-movement";

describe("Sponza camera translation", () => {
    it("moves forward/strafe/up in metres without changing orbit orientation or radius", () => {
        const camera = createArcRotateCamera(-Math.PI / 2, Math.PI / 2, 5, { x: 0, y: 0, z: 0 });
        moveSponzaCamera(camera, 0, 0, 1, 100);
        expect(camera.target.z).toBeCloseTo(0.3);
        moveSponzaCamera(camera, 1, 0, 0, 100);
        expect(camera.target.x).toBeCloseTo(0.3);
        moveSponzaCamera(camera, 0, 1, 0, 100);
        expect(camera.target.y).toBeCloseTo(0.3);
        expect([camera.alpha, camera.beta, camera.radius]).toEqual([-Math.PI / 2, Math.PI / 2, 5]);
    });

    it("uses the look direction including pitch, and normalizes combined movement", () => {
        const camera = createArcRotateCamera(-Math.PI / 2, Math.PI / 3, 5, { x: 0, y: 0, z: 0 });
        moveSponzaCamera(camera, 1, 1, 1, 100);
        expect(Math.hypot(camera.target.x, camera.target.y, camera.target.z)).toBeCloseTo(0.3);
        const forward = createArcRotateCamera(0, Math.PI / 3, 5, { x: 0, y: 0, z: 0 });
        moveSponzaCamera(forward, 0, 0, 1, 100);
        expect(forward.target.x).toBeLessThan(0);
        expect(forward.target.y).toBeLessThan(0);
    });

    it("is frame-rate independent for normal frames and avoids a background-resume jump", () => {
        const a = createArcRotateCamera(-Math.PI / 2, Math.PI / 2, 5, { x: 0, y: 0, z: 0 });
        const b = createArcRotateCamera(-Math.PI / 2, Math.PI / 2, 5, { x: 0, y: 0, z: 0 });
        for (let i = 0; i < 10; i++) moveSponzaCamera(a, 0, 0, 1, 10);
        moveSponzaCamera(b, 0, 0, 1, 100);
        expect(a.target.z).toBeCloseTo(b.target.z);
        moveSponzaCamera(b, 0, 0, 1, 2000);
        expect(b.target.z).toBeCloseTo(0.6);
    });
});
