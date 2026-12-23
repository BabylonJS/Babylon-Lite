/**
 * Volumetric fog in a right-handed build. Like right-handed-seams.test.ts, this file mocks `#coordinate-system` with the
 * `babylon-lite-rh` variant; vitest isolates test files, so every other unit test keeps the left-handed engine.
 */
import { describe, expect, it, vi } from "vitest";
import { getViewMatrix } from "../../../packages/babylon-lite/src/camera/camera";
import { createFreeCamera } from "../../../packages/babylon-lite/src/camera/free-camera";
import { packFogCameraWorld } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog";

vi.mock("../../../packages/babylon-lite/src/engine/coordinate-system", () => import("../../../packages/babylon-lite/src/engine/coordinate-system-rh"));

describe("right-handed volumetric fog", () => {
    it("reconstructs world positions in front of the camera from left-handed view space", () => {
        const camera = createFreeCamera({ x: 1, y: 2, z: 3 }, { x: 4, y: 2, z: -1 });
        const cameraWorld = new Float32Array(16);
        packFogCameraWorld(cameraWorld, camera);
        const view = getViewMatrix(camera);

        // view-to-world · world-to-view is the identity.
        for (let row = 0; row < 4; row++) {
            for (let col = 0; col < 4; col++) {
                let sum = 0;
                for (let k = 0; k < 4; k++) {
                    sum += cameraWorld[k * 4 + row]! * view[col * 4 + k]!;
                }
                expect(sum).toBeCloseTo(row === col ? 1 : 0, 5);
            }
        }
        // A view-space point at +Z (in front, as fog froxels are) maps towards the camera target.
        const ahead = [0, 1, 2].map((i) => cameraWorld[12 + i]! + cameraWorld[8 + i]! * 5);
        const toTarget = [3, 0, -4];
        const forward = [0, 1, 2].map((i) => ahead[i]! - cameraWorld[12 + i]!);
        const cosine = (forward[0]! * toTarget[0]! + forward[1]! * toTarget[1]! + forward[2]! * toTarget[2]!) / (5 * Math.hypot(...toTarget));
        expect(cosine).toBeCloseTo(1, 5);
    });
});
