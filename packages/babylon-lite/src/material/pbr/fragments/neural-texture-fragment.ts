import type { NeuralTextureDefinition, NeuralTextureOptions } from "../../../loader-gltf/neural-types.js";
import { NEURAL_NORMAL_WGSL, neuralColor, neuralComponent, neuralDecoderWgsl, neuralFilterWgsl } from "../../../loader-gltf/neural-shader.js";
import type { BindingDecl, ComposedShader, ShaderFragment, UboField } from "../../../shader/fragment-types.js";
import { wgsl } from "../../../shader/wgsl.js";
import type { Texture2D } from "../../../texture/texture-2d.js";
import type { MaterialPlugin } from "../../plugin/material-plugin.js";
import type { PbrExt } from "../pbr-flags.js";
import type { PbrMaterialProps } from "../pbr-material.js";

type Precision = "f32" | "f16";
type SampleLimits = Pick<GPUSupportedLimits, "maxSampledTexturesPerShaderStage" | "maxSamplersPerShaderStage">;

const NEURAL_COLOR_WGSL = `
fn ntGamma(value:vec4f)->vec4f {
return vec4f(pow(value.rgb,vec3f(2.2)),value.a);
}`;
const AO_FIELDS: readonly UboField[] = [{ _name: "ntOcclusionStrength", _type: "f32" }];

function textureBinding(name: string): BindingDecl {
    return { _name: name, _type: { _kind: "texture", _textureType: "texture_2d<f32>", _sampleType: "unfilterable-float" }, _visibility: 2 };
}

function samplePattern(texture: string): string {
    return `(?:textureSample|parallaxSample)\\s*\\(\\s*${texture}\\s*,\\s*\\w+\\s*,\\s*[\\w.]+\\s*(?:,\\s*parallaxScreenOffset\\s*)?\\)`;
}

function sampleCode(code: string, texture: string, replacement: string | ((original: string) => string)): string {
    const sample = new RegExp(samplePattern(texture), "g");
    return code.replace(sample, (original) => (typeof replacement === "string" ? replacement : replacement(original)));
}

function ormSample(code: string, replacement: (original: string) => string): string {
    return code.replace(new RegExp(`(\\blet\\s+orm\\s*=\\s*)(${samplePattern("ormTexture")})\\.rgb`, "g"), (_, left: string, original: string) => {
        return `${left}${replacement(original)}`;
    });
}

function occlusionSample(code: string, replacement: string): string {
    // Replace the full contribution so reflectance and animation-pointer variants never mix twice.
    return code.replace(/(\b(?:var|let)\s+occlusion\s*=\s*)[^;]+;/, (_, left: string) => `${left}mix(1.0,${replacement},material.ntOcclusionStrength);`);
}

function validateLayout(shader: ComposedShader, limits: SampleLimits): void {
    // The scene group contains uniforms only. Environment and shadows contribute to these groups.
    let textures = 0;
    let samplers = 0;
    for (const layout of [shader._meshBGLDescriptor, shader._shadowBGLDescriptor]) {
        for (const entry of layout?.entries ?? []) {
            if (entry.visibility & 2) {
                textures += Number(!!entry.texture);
                samplers += Number(!!entry.sampler);
            }
        }
    }
    if (textures > limits.maxSampledTexturesPerShaderStage || samplers > limits.maxSamplersPerShaderStage) {
        throw new Error(
            `BABYLON_materials_neural_texture PBR: fragment needs ${textures} sampled textures and ${samplers} samplers; device limits are ${limits.maxSampledTexturesPerShaderStage} and ${limits.maxSamplersPerShaderStage}`
        );
    }
}

function limitsKey(limits?: SampleLimits): string {
    return limits ? `:${limits.maxSampledTexturesPerShaderStage}:${limits.maxSamplersPerShaderStage}` : "";
}

