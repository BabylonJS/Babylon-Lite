/**
 * Per-particle value and step types for the data-oriented particle runtime.
 *
 * A "value" in the node graph is read per particle by index. Scalars return a number; vectors and colours
 * return a reused scratch object (never a fresh allocation), so consumers must copy the result immediately.
 * This keeps the value graph allocation-free without giving up its generality.
 */
import type { Vec2, Vec3, Color4 } from "../../math/types.js";

/** CPU-readable RGBA texture content used by texture-driven particle updates. */
export interface NpeTextureContent {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8ClampedArray;
}

/** Static texture source passed between texture-valued NPE blocks. */
export interface NpeTextureValue {
    readonly url: string;
    readonly invertY: boolean;
    /** @internal Lazily populated only when a CPU texture consumer is present. */
    _content?: Promise<NpeTextureContent | null>;
    /** @internal Decoded once for synchronous template replay. Null records an unavailable map. */
    _pixels?: NpeTextureContent | null;
}

/** Scalar, vector, or colour value used by arithmetic particle blocks. */
export type NpeValue = number | Vec3 | Color4 | Vec2;

export function numberOr(value: unknown, fallback: number): number {
    return typeof value === "number" ? value : fallback;
}

export const TYPE_INT = 0x0001;
export const TYPE_FLOAT = 0x0002;
export const TYPE_VECTOR2 = 0x0004;
export const TYPE_VECTOR3 = 0x0008;
export const TYPE_COLOR4 = 0x0080;

/** Input blocks use numeric type tags; unconnected sockets use Babylon.js class names. */
export function literalType(tag: string | undefined): number {
    switch (tag) {
        case "BABYLON.Vector2":
            return TYPE_VECTOR2;
        case "BABYLON.Vector3":
            return TYPE_VECTOR3;
        case "BABYLON.Color4":
            return TYPE_COLOR4;
        default:
            return TYPE_FLOAT;
    }
}

export function parseNpeComponents(type: number, values: readonly number[]): Vec2 | Vec3 | Color4 | undefined {
    switch (type) {
        case TYPE_VECTOR2:
            return { x: values[0] ?? 0, y: values[1] ?? 0 };
        case TYPE_VECTOR3:
            return { x: values[0] ?? 0, y: values[1] ?? 0, z: values[2] ?? 0 };
        case TYPE_COLOR4:
            return { r: values[0] ?? 0, g: values[1] ?? 0, b: values[2] ?? 0, a: values[3] ?? 1 };
    }
}

/**
 * Reads a value for particle `i`. Scalars return a number; vectors and colours return a REUSED scratch
 * object (never a fresh allocation), so consumers must copy the result immediately. This keeps the value
 * graph allocation-free without giving up its generality.
 */
export type NpeGetter = (i: number) => NpeValue;

/** Reads a scalar value for particle `i`. */
export type ScalarGetter = (i: number) => number;
/** Reads a vector value for particle `i`; the returned {@link Vec3} is a reused scratch — copy on read. */
export type Vec3Getter = (i: number) => Vec3;
/** Reads a colour value for particle `i`; the returned {@link Color4} is a reused scratch — copy on read. */
export type Color4Getter = (i: number) => Color4;

/** A per-particle step (creation or update): reads and writes the buffer's columns for particle `i`. */
export type ParticleStep = (i: number) => void;
