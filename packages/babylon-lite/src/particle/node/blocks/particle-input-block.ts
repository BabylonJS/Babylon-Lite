import type { NpeBlockEvaluator } from "../npe-build.js";
import { numberOr, parseNpeComponents, TYPE_FLOAT, TYPE_INT, TYPE_VECTOR3, type NpeGetter } from "../npe-value.js";
import { commonContextualType, makeContextualGetter } from "../npe-contextual.js";

const SYS_TIME = 1;
const SYS_DELTA = 2;
const SYS_EMITTER = 3;
const SYS_CAMERA_POSITION = 4;

const CTX_LOCAL_POSITION_UPDATED = 0x0018;

/**
 * `ParticleInputBlock` — a constant, a contextual source, or a system source. Common contextual sources build
 * inline; the remaining sources lazy-load their getter factories. Like Babylon.js, `Int` typed constants and the
 * sprite-cell contextual sources publish `Int` typing; system sources are never `Int`.
 */
export const npeBlock: NpeBlockEvaluator = {
    build(block, ctx) {
        const contextual = numberOr(block.serialized.contextualValue, 0);
        const systemSource = numberOr(block.serialized.systemSource, 0);

        let getter: NpeGetter;
        let type = TYPE_FLOAT;
        if (contextual !== 0) {
            const state = ctx.state;
            const common = makeContextualGetter(state.buffer!, state.system!, contextual);
            if (!common) {
                return contextual === CTX_LOCAL_POSITION_UPDATED
                    ? import("./particle-input-local-position.js").then((m) => m.initialize)
                    : import("../npe-contextual-extra.js").then((m) => m.initialize);
            }
            getter = common;
            type = commonContextualType(contextual);
        } else if (systemSource !== 0) {
            const system = ctx.state.system!;
            const emitter = ctx.state.emitter;
            switch (systemSource) {
                case SYS_TIME:
                    getter = () => system._actualFrame;
                    break;
                case SYS_DELTA:
                    getter = () => system._scaledUpdateSpeed;
                    break;
                case SYS_EMITTER:
                    getter = () => emitter;
                    type = TYPE_VECTOR3;
                    break;
                case SYS_CAMERA_POSITION:
                    return import("./particle-input-camera-position.js").then((m) => m.initialize);
                default:
                    throw new Error(`NodeParticle: unsupported system source ${systemSource}`);
            }
        } else {
            const { value } = block.serialized;
            const tag = numberOr(block.serialized.type, TYPE_FLOAT);
            const components = parseNpeComponents(tag, Array.isArray(value) ? value : []);
            const constant = components ?? numberOr(value, 0);
            type = components || tag === TYPE_INT ? tag : TYPE_FLOAT;
            getter = () => constant;
        }

        ctx.setOutput(block.id, "output", getter, type);
    },
};
