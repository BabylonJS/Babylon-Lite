import type { EngineContext } from "../engine/engine.js";
import { TU } from "../engine/gpu-flags.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import type { Texture2D } from "../texture/texture-2d.js";
import { recordMipmaps } from "../texture/generate-mipmaps.js";
import { NEURAL_NORMAL_WGSL, neuralColor, neuralComponent, neuralDecoderWgsl } from "./neural-shader.js";
import type { NeuralTextureDefinition } from "./neural-types.js";

type OutputSlot = "baseColorTexture" | "normalTexture" | "ormTexture" | "emissiveTexture" | "specGlossTexture" | "occlusionTexture";
type Output = { readonly slot: OutputSlot; readonly expression: string; readonly gamma?: boolean };

export function neuralOutputs(def: NeuralTextureDefinition): Output[] {
    const out: Output[] = [];
    const channels = def.outputs;
    if (channels.baseColor || channels.diffuse) {
        out.push({ slot: "baseColorTexture", expression: neuralColor(def, channels.diffuse ? "diffuse" : "baseColor"), gamma: true });
    }
    if (channels.normal) {
        out.push({ slot: "normalTexture", expression: `ntNormal(vec2f(${neuralComponent(def, "normal")},${neuralComponent(def, "normal", 1)}))` });
    }
    if (channels.occlusion || channels.metallic) {
        out.push({
            slot: channels.metallic ? "ormTexture" : "occlusionTexture",
            expression: `vec4f(${neuralComponent(def, "occlusion")},${neuralComponent(def, "roughness")},${neuralComponent(def, "metallic")},1.0)`,
        });
    }
    if (channels.emissive) {
        out.push({ slot: "emissiveTexture", expression: neuralColor(def, "emissive"), gamma: true });
    }
    if (channels.specular) {
        out.push({ slot: "specGlossTexture", expression: neuralColor(def, "specular"), gamma: true });
    }
    return out;
}

export async function bakeNeuralTextures(
    engine: EngineContext,
    def: NeuralTextureDefinition,
    latents: readonly Texture2D[],
    legacySampler: GPUSampler | undefined,
    weights: Texture2D | undefined,
    sampler: GPUSampler,
    mips: "generate" | "neural",
    outputs: readonly Output[]
): Promise<Partial<PbrMaterialProps>> {
    const device = engine._device;
    const neuralMips = !!def.grids && mips === "neural";
    const [width, height] = def.resolution;
    const params: GPUBindingResource[] = latents.map((t) => t.view);
    const decl = latents.map((_, i) => `@group(0) @binding(${i}) var ntLatent${i}:texture_2d<f32>;`);
    if (legacySampler) {
        decl.push(`@group(0) @binding(${params.length}) var ntLatentSampler:sampler;`);
        params.push(legacySampler);
    }
    if (weights) {
        decl.push(`@group(0) @binding(${params.length}) var ntWeights:texture_2d<f32>;`);
        params.push(weights.view);
    }
    // Baseline WebGPU guarantees only four storage textures per stage.
    if (outputs.length > device.limits.maxStorageTexturesPerShaderStage) {
        const props = await bakeNeuralTextures(engine, def, latents, legacySampler, weights, sampler, mips, outputs.slice(0, device.limits.maxStorageTexturesPerShaderStage));
        try {
            return {
                ...props,
                ...(await bakeNeuralTextures(engine, def, latents, legacySampler, weights, sampler, mips, outputs.slice(device.limits.maxStorageTexturesPerShaderStage))),
            };
        } catch (error) {
            for (const output of outputs) {
                props[output.slot]?.texture.destroy();
            }
            throw error;
        }
    }
    const stores = outputs.map((output, i) => `textureStore(ntOut${i},vec2i(id.xy),${output.expression});`).join("");
    decl.push(...outputs.map((_, i) => `@group(0) @binding(${params.length + i}) var ntOut${i}:texture_storage_2d<rgba8unorm,write>;`));
    const module = device.createShaderModule({
        label: "neural-texture-bake",
        code: `
${decl.join("\n")}
${neuralDecoderWgsl(def, "texture", "f32")}
${def.outputs.normal ? NEURAL_NORMAL_WGSL : ""}
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id:vec3u) {
let size=textureDimensions(ntOut0);
if(any(id.xy>=size)){return;}
${def.grids ? `let m=firstLeadingBit(max(ntSize.x,ntSize.y))-i32(firstLeadingBit(max(size.x,size.y)));let nt=ntDecode(vec2i(id.xy),m);` : "let nt=ntDecode((vec2f(id.xy)+0.5)/vec2f(size));"}
${stores}
}`,
    });
    const entries: GPUBindGroupLayoutEntry[] = params.map((_, binding) =>
        legacySampler && binding === latents.length
            ? { binding, visibility: 4, sampler: { type: "filtering" } }
            : { binding, visibility: 4, texture: { sampleType: legacySampler && binding < latents.length ? "float" : "unfilterable-float" } }
    );
    for (const [i] of outputs.entries()) {
        entries.push({ binding: params.length + i, visibility: 4, storageTexture: { access: "write-only", format: "rgba8unorm" } });
    }
    const layout = device.createBindGroupLayout({ entries });
    const pipeline = await device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        compute: { module, entryPoint: "main" },
    });
    const props: Partial<PbrMaterialProps> = {};
    device.pushErrorScope("validation");
    try {
        const encoder = device.createCommandEncoder({ label: "neural-texture-bake" });
        for (const output of outputs) {
            const texture = device.createTexture({
                label: `neural-${output.slot}`,
                size: { width, height },
                format: "rgba8unorm",
                mipLevelCount: def.mipCount,
                usage: TU.TEXTURE_BINDING | TU.STORAGE_BINDING | TU.RENDER_ATTACHMENT | TU.COPY_SRC,
            });
            props[output.slot] = {
                texture,
                view: texture.createView({ usage: TU.TEXTURE_BINDING }),
                sampler,
                width,
                height,
            };
        }
        for (let mip = 0; mip < (neuralMips ? def.mipCount : 1); mip++) {
            const bindings = params.concat(outputs.map((o) => props[o.slot]!.texture.createView({ baseMipLevel: mip, mipLevelCount: 1, usage: TU.STORAGE_BINDING })));
            const group = device.createBindGroup({ layout, entries: bindings.map((resource, binding) => ({ resource, binding })) });
            const pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group);
            pass.dispatchWorkgroups(Math.ceil(Math.max(1, width >> mip) / 8), Math.ceil(Math.max(1, height >> mip) / 8));
            pass.end();
        }
        if (!neuralMips) {
            for (const output of outputs) {
                const texture = props[output.slot]!.texture;
                recordMipmaps(engine, texture, encoder);
            }
        }
        device.queue.submit([encoder.finish()]);
    } catch (error) {
        await device.popErrorScope();
        for (const output of outputs) {
            props[output.slot]?.texture.destroy();
        }
        throw error;
    }
    const error = await device.popErrorScope();
    if (error) {
        for (const output of outputs) {
            props[output.slot]?.texture.destroy();
        }
        throw new Error(`BABYLON_materials_neural_texture bake: ${error.message}`);
    }
    return props;
}
