import { column, type ParticleBuffer } from "../../particle-buffer.js";
import type { ScalarGetter } from "../npe-value.js";
import type { NpeInitializer } from "../npe-build.js";
import { createBlockDraw } from "./particle-random-draw.js";

export const initialize: NpeInitializer = (block, ctx) => {
    ctx.setOutput(block.id, "output", createOnceRandomGetter(ctx.state.buffer!, block.id, createBlockDraw(block, ctx) as ScalarGetter), ctx.inputType(block, "min"));
};

/**
 * Build a scalar `OncePerParticle` cache. This module is loaded only for lock mode 3, so other random
 * modes pay neither its code nor its three feature columns. The particle id invalidates stale values when a
 * compacted slot is reused, avoiding a reset hook in the spawn loop.
 */
export function createOnceRandomGetter(buffer: ParticleBuffer, blockId: number, draw: ScalarGetter): ScalarGetter {
    const cachedId = column(buffer, `random.${blockId}.id`, Uint32Array);
    const cachedValid = column(buffer, `random.${blockId}.valid`, Uint8Array);
    const value = column(buffer, `random.${blockId}.value0`, Float64Array);
    return (i) => {
        const id = buffer.id[i]!;
        if (cachedValid[i] === 0 || cachedId[i] !== id) {
            value[i] = draw(i);
            cachedId[i] = id;
            cachedValid[i] = 1;
        }
        return value[i]!;
    };
}