function runtimePatch(
    precision: Precision,
    base: string | undefined,
    spec: string | undefined,
    emissive: string | undefined,
    normal: string | undefined,
    mr: readonly [string, string] | undefined,
    occlusion: string | undefined,
    limits?: SampleLimits
): NonNullable<ShaderFragment["_pc"]> {
    return (shader) => {
        if (limits) {
            validateLayout(shader, limits);
        }
        let code: string = shader._fragmentWGSL;
        const start = /\blet\s+baseColorSample\s*=/;
        if (!start.test(code)) {
            throw new Error("Neural PBR fragment: missing base material sample site");
        }
        const uv = shader._parallaxOffset ? displacedNeuralUV(shader._parallaxOffset) : "input.uv";
        code = code.replace(start, (site) => `let nt=ntSample(${uv},input.clipPos.xy);${site}`);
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
            code = ormSample(code, (sample) => `vec3f(${sample}.r,${mr[0]},${mr[1]})`);
        }
        if (occlusion) {
            code = occlusionSample(code, occlusion);
        }
        return {
            ...shader,
            _afterParallax: addParallaxPatch(shader, (source, offset) => source.replace(/\bntSample\(input\.uv,/, `ntSample(${displacedNeuralUV(offset)},`)),
            _fragmentWGSL: wgsl`${precision === "f16" ? "enable f16;" : ""}${code}`,
        };
    };
}

function displacedNeuralUV(offset: string): string {
    return `input.uv+dpdx(input.uv)*${offset}.x+dpdy(input.uv)*${offset}.y`;
}

function addParallaxPatch(shader: ComposedShader, patch: (source: string, offset: string) => string): ComposedShader["_afterParallax"] {
    if (shader._parallaxOffset) {
        return shader._afterParallax;
    }
    return (composed, offset) => {
        const prior = shader._afterParallax?.(composed, offset) ?? composed;
        return { ...prior, _fragmentWGSL: wgsl`${patch(prior._fragmentWGSL, offset)}` };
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
            const index = pbr._pi;
            if (index && !fragments.has(index)) {
                const native = pbr._preparedPlugins?.flatMap((plugin) => (plugin._pbrShader ? [plugin._pbrShader] : []));
                if (native?.length) {
                    const patches = native.flatMap((shader) => (shader._patch ? [shader._patch] : []));
                    const bindings = native.flatMap((shader) => shader._bindings);
                    fragments.set(index, {
                        _id: "zz-neural-texture",
                        _bindings: bindings,
                        _uboFields: native.flatMap((shader) => shader._uboFields ?? []),
                        _pc: (shader) => patches.reduce((patched, patch) => patch(patched), shader),
                    });
                }
            }
            return { f: 0, f2: 0 };
        },
        frag: (context) => fragments.get(context._pi ?? 0) ?? null,
        writeUbo(data, material, offsets) {
            const offset = offsets.get("ntOcclusionStrength");
            if (offset !== undefined) {
                data[offset / 4] = (material as PbrMaterialProps).occlusionStrength ?? 1;
            }
        },
        bind(context, entries, binding) {
            for (const plugin of (context._material as PbrMaterialProps)._preparedPlugins ?? []) {
                binding = plugin._pbrShader?._bind?.(entries, binding) ?? binding;
            }
            return binding;
        },
        textures(material, out) {
            const pbr = material as PbrMaterialProps;
            // A glTF variant leases its decoder inputs even before its first renderable.
            if (!pbr._preparedPlugins) {
                for (const plugin of pbr.plugins ?? []) {
                    if (plugin._pbrShader && plugin.isEnabled !== false) {
                        plugin.getActiveTextures?.(out);
                    }
                }
            }
        },
    });
    registered = true;
}

