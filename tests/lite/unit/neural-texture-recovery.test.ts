import { describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine.js";
import { createNeuralTextures } from "../../../packages/babylon-lite/src/loader-gltf/neural-texture.js";
import type { NeuralTextureDefinition } from "../../../packages/babylon-lite/src/loader-gltf/neural-types.js";
import { bakeNeuralTextures } from "../../../packages/babylon-lite/src/loader-gltf/neural-bake.js";
import type { PbrMaterialProps } from "../../../packages/babylon-lite/src/material/pbr/pbr-material.js";
import { cloneTexture2D, type Texture2D, type Texture2DRecoverySource } from "../../../packages/babylon-lite/src/texture/texture-2d.js";
import { rebuildTexture2D } from "../../../packages/babylon-lite/src/texture/texture-recovery.js";

const mockOutputs = vi.hoisted(() => [
    { slot: "baseColorTexture" as const, expression: "vec4f(1.0)" },
    { slot: "normalTexture" as const, expression: "vec4f(0.5)" },
    { slot: "ormTexture" as const, expression: "vec4f(1.0)" },
]);

vi.mock("../../../packages/babylon-lite/src/loader-gltf/neural-bake.js", () => ({
    neuralOutputs: () => mockOutputs,
    bakeNeuralTextures: vi.fn(
        async (
            _engine: EngineContext,
            _definition: NeuralTextureDefinition,
            _latents: readonly Texture2D[],
            _legacySampler: GPUSampler | undefined,
            _weights: Texture2D | undefined,
            sampler: GPUSampler,
            _mips: "generate" | "neural",
            outputs: typeof mockOutputs
        ): Promise<Partial<PbrMaterialProps>> => {
            const result: Partial<PbrMaterialProps> = {};
            for (const output of outputs) {
                result[output.slot] = {
                    texture: { destroy: vi.fn() } as unknown as GPUTexture,
                    view: {} as GPUTextureView,
                    sampler,
                    width: 2,
                    height: 2,
                };
            }
            return result;
        }
    ),
}));
vi.mock("../../../packages/babylon-lite/src/loader-gltf/neural-weights.js", () => ({
    NEURAL_WEIGHT_TEXTURE_WIDTH: 1,
    packNeuralWeights: vi.fn(() => new Float32Array([1])),
}));
vi.mock("../../../packages/babylon-lite/src/resource/texture-sampler-pool.js", () => ({
    getOrCreateSampler: vi.fn(() => ({}) as GPUSampler),
}));

function makeDevice(): GPUDevice {
    return {
        limits: {
            maxTextureDimension2D: 4096,
            maxStorageTexturesPerShaderStage: 4,
            maxSampledTexturesPerShaderStage: 16,
            maxSamplersPerShaderStage: 16,
            maxUniformBufferBindingSize: 65536,
        },
        createTexture: vi.fn(() => ({ createView: vi.fn(() => ({}) as GPUTextureView), destroy: vi.fn() }) as unknown as GPUTexture),
        queue: {
            copyExternalImageToTexture: vi.fn(),
            writeTexture: vi.fn(),
        },
    } as unknown as GPUDevice;
}

function makeEngine(device: GPUDevice): EngineContext {
    return {
        _device: device,
        _dlr: {
            t(texture: Texture2D, source: Texture2DRecoverySource) {
                texture._recoverySource = source;
            },
        },
    } as unknown as EngineContext;
}

function definition(): NeuralTextureDefinition {
    return {
        version: 1,
        codec: "babylon-ntc-v2",
        resolution: [2, 2],
        hiResolution: [2, 2],
        loResolution: [1, 1],
        latentTextures: [0, 1, 2, 3].map((index) => ({ index })),
        weights: { bufferView: 0, byteLength: 4, count: 1 },
        network: { inputs: 1, layers: [], outputs: 1 },
        outputs: {},
        replacedSlots: [],
        mipCount: 2,
        levels: 1,
        channels: [],
    };
}

describe("neural baked texture recovery", () => {
    it("batches only requested output sources, including a slot reached only through clones", async () => {
        const initialDevice = makeDevice();
        const engine = makeEngine(initialDevice);
        const latent = (width: number, height: number): ImageBitmap => ({ width, height, close: vi.fn() }) as unknown as ImageBitmap;
        const loadLatents = (): ImageBitmap[] => [latent(2, 2), latent(2, 2), latent(1, 1), latent(1, 1)];
        const initialLatents = loadLatents();
        const reloadLatents = vi.fn(async () => loadLatents());

        const initial = await createNeuralTextures(engine, definition(), new DataView(new ArrayBuffer(4)), initialLatents, {}, reloadLatents);
        const baseColor = initial.baseColorTexture!;
        const normal = cloneTexture2D(initial.normalTexture!, { uOffset: 0.25 });
        const normalAlias = cloneTexture2D(initial.normalTexture!, { uOffset: 0.5 });
        delete initial.normalTexture;
        const oldColor = baseColor.texture;
        const oldNormal = normal.texture;
        const oldOrm = initial.ormTexture!.texture;

        const replacementDevice = makeDevice();
        const replacementEngine = makeEngine(replacementDevice);
        await Promise.all([baseColor, normal, normalAlias].map((texture) => rebuildTexture2D(replacementEngine, texture)));

        expect(reloadLatents).toHaveBeenCalledOnce();
        expect(vi.mocked(bakeNeuralTextures)).toHaveBeenCalledTimes(2);
        expect(vi.mocked(bakeNeuralTextures).mock.calls[1]![7]).toEqual(mockOutputs.slice(0, 2));
        expect(replacementDevice.queue.copyExternalImageToTexture).toHaveBeenCalledTimes(4);
        expect(baseColor.texture).not.toBe(oldColor);
        expect(normal.texture).not.toBe(oldNormal);
        expect(normalAlias.texture).toBe(normal.texture);
        expect(normal.texture).not.toBe(baseColor.texture);
        expect(normalAlias.uOffset).toBe(0.5);
        expect(initial.ormTexture!.texture).toBe(oldOrm);
    });
});
