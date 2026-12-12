import type { NeuralTextureDefinition } from "./neural-types.js";

/** Weight rows padded to vec4, then a padded vector of biases, for every layer. */
export function packNeuralWeights(def: NeuralTextureDefinition, source: DataView): Float32Array<ArrayBuffer> {
    if (source.byteLength !== def.weights.byteLength) {
        throw new Error(`BABYLON_materials_neural_texture: expected ${def.weights.byteLength} weight bytes, got ${source.byteLength}`);
    }
    if (!def.network.outputs) {
        return new Float32Array(0);
    }
    const half = def.codec === "babylon-ntc-v4";
    function read(index: number): number {
        if (!half) {
            return source.getFloat32(index * 4, true);
        }
        const word = source.getUint16(index * 2, true);
        const exp = (word >> 10) & 31;
        const fraction = word & 1023;
        const magnitude = exp === 0 ? fraction * 2 ** -24 : exp === 31 ? (fraction ? NaN : Infinity) : (1024 + fraction) * 2 ** (exp - 25);
        return word & 0x8000 ? -magnitude : magnitude;
    }
    const result = new Float32Array(def.network.layers.reduce((size, l) => size + l.inStride * l.out + Math.ceil(l.out / 4) * 4, 0));
    let start = 0;
    let dst = 0;
    for (const layer of def.network.layers) {
        for (let o = 0; o < layer.out; o++) {
            for (let i = 0; i < layer.in; i++) {
                result[dst + i] = read(start + (half ? o * layer.inStride + i : i * layer.out + o));
            }
            dst += layer.inStride;
        }
        start += (half ? layer.inStride : layer.in) * layer.out;
        for (let o = 0; o < layer.out; o++) {
            result[dst + o] = read(start + o);
        }
        dst += Math.ceil(layer.out / 4) * 4;
        start += layer.out;
    }
    if (result.some((weight) => !Number.isFinite(weight))) {
        throw new Error("BABYLON_materials_neural_texture: non-finite weight");
    }
    return result;
}

export const NEURAL_WEIGHT_TEXTURE_WIDTH = 256;
