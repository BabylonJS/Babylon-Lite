import { getViewMatrix } from "../../../camera/camera.js";
import type { Mat4 } from "../../../math/types.js";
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
        const system = ctx.state.system!;
        const source = getNpeSceneSource(ctx.state.scene);
        const { dirX, dirY, dirZ, angle } = ctx.state.buffer!;
        // The camera's view matrix, resolved once per simulation call; null without a camera.
        let view: Mat4 | null = null;
        const prepareView = (): void => {
            const camera = source.scene?.camera;
            view = camera ? getViewMatrix(camera) : null;
        };
        const previous = system._prepareFrame;
        system._prepareFrame = previous
            ? (preWarmCycle) => {
                  previous(preWarmCycle);
                  prepareView();
              }
            : prepareView;
        system.updateSteps.push((i) => {
            if (view) {
                // Only the view x and y rows are read: a right-handed view mirrors Z alone, so the angle is handedness-safe.
                const x = dirX[i]! * view[0]! + dirY[i]! * view[4]! + dirZ[i]! * view[8]!;
                const y = dirX[i]! * view[1]! + dirY[i]! * view[5]! + dirZ[i]! * view[9]!;
                angle[i] = Math.atan2(y, x) + alignment;
            }
        });
    },
};
