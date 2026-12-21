import { mat4GetTranslationToRef } from "../../../math/mat4-transform.js";
import type { NpeInitializer, NpePlan } from "../npe-context.js";
import { getNpeSceneSource } from "../npe-scene-source.js";
import { spawnSubEmitter, triggerTarget } from "../npe-sub-emitter.js";
import type { ParsedParticleBlock } from "../npe-types.js";

/** Resolve the two optional templates once, but arm independent stop notifications for every instance. */
export function withTriggers(block: ParsedParticleBlock, plans: ReadonlyMap<number, NpePlan>, initialize: NpeInitializer): NpeInitializer {
    const start = triggerTarget(block, "onStart", plans);
    const end = triggerTarget(block, "onEnd", plans);
    return (root, ctx) => {
        initialize(root, ctx);
        const system = ctx.state.system!;
        const { emitterWorldMatrix, _readEmitterMatrix } = ctx.state;
        const source = getNpeSceneSource(ctx.state.scene);
        let armed = 0;
        system._onLifecycle = (starting, emitterPrepared) => {
            // Only a start that finished draining during pre-warm may replay after automatic disposal.
            const drainedDuringPreWarm = starting && emitterPrepared && system._disposeOnStop && system._stopped && !system._started;
            if (!source.scene || (system._disposed && !drainedDuringPreWarm)) {
                return;
            }
            // Babylon.js installs a one-shot stop observer on every start, including restarts before a stop.
            const plan = starting ? start : end;
            const count = starting ? 1 : armed;
            const matrix = plan && count && !emitterPrepared && _readEmitterMatrix ? _readEmitterMatrix() : emitterWorldMatrix;
            if (end) {
                armed = starting ? armed + 1 : 0;
            }
            if (plan && count) {
                for (let i = 0; i < count; i++) {
                    const position = { x: 0, y: 0, z: 0 };
                    mat4GetTranslationToRef(matrix, position);
                    spawnSubEmitter(source, system, plan, position, undefined, drainedDuringPreWarm);
                }
            }
        };
    };
}
