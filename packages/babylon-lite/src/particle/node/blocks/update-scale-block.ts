import type { Vec2 } from "../../../math/types.js";
import type { NpeBlockEvaluator } from "../npe-build.js";

/** `UpdateScaleBlock` — each step, writes the particle scale columns from the `scale` input. */
export const npeBlock: NpeBlockEvaluator = {
    build(block, ctx) {
        if (!ctx.isConnected(block, "scale")) {
            return;
        }
        const scaleGetter = ctx.input(block, "scale");
        const buffer = ctx.state.buffer!;
        const scaleX = buffer.scaleX;
        const scaleY = buffer.scaleY;
        ctx.state.system!.updateSteps.push((i) => {
            const scale = scaleGetter(i) as Vec2;
            scaleX[i] = scale.x;
            scaleY[i] = scale.y;
        });
    },
};
