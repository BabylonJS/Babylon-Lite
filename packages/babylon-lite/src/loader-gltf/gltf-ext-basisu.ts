/** KHR_texture_basisu glTF texture-source extension.
 *
 *  The extension redirects textureInfos whose glTF texture declares
 *  `extensions.KHR_texture_basisu.source` to the referenced KTX2 image and
 *  uploads it through the lazily fetched KTX2 decoder. Core glTF
 *  material parsing remains extension-agnostic: this module only loads when the
 *  asset lists KHR_texture_basisu in `extensionsUsed`.
 */

import { F32, U32, U8, DV } from "../engine/typed-arrays.js";
import type { GltfMatExtCtx } from "./gltf-material.js";
import type { GltfFeature } from "./gltf-feature.js";
import type { DecodedPrimitive } from "./gltf-feature.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import type { Texture2D } from "../texture/texture-2d.js";
import { resolveAccessor } from "./gltf-parser.js";
import { resolveBufferUri } from "./gltf-uri.js";
import { decodeKtx2ImageBitmapFromBuffer, uploadKtx2Texture2D } from "../texture/ktx2-loader.js";

const NAME = "KHR_texture_basisu";
const FLOAT = 5126;
// glTF accessor component types → byte size. Interleaved (strided) vertex attributes can be any of these,
// not just FLOAT (e.g. a normalized `COLOR_0: UNSIGNED_BYTE`), so the strided reader must handle them all.
const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_SIZES: Record<string, number> = {
    SCALAR: 1,
    VEC2: 2,
    VEC3: 3,
    VEC4: 4,
    MAT2: 4,
    MAT3: 9,
    MAT4: 16,
};
const BASISU_MATERIAL_DATA = "__basisuMaterialData" satisfies keyof BasisuMaterialHost;

/** @internal Raw glTF material carrying the KTX2 texture slots stripped by this extension. Other
 *  material features read it by type (not by importing this chunk) and reach the upload helper
 *  through a dynamic import that resolves to this already-loaded module. */
export interface BasisuMaterialHost {
    /** @internal */
    readonly __basisuMaterialData?: BasisuMaterialData;
}

/** @internal */
export interface BasisuMaterialData {
    json: any;
    binChunk: DataView;
    baseUrl: string;
    baseColorTexture?: any;
    metallicRoughnessTexture?: any;
    normalTexture?: any;
    occlusionTexture?: any;
    emissiveTexture?: any;
    specularTexture?: any;
    specularColorTexture?: any;
    diffuseTexture?: any;
    specularGlossinessTexture?: any;
    bitmaps?: Map<number, Promise<ImageBitmap>>;
    textures?: Map<string, Promise<Texture2D>>;
}

function basisSourceIndex(tex: unknown): number | null {
    const source = (tex as { extensions?: { KHR_texture_basisu?: { source?: unknown } } } | undefined)?.extensions?.KHR_texture_basisu?.source;
    return typeof source === "number" ? source : null;
}

function textureIndex(texInfo: unknown): number | null {
    const index = (texInfo as { index?: unknown } | undefined)?.index;
    return typeof index === "number" ? index : null;
}

function textureUsesBasisu(json: any, texInfo: unknown): boolean {
    const index = textureIndex(texInfo);
    return index !== null && basisSourceIndex(json.textures?.[index]) !== null;
}

function stripBasisuTexture(json: any, owner: any, slot: keyof BasisuMaterialData, data: BasisuMaterialData): boolean {
    if (!textureUsesBasisu(json, owner?.[slot])) {
        return false;
    }
    data[slot] = owner[slot];
    delete owner[slot];
    return true;
}

