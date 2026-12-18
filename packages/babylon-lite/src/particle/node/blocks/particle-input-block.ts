import type { NpeBlockEvaluator } from "../npe-build.js";
import { parseNpeComponents, type NpeGetter, type NpeValue } from "../npe-value.js";
import { makeContextualGetter } from "../npe-contextual.js";

const TYPE_INT = 0x0001;
const TYPE_FLOAT = 0x0002;

const SYS_TIME = 1;
const SYS_DELTA = 2;
const SYS_EMITTER = 3;
const SYS_CAMERA_POSITION = 4;

const CTX_LOCAL_POSITION_UPDATED = 0x0018;

function parseConstant(type: number, value: unknown): NpeValue {
    return parseNpeComponents(type, Array.isArray(value) ? value : []) ?? (typeof value === "number" ? value : 0);
}

/**
 * `ParticleInputBlock` — a constant, a contextual source, or a system source. Common contextual sources build
 * inline; the remaining sources lazy-load their getter factories. Like Babylon.js, `Int` typed constants and the
 * sprite-cell contextual sources publish `Int` typing; system sources are never `Int`.
 */
export const npeBlock: NpeBlockEvaluator = {
    build(block, ctx) {
        const contextual = typeof block.serialized.contextualValue === "number" ? block.serialized.contextualValue : 0;
        const systemSource = typeof block.serialized.systemSource === "number" ? block.serialized.systemSource : 0;

        let getter: NpeGetter;
        let isInt = false;
        if (contextual !== 0) {
            const state = ctx.state;
            const common = makeContextualGetter(state.buffer!, state.system!, contextual);
            if (!common) {
                return contextual === CTX_LOCAL_POSITION_UPDATED
                    ? import("./particle-input-local-position.js").then((m) => m.initialize)
                    : import("../npe-contextual-extra.js").then((m) => m.initialize);
            }
            getter = common;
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
                    break;
                case SYS_CAMERA_POSITION:
                    return import("./particle-input-camera-position.js").then((m) => m.initialize);
                default:
                    throw new Error(`NodeParticle: unsupported system source ${systemSource}`);
            }
        } else {
            const type = typeof block.serialized.type === "number" ? block.serialized.type : TYPE_FLOAT;
            isInt = type === TYPE_INT;
            const constant = parseConstant(type, block.serialized.value);
            getter = () => constant;
        }

        ctx.setOutput(block.id, "output", getter, isInt);
    },
};
