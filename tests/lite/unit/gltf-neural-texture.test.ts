import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine.js";
import type { GltfMaterialData, GltfMatExtCtx } from "../../../packages/babylon-lite/src/loader-gltf/gltf-material.js";
import feature from "../../../packages/babylon-lite/src/loader-gltf/gltf-ext-neural-texture.js";
import { setGltfNeuralTextureOptions } from "../../../packages/babylon-lite/src/loader-gltf/gltf-neural-texture-options.js";
import { createNeuralTextures } from "../../../packages/babylon-lite/src/loader-gltf/neural-texture.js";
import { resolveImage } from "../../../packages/babylon-lite/src/loader-gltf/gltf-parser.js";
import { loadGltf } from "../../../packages/babylon-lite/src/loader-gltf/load-gltf.js";
import { compareNeuralImages } from "../../../lab/lite/src/demos/neural-texture-comparison.js";
import { createTriangleFixture } from "../plumbing/export-gltf-helpers.js";

vi.mock("../../../packages/babylon-lite/src/loader-gltf/neural-texture.js", () => ({ createNeuralTextures: vi.fn(async () => ({})) }));
vi.mock(import("../../../packages/babylon-lite/src/loader-gltf/gltf-parser.js"), async (original) => ({ ...(await original()), resolveImage: vi.fn() }));

const NAME = "BABYLON_materials_neural_texture";
const WEIGHT_BYTES = (1856 + 33 * 3) * 4;

function fixture() {
    const definition = {
        version: 1,
        codec: "babylon-ntc-v2",
        resolution: [8, 8],
        hiResolution: [2, 2],
        loResolution: [1, 1],
        latentChannels: 8,
        latentTextures: [0, 1, 2, 3].map((index) => ({ index })),
        weights: { bufferView: 0, count: WEIGHT_BYTES / 4, componentType: 5126 },
        network: { inputs: 24, hidden: [32, 32], outputs: 3, activation: "relu", positionalEncoding: { frequencies: [1, 2], scale: "hiResolution" } },
        outputs: { baseColor: [0, 3] },
        replacedSlots: ["baseColorTexture"],
    };
    const material = {
        pbrMetallicRoughness: { baseColorTexture: { index: 4 }, metallicRoughnessTexture: { index: 5 } },
        normalTexture: { index: 6, scale: 0.4 },
        occlusionTexture: { index: 5, strength: 0.6 },
        extensions: { [NAME]: definition },
    };
    const json = {
        materials: [material],
        textures: [0, 1, 2, 3].map((source) => ({ source })),
        images: [{}, {}, {}, {}],
        bufferViews: [{ byteOffset: 4, byteLength: WEIGHT_BYTES }],
    };
    const binary = new DataView(new ArrayBuffer(WEIGHT_BYTES + 32), 12, WEIGHT_BYTES + 4);
    const parsed: GltfMaterialData = {
        _baseColorFactor: [0.2, 0.4, 0.6, 0.5],
        _metallicFactor: 0.3,
        _roughnessFactor: 0.7,
        _emissiveFactor: [0, 0, 0],
        _baseColorImage: null,
        _metallicRoughnessImage: null,
        _normalImage: null,
        _normalScale: 1,
        _occlusionTexCoord: 0,
        _occlusionImage: null,
        _emissiveImage: null,
        _doubleSided: false,
        _alphaMode: "MASK",
        _alphaCutoff: 0.5,
        _rawMatDef: material,
    };
    return { definition, material, json, binary, parsed };
}

function context(): GltfMatExtCtx {
    return { _engine: {} as EngineContext, _texture: vi.fn(), _uploadImage: vi.fn() };
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createNeuralTextures).mockResolvedValue({});
    vi.mocked(resolveImage).mockImplementation(async () => ({ close: vi.fn() }) as unknown as ImageBitmap);
});

