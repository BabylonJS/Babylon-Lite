/** glTF KHR_materials_pbrSpecularGlossiness extension.
 *
 *  Replaces the metallic-roughness workflow:
 *    - diffuseTexture → baseColorTexture
 *    - specularGlossinessTexture → specGlossTexture (RGB=specular, A=glossiness)
 *
 *  Returned values override the core base-material fields via Object.assign
 *  merge order in the loader.
 */
import type { GltfFeature } from "./gltf-feature.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import type { BasisuMaterialHost } from "./gltf-ext-basisu.js";
import { getGltfBaseColorRgbFactor } from "./gltf-pbr-builder.js";

async function packOcclusionAsOrm(image: ImageBitmap): Promise<ImageBitmap> {
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height);
    for (let i = 0; i < pixels.data.length; i += 4) {
        pixels.data[i + 1] = 255;
        pixels.data[i + 2] = 0;
    }
    context.putImageData(pixels, 0, 0);
    return createImageBitmap(canvas);
}

const ext: GltfFeature = {
    id: "KHR_materials_pbrSpecularGlossiness",
    async preParse(json) {
        for (const material of json.materials ?? []) {
            const sg = material.extensions?.KHR_materials_pbrSpecularGlossiness;
            if (sg) {
                // Select the workflow before image resolution or BasisU source selection.
                const pbr = (material.pbrMetallicRoughness ??= {});
                delete pbr.baseColorTexture;
                delete pbr.metallicRoughnessTexture;
                pbr.baseColorFactor = sg.diffuseFactor ?? [1, 1, 1, 1];
                pbr.metallicFactor = 0;
                // Keep the synthesized ORM channel neutral; applyMaterial supplies the factor.
                pbr.roughnessFactor = 1;
            }
        }
    },
    async applyMaterial(mat, ctx) {
        const sg = mat._rawMatDef?.extensions?.KHR_materials_pbrSpecularGlossiness;
        if (!sg) {
            return null;
        }
        const sf = sg.specularFactor;
        const out: Partial<PbrMaterialProps> = { metallicFactor: 0, roughnessFactor: 1 - (sg.glossinessFactor ?? 1), reflectance: sf ? Math.max(sf[0], sf[1], sf[2]) : 1 };
        // KHR_texture_basisu records the KTX2 slots in `sg` during preMesh; their upload lives in a
        // separate lazy chunk so neither plain spec-gloss nor plain KTX2 scenes carry it.
        const ktx = (mat._rawMatDef as BasisuMaterialHost).__basisuMaterialData;
        if (ktx?.diffuseTexture || ktx?.specularGlossinessTexture) {
            return Object.assign(out, await (await import("./gltf-ext-spec-gloss-ktx2.js")).loadKtx2SpecGloss(sg, ktx, mat, ctx));
        }
        const [diffuse, specGloss] = await Promise.all([ctx._texture(sg.diffuseTexture, true), ctx._texture(sg.specularGlossinessTexture, true)]);
        if (diffuse) {
            out.baseColorTexture = diffuse;
            out.baseColorFactor = getGltfBaseColorRgbFactor(mat._baseColorFactor);
        }
        if (specGloss) {
            out.specGlossTexture = specGloss;
        }
        if (mat._occlusionImage && !mat._metallicRoughnessImage) {
            const orm = await packOcclusionAsOrm(mat._occlusionImage);
            try {
                out.ormTexture = ctx._uploadImage(orm, false);
            } finally {
                if (!out.ormTexture || !ctx._engine._dlr) {
                    orm.close();
                }
            }
        }
        return out;
    },
};
export default ext;
