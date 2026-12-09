/**
 * glTF core PBR material assembly:
 * - Extracts core PBR properties (baseColor, MR, normal, ORM, emissive)
 * - Handles alpha modes and double-sided flag
 *
 * All KHR material extensions (clearcoat, sheen, anisotropy, spec-gloss, ...)
 * are handled by separate `gltf-ext-*.ts` modules driven by the GltfFeature
 * registry in load-gltf.ts. This core file knows ZERO extension names.
 */
import type { Texture2D } from "../texture/texture-2d.js";
import type { EngineContext } from "../engine/engine.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import { getTextureImageIndex, resolveImage } from "./gltf-parser.js";

/** Per-load context handed to each material extension's `applyMaterial()`. */
export interface GltfMatExtCtx {
    /** @internal Internal engine access for dynamic-only texture extensions that must upload directly. */
    _engine: EngineContext;
    /** Fetch + upload a texture from a glTF textureInfo object.
     *  Returns undefined if texInfo is null/undefined. */
    /** @internal */
    _texture(texInfo: unknown, sRGB: boolean): Promise<Texture2D | undefined>;
    /** @internal Upload a generated bitmap, optionally using an authored textureInfo's sampler and UVs. */
    _uploadImage(bitmap: ImageBitmap, sRGB: boolean, texInfo?: unknown): Texture2D;
}

/** Parsed core PBR material data. */
export interface GltfMaterialData {
    /** @internal */
    _baseColorFactor: [number, number, number, number];
    /** @internal */
    _metallicFactor: number;
    /** @internal */
    _roughnessFactor: number;
    /** @internal */
    _emissiveFactor: [number, number, number];
    /** @internal */
    _baseColorImage: ImageBitmap | null;
    /** @internal */
    _metallicRoughnessImage: ImageBitmap | null;
    /** @internal */
    _normalImage: ImageBitmap | null;
    /** @internal glTF normalTexture.scale (default 1.0). */
    _normalScale: number;
    /** @internal glTF occlusionTexture.texCoord (default 0). */
    _occlusionTexCoord: number;
    /** @internal */
    _occlusionImage: ImageBitmap | null;
    /** @internal */
    _emissiveImage: ImageBitmap | null;
    /** @internal Whether material is double-sided. */
    _doubleSided: boolean;
    /** @internal glTF alphaMode: "OPAQUE" (default), "BLEND", or "MASK". */
    _alphaMode: string;
    /** @internal glTF alphaCutoff for MASK mode (default 0.5). */
    _alphaCutoff: number;
    /** Raw glTF material definition. Always set so ext modules can read raw
     *  extension data + KHR_texture_transform from texture infos. */
    /** @internal */
    _rawMatDef?: any;
    /** @internal Optional feature callback after a runtime material has been assembled. */
    _onMaterialCreated?: (material: PbrMaterialProps) => void;
}

export type GltfImageCache = Array<Promise<ImageBitmap> | undefined>;

/** Assemble core PBR material data from a glTF material definition.
 *
 *  Per-material extension parsing/fetching is handled by load-gltf.ts using
 *  the GltfMatExt registry — this function only fills in the spec-baseline
 *  PBR properties shared by every material. */
export async function assembleMaterial(json: any, binChunk: DataView, materialIdx: number, baseUrl: string, imageCache: GltfImageCache): Promise<GltfMaterialData> {
    const rawMat = json.materials?.[materialIdx];
    const mat = rawMat ?? {};
    const pbr = mat.pbrMetallicRoughness ?? {};
    const fetchImg = makeImageFetcher(json, binChunk, baseUrl, imageCache);

    const [baseColorImg, mrImg, normalImg, occlusionImg, emissiveImg] = await Promise.all([
        fetchImg(pbr.baseColorTexture),
        fetchImg(pbr.metallicRoughnessTexture),
        fetchImg(mat.normalTexture),
        fetchImg(mat.occlusionTexture),
        fetchImg(mat.emissiveTexture),
    ]);

    return {
        _baseColorFactor: pbr.baseColorFactor ?? [1, 1, 1, 1],
        _metallicFactor: pbr.metallicFactor ?? 1,
        _roughnessFactor: pbr.roughnessFactor ?? 1,
        _emissiveFactor: mat.emissiveFactor ?? [0, 0, 0],
        _baseColorImage: baseColorImg,
        _metallicRoughnessImage: mrImg,
        _normalImage: normalImg,
        _normalScale: typeof mat.normalTexture?.scale === "number" ? mat.normalTexture.scale : 1,
        _occlusionTexCoord: typeof mat.occlusionTexture?.texCoord === "number" ? mat.occlusionTexture.texCoord : 0,
        _occlusionImage: occlusionImg,
        _emissiveImage: emissiveImg,
        _doubleSided: !!mat.doubleSided,
        _alphaMode: mat.alphaMode ?? "OPAQUE",
        _alphaCutoff: mat.alphaCutoff ?? 0.5,
        _rawMatDef: rawMat,
    };
}

/** Build a per-load image fetcher that decodes glTF texture references via
 *  the shared image cache. Used by both core assembleMaterial and the ext
 *  driver in load-gltf.ts. */
export function makeImageFetcher(json: any, binChunk: DataView, baseUrl: string, imageCache: GltfImageCache): (texInfo: any) => Promise<ImageBitmap | null> {
    return (texInfo: any): Promise<ImageBitmap | null> => {
        if (!texInfo) {
            return Promise.resolve(null);
        }
        const imgIdx: number = getTextureImageIndex(json.textures[texInfo.index]);
        return (imageCache[imgIdx] ??= resolveImage(json, binChunk, imgIdx, baseUrl));
    };
}
