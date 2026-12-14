import type { EngineContext } from "../engine/engine.js";
import { TU } from "../engine/gpu-flags.js";
import { _registerPbrExt } from "../material/pbr/pbr-flags.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import { getOrCreateSampler } from "../resource/texture-sampler-pool.js";
import type { Texture2D } from "../texture/texture-2d.js";
import type { NeuralTextureDefinition, NeuralTextureOptions } from "./neural-types.js";
import { validateNeuralTextureOptions } from "./neural-types.js";
import { NEURAL_WEIGHT_TEXTURE_WIDTH, packNeuralWeights } from "./neural-weights.js";
import { bakeNeuralTextures, neuralOutputs } from "./neural-bake.js";

const NAME = "BABYLON_materials_neural_texture";
const MATERIAL_UBO_RESERVE = 4096;
const FILTERED_SAMPLER = { addressModeU: "repeat", addressModeV: "repeat", minFilter: "linear", magFilter: "linear", mipmapFilter: "linear" } as const;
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

function uploadLatent(device: GPUDevice, bitmap: GPUCopyExternalImageSource, width: number, height: number, sampler: GPUSampler): Texture2D {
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

function validateInputLimits(device: GPUDevice, definition: NeuralTextureDefinition, inputs: number, legacy: boolean, runtime: boolean): void {
    const outputs = definition.outputs;
    const materialTextures = runtime ? 2 + Number(!!outputs.normal) + Number(!!outputs.emissive) + Number(!!outputs.specular) : 0;
    const textures = inputs + materialTextures;
    const samplers = Number(legacy) + materialTextures;
    const limits = device.limits;
    if (textures > limits.maxSampledTexturesPerShaderStage || samplers > limits.maxSamplersPerShaderStage) {
        throw new Error(
            `${NAME} ${runtime ? "runtime" : "bake"}: needs at least ${textures} sampled textures and ${samplers} samplers; device limits are ${limits.maxSampledTexturesPerShaderStage} and ${limits.maxSamplersPerShaderStage}`
        );
    }
}

async function rebuildBakedTextures(
    engine: EngineContext,
    def: NeuralTextureDefinition,
    packed: Float32Array<ArrayBuffer>,
    mips: "generate" | "neural",
    outputs: readonly ReturnType<typeof neuralOutputs>[number][],
    reloadLatents: () => Promise<ImageBitmap[]>
): Promise<Partial<PbrMaterialProps>> {
    const bitmaps = await reloadLatents();
    const device = engine._device;
    const inputs: Texture2D[] = [];
    let weights: Texture2D | undefined;
    try {
        validateLatents(device, def, bitmaps);
        const filtered = getOrCreateSampler(engine, FILTERED_SAMPLER);
        const nearest = getOrCreateSampler(engine);
        const legacySampler = !def.grids ? filtered : undefined;
        validateInputLimits(device, def, packed.length ? bitmaps.length + 1 : 0, !!legacySampler, false);
        if (packed.length) {
            for (const bitmap of bitmaps) {
                inputs.push(uploadLatent(device, bitmap, bitmap.width, bitmap.height, legacySampler ?? nearest));
            }
            weights = uploadWeights(device, packed, nearest);
        }
        return await bakeNeuralTextures(engine, def, inputs, legacySampler, weights, filtered, mips, outputs);
    } finally {
        bitmaps.forEach((bitmap) => bitmap.close());
        inputs.forEach((texture) => texture.texture.destroy());
        weights?.texture.destroy();
    }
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
    reloadLatents?: () => Promise<ImageBitmap[]>
): Promise<Partial<PbrMaterialProps>> {
    validateNeuralTextureOptions(options);
    const device = engine._device;
    validateLatents(device, definition, latents);
    const packed = packNeuralWeights(definition, weights);
    const outputs = neuralOutputs(definition);
    const legacy = !definition.grids;
    const { decodeInShader, timing } = options;
    const uniform = !!decodeInShader && options.runtimeWeights === "uniform" && packed.byteLength + MATERIAL_UBO_RESERVE <= device.limits.maxUniformBufferBindingSize;
    validateInputLimits(device, definition, packed.length ? latents.length + Number(!uniform) : 0, legacy, !!decodeInShader);
    const filteredSampler = getOrCreateSampler(engine, FILTERED_SAMPLER);
    const nearestSampler = getOrCreateSampler(engine);
    const legacySampler = legacy ? filteredSampler : undefined;
    const mips = options.bakeMips ?? "generate";
    const recovery = engine._dlr;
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
    let keepInputs = false;
    const bake = async (): Promise<Partial<PbrMaterialProps>> => {
        const result = await bakeNeuralTextures(engine, definition, uploaded, legacySampler, weightTexture, filteredSampler, mips, outputs);
        if (recovery && reloadLatents) {
            let pending: { device: GPUDevice; requested: Set<(typeof outputs)[number]>; baked: Promise<Partial<PbrMaterialProps>> } | undefined;
            for (const output of outputs) {
                const texture = result[output.slot]!;
                recovery.t(texture, {
                    kind: "generated",
                    rebuild: (current) => {
                        if (pending?.device !== current._device) {
                            const requested = new Set<(typeof outputs)[number]>();
                            // Recovery starts live source rebuilds synchronously. Let clones request their slots too before baking.
                            const baked = Promise.resolve().then(() => {
                                if (pending?.requested === requested) {
                                    pending = undefined;
                                }
                                return rebuildBakedTextures(current, definition, packed, mips, [...requested], reloadLatents);
                            });
                            pending = { device: current._device, requested, baked };
                        }
                        pending.requested.add(output);
                        return pending.baked.then((rebuilt) => rebuilt[output.slot]!);
                    },
                });
            }
        }
        return result;
    };
    try {
        if (packed.length) {
            for (const bitmap of latents) {
                const { width, height } = bitmap;
                const sampler = legacySampler ?? nearestSampler;
                const upload = (source: GPUCopyExternalImageSource) => uploadLatent(device, source, width, height, sampler);
                const captured =
                    decodeInShader &&
                    recovery &&
                    (await recovery.x(bitmap, width, height, "rgba8unorm", 1, legacy ? FILTERED_SAMPLER : {}, false, false, async (source) => upload(source)));
                uploaded.push(captured || upload(bitmap));
            }
            if (!uniform) {
                if (decodeInShader && options.runtimeWeights === "uniform") {
                    console.warn(`${NAME}: weights exceed the uniform buffer limit; using a texture`);
                }
                weightTexture = uploadWeights(device, packed, nearestSampler);
                if (decodeInShader) {
                    recovery?.t(weightTexture, {
                        kind: "generated",
                        rebuild: (current) => uploadWeights(current._device, packed, getOrCreateSampler(current)),
                    });
                }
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
                const plugin = neuralRuntimeFragment(definition, uploaded, legacy, uniform ? packed : weightTexture, precision, options, device.limits);
                let slotTexture: Texture2D | undefined;
                for (const { slot } of outputs) {
                    if (slot !== "occlusionTexture" && slot !== "ormTexture") {
                        props[slot] = slotTexture ??= placeholder(engine, filteredSampler);
                    }
                    if (slotTexture) {
                        recovery?.s(slotTexture, 1, 1, 1, 1);
                    }
                }
                props.plugins = [plugin];
                keepInputs = true;
                return props;
            }
            const props = await bake();
            const plugins = gamma ? [neuralBakedColorFragment(definition)] : [];
            if (hasOcclusion || standaloneMr) {
                const texture = hasOcclusion ? (props.occlusionTexture ?? props.ormTexture)! : props.ormTexture!;
                if (standaloneMr) {
                    delete props.ormTexture;
                }
                plugins.push(neuralBakedOrmFragment(texture, hasOcclusion, device.limits));
            }
            props.plugins = plugins;
            if (timing) {
                await device.queue.onSubmittedWorkDone();
            }
            return props;
        }
        const result = await bake();
        if (timing) {
            await device.queue.onSubmittedWorkDone();
        }
        return result;
    } finally {
        if (!keepInputs) {
            if (decodeInShader && recovery) {
                uploaded.forEach((texture) => recovery._releaseTexture(texture));
                if (weightTexture) {
                    recovery._releaseTexture(weightTexture);
                }
            } else {
                uploaded.forEach((texture) => texture.texture.destroy());
                weightTexture?.texture.destroy();
            }
        }
        if (label) {
            console.timeEnd(label);
        }
    }
}
