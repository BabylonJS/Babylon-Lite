import { describe, expect, it } from "vitest";
import { validateNeuralTexture, validateNeuralTextureOptions } from "../../../../packages/babylon-lite/src/loader-gltf/neural-types.js";
import type { NeuralTextureMaterialFactors, NeuralTextureOptions } from "../../../../packages/babylon-lite/src/loader-gltf/neural-types.js";
import { packNeuralWeights } from "../../../../packages/babylon-lite/src/loader-gltf/neural-weights.js";
import {
    neuralBakedColorFragment,
    neuralBakedOrmFragment,
    neuralRuntimeFragment,
    registerNeuralPbrFragment,
} from "../../../../packages/babylon-lite/src/material/pbr/fragments/neural-texture-fragment.js";
import type { PbrExt } from "../../../../packages/babylon-lite/src/material/pbr/pbr-flags.js";
import type { PbrMaterialProps } from "../../../../packages/babylon-lite/src/material/pbr/pbr-material.js";
import { pbrPluginExt } from "../../../../packages/babylon-lite/src/material/plugin/pbr-plugin-bridge.js";
import { buildPluginFragment } from "../../../../packages/babylon-lite/src/material/plugin/plugin-bridge-shared.js";
import type { MaterialPlugin } from "../../../../packages/babylon-lite/src/material/plugin/material-plugin.js";
import type { Texture2D } from "../../../../packages/babylon-lite/src/texture/texture-2d.js";
import type { EngineContext } from "../../../../packages/babylon-lite/src/engine/engine.js";
import type { ComposedShader } from "../../../../packages/babylon-lite/src/shader/fragment-types.js";
import { wgsl } from "../../../../packages/babylon-lite/src/shader/wgsl.js";

function shader(fragmentWGSL: string): ComposedShader {
    return {
        _vertexWGSL: wgsl``,
        _fragmentWGSL: wgsl`${fragmentWGSL}`,
        _meshBGLDescriptor: { entries: [] },
        _shadowBGLDescriptor: null,
        _vertexBufferLayouts: [],
        _meshUboSpec: { _totalBytes: 0, _offsets: new Map(), _structBody: "" },
        _fragmentKey: "",
    };
}

function v4Payload() {
    return {
        version: 1,
        codec: "babylon-ntc-v4",
        resolution: [32, 32],
        mipCount: 6,
        levels: 2,
        grids: [
            { bits: 4, channels: 12, resolution: [8, 8], sampling: "concat2x2", textures: [0, 1] },
            { bits: 4, channels: 16, resolution: [4, 4], sampling: "bilinear", textures: [2, 3] },
        ],
        latentTextures: [0, 1, 2, 3].map((index) => ({ index })),
        network: {
            inputs: 77,
            hidden: [64, 64],
            outputs: 7,
            activation: "hardgelu",
            inputLayout: ["grid0", "grid1", "posenc", "lod"],
            positionalEncoding: { type: "triangle", periods: [8, 4, 2] },
            weightFormat: "float16",
            layers: [
                { in: 77, inStride: 80, out: 64 },
                { in: 64, inStride: 64, out: 64 },
                { in: 64, inStride: 64, out: 7 },
            ],
        },
        channels: [...[0, 1, 2, 3, 4, 5].map((net) => ({ net, activation: "sigmoid" })), { const: 1 }, { net: 6, activation: "sigmoid" }, { const: 0 }],
        outputs: { baseColor: [0, 4], normal: [4, 2], occlusion: [6, 1], roughness: [7, 1], metallic: [8, 1] },
        replacedSlots: ["baseColorTexture", "normalTexture", "occlusionTexture", "metallicRoughnessTexture"],
        weights: { bufferView: 3, byteLength: 19598 },
    };
}

