import type { NeuralTextureDefinition, NeuralTextureMaterialFactors, NeuralTextureOptions } from "../../../loader-gltf/neural-types.js";
import { NEURAL_NORMAL_WGSL, neuralColor, neuralComponent, neuralDecoderWgsl, neuralFilterWgsl } from "../../../loader-gltf/neural-shader.js";
import type { BindingDecl, ShaderFragment } from "../../../shader/fragment-types.js";
import { wgsl } from "../../../shader/wgsl.js";
import type { Texture2D } from "../../../texture/texture-2d.js";
import type { MaterialPlugin } from "../../plugin/material-plugin.js";
import type { PbrExt } from "../pbr-flags.js";
import type { PbrMaterialProps } from "../pbr-material.js";

type Precision = "f32" | "f16";

const NEURAL_COLOR_WGSL = `
fn ntGamma(value:vec4f)->vec4f {
return vec4f(pow(value.rgb,vec3f(2.2)),value.a);
}`;

function textureBinding(name: string): BindingDecl {
    return { _name: name, _type: { _kind: "texture", _textureType: "texture_2d<f32>", _sampleType: "unfilterable-float" }, _visibility: 2 };
}

function sampleCode(code: string, texture: string, replacement: string | ((original: string) => string)): string {
    const sample = new RegExp(`textureSample\\s*\\(\\s*${texture}\\s*,\\s*\\w+\\s*,\\s*[\\w.]+\\s*\\)`, "g");
    return code.replace(sample, (original) => (typeof replacement === "string" ? replacement : replacement(original)));
}

function ormSample(code: string, replacement: (original: string) => string): string {
    return code.replace(/(\blet\s+orm\s*=\s*)(textureSample\(\s*ormTexture\s*,\s*\w+\s*,\s*[\w.]+\s*\))\.rgb/g, (_, left: string, original: string) => {
        return `${left}${replacement(original)}`;
    });
}

function occlusionSample(code: string, replacement: string): string {
    // The independent-UV branches live in the reflectance and UV-transform fragments.
    return code.replace(/\borm\.r\b|textureSample\(\s*(?:occlusionTexture|ormTexture)\s*,\s*\w+\s*,\s*(?:input\.uv2|occlUV)\s*\)\.r\b/g, replacement);
}

function scaledOcclusion(sample: string, strength: number): string {
    return strength === 1 ? sample : `mix(1.0,${sample},${strength})`;
}

function specGlossHelper(factors: NeuralTextureMaterialFactors): string {
    const specular = factors.specularFactor ?? [1, 1, 1];
    const glossiness = factors.glossinessFactor ?? 1;
    if (specular.every((factor) => factor === 1) && glossiness === 1) {
        return "";
    }
    return `fn ntSpecGloss(value:vec4f)->vec4f {
let linear=ntGamma(value);
return vec4f(linear.rgb*vec3f(${specular.join(",")}),linear.a*${glossiness});
}`;
}

function specGlossFactorKey(factors: NeuralTextureMaterialFactors): string {
    const specular = factors.specularFactor ?? [1, 1, 1];
    const glossiness = factors.glossinessFactor ?? 1;
    return specular.every((factor) => factor === 1) && glossiness === 1 ? "" : JSON.stringify([specular, glossiness]);
}

function specGlossSample(sample: string, factors: NeuralTextureMaterialFactors): string {
    return specGlossHelper(factors) ? `ntSpecGloss(${sample})` : `ntGamma(${sample})`;
}

function runtimePatch(
    precision: Precision,
    base: string | undefined,
    spec: string | undefined,
    emissive: string | undefined,
    normal: string | undefined,
    mr: readonly [string, string] | undefined,
    occlusion: string | undefined
): NonNullable<ShaderFragment["_pc"]> {
    return (shader) => {
        let code: string = shader._fragmentWGSL;
        const start = /\blet\s+baseColorSample\s*=/;
        if (!start.test(code)) {
            throw new Error("Neural PBR fragment: missing base material sample site");
        }
        code = code.replace(start, (site) => `let nt=ntSample(input.uv,input.clipPos.xy);${site}`);
        if (base) {
            code = sampleCode(code, "baseColorTexture", base);
        }
        if (spec) {
            code = sampleCode(code, "specGlossTexture", spec);
        }
        if (emissive) {
            code = sampleCode(code, "emissiveTexture", emissive);
        }
        if (normal) {
            code = sampleCode(code, "normalTexture", normal);
        }
        if (mr) {
            code = ormSample(code, (sample) => `vec3f(${occlusion ?? `${sample}.r`},${mr[0]},${mr[1]})`);
        }
        if (occlusion) {
            code = occlusionSample(code, occlusion);
        }
        return { ...shader, _fragmentWGSL: wgsl`${precision === "f16" ? "enable f16;" : ""}${code}` };
    };
}

