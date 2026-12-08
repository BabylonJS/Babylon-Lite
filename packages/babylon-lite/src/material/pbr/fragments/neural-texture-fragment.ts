import type { NeuralTextureDefinition, NeuralTextureOptions } from "../../../loader-gltf/neural-types.js";
import { NEURAL_NORMAL_WGSL, neuralColor, neuralComponent, neuralDecoderWgsl, neuralFilterWgsl } from "../../../loader-gltf/neural-shader.js";
import type { BindingDecl, ComposedShader } from "../../../shader/fragment-types.js";
import { wgsl } from "../../../shader/wgsl.js";
import type { Texture2D } from "../../../texture/texture-2d.js";
import type { MaterialPlugin } from "../../plugin/material-plugin.js";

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

function runtimePatch(
    shader: ComposedShader,
    precision: Precision,
    base: string | undefined,
    spec: string | undefined,
    emissive: string | undefined,
    normal: string | undefined,
    mr: readonly [string, string] | undefined,
    occlusion: string | undefined
): ComposedShader {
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
}

/** Add the shared decoder at the ordinary PBR sample sites, before factors and alpha tests. */
export function neuralRuntimeFragment(
    definition: NeuralTextureDefinition,
    textures: readonly Texture2D[],
    legacySampler: GPUSampler | undefined,
    weight: Texture2D | Float32Array<ArrayBuffer> | undefined,
    precision: Precision,
    options: NeuralTextureOptions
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
    const spec = outputs.specular ? `ntGamma(${neuralColor(definition, "specular")})` : undefined;
    const emissive = outputs.emissive ? `ntGamma(${neuralColor(definition, "emissive")})` : undefined;
    const normal = outputs.normal ? `ntNormal(vec2f(${neuralComponent(definition, "normal")},${neuralComponent(definition, "normal", 1)}))` : undefined;
    const mr = outputs.metallic ? ([neuralComponent(definition, "roughness"), neuralComponent(definition, "metallic")] as const) : undefined;
    const occlusion = outputs.occlusion ? neuralComponent(definition, "occlusion") : undefined;
    const helper = `${neuralDecoderWgsl(definition, mode, precision)}${neuralFilterWgsl(definition, options)}${normal ? NEURAL_NORMAL_WGSL : ""}${base || spec || emissive ? NEURAL_COLOR_WGSL : ""}`;
    return {
        name: "neural-texture",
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
            _key: JSON.stringify([precision, mode, base, spec, emissive, normal, mr, occlusion]),
            _bindings: bindings,
            _resources: resources,
            _patch: (shader) => runtimePatch(shader, precision, base, spec, emissive, normal, mr, occlusion),
        },
    };
}

/** Match Babylon's gamma-space neural outputs, including filtering before the power decode. */
export function neuralBakedColorFragment(definition: NeuralTextureDefinition): MaterialPlugin {
    const outputs = definition.outputs;
    const slots = [outputs.baseColor || outputs.diffuse ? "baseColorTexture" : "", outputs.specular ? "specGlossTexture" : "", outputs.emissive ? "emissiveTexture" : ""].filter(
        Boolean
    );
    return {
        name: "neural-texture-color",
        getCustomCode: (stage) => (stage === "fragment" ? { CUSTOM_FRAGMENT_DEFINITIONS: NEURAL_COLOR_WGSL } : null),
        _pbrShader: {
            _key: slots.join(","),
            _bindings: [],
            _resources: [],
            _patch(shader) {
                let code: string = shader._fragmentWGSL;
                for (const slot of slots) {
                    code = sampleCode(code, slot, (sample) => `ntGamma(${sample})`);
                }
                return { ...shader, _fragmentWGSL: wgsl`${code}` };
            },
        },
    };
}

/** When only one part of ORM is encoded, keep the ordinary texture for the other part. */
export function neuralBakedOrmFragment(texture: Texture2D, occlusion: boolean): MaterialPlugin {
    return {
        name: "neural-texture-orm",
        getActiveTextures: occlusion ? undefined : (out) => out.push(texture),
        _pbrShader: {
            _key: occlusion ? "occlusion" : "roughness-metallic",
            _bindings: [
                { _name: "ntBakedOrm", _type: { _kind: "texture", _textureType: "texture_2d<f32>" }, _visibility: 2 },
                { _name: "ntBakedOrmSampler", _type: { _kind: "sampler", _samplerType: "sampler" }, _visibility: 2 },
            ],
            _resources: [texture.view, texture.sampler],
            _patch(shader) {
                const sample = "textureSample(ntBakedOrm,ntBakedOrmSampler,input.uv)";
                const code = occlusion ? occlusionSample(shader._fragmentWGSL, `${sample}.r`) : ormSample(shader._fragmentWGSL, (original) => `vec3f(${original}.r,${sample}.gb)`);
                return { ...shader, _fragmentWGSL: wgsl`${code}` };
            },
        },
    };
}
