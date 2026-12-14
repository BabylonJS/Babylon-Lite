/** Mixed KHR_materials_pbrSpecularGlossiness / KHR_texture_basisu workflow. */
import specGloss, { SPEC_GLOSS } from "./gltf-ext-spec-gloss.js";
import { loadBasisuBitmap, textureUsesBasisu, uploadBasisuTexture, type BasisuMaterialData } from "./gltf-ext-basisu.js";
import uvTransform from "./gltf-ext-uv-transform.js";
import type { GltfFeature } from "./gltf-feature.js";

interface MixedMaterial extends BasisuMaterialData {
    diffuse: boolean;
    specular: boolean;
    aoOnly?: { index: number; strength?: number };
}

let materials: WeakMap<object, MixedMaterial> | undefined;

const mixed: GltfFeature = {
    ...specGloss,
    wrapTexture(texture, info) {
        const texInfo = info as { texCoord?: number; extensions?: { KHR_texture_transform?: unknown } } | undefined;
        // Keep UV1 active even if a compressed AO slot was removed before the loader scans texture infos.
        return texInfo?.texCoord === 1 && !texInfo.extensions?.KHR_texture_transform ? uvTransform.wrapTexture!(texture, info) : texture;
    },
    async preMesh(document, binChunk, baseUrl) {
        const json = document as { materials?: any[] };
        for (const raw of json.materials ?? []) {
            const sg = raw.extensions?.[SPEC_GLOSS];
            if (!sg) {
                continue;
            }
            const diffuse = textureUsesBasisu(json, sg.diffuseTexture);
            const specular = textureUsesBasisu(json, sg.specularGlossinessTexture);
            const aoOnly = !sg.specularGlossinessTexture && textureUsesBasisu(json, raw.occlusionTexture) ? raw.occlusionTexture : undefined;
            if (diffuse || specular || aoOnly) {
                (materials ??= new WeakMap()).set(raw, { json, binChunk, baseUrl, diffuse, specular, aoOnly });
                if (aoOnly) {
                    // This hook runs before BasisU's preMesh, after neural replacement stripped its slots.
                    delete raw.occlusionTexture;
                }
            }
        }
        return new Map();
    },
    async applyMaterial(mat, ctx) {
        const raw = mat._rawMatDef;
        const data = materials?.get(raw);
        if (!data) {
            return specGloss.applyMaterial!(mat, ctx);
        }
        const sg = raw.extensions[SPEC_GLOSS];
        const out = (await specGloss.applyMaterial!(mat, {
            ...ctx,
            async _texture(info, sRGB) {
                if ((data.diffuse && info === sg.diffuseTexture) || (data.specular && info === sg.specularGlossinessTexture)) {
                    const texture = await uploadBasisuTexture(data, ctx, info, sRGB);
                    return texture && uvTransform.wrapTexture!(texture, info);
                }
                return ctx._texture(info, sRGB);
            },
        }))!;
        if (out.specGlossTexture) {
            // Neither slot's upload bakes factors, including a raster specular texture paired with compressed diffuse.
            const [r, g, b] = sg.specularFactor ?? [1, 1, 1];
            const a = sg.glossinessFactor ?? 1;
            if (r !== 1 || g !== 1 || b !== 1 || a !== 1) {
                const { enableGltfSpecGlossFactors } = await import("./gltf-spec-gloss-factors.js");
                enableGltfSpecGlossFactors(mat, [r, g, b, a]);
            }
        }
        const ao = data.aoOnly;
        if (ao) {
            const bitmap = await loadBasisuBitmap(data, ao);
            if (bitmap) {
                try {
                    const { uploadSpecGlossOcclusion } = await import("./gltf-spec-gloss-occlusion.js");
                    out.ormTexture = await uploadSpecGlossOcclusion(ctx, bitmap, ao);
                    out.occlusionStrength = ao.strength ?? 1;
                } finally {
                    bitmap.close();
                }
            }
        }
        return out;
    },
};

export default mixed;