describe("glTF neural texture payload", () => {
    it("keeps native bindings out of ordinary plugin bridges and resolves each material's resources at bind time", () => {
        const extensions: PbrExt[] = [];
        registerNeuralPbrFragment((extension) => extensions.push(extension));
        const extension = extensions[0]!;
        const firstResource = {} as GPUTextureView;
        const secondResource = {} as GPUTextureView;
        const plugin: MaterialPlugin = {
            name: "neural:test-layout",
            _pbrShader: {
                _bindings: [{ _name: "latent", _type: { _kind: "texture", _textureType: "texture_2d<f32>" }, _visibility: 2 }],
                _resources: [firstResource],
            },
        };
        expect(buildPluginFragment([plugin], 1)._fragment._bindings).toBeUndefined();
        const first: Partial<PbrMaterialProps> = { plugins: [plugin] };
        const second: Partial<PbrMaterialProps> = { plugins: [{ ...plugin, _pbrShader: { ...plugin._pbrShader!, _resources: [secondResource] } }] };
        for (const material of [first, second]) {
            pbrPluginExt.detect!(material);
            extension.detect!(material);
        }
        expect(first._pi).toBe(second._pi);
        const context = {
            _features: 0,
            _features2: 0,
            _meshFeatures: 0,
            _hasIbl: false,
            _hasAnyNormal: false,
            _hasSpecularAA: false,
        };
        expect(extension.frag!({ ...context, _pi: first._pi })?._bindings).toEqual(plugin._pbrShader!._bindings);
        expect(extension.frag!({ ...context, _pi: 0 })).toBeNull();
        const entries: GPUBindGroupEntry[] = [];
        expect(extension.bind!({ ...context, _material: second, _engine: {} as EngineContext }, entries, 7)).toBe(8);
        expect(entries).toEqual([{ binding: 7, resource: secondResource }]);
    });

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
        const payload = v4Payload();
        expect(validateNeuralTexture({ version: 1, codec: "babylon-ntc-v3" })).toBeNull();
        expect(validateNeuralTexture({ ...payload, version: 2 })).toBeNull();
        expect(validateNeuralTexture({ ...payload, network: { ...payload.network, activation: "relu" } })).toBeNull();
        expect(() => validateNeuralTexture({ ...payload, levels: 1 })).toThrow("levels");
        expect(() => validateNeuralTexture({ ...payload, outputs: { ...payload.outputs, normal: [3, 2] } })).toThrow("outputs.normal");
    });

    it("reads little-endian, view-relative v4 rows and bias values matching the CLI fixture", () => {
        const def = validateNeuralTexture(v4Payload())!;
        const weights = new DataView(new ArrayBuffer(def.weights.byteLength + 9), 9);
        weights.setUint16(76 * 2, 0x24f2, true);
        weights.setUint16(80 * 2, 0xa5ba, true);
        weights.setUint16(64 * 80 * 2, 0xb3dd, true);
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

    it("applies occlusion and specular-glossiness factors to neural samples in both decode modes", () => {
        const payload = validateNeuralTexture(v4Payload())!;
        const definition = {
            ...payload,
            outputs: { ...payload.outputs, specular: [0, 1, 2], glossiness: [6] },
        };
        const factors: NeuralTextureMaterialFactors = { occlusionStrength: 0.6, specularFactor: [0.5, 0.6, 0.7], glossinessFactor: 0.25 };
        const source =
            "let baseColorSample=textureSample(baseColorTexture,baseColorSampler,input.uv);let orm=textureSample(ormTexture,ormSampler,input.uv).rgb;let occlusion=orm.r;let specGloss=textureSample(specGlossTexture,specGlossSampler,input.uv);";

        const runtime = neuralRuntimeFragment(definition, [], undefined, undefined, "f32", {}, factors);
        const runtimeCode = runtime._pbrShader!._patch!(shader(source))._fragmentWGSL;
        const runtimeHelper = runtime.getCustomCode!("fragment")!.CUSTOM_FRAGMENT_DEFINITIONS!;
        expect(runtimeCode).toContain("mix(1.0,");
        expect(runtimeCode).toContain("ntSpecGloss(vec4f(");
        expect(runtimeHelper).toContain("vec3f(0.5,0.6,0.7)");
        expect(runtimeHelper).toContain("linear.a*0.25");

        const otherFactors = { ...factors, glossinessFactor: 0.5 };
        expect(neuralRuntimeFragment(definition, [], undefined, undefined, "f32", {}, otherFactors).name).not.toBe(runtime.name);

        const bakedColor = neuralBakedColorFragment(definition, factors);
        const bakedColorCode = bakedColor._pbrShader!._patch!(shader(source))._fragmentWGSL;
        expect(bakedColorCode).toContain("ntSpecGloss(textureSample(specGlossTexture");
        expect(bakedColor.getCustomCode!("fragment")!.CUSTOM_FRAGMENT_DEFINITIONS).toContain("linear.a*0.25");
        expect(neuralBakedColorFragment(definition, otherFactors).name).not.toBe(bakedColor.name);

        const texture = {} as Texture2D;
        const bakedOrm = neuralBakedOrmFragment(texture, true, 0.6);
        const bakedOrmCode = bakedOrm._pbrShader!._patch!(shader(source))._fragmentWGSL;
        expect(bakedOrmCode).toContain("mix(1.0,textureSample(ntBakedOrm");
        expect(neuralBakedOrmFragment(texture, true, 0.5).name).not.toBe(bakedOrm.name);
    });
});
