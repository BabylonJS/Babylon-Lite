import type { NpeBlockEvaluator } from "../npe-build.js";
import { TYPE_FLOAT, type NpeGetter, type NpeValue } from "../npe-value.js";
import { createBlockDraw } from "./particle-random-draw.js";

const LOCK_NONE = 0;
const LOCK_PER_PARTICLE = 1;
const LOCK_PER_SYSTEM = 2;
const LOCK_ONCE_PER_PARTICLE = 3;

/**
 * `ParticleRandomBlock` — a random value with a lock controlling re-draw frequency. `PerParticle`
 * (the default) draws once per particle, keyed by the particle id (read lazily from the buffer, since this
 * block can build before the buffer exists). Draws per component and never short-circuits. Vector/colour
 * results use reused scratch values. `OncePerParticle` lazy-loads a per-particle cache that owns its columns.
 */
export const npeBlock: NpeBlockEvaluator = {
    build(block, ctx) {
        const lockMode = typeof block.serialized.lockMode === "number" ? block.serialized.lockMode : LOCK_PER_PARTICLE;
        const type = ctx.inputType(block, "min");
        if (lockMode === LOCK_ONCE_PER_PARTICLE) {
            return type <= TYPE_FLOAT ? import("./particle-random-once.js").then((m) => m.initialize) : import("./particle-random-once-typed.js").then((m) => m.initialize);
        }

        const buffer = ctx.state.buffer!;
        const draw = createBlockDraw(block, ctx);

        let stored: NpeValue = 0;
        let currentLockId = -2;
        const getter: NpeGetter = (i) => {
            let lockId = -2;
            if (lockMode === LOCK_PER_PARTICLE) {
                lockId = buffer.id[i]!;
            } else if (lockMode === LOCK_PER_SYSTEM) {
                lockId = 0;
            }
            if (lockMode === LOCK_NONE || currentLockId !== lockId) {
                if (lockMode !== LOCK_NONE) {
                    currentLockId = lockId;
                }
                stored = draw(i);
            }
            return stored;
        };

        ctx.setOutput(block.id, "output", getter, type);
    },
};
