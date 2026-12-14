import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import type { GltfFeature } from "./gltf-feature.js";
import type { SpecGlossFactors } from "./gltf-spec-gloss-factors.js";
import { NEURAL_TEXTURE_EXTENSION as NAME } from "./gltf-neural-texture-options.js";
import { getTextureImageIndex, resolveImage } from "./gltf-parser.js";
import { createNeuralTextures } from "./neural-texture.js";
import { validateNeuralTexture } from "./neural-types.js";
import type { NeuralTextureDefinition, NeuralTextureOptions } from "./neural-types.js";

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
    __occlusionStrength?: number;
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
    options?: NeuralTextureOptions;
    occlusionStrength?: number;
    specGlossFactors?: SpecGlossFactors;
}

function unitFactor(value: unknown, field: string): number {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
        throw new TypeError(`${NAME}: ${field} must be a finite number in [0, 1]`);
    }
    return value;
}

function getSpecGlossFactors(raw: unknown): SpecGlossFactors {
    const sg = raw as { specularFactor?: unknown; glossinessFactor?: unknown } | undefined;
    const factor = sg?.specularFactor;
    if (factor !== undefined && (!Array.isArray(factor) || factor.length !== 3)) {
        throw new TypeError(`${NAME}: specularFactor must contain three numbers`);
    }
    const [r, g, b] = factor ?? [1, 1, 1];
    return [
        unitFactor(r, "specularFactor"),
        unitFactor(g, "specularFactor"),
        unitFactor(b, "specularFactor"),
        unitFactor(sg?.glossinessFactor === undefined ? 1 : sg.glossinessFactor, "glossinessFactor"),
    ];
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
    async preParse(json: Document, binary, options) {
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
                options: options?.[NAME] as NeuralTextureOptions | undefined,
            };
            weightView(data);
            if (definition.outputs.occlusion) {
                const strength = material.occlusionTexture?.strength;
                data.occlusionStrength = unitFactor(strength === undefined ? 1 : strength, "occlusionTexture.strength");
                material.__occlusionStrength = data.occlusionStrength;
            }
            if (definition.outputs.specular) {
                data.specGlossFactors = getSpecGlossFactors(material.extensions?.KHR_materials_pbrSpecularGlossiness);
            }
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
        const specGloss = raw.extensions?.KHR_materials_pbrSpecularGlossiness as { diffuseFactor?: [number, number, number, number] } | undefined;
        const weights = weightView(data);
        const latents = await loadLatents(data);
        try {
            const engine = context._engine;
            const properties = await createNeuralTextures(engine, data.definition, weights, latents, data.options, engine._dlr && (() => loadLatents(data)));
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
                properties.occlusionStrength = data.occlusionStrength;
            }
            if (data.specGlossFactors?.some((factor) => factor !== 1)) {
                const { enableGltfSpecGlossFactors } = await import("./gltf-spec-gloss-factors.js");
                enableGltfSpecGlossFactors(material, data.specGlossFactors);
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
