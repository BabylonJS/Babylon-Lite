import type { EngineContext } from "../engine/engine.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import type { GltfFeature } from "./gltf-feature.js";
import { getTextureImageIndex, resolveImage } from "./gltf-parser.js";
import { createNeuralTextures } from "./neural-texture.js";
import { validateNeuralTexture } from "./neural-types.js";
import type { NeuralTextureDefinition, NeuralTextureMaterialFactors, NeuralTextureOptions } from "./neural-types.js";

const NAME = "BABYLON_materials_neural_texture";
const DATA = "__neuralTexture";

interface TextureInfo {
    index: number;
    texCoord?: number;
    scale?: number;
    strength?: number;
    extensions?: Record<string, unknown>;
}

interface MaterialDefinition {
    pbrMetallicRoughness?: { baseColorTexture?: TextureInfo; metallicRoughnessTexture?: TextureInfo };
    normalTexture?: TextureInfo;
    occlusionTexture?: TextureInfo;
    emissiveTexture?: TextureInfo;
    extensions?: Record<string, unknown>;
    [DATA]?: MaterialData;
}

interface Document {
    materials?: MaterialDefinition[];
    textures?: { source?: number; extensions?: Record<string, unknown> }[];
    images?: unknown[];
    bufferViews?: { byteOffset?: number; byteLength: number }[];
}

interface MaterialData {
    definition: NeuralTextureDefinition;
    document: Document;
    binary: DataView;
    baseUrl: string;
    normalScale: number;
    occlusionStrength: number;
}

let optionsByDocument: WeakMap<object, NeuralTextureOptions> | undefined;

/**
 * Configure neural texture decoding for subsequent glTF loads on this engine.
 * The extension is discovered automatically; ordinary assets never load its decoder.
 * In-flight loads and existing materials are unchanged. Options are copied.
 */
export function setGltfNeuralTextureOptions(engine: EngineContext, options: NeuralTextureOptions): void {
    const snapshot = { ...options };
    engine._prepareGltfDocument = (document) => {
        (optionsByDocument ??= new WeakMap()).set(document, snapshot);
    };
}

function stripSlot(material: MaterialDefinition, slot: string): void {
    const path = slot.split(".");
    if (path.length === 2) {
        const owner = material.extensions?.[path[0]!] as Record<string, unknown> | undefined;
        if (owner) {
            delete owner[path[1]!];
        }
    } else if (slot === "baseColorTexture" || slot === "metallicRoughnessTexture") {
        if (material.pbrMetallicRoughness) {
            delete material.pbrMetallicRoughness[slot];
        }
    } else {
        delete material[slot as "normalTexture" | "occlusionTexture" | "emissiveTexture"];
    }
}

function weightView(data: MaterialData): DataView {
    const index = data.definition.weights.bufferView;
    const view = data.document.bufferViews?.[index];
    if (!view) {
        throw new Error(`${NAME}: missing weights bufferView ${index}`);
    }
    const offset = view.byteOffset ?? 0;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(view.byteLength) || offset < 0 || view.byteLength < 0 || offset + view.byteLength > data.binary.byteLength) {
        throw new Error(`${NAME}: weights bufferView ${index} exceeds the binary buffer`);
    }
    return new DataView(data.binary.buffer, data.binary.byteOffset + offset, view.byteLength);
}

async function loadLatents(data: MaterialData): Promise<ImageBitmap[]> {
    const pending = data.definition.latentTextures.map(async (info) => {
        const texture = data.document.textures?.[info.index];
        const image = texture && getTextureImageIndex(texture);
        if (!Number.isSafeInteger(image) || !data.document.images?.[image!]) {
            throw new Error(`${NAME}: missing latent texture ${info.index}`);
        }
        return resolveImage(data.document, data.binary, image!, data.baseUrl);
    });
    const results = await Promise.allSettled(pending);
    const failure = results.find((result) => result.status === "rejected");
    const bitmaps = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    if (failure?.status === "rejected") {
        bitmaps.forEach((bitmap) => bitmap.close());
        throw failure.reason;
    }
    return bitmaps;
}

const feature: GltfFeature = {
    id: NAME,
    async preParse(json: Document, binary) {
        for (const material of json.materials ?? []) {
            const raw = material.extensions?.[NAME];
            if (!raw) {
                continue;
            }
            const definition = validateNeuralTexture(raw);
            if (!definition) {
                console.warn(`${NAME}: unsupported codec, version or network layout; using the declared fallback textures`);
                continue;
            }
            const data: MaterialData = {
                definition,
                document: json,
                binary,
                baseUrl: "",
                normalScale: material.normalTexture?.scale ?? 1,
                occlusionStrength: material.occlusionTexture?.strength ?? 1,
            };
            weightView(data);
            Object.defineProperty(material, DATA, { value: data });
            for (const slot of definition.replacedSlots) {
                stripSlot(material, slot);
            }
        }
    },
    async preMesh(json, binary, baseUrl) {
        for (const material of (json as Document).materials ?? []) {
            const data = material[DATA];
            if (data) {
                data.binary = binary;
                data.baseUrl = baseUrl;
            }
        }
        return new Map();
    },
    async applyMaterial(material, context) {
        const raw = material._rawMatDef as MaterialDefinition | undefined;
        const data = raw?.[DATA];
        if (!data) {
            return null;
        }
        const options = optionsByDocument?.get(data.document);
        const specGloss = raw.extensions?.KHR_materials_pbrSpecularGlossiness as
            { diffuseFactor?: [number, number, number, number]; specularFactor?: [number, number, number]; glossinessFactor?: number } | undefined;
        const factors: NeuralTextureMaterialFactors = {
            occlusionStrength: data.occlusionStrength,
            specularFactor: specGloss?.specularFactor,
            glossinessFactor: specGloss?.glossinessFactor,
        };
        const weights = weightView(data);
        const latents = await loadLatents(data);
        try {
            const properties = await createNeuralTextures(context._engine, data.definition, weights, latents, options, factors);
            const slots = data.definition.replacedSlots;
            if (slots.includes("baseColorTexture")) {
                const factor = material._baseColorFactor;
                properties.baseColorFactor = [factor[0], factor[1], factor[2], 1];
            }
            if (slots.includes("normalTexture")) {
                properties.normalTextureScale = data.normalScale;
            }
            if (slots.includes("metallicRoughnessTexture")) {
                properties.metallicFactor = material._metallicFactor;
                properties.roughnessFactor = material._roughnessFactor;
            }
            if (slots.includes("occlusionTexture")) {
                properties.occlusionStrength = 1;
            }
            if (slots.some((slot) => slot.startsWith("KHR_materials_pbrSpecularGlossiness."))) {
                if (slots.includes("KHR_materials_pbrSpecularGlossiness.diffuseTexture") && specGloss?.diffuseFactor) {
                    properties.baseColorFactor = [specGloss.diffuseFactor[0], specGloss.diffuseFactor[1], specGloss.diffuseFactor[2], 1];
                    if (material._alphaMode !== "OPAQUE") {
                        properties.alpha = specGloss.diffuseFactor[3];
                    }
                }
            }
            return properties satisfies Partial<PbrMaterialProps>;
        } finally {
            latents.forEach((bitmap) => bitmap.close());
        }
    },
};

export default feature;