function prepareBasisuMaterials(json: any, binChunk: DataView, baseUrl: string): void {
    for (const mat of json.materials ?? []) {
        const data: BasisuMaterialData = { json, binChunk, baseUrl };
        const pbr = mat.pbrMetallicRoughness ?? {};
        let hasBasisu = stripBasisuTexture(json, pbr, "baseColorTexture", data);
        hasBasisu = stripBasisuTexture(json, pbr, "metallicRoughnessTexture", data) || hasBasisu;
        hasBasisu = stripBasisuTexture(json, mat, "normalTexture", data) || hasBasisu;
        hasBasisu = stripBasisuTexture(json, mat, "occlusionTexture", data) || hasBasisu;
        hasBasisu = stripBasisuTexture(json, mat, "emissiveTexture", data) || hasBasisu;
        const spec = mat.extensions?.KHR_materials_specular;
        if (spec) {
            hasBasisu = stripBasisuTexture(json, spec, "specularTexture", data) || hasBasisu;
            hasBasisu = stripBasisuTexture(json, spec, "specularColorTexture", data) || hasBasisu;
        }
        const specGloss = mat.extensions?.KHR_materials_pbrSpecularGlossiness;
        if (specGloss) {
            for (const slot of ["diffuseTexture", "specularGlossinessTexture"] as const) {
                if (textureUsesBasisu(json, specGloss[slot])) {
                    // Only the spec-gloss feature loads these slots. Keep the authored infos
                    // visible to the loader's UV1/transform detection.
                    data[slot] = specGloss[slot];
                    hasBasisu = true;
                }
            }
        }
        if (hasBasisu) {
            Object.defineProperty(mat, BASISU_MATERIAL_DATA, { value: data });
        }
    }
}

async function resolveImageBuffer(ctx: BasisuMaterialData, imageIdx: number): Promise<ArrayBuffer> {
    const image = ctx.json.images?.[imageIdx];
    if (!image) {
        throw new Error(`${NAME}: image ${imageIdx} not found`);
    }
    if (image.bufferView !== undefined) {
        const bv = ctx.json.bufferViews?.[image.bufferView];
        if (!bv) {
            throw new Error(`${NAME}: bufferView ${image.bufferView} not found`);
        }
        const offset = ctx.binChunk.byteOffset + (bv.byteOffset ?? 0);
        const copy = new U8(bv.byteLength);
        copy.set(new U8(ctx.binChunk.buffer, offset, bv.byteLength));
        return copy.buffer;
    }
    if (image.uri) {
        const url = resolveBufferUri(image.uri, ctx.baseUrl);
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`${NAME}: failed to load image ${response.status} ${response.statusText}`);
        }
        return response.arrayBuffer();
    }
    throw new Error(`${NAME}: image has neither bufferView nor uri`);
}

async function loadBasisuBitmap(data: BasisuMaterialData, texInfo: unknown): Promise<ImageBitmap | null> {
    const index = textureIndex(texInfo);
    if (index === null) {
        return null;
    }
    const source = basisSourceIndex(data.json.textures?.[index]);
    if (source === null) {
        return null;
    }
    data.bitmaps ??= new Map();
    let bitmap = data.bitmaps.get(index);
    if (!bitmap) {
        bitmap = resolveImageBuffer(data, source).then(decodeKtx2ImageBitmapFromBuffer);
        data.bitmaps.set(index, bitmap);
    }
    return bitmap;
}

/** @internal Upload one stripped KTX2 slot, cached per material by texture index and colour space. */
export async function uploadBasisuTexture(data: BasisuMaterialData, ctx: GltfMatExtCtx, texInfo: unknown, sRGB: boolean): Promise<Texture2D | undefined> {
    const index = textureIndex(texInfo);
    if (index === null) {
        return undefined;
    }
    data.textures ??= new Map();
    const key = `${index}:${sRGB ? 1 : 0}`;
    let tex = data.textures.get(key);
    if (!tex) {
        const source = basisSourceIndex(data.json.textures?.[index]);
        if (source === null) {
            return undefined;
        }
        tex = resolveImageBuffer(data, source).then((buffer) => uploadKtx2Texture2D(ctx._engine, buffer, sRGB));
        data.textures.set(key, tex);
    }
    return tex;
}

async function compositeOrm(mr: ImageBitmap, occ: ImageBitmap): Promise<ImageBitmap> {
    const w = mr.width;
    const h = mr.height;
    const c1 = new OffscreenCanvas(w, h);
    const x1 = c1.getContext("2d")!;
    x1.drawImage(mr, 0, 0, w, h);
    const d1 = x1.getImageData(0, 0, w, h);
    const c2 = new OffscreenCanvas(w, h);
    const x2 = c2.getContext("2d")!;
    x2.drawImage(occ, 0, 0, w, h);
    const d2 = x2.getImageData(0, 0, w, h);
    for (let j = 0; j < d1.data.length; j += 4) {
        d1.data[j] = d2.data[j]!;
    }
    x1.putImageData(d1, 0, 0);
    return createImageBitmap(c1);
}

