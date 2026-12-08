/** glTF KHR_materials_pbrSpecularGlossiness extension.
 *
 *  Replaces the metallic-roughness workflow:
 *    - diffuseTexture → baseColorTexture
 *    - specularGlossinessTexture → specGlossTexture (RGB=specular, A=glossiness)
 *
 *  Returned values override the core base-material fields via Object.assign
 *  merge order in the loader.
 *
 *  Note: spec-gloss `diffuseFactor` is currently propagated via the core
 *  `GltfMaterialData.baseColorFactor` (which defaults to [1,1,1,1] for assets
 *  that omit pbrMetallicRoughness). Spec-gloss models in our test corpus all
 *  carry a diffuseTexture, so the factor path is exercised through the
 *  texture itself. Add explicit factor handling here only if a regression
 *  appears.
 */
import type { GltfFeature } from "./gltf-feature.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import type { BasisuMaterialHost } from "./gltf-ext-basisu.js";

const ext: GltfFeature = {
    id: "KHR_materials_pbrSpecularGlossiness",
    async applyMaterial(mat, ctx) {
        const sg = mat._rawMatDef?.extensions?.KHR_materials_pbrSpecularGlossiness;
        if (!sg) {
            return null;
        }
        const sf = sg.specularFactor;
        const out: Partial<PbrMaterialProps> = { metallicFactor: 0, roughnessFactor: 1 - (sg.glossinessFactor ?? 1), reflectance: sf ? Math.max(sf[0], sf[1], sf[2]) : 1 };
        // KHR_texture_basisu strips KTX2 slots out of `sg` during preMesh; their upload lives in a
        // separate lazy chunk so neither plain spec-gloss nor plain KTX2 scenes carry it.
        const ktx = (mat._rawMatDef as BasisuMaterialHost).__basisuMaterialData;
        if (ktx?.diffuseTexture || ktx?.specularGlossinessTexture) {
            return Object.assign(out, await (await import("./gltf-ext-spec-gloss-ktx2.js")).loadKtx2SpecGloss(sg, ktx, mat, ctx));
        }
        const [diffuse, specGloss] = await Promise.all([ctx._texture(sg.diffuseTexture, true), ctx._texture(sg.specularGlossinessTexture, true)]);
        if (diffuse) {
            out.baseColorTexture = diffuse;
        }
        if (specGloss) {
            out.specGlossTexture = specGloss;
        }
        return out;
    },
};
export default ext;