describe("neural glTF integration", () => {
    it("keeps unknown codecs on their declared fallback without loading latents", async () => {
        const { json, binary, definition, material, parsed } = fixture();
        definition.codec = "future-ntc";
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            await feature.preParse!(json, binary);
            expect(material.pbrMetallicRoughness.baseColorTexture).toEqual({ index: 4 });
            expect(await feature.applyMaterial!(parsed, context())).toBeNull();
            expect(resolveImage).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledWith(expect.stringContaining("fallback"));
        } finally {
            warn.mockRestore();
        }
    });

    it("strips only replaced slots, preserves RGB factors and bounds weights relative to the binary view", async () => {
        const { json, binary, material, parsed } = fixture();
        await feature.preParse!(json, binary);
        await feature.preMesh!(json, binary, "https://example.test/assets/");
        expect(material.pbrMetallicRoughness).toEqual({ metallicRoughnessTexture: { index: 5 } });
        expect(material.normalTexture).toEqual({ index: 6, scale: 0.4 });
        expect(await feature.applyMaterial!(parsed, context())).toEqual({ baseColorFactor: [0.2, 0.4, 0.6, 1] });
        const weights = vi.mocked(createNeuralTextures).mock.calls[0]![2];
        expect(weights.byteOffset).toBe(16);
        expect(weights.byteLength).toBe(WEIGHT_BYTES);
        expect(resolveImage).toHaveBeenCalledWith(json, binary, 0, "https://example.test/assets/");
        for (const result of vi.mocked(resolveImage).mock.results) {
            expect((await result.value).close).toHaveBeenCalledOnce();
        }
    });

    it("rejects a weight view outside the glTF binary before removing fallbacks", async () => {
        const { json, binary, material } = fixture();
        json.bufferViews[0]!.byteLength += 1;
        await expect(feature.preParse!(json, binary)).rejects.toThrow("exceeds the binary buffer");
        expect(material.pbrMetallicRoughness.baseColorTexture).toEqual({ index: 4 });
    });

    it("rejects invalid occlusion strength before stripping its authored texture", async () => {
        const { json, binary, definition, material } = fixture();
        definition.network.outputs = 1;
        definition.weights.count = 1856 + 33;
        definition.replacedSlots = ["occlusionTexture"];
        Object.assign(definition, { outputs: { occlusion: [0, 1] } });
        const occlusion = { index: 5, strength: -0.5 };
        material.occlusionTexture = occlusion;
        await expect(feature.preParse!(json, binary)).rejects.toThrow("occlusionTexture.strength must be a finite number in [0, 1]");
        expect(material.occlusionTexture).toBe(occlusion);
    });

    it.each([
        [{ specularFactor: [0.5, 1, "not a number"] }, "specularFactor"],
        [{ specularFactor: [1, 1] }, "specularFactor"],
        [{ glossinessFactor: 1.5 }, "glossinessFactor"],
    ])("rejects invalid neural spec-gloss factors %j before stripping the fallback", async (factors, field) => {
        const { json, binary, definition, material } = fixture();
        definition.network.outputs = 4;
        definition.weights.count = 1856 + 33 * 4;
        definition.replacedSlots = ["KHR_materials_pbrSpecularGlossiness.specularGlossinessTexture"];
        Object.assign(definition, { outputs: { specular: [0, 3], glossiness: [3, 1] } });
        const specGloss = { ...factors, specularGlossinessTexture: { index: 4 } };
        Object.assign(material.extensions, { KHR_materials_pbrSpecularGlossiness: specGloss });
        await expect(feature.preParse!(json, binary)).rejects.toThrow(field);
        expect(specGloss.specularGlossinessTexture).toEqual({ index: 4 });
        expect(createNeuralTextures).not.toHaveBeenCalled();
    });

    it("keeps the options at invocation for overlapping fetches on one engine", async () => {
        const triangle = createTriangleFixture();
        const { definition, json } = fixture();
        triangle.addAccessor(new Uint8Array(WEIGHT_BYTES), {});
        definition.weights.bufferView = triangle.json.bufferViews.length - 1;
        triangle.json.materials = [{ extensions: { [NAME]: definition } }];
        triangle.json.extensionsUsed = [NAME];
        triangle.json.textures = json.textures;
        triangle.json.images = json.images;
        const glb = Uint8Array.from(triangle.toGlb());
        const engine = {
            _device: {
                createSampler: vi.fn(),
                createBuffer: ({ size }: GPUBufferDescriptor) => ({ getMappedRange: () => new ArrayBuffer(Number(size)), unmap: vi.fn() }),
                createTexture: () => ({ createView: vi.fn() }),
                queue: { writeTexture: vi.fn() },
            } as unknown as GPUDevice,
        } as EngineContext;
        let finishFirstFetch!: (response: Response) => void;
        const firstFetch = new Promise<Response>((resolve) => {
            finishFirstFetch = resolve;
        });
        const fetch = vi.spyOn(globalThis, "fetch").mockReturnValueOnce(firstFetch).mockResolvedValueOnce(new Response(glb));
        try {
            const options = { decodeInShader: true };
            setGltfNeuralTextureOptions(engine, options);
            const runtimeLoad = loadGltf(engine, "https://example.test/runtime.glb");
            options.decodeInShader = false;
            setGltfNeuralTextureOptions(engine, { decodeInShader: false, bakeMips: "neural" });
            await loadGltf(engine, "https://example.test/baked.glb");
            finishFirstFetch(new Response(glb));
            await runtimeLoad;
            expect(vi.mocked(createNeuralTextures).mock.calls.map((call) => call[4])).toEqual([{ decodeInShader: false, bakeMips: "neural" }, { decodeInShader: true }]);
        } finally {
            fetch.mockRestore();
        }
    });

    it("closes successful latent images when another image fails", async () => {
        const { json, binary, parsed } = fixture();
        const close = vi.fn();
        vi.mocked(resolveImage).mockResolvedValue({ close } as unknown as ImageBitmap);
        vi.mocked(resolveImage).mockRejectedValueOnce(new Error("broken latent PNG"));
        await feature.preParse!(json, binary);
        await expect(feature.applyMaterial!(parsed, context())).rejects.toThrow("broken latent PNG");
        expect(close).toHaveBeenCalledTimes(3);
        expect(createNeuralTextures).not.toHaveBeenCalled();
    });
});

describe("neural comparison diagnostics", () => {
    it("matches the playground's full-image and mesh-only statistics", () => {
        const result = compareNeuralImages(new Uint8Array([31, 31, 31, 255, 0, 0, 0, 255]), new Uint8Array([31, 31, 31, 255, 3, 6, 9, 255]));
        expect(result.text).toContain("MAE  3.00 /255  (mesh px 6.00)");
        expect(result.text).toContain("max diff (p99.9) 9.0 /255, absolute max 9");
        expect(result.normalization).toBeCloseTo(9 / 255);
    });

    it("keeps equal images finite for display and rejects mismatched readbacks", () => {
        expect(compareNeuralImages(new Uint8Array([31, 31, 31, 255]), new Uint8Array([31, 31, 31, 255]))).toEqual({
            normalization: 0.01,
            text: "MAE  0.00 /255  (mesh px 0.00)\nPSNR inf dB  (mesh px inf)\nmax diff (p99.9) 0.0 /255, absolute max 0",
        });
        expect(() => compareNeuralImages(new Uint8Array(4), new Uint8Array(8))).toThrow("equally sized");
    });
});