/** Add the shared decoder at the ordinary PBR sample sites, before factors and alpha tests. */
export function neuralRuntimeFragment(
    definition: NeuralTextureDefinition,
    textures: readonly Texture2D[],
    legacy: boolean,
    weight: Texture2D | Float32Array<ArrayBuffer> | undefined,
    precision: Precision,
    options: NeuralTextureOptions,
    limits?: SampleLimits
): MaterialPlugin {
    const outputs = definition.outputs;
    const uniformWeights = weight instanceof Float32Array ? weight : undefined;
    const mode = uniformWeights ? "uniform" : "texture";
    const bindings = textures.map((_, i) => textureBinding(`ntLatent${i}`));
    if (legacy) {
        bindings.push({ _name: "ntLatentSampler", _type: { _kind: "sampler", _samplerType: "sampler" }, _visibility: 2 });
        // Legacy latent reads are hardware bilinear.
        for (let i = 0; i < textures.length; i++) {
            bindings[i] = { ...bindings[i]!, _type: { _kind: "texture", _textureType: "texture_2d<f32>" } };
        }
    }
    const weightTexture = weight && "view" in weight ? weight : undefined;
    if (weightTexture) {
        bindings.push(textureBinding("ntWeights"));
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
        name: `neural-texture:${JSON.stringify([precision, mode, base, spec, emissive, normal, mr, occlusion])}${limitsKey(limits)}`,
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
        getActiveTextures(out) {
            out.push(...textures);
            if (weightTexture) {
                out.push(weightTexture);
            }
        },
        _pbrShader: {
            _bindings: bindings,
            _uboFields: occlusion ? AO_FIELDS : undefined,
            _bind(entries, binding) {
                for (const texture of textures) {
                    entries.push({ binding: binding++, resource: texture.view });
                }
                if (legacy) {
                    entries.push({ binding: binding++, resource: textures[0]!.sampler });
                }
                if (weightTexture) {
                    entries.push({ binding: binding++, resource: weightTexture.view });
                }
                return binding;
            },
            _patch: runtimePatch(precision, base, spec, emissive, normal, mr, occlusion, limits),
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
        name: `neural-texture-color:${slots.join(",")}`,
        getCustomCode: (stage) => (stage === "fragment" ? { CUSTOM_FRAGMENT_DEFINITIONS: NEURAL_COLOR_WGSL } : null),
        _pbrShader: {
            _bindings: [],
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

const BAKED_ORM_SAMPLE = "textureSample(ntBakedOrm,ntBakedOrmSampler,input.uv)";

function parallaxBakedOrmSample(offset: string): string {
    return `parallaxSample(ntBakedOrm,ntBakedOrmSampler,input.uv,${offset})`;
}

function bakedOrmPatch(occlusion: boolean, limits?: SampleLimits): NonNullable<ShaderFragment["_pc"]> {
    return (shader) => {
        if (limits) {
            validateLayout(shader, limits);
        }
        const sample = shader._parallaxOffset ? parallaxBakedOrmSample(shader._parallaxOffset) : BAKED_ORM_SAMPLE;
        const code = occlusion ? occlusionSample(shader._fragmentWGSL, `${sample}.r`) : ormSample(shader._fragmentWGSL, (original) => `vec3f(${original}.r,${sample}.gb)`);
        return {
            ...shader,
            _afterParallax: addParallaxPatch(shader, (source, offset) => source.replaceAll(BAKED_ORM_SAMPLE, parallaxBakedOrmSample(offset))),
            _fragmentWGSL: wgsl`${code}`,
        };
    };
}

/** When only one part of ORM is encoded, keep the ordinary texture for the other part. */
export function neuralBakedOrmFragment(texture: Texture2D, occlusion: boolean, limits?: SampleLimits): MaterialPlugin {
    return {
        name: `neural-texture-orm:${occlusion ? "occlusion" : "roughness-metallic"}${limitsKey(limits)}`,
        getActiveTextures: occlusion ? undefined : (out) => out.push(texture),
        _pbrShader: {
            _bindings: [
                { _name: "ntBakedOrm", _type: { _kind: "texture", _textureType: "texture_2d<f32>" }, _visibility: 2 },
                { _name: "ntBakedOrmSampler", _type: { _kind: "sampler", _samplerType: "sampler" }, _visibility: 2 },
            ],
            _uboFields: occlusion ? AO_FIELDS : undefined,
            _bind(entries, binding) {
                entries.push({ binding: binding++, resource: texture.view }, { binding: binding++, resource: texture.sampler });
                return binding;
            },
            _patch: bakedOrmPatch(occlusion, limits),
        },
    };
}
