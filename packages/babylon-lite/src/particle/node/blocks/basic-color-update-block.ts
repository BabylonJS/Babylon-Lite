import type { NpeBlockEvaluator } from "../npe-build.js";

/**
 * `BasicColorUpdateBlock` — each step, advances the color by the color step times the frame's update speed
 * (`_scaledUpdateSpeed`, never clamped on the dying step, unlike position), then clamps negative alpha to 0.
 */
export const npeBlock: NpeBlockEvaluator = {
    build(_block, ctx) {
        const system = ctx.state.system!;
        const buffer = ctx.state.buffer!;
        const colorR = buffer.colorR;
        const colorG = buffer.colorG;
        const colorB = buffer.colorB;
        const colorA = buffer.colorA;
        const colorStepR = buffer.colorStepR;
        const colorStepG = buffer.colorStepG;
        const colorStepB = buffer.colorStepB;
        const colorStepA = buffer.colorStepA;
        system.updateSteps.push((i) => {
            const step = system._scaledUpdateSpeed;
            colorR[i] = colorR[i]! + colorStepR[i]! * step;
            colorG[i] = colorG[i]! + colorStepG[i]! * step;
            colorB[i] = colorB[i]! + colorStepB[i]! * step;
            const alpha = colorA[i]! + colorStepA[i]! * step;
            colorA[i] = alpha < 0 ? 0 : alpha;
        });
    },
};
