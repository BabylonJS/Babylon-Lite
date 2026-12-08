import type { EngineContext } from "../engine/engine.js";
import { TU } from "../engine/gpu-flags.js";
import { _registerPbrExt } from "../material/pbr/pbr-flags.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import { getOrCreateSampler } from "../resource/texture-sampler-pool.js";
import type { Texture2D } from "../texture/texture-2d.js";
import type { NeuralTextureDefinition, NeuralTextureMaterialFactors, NeuralTextureOptions } from "./neural-types.js";
import { validateNeuralTextureOptions } from "./neural-types.js";
import { NEURAL_WEIGHT_TEXTURE_WIDTH, packNeuralWeights } from "./neural-weights.js";
import { bakeNeuralTextures, neuralOutputs } from "./neural-bake.js";

const NAME = "BABYLON_materials_neural_texture";
const MATERIAL_UBO_RESERVE = 4096;
let timingId = 0;

function validateLatents(device: GPUDevice, def: NeuralTextureDefinition, bitmaps: readonly ImageBitmap[]): void {
    const maxSize = device.limits.maxTextureDimension2D;
    if (Math.max(...def.resolution) > maxSize) {
        throw new Error(`${NAME}: decoded texture exceeds this device's ${maxSize}px size limit`);
    }
    if (bitmaps.length !== def.latentTextures.length) {
        throw new Error(`${NAME}: expected ${def.latentTextures.length} latent images, got ${bitmaps.length}`);
    }
    function check(index: number, width: number, height: number): void {
        const bitmap = bitmaps[index]!;
        if (bitmap.width !== width || bitmap.height !== height) {
            throw new Error(`${NAME}: latent image ${index} must be ${width}×${height}, got ${bitmap.width}×${bitmap.height}`);
        }
        if (Math.max(width, height) > maxSize) {
            throw new Error(`${NAME}: latent image ${index} exceeds this device's ${maxSize}px size limit`);
        }
    }
    if (def.grids) {
        for (const grid of def.grids) {
            const [width, height] = grid.resolution;
            for (const index of grid.textures) {
                check(index, def.levels > 1 ? width + (width >> 2) : width, height);
            }
        }
    } else {
        check(0, ...def.hiResolution!);
        check(1, ...def.hiResolution!);
        check(2, ...def.loResolution!);
        check(3, ...def.loResolution!);
    }
}

function uploadLatent(device: GPUDevice, bitmap: ImageBitmap, sampler: GPUSampler): Texture2D {
    const { width, height } = bitmap;
    const size = { width, height };
    const texture = device.createTexture({ label: "neural-latent", size, format: "rgba8unorm", usage: TU.TEXTURE_BINDING | TU.COPY_DST | TU.RENDER_ATTACHMENT });
    try {
        device.queue.copyExternalImageToTexture({ source: bitmap, flipY: false }, { texture, premultipliedAlpha: false }, size);
        return { texture, view: texture.createView(), sampler, width, height };
    } catch (error) {
        texture.destroy();
        throw error;
    }
}

function uploadWeights(device: GPUDevice, packed: Float32Array<ArrayBuffer>, sampler: GPUSampler): Texture2D {
    const width = NEURAL_WEIGHT_TEXTURE_WIDTH;
    const stride = width * 4;
    const height = Math.ceil(packed.length / stride);
    const data = new Float32Array(stride * height);
    data.set(packed);
    const size = { width, height };
    const texture = device.createTexture({ label: "neural-weights", size, format: "rgba32float", usage: TU.TEXTURE_BINDING | TU.COPY_DST });
    device.queue.writeTexture({ texture }, data, { bytesPerRow: stride * 4, rowsPerImage: height }, size);
    return { texture, view: texture.createView(), sampler, width, height };
}

function placeholder(engine: EngineContext, sampler: GPUSampler): Texture2D {
    const texture = engine._device.createTexture({
        label: "neural-material-slot",
        size: { width: 1, height: 1 },
        format: "rgba8unorm",
        usage: TU.TEXTURE_BINDING | TU.COPY_DST,
    });
    engine._device.queue.writeTexture({ texture }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, { width: 1, height: 1 });
    return { texture, view: texture.createView(), sampler, width: 1, height: 1 };
}

/**
 * Decode a glTF neural payload. The caller owns the input bitmaps and can close
 * them as soon as this promise settles.
 */
