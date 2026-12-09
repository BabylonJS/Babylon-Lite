import { getViewMatrix } from "../../../camera/camera.js";
import type { NpeBlockEvaluator } from "../npe-build.js";
import { getNpeSceneSource } from "../npe-scene-source.js";

/**
 * `AlignAngleBlock` — set each particle's angle to the polar angle of its direction projected into the active camera
 * view, plus `alignment` (default 90°). Babylon.js documents that default as aligning sprite +Y with the direction, but
 * its counter-clockwise sprite rotation turns +Y against the direction; Lite keeps the same formula, so the pixels
 * match. Like Babylon.js, a scene without an active camera leaves the angle untouched.
 */
export const npeBlock: NpeBlockEvaluator = {
    build(block, ctx) {
        const alignment = typeof block.serialized.alignment === "number" ? block.serialized.alignment : Math.PI / 2;
        const source = getNpeSceneSource(ctx.state.scene);
        const { dirX, dirY, dirZ, angle } = ctx.state.buffer!;
        ctx.state.system!.updateSteps.push((i) => {
            const camera = source.scene?.camera;
            if (!camera) {
                return;
            }
            // Only the view x and y rows are read: a right-handed view mirrors Z alone, so the angle is handedness-safe.
            const view = getViewMatrix(camera);
            const x = dirX[i]! * view[0]! + dirY[i]! * view[4]! + dirZ[i]! * view[8]!;
            const y = dirX[i]! * view[1]! + dirY[i]! * view[5]! + dirZ[i]! * view[9]!;
            angle[i] = Math.atan2(y, x) + alignment;
        });
    },
};