let registered = false;

/** Install native contributions only after a neural material is loaded. */
export function registerNeuralPbrFragment(register: (extension: PbrExt) => void): void {
    if (registered) {
        return;
    }
    const fragments = new Map<number, ShaderFragment>();
    register({
        id: "zz-neural-texture",
        phase: "fragment",
        detect(material) {
            const pbr = material as PbrMaterialProps;
            const native = pbr._preparedPlugins?.flatMap((plugin) => (plugin._pbrShader ? [plugin._pbrShader] : []));
            const index = pbr._pi;
            if (index && native?.length && !fragments.has(index)) {
                const patches = native.flatMap((shader) => (shader._patch ? [shader._patch] : []));
                fragments.set(index, {
                    _id: "zz-neural-texture",
                    _bindings: native.flatMap((shader) => shader._bindings),
                    _pc: (shader) => patches.reduce((result, patch) => patch(result), shader),
                });
            }
            return { f: 0, f2: 0 };
        },
        frag: (context) => fragments.get(context._pi ?? 0) ?? null,
        bind(context, entries, binding) {
            for (const plugin of (context._material as PbrMaterialProps)._preparedPlugins ?? []) {
                for (const resource of plugin._pbrShader?._resources ?? []) {
                    entries.push({ binding: binding++, resource });
                }
            }
            return binding;
        },
    });
    registered = true;
}

/** Add the shared decoder at the ordinary PBR sample sites, before factors and alpha tests. */
export function neuralRuntimeFragment(
    definition: NeuralTextureDefinition,
    textures: readonly Texture2D[],
    legacySampler: GPUSampler | undefined,
    weight: Texture2D | Float32Array<ArrayBuffer> | undefined,
    precision: Precision,
    options: NeuralTextureOptions,
    factors: NeuralTextureMaterialFactors = {}
): MaterialPlugin {
    const outputs = definition.outputs;
    const uniformWeights = weight instanceof Float32Array ? weight : undefined;
    const mode = uniformWeights ? "uniform" : "texture";
    const bindings = textures.map((_, i) => textureBinding(`ntLatent${i}`));
    const resources: GPUBindingResource[] = textures.map((t) => t.view);
    const managed = [...textures];
    if (legacySampler) {
        bindings.push({ _name: "ntLatentSampler", _type: { _kind: "sampler", _samplerType: "sampler" }, _visibility: 2 });
        // Legacy latent reads are hardware bilinear.
        for (let i = 0; i < textures.length; i++) {
            bindings[i] = { ...bindings[i]!, _type: { _kind: "texture", _textureType: "texture_2d<f32>" } };
        }
        resources.push(legacySampler);
    }
    if (weight && "view" in weight) {
        bindings.push(textureBinding("ntWeights"));
        resources.push(weight.view);
        managed.push(weight);
    }
    const baseGroup = outputs.diffuse ? "diffuse" : outputs.baseColor ? "baseColor" : undefined;
    const base = baseGroup ? `ntGamma(${neuralColor(definition, baseGroup)})` : undefined;
    const spec = outputs.specular ? specGlossSample(neuralColor(definition, "specular"), factors) : undefined;
    const emissive = outputs.emissive ? `ntGamma(${neuralColor(definition, "emissive")})` : undefined;
    const normal = outputs.normal ? `ntNormal(vec2f(${neuralComponent(definition, "normal")},${neuralComponent(definition, "normal", 1)}))` : undefined;
    const mr = outputs.metallic ? ([neuralComponent(definition, "roughness"), neuralComponent(definition, "metallic")] as const) : undefined;
    const occlusion = outputs.occlusion ? scaledOcclusion(neuralComponent(definition, "occlusion"), factors.occlusionStrength ?? 1) : undefined;
    const helper = `${neuralDecoderWgsl(definition, mode, precision)}${neuralFilterWgsl(definition, options)}${normal ? NEURAL_NORMAL_WGSL : ""}${base || spec || emissive ? NEURAL_COLOR_WGSL : ""}${spec ? specGlossHelper(factors) : ""}`;
    return {
        name: `neural-texture:${JSON.stringify([precision, mode, base, spec, emissive, normal, mr, occlusion, specGlossFactorKey(factors)])}`,
        getCustomCode: (stage) => (stage === "fragment" ? { CUSTOM_FRAGMENT_DEFINITIONS: helper } : null),
        getUniforms: uniformWeights ? () => ({ ubo: [{ name: "ntWeights", type: `array<vec4<u32>, ${uniformWeights.length / 4}>` }] }) : undefined,
        writeUbo: uniformWeights
            ? (data, offsets) => {
                  const offset = offsets.get("ntWeights");
                  if (offset !== undefined) {
                      data.set(uniformWeights, offset / 4);
                  }
              }
            : undefined,
        getActiveTextures: (out) => out.push(...managed),
        _pbrShader: {
            _bindings: bindings,
            _resources: resources,
            _patch: runtimePatch(precision, base, spec, emissive, normal, mr, occlusion),
        },
    };
}