export async function createNeuralTextures(
    engine: EngineContext,
    definition: NeuralTextureDefinition,
    weights: DataView,
    latents: ImageBitmap[],
    options: NeuralTextureOptions = {},
    materialFactors: NeuralTextureMaterialFactors = {}
): Promise<Partial<PbrMaterialProps>> {
    validateNeuralTextureOptions(options);
    const device = engine._device;
    validateLatents(device, definition, latents);
    const packed = packNeuralWeights(definition, weights);
    const outputs = neuralOutputs(definition);
    const filteredSampler = getOrCreateSampler(engine, { addressModeU: "repeat", addressModeV: "repeat", minFilter: "linear", magFilter: "linear", mipmapFilter: "linear" });
    const nearestSampler = getOrCreateSampler(engine, {});
    const legacy = !definition.grids;
    const legacySampler = legacy ? filteredSampler : undefined;
    const { decodeInShader, timing } = options;
    if (options.allowCPUFallback) {
        console.warn(`${NAME}: Lite does not implement the optional CPU fallback`);
    }
    if (legacy && (decodeInShader ? (options.runtimeFilter !== undefined && options.runtimeFilter !== "bilinear") || !!options.lodBias : options.bakeMips === "neural")) {
        console.warn(`${NAME}: ${definition.codec} has no learned mips; using continuous runtime decoding or generated baked mips`);
    }
    const label = timing ? `${NAME} (${decodeInShader ? "runtime setup" : "bake"}) #${++timingId}` : undefined;
    if (label) {
        console.time(label);
    }
    const uploaded: Texture2D[] = [];
    let weightTexture: Texture2D | undefined;
    let weightUniform: Float32Array<ArrayBuffer> | undefined;
    let keepInputs = false;
    try {
        if (packed.length) {
            for (const bitmap of latents) {
                uploaded.push(uploadLatent(device, bitmap, legacySampler ?? nearestSampler));
            }
            if (decodeInShader && options.runtimeWeights === "uniform" && packed.byteLength + MATERIAL_UBO_RESERVE <= device.limits.maxUniformBufferBindingSize) {
                weightUniform = packed;
            } else {
                if (decodeInShader && options.runtimeWeights === "uniform") {
                    console.warn(`${NAME}: weights exceed the uniform buffer limit; using a texture`);
                }
                weightTexture = uploadWeights(device, packed, nearestSampler);
            }
        }
        const hasOcclusion = !!definition.outputs.occlusion;
        const standaloneMr = !!definition.outputs.metallic && !definition.outputs.occlusion;
        const gamma = outputs.some((output) => output.gamma);
        if (decodeInShader || hasOcclusion || standaloneMr || gamma) {
            const [{ neuralRuntimeFragment, neuralBakedOrmFragment, neuralBakedColorFragment, registerNeuralPbrFragment }, { registerPbrPlugins }] = await Promise.all([
                import("../material/pbr/fragments/neural-texture-fragment.js"),
                import("../material/plugin/pbr-plugin-bridge.js"),
            ]);
            registerPbrPlugins(_registerPbrExt);
            registerNeuralPbrFragment(_registerPbrExt);
            if (decodeInShader) {
                const props: Partial<PbrMaterialProps> = {};
                const precision = options.runtimePrecision === "f16" && device.features.has("shader-f16") ? "f16" : "f32";
                if (options.runtimePrecision === "f16" && precision === "f32") {
                    console.warn(`${NAME}: shader-f16 is not enabled on this device; using f32`);
                }
                const plugin = neuralRuntimeFragment(definition, uploaded, legacySampler, weightUniform ?? weightTexture, precision, options, materialFactors);
                let slotTexture: Texture2D | undefined;
                for (const { slot } of outputs) {
                    if (slot !== "occlusionTexture" && slot !== "ormTexture") {
                        props[slot] = slotTexture ??= placeholder(engine, filteredSampler);
                    }
                }
                props.plugins = [plugin];
                keepInputs = true;
                return props;
            }
            const props = await bakeNeuralTextures(engine, definition, uploaded, legacySampler, weightTexture, filteredSampler, options.bakeMips ?? "generate", outputs);
            const plugins = gamma ? [neuralBakedColorFragment(definition, materialFactors)] : [];
            if (hasOcclusion || standaloneMr) {
                const texture = hasOcclusion ? (props.occlusionTexture ?? props.ormTexture)! : props.ormTexture!;
                if (standaloneMr) {
                    delete props.ormTexture;
                }
                plugins.push(neuralBakedOrmFragment(texture, hasOcclusion, materialFactors.occlusionStrength ?? 1));
            }
            props.plugins = plugins;
            if (timing) {
                await device.queue.onSubmittedWorkDone();
            }
            return props;
        }
        const result = await bakeNeuralTextures(engine, definition, uploaded, legacySampler, weightTexture, filteredSampler, options.bakeMips ?? "generate", outputs);
        if (timing) {
            await device.queue.onSubmittedWorkDone();
        }
        return result;
    } finally {
        if (!keepInputs) {
            for (const texture of uploaded) {
                texture.texture.destroy();
            }
            weightTexture?.texture.destroy();
        }
        if (label) {
            console.timeEnd(label);
        }
    }
}