async function uploadOrmTexture(data: BasisuMaterialData, ctx: GltfMatExtCtx): Promise<Texture2D | undefined> {
    const mrInfo = data.metallicRoughnessTexture;
    const occInfo = data.occlusionTexture;
    const mrIndex = textureIndex(mrInfo);
    const occIndex = textureIndex(occInfo);
    if (mrIndex === null && occIndex === null) {
        return undefined;
    }
    if (mrIndex === null || occIndex === null || mrIndex === occIndex) {
        return uploadBasisuTexture(data, ctx, mrInfo ?? occInfo, false);
    }
    data.textures ??= new Map();
    const key = `orm:${mrIndex}:${occIndex}`;
    let tex = data.textures.get(key);
    if (!tex) {
        tex = Promise.all([loadBasisuBitmap(data, mrInfo), loadBasisuBitmap(data, occInfo)]).then(async ([mr, occ]) => {
            if (!mr || !occ) {
                throw new Error(`${NAME}: missing source for metallic-roughness and occlusion composite`);
            }
            return ctx._uploadImage(await compositeOrm(mr, occ), false);
        });
        data.textures.set(key, tex);
    }
    return tex;
}

// Read one interleaved attribute component, decoding its glTF component type to a float. NORMALIZED integer
// attributes (the `normalized` accessor flag) map to [0,1] (unsigned) or [-1,1] (signed); non-normalized ones
// pass through as their integer value. DataView handles unaligned little-endian reads, so any stride is fine.
function readComponent(view: DataView, offset: number, componentType: number, normalized: boolean): number {
    switch (componentType) {
        case FLOAT:
            return view.getFloat32(offset, true);
        case 5125: {
            const v = view.getUint32(offset, true);
            return normalized ? v / 4294967295 : v;
        }
        case 5123: {
            const v = view.getUint16(offset, true);
            return normalized ? v / 65535 : v;
        }
        case 5122: {
            const v = view.getInt16(offset, true);
            return normalized ? Math.max(v / 32767, -1) : v;
        }
        case 5121: {
            const v = view.getUint8(offset);
            return normalized ? v / 255 : v;
        }
        case 5120: {
            const v = view.getInt8(offset);
            return normalized ? Math.max(v / 127, -1) : v;
        }
        default:
            throw new Error(`${NAME}: strided accessor uses unsupported component type: ${componentType}`);
    }
}

