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
import { getGltfBaseColorRgbFactor } from "./gltf-pbr-builder.js";

export const SPEC_GLOSS = "KHR_materials_pbrSpecularGlossiness";

const ext: GltfFeature = {
    id: SPEC_GLOSS,
    async preParse(json) {
        for (const material of json.materials ?? []) {
            const sg = material.extensions?.[SPEC_GLOSS];
            if (sg) {
                material.pbrMetallicRoughness = { baseColorFactor: sg.diffuseFactor, metallicFactor: 0 };
            }
        }
    },
    async applyMaterial(mat, ctx) {
        const sg = mat._rawMatDef?.extensions?.[SPEC_GLOSS];
        if (!sg) {
            return null;
        }
        const sf = sg.specularFactor;
        const out: Partial<PbrMaterialProps> = { metallicFactor: 0, roughnessFactor: 1 - (sg.glossinessFactor ?? 1), reflectance: sf ? Math.max(sf[0], sf[1], sf[2]) : 1 };
        const [diffuse, specGloss] = await Promise.all([ctx._texture(sg.diffuseTexture, true), ctx._texture(sg.specularGlossinessTexture, true)]);
        if (diffuse) {
            out.baseColorTexture = diffuse;
            out.baseColorFactor = getGltfBaseColorRgbFactor(mat._baseColorFactor);
        }
        if (specGloss) {
            out.specGlossTexture = specGloss;
        }
        if (!out.specGlossTexture && !mat._occlusionTexCoord && mat._occlusionImage && !mat._metallicRoughnessImage) {
            const { uploadSpecGlossOcclusion } = await import("./gltf-spec-gloss-occlusion.js");
            out.ormTexture = await uploadSpecGlossOcclusion(ctx, mat._occlusionImage, mat._rawMatDef.occlusionTexture);
        }
        return out;
    },
};
export default ext;
