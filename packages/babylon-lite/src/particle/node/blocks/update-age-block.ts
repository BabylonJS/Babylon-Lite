import type { NpeBlockEvaluator } from "../npe-build.js";

/**
 * `UpdateAgeBlock` — each step, overwrites the particle age with the `age` input. The lifetime check that
 * follows the update steps reads the written age, so a graph can extend or shorten particle lives.
 */
export const npeBlock: NpeBlockEvaluator = {
    build(block, ctx) {
        if (!ctx.isConnected(block, "age")) {
            return;
        }
        const ageGetter = ctx.input(block, "age");
        const age = ctx.state.buffer!.age;
        ctx.state.system!.updateSteps.push((i) => {
            age[i] = ageGetter(i) as number;
        });
    },
};
