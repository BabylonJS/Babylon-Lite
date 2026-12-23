import type { ParticleSystem } from "../../particle-system.js";
import type { NpeBlockEvaluator, NpeInitializer, NpePlan } from "../npe-context.js";
import { getNpeSceneSource } from "../npe-scene-source.js";
import { onDispose, spawnSubEmitter, triggerTarget } from "../npe-sub-emitter.js";
import { numberOr } from "../npe-value.js";

/** A system connection names a template. Each firing replays its prepared steps into independent columns. */
export const npeBlock: NpeBlockEvaluator = {
    build(block, ctx) {
        return Promise.resolve(installTrigger(triggerTarget(block, "system", ctx._plans!)!));
    },
};

function installTrigger(plan: NpePlan): NpeInitializer {
    return (block, ctx) => {
        const parent = ctx.state.system!;
        const source = getNpeSceneSource(ctx.state.scene);
        const condition = ctx.input(block, "condition", () => 0);
        const limit = numberOr(block.serialized.limit, 5);
        const delay = numberOr(block.serialized.delay, 250);
        const children = new Set<ParticleSystem>();
        let previous: number | undefined;
        onDispose(parent, () => {
            for (const child of children) {
                child._disposed = true;
                child._onDispose?.();
            }
        });

        parent.updateSteps.push((index) => {
            if (!source.scene || parent._disposed || condition(index) === 0 || (limit !== 0 && children.size >= limit)) {
                return;
            }
            const now = Date.now();
            if (previous !== undefined && now - previous < delay) {
                return;
            }
            const { posX, posY, posZ } = parent.buffer;
            spawnSubEmitter(source, parent, plan, { x: posX[index]!, y: posY[index]!, z: posZ[index]! }, children);
            previous = now;
        });
    };
}