/** Match Babylon's gamma-space neural outputs, including filtering before the power decode. */
export function neuralBakedColorFragment(definition: NeuralTextureDefinition, factors: NeuralTextureMaterialFactors = {}): MaterialPlugin {
    const outputs = definition.outputs;
    const slots = [outputs.baseColor || outputs.diffuse ? "baseColorTexture" : "", outputs.specular ? "specGlossTexture" : "", outputs.emissive ? "emissiveTexture" : ""].filter(
        Boolean
    );
    const helper = `${NEURAL_COLOR_WGSL}${outputs.specular ? specGlossHelper(factors) : ""}`;
    return {
        name: `neural-texture-color:${slots.join(",")}${outputs.specular ? `:${specGlossFactorKey(factors)}` : ""}`,
        getCustomCode: (stage) => (stage === "fragment" ? { CUSTOM_FRAGMENT_DEFINITIONS: helper } : null),
        _pbrShader: {
            _bindings: [],
            _resources: [],
            _patch(shader) {
                let code: string = shader._fragmentWGSL;
                for (const slot of slots) {
                    code = sampleCode(code, slot, (sample) => (slot === "specGlossTexture" ? specGlossSample(sample, factors) : `ntGamma(${sample})`));
                }
                return { ...shader, _fragmentWGSL: wgsl`${code}` };
            },
        },
    };
}

function bakedOrmPatch(occlusion: boolean, strength: number): NonNullable<ShaderFragment["_pc"]> {
    return (shader) => {
        const sample = "textureSample(ntBakedOrm,ntBakedOrmSampler,input.uv)";
        const code = occlusion
            ? occlusionSample(shader._fragmentWGSL, scaledOcclusion(`${sample}.r`, strength))
            : ormSample(shader._fragmentWGSL, (original) => `vec3f(${original}.r,${sample}.gb)`);
        return { ...shader, _fragmentWGSL: wgsl`${code}` };
    };
}

/** When only one part of ORM is encoded, keep the ordinary texture for the other part. */
export function neuralBakedOrmFragment(texture: Texture2D, occlusion: boolean, strength = 1): MaterialPlugin {
    return {
        name: `neural-texture-orm:${occlusion ? "occlusion" : "roughness-metallic"}${occlusion && strength !== 1 ? `:${strength}` : ""}`,
        getActiveTextures: occlusion ? undefined : (out) => out.push(texture),
        _pbrShader: {
            _bindings: [
                { _name: "ntBakedOrm", _type: { _kind: "texture", _textureType: "texture_2d<f32>" }, _visibility: 2 },
                { _name: "ntBakedOrmSampler", _type: { _kind: "sampler", _samplerType: "sampler" }, _visibility: 2 },
            ],
            _resources: [texture.view, texture.sampler],
            _patch: bakedOrmPatch(occlusion, strength),
        },
    };
}
