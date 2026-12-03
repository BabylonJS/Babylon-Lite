import { F32, I32, U32 } from "../engine/typed-arrays.js";
import type { Mat4 } from "../math/types.js";
import type { EffectUniformField, EffectWrapper } from "./effect-renderer.js";
import { _getEffectWrapperState } from "./effect-renderer.js";

type FieldType = EffectUniformField["type"];
type FieldData = Float32Array<ArrayBuffer> | Int32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;

interface NamedField {
    type: FieldType;
    count: number | undefined;
    slot: number;
    offset: number;
    stride: number;
    data?: FieldData;
}

// Natural WGSL alignment and size in bytes. Arrays add uniform-address-space alignment below.
const memberLayout = {
    f32: [4, 4],
    i32: [4, 4],
    u32: [4, 4],
    vec2f: [8, 8],
    vec3f: [16, 12],
    vec4f: [16, 16],
    mat3x3f: [16, 48],
    mat4x4f: [16, 64],
} as const;

let layouts: WeakMap<EffectWrapper, Map<string, NamedField>> | undefined;

function align(value: number, alignment: number): number {
    return Math.ceil(value / alignment) * alignment;
}

function fieldLayout(wrapper: EffectWrapper): Map<string, NamedField> {
    const cache = (layouts ??= new WeakMap());
    const known = cache.get(wrapper);
    if (known) {
        return known;
    }

    const fields = new Map<string, NamedField>();
    const slots = _getEffectWrapperState(wrapper)._uniforms;
    for (let slot = 0; slot < slots.length; slot++) {
        const { layout, byteLength } = slots[slot]!;
        let offset = 0;
        let maxAlignment = 4;
        for (const { name, type, count } of layout.fields ?? []) {
            if (!name || fields.has(name)) {
                throw new Error(`Effect "${wrapper.name}": empty or duplicate uniform field name "${name}".`);
            }
            if (count !== undefined && (!Number.isSafeInteger(count) || count < 1)) {
                throw new RangeError(`Effect "${wrapper.name}": invalid uniform array count for "${name}".`);
            }
            const [alignment, size] = memberLayout[type];
            const requiredAlignment = count === undefined ? alignment : 16;
            const stride = count === undefined ? size : align(size, 16);
            maxAlignment = Math.max(requiredAlignment, maxAlignment);
            offset = align(offset, requiredAlignment);
            fields.set(name, { type, count, slot, offset, stride });
            offset += stride * (count ?? 1);
        }
        const requiredSize = align(offset, maxAlignment);
        if (requiredSize > byteLength) {
            throw new RangeError(`Effect "${wrapper.name}": uniform binding ${layout.binding} needs ${requiredSize} bytes for its named fields (has ${byteLength}).`);
        }
    }
    cache.set(wrapper, fields);
    return fields;
}

function getField(wrapper: EffectWrapper, name: string, type: FieldType, array: boolean): NamedField {
    const field = fieldLayout(wrapper).get(name);
    if (!field || !_getEffectWrapperState(wrapper)._uniforms[field.slot]) {
        throw new Error(`Effect "${wrapper.name}": unknown uniform field "${name}".`);
    }
    if ((field.count !== undefined) !== array || (field.type !== type && !(type === "i32" && field.type === "u32"))) {
        throw new TypeError(`Effect "${wrapper.name}": uniform field "${name}" is not ${type}${array ? "[]" : ""}.`);
    }
    return field;
}

function scratch(field: NamedField): FieldData {
    const length = (field.stride / 4) * (field.count ?? 1);
    return (field.data ??= field.type === "i32" ? new I32(length) : field.type === "u32" ? new U32(length) : new F32(length));
}

function upload(wrapper: EffectWrapper, field: NamedField, data: FieldData, words: number): void {
    const { _engine, _uniforms } = _getEffectWrapperState(wrapper);
    _engine._device.queue.writeBuffer(_uniforms[field.slot]!.buffer, field.offset, data.buffer, 0, words * 4);
}

function writeComponents(wrapper: EffectWrapper, name: string, type: FieldType, x: number, y?: number, z?: number, w?: number): void {
    const field = getField(wrapper, name, type, false);
    const data = scratch(field);
    data[0] = x;
    if (data.length >= 2) {
        data[1] = y!;
    }
    if (data.length >= 3) {
        data[2] = z!;
    }
    if (data.length === 4) {
        data[3] = w!;
    }
    upload(wrapper, field, data, data.length);
}