function readStridedFloat(json: any, binChunk: DataView, accessorIdx: number): Float32Array {
    const accessor = json.accessors[accessorIdx];
    const bufferView = json.bufferViews[accessor.bufferView];
    const componentType = accessor.componentType;
    const compBytes = COMPONENT_BYTES[componentType];
    if (!compBytes) {
        throw new Error(`${NAME}: strided accessor ${accessorIdx} uses unsupported component type: ${componentType}`);
    }
    const componentCount = TYPE_SIZES[accessor.type] ?? 1;
    const elementBytes = componentCount * compBytes;
    const byteStride = bufferView.byteStride ?? elementBytes;
    if (byteStride < elementBytes) {
        throw new Error(`${NAME}: invalid accessor stride ${byteStride} for accessor ${accessorIdx}`);
    }
    const normalized = accessor.normalized === true;
    const baseOffset = binChunk.byteOffset + (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const view = new DV(binChunk.buffer);
    const out = new F32(accessor.count * componentCount);
    for (let i = 0, o = 0; i < accessor.count; i++) {
        const src = baseOffset + i * byteStride;
        for (let c = 0; c < componentCount; c++, o++) {
            out[o] = readComponent(view, src + c * compBytes, componentType, normalized);
        }
    }
    return out;
}

const ext: GltfFeature = {
    id: NAME,
    async preMesh(json, binChunk, baseUrl) {
        const gltf = json as any;
        prepareBasisuMaterials(gltf, binChunk, baseUrl);
        const decoded = new Map<unknown, DecodedPrimitive>();
        for (const mesh of gltf.meshes ?? []) {
            for (const primitive of mesh.primitives ?? []) {
                const attrs = primitive.attributes ?? {};
                const strided = Object.keys(attrs).some((name) => gltf.bufferViews?.[gltf.accessors?.[attrs[name]]?.bufferView]?.byteStride !== undefined);
                if (!strided) {
                    continue;
                }
                const attributes = new Map<string, Float32Array>();
                for (const name of Object.keys(attrs)) {
                    const accessorIdx = attrs[name];
                    const accessor = gltf.accessors[accessorIdx];
                    if (gltf.bufferViews?.[accessor.bufferView]?.byteStride !== undefined) {
                        attributes.set(name, readStridedFloat(gltf, binChunk, accessorIdx));
                    }
                }
                const posAcc = gltf.accessors[attrs.POSITION];
                const idx =
                    primitive.indices === undefined ? new U32(0) : new U32(resolveAccessor(gltf, binChunk, primitive.indices)._data as Uint16Array | Uint32Array | Uint8Array);
                decoded.set(primitive, {
                    _attributes: attributes,
                    _indices: idx,
                    _vertexCount: posAcc.count,
                    _indexCount: idx.length,
                });
            }
        }
        return decoded;
    },
    async applyMaterial(mat, ctx) {
        const data = mat._rawMatDef?.[BASISU_MATERIAL_DATA] as BasisuMaterialData | undefined;
        if (!data) {
            return null;
        }
        const [baseColorTexture, ormTexture, normalTexture, emissiveTexture, specularTexture, specularColorTexture, reflectanceMod] = await Promise.all([
            uploadBasisuTexture(data, ctx, data.baseColorTexture, true),
            uploadOrmTexture(data, ctx),
            uploadBasisuTexture(data, ctx, data.normalTexture, false),
            uploadBasisuTexture(data, ctx, data.emissiveTexture, true),
            uploadBasisuTexture(data, ctx, data.specularTexture, false),
            // specularColorTexture → reflectanceTexture: load LINEAR so the GPU does not
            // sRGB-decode on sample; the reflectance shader applies its own pow(2.2)
            // (BJS toLinearSpace parity). sRGB-format here would gamma-decode twice.
            uploadBasisuTexture(data, ctx, data.specularColorTexture, false),
            // `prepareBasisuMaterials` strips the KTX2 specular textures out of the shared
            // json before gltf-ext-dielectric runs, so dielectric's `needsReflectance` never
            // sees them. Gate the opt-in setter here on the source declarations — otherwise a
            // texture-only KHR_materials_specular asset (default factors, default IOR) uploads
            // both maps but never registers the reflectance ext, so nothing samples them.
            data.specularTexture || data.specularColorTexture ? import("../material/pbr/set-metallic-reflectance.js") : undefined,
        ]);
        // The core applies baseColorFactor only beside a core base color image, which this extension
        // stripped, so the factor's RGB travels with the supplied texture (as metallic/roughness do
        // below). Its alpha is forwarded as 1: BLEND/MASK already carry the factor alpha as the
        // material `alpha` the shader multiplies in, and OPAQUE ignores alpha.
        const f = mat._baseColorFactor;
        const out: Partial<PbrMaterialProps> = {
            ...(baseColorTexture ? { baseColorTexture, ...(f[0] !== 1 || f[1] !== 1 || f[2] !== 1 ? { baseColorFactor: [f[0], f[1], f[2], 1] } : undefined) } : undefined),
            ...(ormTexture
                ? {
                      ormTexture,
                      ...(data.metallicRoughnessTexture ? { metallicFactor: mat._metallicFactor, roughnessFactor: mat._roughnessFactor } : undefined),
                      ...(data.occlusionTexture ? { occlusionStrength: 1.0, occlusionTexCoord: data.occlusionTexture.texCoord ?? 0 } : undefined),
                  }
                : undefined),
            ...(normalTexture ? { normalTexture, normalTextureScale: data.normalTexture?.scale ?? 1 } : undefined),
            ...(emissiveTexture ? { emissiveTexture } : undefined),
        };
        // Routed through the setter (not written onto `out` directly) so the reflectance ext
        // is registered — the setter is the only thing that calls `_registerPbrExt`.
        if (reflectanceMod && (specularTexture || specularColorTexture)) {
            reflectanceMod.setPbrMetallicReflectance(out, {
                ...(specularTexture ? { texture: specularTexture, useOnlyMetallicFromTexture: true } : undefined),
                ...(specularColorTexture ? { reflectanceTexture: specularColorTexture } : undefined),
            });
        }
        if (!out.baseColorTexture && !out.ormTexture && !out.normalTexture && !out.emissiveTexture && !specularTexture && !specularColorTexture) {
            return null;
        }
        return out;
    },
};

export default ext;
