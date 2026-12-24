/**
 * Data-oriented contextual sources.
 *
 * Each source is a build-time factory that captures the columns it reads and returns a getter which fills a
 * reused scratch object by particle index. Semantics, including which sources use the clamped per-particle
 * step versus the unclamped system step, match Babylon.js contextual-source evaluation.
 */
import type { ParticleBuffer } from "../particle-buffer.js";
import type { ParticleSystem } from "../particle-system.js";
import { TYPE_COLOR4, TYPE_FLOAT, TYPE_VECTOR3, type NpeGetter } from "./npe-value.js";
import type { Vec3, Color4 } from "../../math/types.js";

// Contextual source ids (Babylon.js `NodeParticleContextualSources`).
const CTX_POSITION = 0x0001;
const CTX_AGE = 0x0003;
const CTX_LIFETIME = 0x0004;
const CTX_COLOR = 0x0005;
const CTX_SCALED_DIRECTION = 0x0006;
const CTX_SCALED_COLOR_STEP = 0x0017;

/** Type of a source handled by makeContextualGetter. */
export function commonContextualType(source: number): number {
    if (source === CTX_AGE || source === CTX_LIFETIME) {
        return TYPE_FLOAT;
    }
    return source === CTX_COLOR || source === CTX_SCALED_COLOR_STEP ? TYPE_COLOR4 : TYPE_VECTOR3;
}

/** Build a scratch-backed Color4 getter for four component columns. */
export function color4Getter(r: Float32Array, g: Float32Array, b: Float32Array, a: Float32Array): NpeGetter {
    const scratch: Color4 = { r: 0, g: 0, b: 0, a: 0 };
    return (i) => {
        scratch.r = r[i]!;
        scratch.g = g[i]!;
        scratch.b = b[i]!;
        scratch.a = a[i]!;
        return scratch;
    };
}

/** Build a common contextual getter, or null when the source belongs to the lazy contextual extension. */
export function makeContextualGetter(buffer: ParticleBuffer, system: ParticleSystem, source: number): NpeGetter | null {
    switch (source) {
        case CTX_AGE: {
            const age = buffer.age;
            return (i) => age[i]!;
        }
        case CTX_LIFETIME: {
            const lifeTime = buffer.lifeTime;
            return (i) => lifeTime[i]!;
        }
        case CTX_POSITION: {
            const x = buffer.posX;
            const y = buffer.posY;
            const z = buffer.posZ;
            const s: Vec3 = { x: 0, y: 0, z: 0 };
            return (i) => {
                s.x = x[i]!;
                s.y = y[i]!;
                s.z = z[i]!;
                return s;
            };
        }
        case CTX_SCALED_DIRECTION: {
            const x = buffer.dirX;
            const y = buffer.dirY;
            const z = buffer.dirZ;
            const s: Vec3 = { x: 0, y: 0, z: 0 };
            // Uses the per-particle clamped step (Babylon.js `_directionScale`).
            return (i) => {
                const k = system._scaledStep;
                s.x = x[i]! * k;
                s.y = y[i]! * k;
                s.z = z[i]! * k;
                return s;
            };
        }
        case CTX_COLOR:
            return color4Getter(buffer.colorR, buffer.colorG, buffer.colorB, buffer.colorA);
        case CTX_SCALED_COLOR_STEP: {
            const r = buffer.colorStepR;
            const g = buffer.colorStepG;
            const b = buffer.colorStepB;
            const a = buffer.colorStepA;
            const s: Color4 = { r: 0, g: 0, b: 0, a: 0 };
            // Uses the unclamped system step (Babylon.js `_scaledUpdateSpeed`).
            return (i) => {
                const k = system._scaledUpdateSpeed;
                s.r = r[i]! * k;
                s.g = g[i]! * k;
                s.b = b[i]! * k;
                s.a = a[i]! * k;
                return s;
            };
        }
        default:
            return null;
    }
}
