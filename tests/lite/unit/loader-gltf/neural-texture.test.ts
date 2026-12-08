import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateNeuralTexture, validateNeuralTextureOptions } from "../../../../packages/babylon-lite/src/loader-gltf/neural-types.js";
import type { NeuralTextureOptions } from "../../../../packages/babylon-lite/src/loader-gltf/neural-types.js";
import { packNeuralWeights } from "../../../../packages/babylon-lite/src/loader-gltf/neural-weights.js";

function golden() {
    const bytes = readFileSync(new URL("../fixtures/neural-v4/synth_const/case.glb", import.meta.url));
    const jsonBytes = bytes.readUInt32LE(12);
    const json = JSON.parse(bytes.toString("utf8", 20, 20 + jsonBytes));
    const payload = json.materials[0].extensions.BABYLON_materials_neural_texture;
    const { byteOffset, byteLength } = json.bufferViews[payload.weights.bufferView];
    return { payload, weights: new DataView(bytes.buffer, bytes.byteOffset + 28 + jsonBytes + byteOffset, byteLength) };
}

describe("glTF neural texture payload", () => {
    it.each([
        ["lodBias", NaN],
        ["lodBias", "2"],
        ["lodBias", 1e100],
        ["runtimeFilter", "linear"],
        ["runtimeWeights", null],
        ["runtimePrecision", "fp16"],
        ["bakeMips", "auto"],
        ["decodeInShader", 1],
    ])("rejects invalid %s controls from JavaScript", (name, value) => {
        expect(() => validateNeuralTextureOptions({ [name]: value } as NeuralTextureOptions)).toThrow(`invalid ${name} option`);
    });

    it("distinguishes unsupported codecs and network layouts from inconsistent known metadata", () => {
        const { payload } = golden();
        expect(validateNeuralTexture({ version: 1, codec: "babylon-ntc-v3" })).toBeNull();
        expect(validateNeuralTexture({ ...payload, version: 2 })).toBeNull();
        expect(validateNeuralTexture({ ...payload, network: { ...payload.network, activation: "relu" } })).toBeNull();
        expect(() => validateNeuralTexture({ ...payload, levels: 1 })).toThrow("levels");
        expect(() => validateNeuralTexture({ ...payload, outputs: { ...payload.outputs, normal: [3, 2] } })).toThrow("outputs.normal");
    });

    it("reads little-endian, view-relative v4 rows and bias values matching the CLI fixture", () => {
        const { payload, weights } = golden();
        const def = validateNeuralTexture(payload)!;
        const packed = packNeuralWeights(def, weights);
        // The CLI fixture's weights_l0.f32 has 77 actual inputs per row, without the half-buffer padding.
        expect(packed[76]).toBeCloseTo(0.01931763, 7);
        expect(packed[80]).toBeCloseTo(-0.02236938, 7);
        expect(packed[64 * 80]).toBeCloseTo(-0.2457275, 7);
        expect(() => packNeuralWeights(def, new DataView(weights.buffer, weights.byteOffset, weights.byteLength - 2))).toThrow("weight bytes");
    });

    it("normalizes legacy index lists vs ranges and transposes the input-major legacy matrices", () => {
        const legacy = {
            version: 1,
            codec: "babylon-ntc-v1",
            resolution: [256, 128],
            hiResolution: [64, 32],
            loResolution: [16, 8],
            latentChannels: 8,
            latentTextures: [{ index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }],
            weights: { bufferView: 7, componentType: 5126, count: 2153 },
            network: { inputs: 24, hidden: [32, 32], outputs: 9, activation: "relu", positionalEncoding: { frequencies: [1, 2], scale: "hiResolution" } },
            replacedSlots: ["baseColorTexture"],
            outputs: { baseColor: [2, 1, 0, 3] },
        };
        const v1 = validateNeuralTexture(legacy)!;
        const v2 = validateNeuralTexture({
            ...legacy,
            codec: "babylon-ntc-v2",
            weights: { ...legacy.weights, count: 1988 },
            network: { ...legacy.network, outputs: 4 },
            outputs: { baseColor: [0, 4] },
        })!;
        expect(v1.outputs.baseColor).toEqual([2, 1, 0, 3]);
        expect(v2.outputs.baseColor).toEqual([0, 1, 2, 3]);
        const weights = new DataView(new ArrayBuffer(v2.weights.byteLength + 9), 9);
        weights.setFloat32((2 * 32 + 5) * 4, 0.625, true);
        weights.setFloat32((24 * 32 + 5) * 4, -0.125, true);
        const data = packNeuralWeights(v2, weights);
        expect(data[5 * 24 + 2]).toBe(0.625);
        expect(data[24 * 32 + 5]).toBe(-0.125);
    });
});