function writeArray(wrapper: EffectWrapper, name: string, type: FieldType, width: number, values: ArrayLike<number>): void {
    const field = getField(wrapper, name, type, true);
    const length = values.length;
    if (!Number.isSafeInteger(length) || length < 0 || length % width !== 0 || length > field.count! * width) {
        throw new RangeError(`Effect "${wrapper.name}": invalid value count for uniform array "${name}".`);
    }
    if (length === 0) {
        return;
    }
    const data = scratch(field);
    const stride = field.stride / 4;
    let dest = 0;
    for (let i = 0; i < length; i += width, dest += stride) {
        for (let j = 0; j < width; j++) {
            data[dest + j] = values[i + j]!;
        }
    }
    upload(wrapper, field, data, dest - stride + width);
}

function writeMatrix(wrapper: EffectWrapper, name: string, size: 3 | 4, matrix: ArrayLike<number>): void {
    const field = getField(wrapper, name, size === 3 ? "mat3x3f" : "mat4x4f", false);
    if (matrix.length !== size * size) {
        throw new RangeError(`Effect "${wrapper.name}": uniform field "${name}" needs ${size * size} matrix values.`);
    }
    const data = scratch(field);
    for (let column = 0; column < size; column++) {
        for (let row = 0; row < size; row++) {
            data[column * 4 + row] = matrix[column * size + row]!;
        }
    }
    upload(wrapper, field, data, data.length);
}

/** Write a named `f32` uniform. */
export function setEffectFloat(wrapper: EffectWrapper, name: string, x: number): void {
    writeComponents(wrapper, name, "f32", x);
}

/** Write a named `vec2f` uniform. */
export function setEffectFloat2(wrapper: EffectWrapper, name: string, x: number, y: number): void {
    writeComponents(wrapper, name, "vec2f", x, y);
}

/** Write a named `vec3f` uniform. */
export function setEffectFloat3(wrapper: EffectWrapper, name: string, x: number, y: number, z: number): void {
    writeComponents(wrapper, name, "vec3f", x, y, z);
}

/** Write a named `vec4f` uniform. */
export function setEffectFloat4(wrapper: EffectWrapper, name: string, x: number, y: number, z: number, w: number): void {
    writeComponents(wrapper, name, "vec4f", x, y, z, w);
}

/** Write a named `i32` or `u32` uniform. */
export function setEffectInt(wrapper: EffectWrapper, name: string, x: number): void {
    writeComponents(wrapper, name, "i32", x);
}

/** Write a 2D vector to a named `vec2f` uniform. */
export function setEffectVector2(wrapper: EffectWrapper, name: string, v: { x: number; y: number }): void {
    setEffectFloat2(wrapper, name, v.x, v.y);
}

/** Write RGB components to a named `vec3f` uniform. */
export function setEffectColor3(wrapper: EffectWrapper, name: string, c: { r: number; g: number; b: number }): void {
    setEffectFloat3(wrapper, name, c.r, c.g, c.b);
}

/** Write RGBA components to a named `vec4f` uniform. */
export function setEffectColor4(wrapper: EffectWrapper, name: string, c: { r: number; g: number; b: number; a: number }): void {
    setEffectFloat4(wrapper, name, c.r, c.g, c.b, c.a);
}

/** Write 16 column-major values to a named `mat4x4f` uniform. */
export function setEffectMatrix(wrapper: EffectWrapper, name: string, matrix: Mat4 | ArrayLike<number>): void {
    writeMatrix(wrapper, name, 4, matrix);
}

/** Write 9 column-major values to a named `mat3x3f` uniform, padding each column. */
export function setEffectMatrix3x3(wrapper: EffectWrapper, name: string, matrix: ArrayLike<number>): void {
    writeMatrix(wrapper, name, 3, matrix);
}

/** Write a tightly packed prefix of a named, 16-byte-strided `f32` array. */
export function setEffectFloatArray(wrapper: EffectWrapper, name: string, values: ArrayLike<number>): void {
    writeArray(wrapper, name, "f32", 1, values);
}

/** Write a tightly packed prefix of a named `vec2f` array. */
export function setEffectFloatArray2(wrapper: EffectWrapper, name: string, values: ArrayLike<number>): void {
    writeArray(wrapper, name, "vec2f", 2, values);
}

/** Write a tightly packed prefix of a named `vec3f` array. */
export function setEffectFloatArray3(wrapper: EffectWrapper, name: string, values: ArrayLike<number>): void {
    writeArray(wrapper, name, "vec3f", 3, values);
}

/** Write a tightly packed prefix of a named `vec4f` array. */
export function setEffectFloatArray4(wrapper: EffectWrapper, name: string, values: ArrayLike<number>): void {
    writeArray(wrapper, name, "vec4f", 4, values);
}

/** Write a tightly packed prefix of a named, 16-byte-strided `i32` or `u32` array. */
export function setEffectIntArray(wrapper: EffectWrapper, name: string, values: ArrayLike<number>): void {
    writeArray(wrapper, name, "i32", 1, values);
}
