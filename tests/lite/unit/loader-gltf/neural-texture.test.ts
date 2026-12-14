import { describe, expect, it } from "vitest";
import { prepareExtMaterials } from "../../../../packages/babylon-lite/src/loader-gltf/animation-pointer-ext.js";
import { resolveAnimationPointer, type PointerMaterial } from "../../../../packages/babylon-lite/src/loader-gltf/animation-pointer.js";
import { applySpecGlossOcclusion } from "../../../../packages/babylon-lite/src/loader-gltf/gltf-spec-gloss-occlusion.js";
import { validateNeuralTexture, validateNeuralTextureOptions } from "../../../../packages/babylon-lite/src/loader-gltf/neural-types.js";
import type { NeuralTextureOptions } from "../../../../packages/babylon-lite/src/loader-gltf/neural-types.js";
import { packNeuralWeights } from "../../../../packages/babylon-lite/src/loader-gltf/neural-weights.js";
import {
    neuralBakedColorFragment,
    neuralBakedOrmFragment,
    neuralRuntimeFragment,
    registerNeuralPbrFragment,
} from "../../../../packages/babylon-lite/src/material/pbr/fragments/neural-texture-fragment.js";
import * as specGlossWgsl from "../../../../packages/babylon-lite/src/material/pbr/fragments/pbr-spec-gloss-wgsl.js";
import { createPbrComposer } from "../../../../packages/babylon-lite/src/material/pbr/pbr-compose.js";
import { _computePbrMaterialFeatures, _registerPbrExt, type PbrExt } from "../../../../packages/babylon-lite/src/material/pbr/pbr-flags.js";
import { createPbrMaterial, type PbrMaterialProps } from "../../../../packages/babylon-lite/src/material/pbr/pbr-material.js";
import { _writeMaterialData } from "../../../../packages/babylon-lite/src/material/pbr/pbr-renderable.js";
import { pbrPluginExt, registerPbrPlugins } from "../../../../packages/babylon-lite/src/material/plugin/pbr-plugin-bridge.js";
import { buildPluginFragment } from "../../../../packages/babylon-lite/src/material/plugin/plugin-bridge-shared.js";
import type { MaterialPlugin } from "../../../../packages/babylon-lite/src/material/plugin/material-plugin.js";
import type { Texture2D } from "../../../../packages/babylon-lite/src/texture/texture-2d.js";
import type { EngineContext } from "../../../../packages/babylon-lite/src/engine/engine.js";
import type { ComposedShader } from "../../../../packages/babylon-lite/src/shader/fragment-types.js";
import { wgsl } from "../../../../packages/babylon-lite/src/shader/wgsl.js";
import { pbrParallaxOcclusionExt } from "../../../../packages/babylon-lite/src/material/pbr/fragments/parallax-occlusion-fragment.js";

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
    const extensions: PbrExt[] = [];
    registerNeuralPbrFragment((extension) => extensions.push(extension));

    it("keeps native bindings out of ordinary plugin bridges and resolves each material's resources at bind time", () => {
        const extension = extensions[0]!;
        const firstResource = {} as GPUTextureView;
        const secondResource = {} as GPUTextureView;
        const plugin: MaterialPlugin = {
            name: "neural:test-layout",
            _pbrShader: {
                _bindings: [{ _name: "latent", _type: { _kind: "texture", _textureType: "texture_2d<f32>" }, _visibility: 2 }],
                _bind(entries, binding) {
                    entries.push({ binding, resource: firstResource });
                    return binding + 1;
                },
            },
        };
        expect(buildPluginFragment([plugin], 1)._fragment._bindings).toBeUndefined();
        const first: Partial<PbrMaterialProps> = { plugins: [plugin] };
        const second: Partial<PbrMaterialProps> = {
            plugins: [
                {
                    ...plugin,
                    _pbrShader: {
                        ...plugin._pbrShader!,
                        _bind(entries, binding) {
                            entries.push({ binding, resource: secondResource });
                            return binding + 1;
                        },
                    },
                },
            ],
        };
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

    it("writes the current strength when occlusion changes after shader preparation", () => {
        const extension = extensions[0]!;
        const definition = validateNeuralTexture(v4Payload())!;
        const material = { plugins: [neuralRuntimeFragment(definition, [], false, undefined, "f32", {})], occlusionStrength: 0.25 };
        pbrPluginExt.detect!(material);
        extension.detect!(material);
        const data = new Float32Array(4);
        const offsets = new Map([["ntOcclusionStrength", 8]]);
        extension.writeUbo!(data, material, offsets);
        expect(data[2]).toBe(0.25);
        material.occlusionStrength = 0;
        extension.writeUbo!(data, material, offsets);
        expect(data[2]).toBe(0);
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

    it("decodes spec-gloss before its factor and applies only one occlusion strength", () => {
        const payload = validateNeuralTexture(v4Payload())!;
        const definition = {
            ...payload,
            outputs: { ...payload.outputs, specular: [0, 1, 2], glossiness: [6] },
        };
        const source =
            "let baseColorSample=textureSample(baseColorTexture,baseColorSampler,input.uv);let orm=textureSample(ormTexture,ormSampler,input.uv).rgb;let occlusion=mix(1.0,orm.r,material.occlusionStrength);let specGloss=textureSample(specGlossTexture,specGlossSampler,input.uv)*material.specGlossFactors;";

        const runtime = neuralRuntimeFragment(definition, [], false, undefined, "f32", {});
        const runtimeCode = runtime._pbrShader!._patch!(shader(source))._fragmentWGSL;
        expect(runtimeCode).toMatch(/let occlusion=mix\(1\.0,nt\[\d+\],material\.ntOcclusionStrength\);/);
        expect(runtimeCode).not.toContain("material.occlusionStrength");
        expect(runtimeCode).toMatch(/let specGloss=ntGamma\(vec4f\([^;]+\)\)\*material.specGlossFactors;/);

        const bakedColor = neuralBakedColorFragment(definition);
        const bakedColorCode = bakedColor._pbrShader!._patch!(shader(source))._fragmentWGSL;
        expect(bakedColorCode).toContain("ntGamma(textureSample(specGlossTexture,specGlossSampler,input.uv))*material.specGlossFactors");

        const texture = {} as Texture2D;
        const bakedOrm = neuralBakedOrmFragment(texture, true);
        const bakedOrmCode = bakedOrm._pbrShader!._patch!(shader(source))._fragmentWGSL;
        expect(bakedOrmCode).toContain("let occlusion=mix(1.0,textureSample(ntBakedOrm,ntBakedOrmSampler,input.uv).r,material.ntOcclusionStrength);");
        expect(bakedOrmCode).not.toContain("material.occlusionStrength");
    });

    it.each([
        ["baked", "fractional"],
        ["runtime", "fractional"],
        ["baked", "animated"],
        ["runtime", "animated"],
    ])("preserves %s specular color with conventional %s AO in the composed shader", async (mode, ao) => {
        const payload = v4Payload();
        const definition = validateNeuralTexture({
            ...payload,
            channels: payload.channels.slice(0, 4),
            network: { ...payload.network, outputs: 4, layers: [...payload.network.layers.slice(0, 2), { in: 64, inStride: 64, out: 4 }] },
            weights: { ...payload.weights, byteLength: 19208 },
            outputs: { specular: [0, 3], glossiness: [3, 1] },
            replacedSlots: ["KHR_materials_pbrSpecularGlossiness.specularGlossinessTexture"],
        })!;
        const texture = { view: {} } as Texture2D;
        const strength = ao === "animated" ? 1 : 0.375;
        const material = createPbrMaterial();
        await applySpecGlossOcclusion(material, texture, strength);
        material.specGlossTexture = texture;
        material.plugins = [
            mode === "baked"
                ? neuralBakedColorFragment(definition)
                : neuralRuntimeFragment(
                      definition,
                      definition.latentTextures.map(() => texture),
                      false,
                      texture,
                      "f32",
                      {}
                  ),
        ];
        registerPbrPlugins(_registerPbrExt);
        _registerPbrExt(extensions[0]!);

        const pointer = "/materials/0/occlusionTexture/strength";
        const materials = [material as unknown as PointerMaterial];
        if (ao === "animated") {
            const seed = await prepareExtMaterials({
                materials: [{ occlusionTexture: { strength } }],
                animations: [{ channels: [{ target: { extensions: { KHR_animation_pointer: { pointer } } } }] }],
            });
            seed(materials);
        }

        const compose = createPbrComposer({
            _singleLightWGSL: "",
            _getSingleLightBlock: null,
            _multiLightWGSL: "",
            _multiLightLoop: "",
            _fogHelper: "",
            _fogBlock: "",
            _createPbrTemplateExt: null,
            _flatNormalWgsl: "",
            _specGloss: specGlossWgsl,
            _createPbrShadowFragment: null,
            _shadowLights: [],
            _createThinInstanceFragment: null,
        });
        const { features, features2 } = _computePbrMaterialFeatures(material);
        const composed = compose(features, features2, 0, 0, 0, "", "", undefined, "", 0, material._pi);
        const code = composed._fragmentWGSL.replace(/\s+/g, "");
        expect(code).toContain("varocclusion=mix(1.0,orm.r,material.occlusionStrength);");
        expect(code).toContain(mode === "baked" ? "varspecGloss=ntGamma(textureSample(specGlossTexture,specGlossSampler,input.uv));" : "varspecGloss=ntGamma(vec4f(");
        expect(code.match(/varcolorF0=[^;]+;/g)).toEqual(["varcolorF0=specGloss.rgb;"]);

        const spec = composed._materialUboSpec!;
        const data = new Float32Array(spec._totalBytes / 4);
        const offset = spec._offsets.get("occlusionStrength")! / 4;
        _writeMaterialData(data, material, spec);
        expect(data[offset]).toBe(strength);
        if (ao === "animated") {
            const animation = resolveAnimationPointer(pointer, { nodes: [], materials })!;
            animation.writer(new Float32Array([0.25]), 0);
            _writeMaterialData(data, material, spec);
            expect(data[offset]).toBe(0.25);
        }
    });

    it.each([true, false])("uses parallax-displaced UVs whichever shader patch runs first (parallax first: %s)", (parallaxFirst) => {
        const definition = validateNeuralTexture(v4Payload())!;
        const source = shader(
            "@fragment fn fs() { let baseColorSample=textureSample(baseColorTexture,baseColorSampler,input.uv);let orm=textureSample(ormTexture,ormSampler,input.uv).rgb;let occlusion=orm.r; }"
        );
        const bits = pbrParallaxOcclusionExt.detect!({ _parallaxOcclusion: {} });
        const parallax = pbrParallaxOcclusionExt.frag!({
            _features: bits.f,
            _features2: bits.f2,
            _meshFeatures: 0,
            _hasIbl: false,
            _hasAnyNormal: false,
            _hasSpecularAA: false,
        })!._pc!;
        const runtime = neuralRuntimeFragment(definition, [], false, undefined, "f32", {})._pbrShader!._patch!;
        const runtimeCode = (parallaxFirst ? runtime(parallax(source)) : parallax(runtime(source)))._fragmentWGSL;
        expect(runtimeCode).toContain("ntSample(input.uv+dpdx(input.uv)*parallaxScreenOffset.x+dpdy(input.uv)*parallaxScreenOffset.y,input.clipPos.xy)");
        expect(runtimeCode).toContain("let baseColorSample=ntGamma(");
        expect(runtimeCode).toMatch(/let orm=vec3f\(parallaxSample\(ormTexture,ormSampler,input\.uv,parallaxScreenOffset\)\.r,/);
        const baked = neuralBakedColorFragment(definition)._pbrShader!._patch!;
        const bakedCode = (parallaxFirst ? baked(parallax(source)) : parallax(baked(source)))._fragmentWGSL;
        expect(bakedCode).toContain("ntGamma(parallaxSample(baseColorTexture,baseColorSampler,input.uv,parallaxScreenOffset))");
        const bakedOrm = neuralBakedOrmFragment({} as Texture2D, true)._pbrShader!._patch!;
        const bakedOrmCode = (parallaxFirst ? bakedOrm(parallax(source)) : parallax(bakedOrm(source)))._fragmentWGSL;
        expect(bakedOrmCode).toContain("parallaxSample(ntBakedOrm,ntBakedOrmSampler,input.uv,parallaxScreenOffset).r");
    });

    it("validates the combined mesh and shadow fragment bindings against the device limits", () => {
        const definition = validateNeuralTexture(v4Payload())!;
        const source = {
            ...shader("let baseColorSample=textureSample(baseColorTexture,baseColorSampler,input.uv);"),
            _meshBGLDescriptor: {
                entries: [
                    { binding: 0, visibility: 2, texture: {} },
                    { binding: 1, visibility: 2, sampler: {} },
                ],
            },
            _shadowBGLDescriptor: { entries: [{ binding: 0, visibility: 2, texture: {} }] },
        };
        const runtime = neuralRuntimeFragment(definition, [], false, undefined, "f32", {}, { maxSampledTexturesPerShaderStage: 1, maxSamplersPerShaderStage: 1 });
        expect(() => runtime._pbrShader!._patch!(source)).toThrow("fragment needs 2 sampled textures and 1 samplers; device limits are 1 and 1");
    });
});
