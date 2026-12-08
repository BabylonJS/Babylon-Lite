/** KTX2 (KHR_texture_basisu) textures for KHR_materials_pbrSpecularGlossiness.
 *
 *  Loaded lazily by the spec-gloss feature only when KHR_texture_basisu stripped a spec-gloss slot
 *  during preMesh, so the basisu uploader is already resident. This path forwards `diffuseFactor`
 *  (RGB as baseColorFactor, A as alpha for non-OPAQUE materials) for either KTX2 or image diffuse.
 */
import type { GltfMatExtCtx, GltfMaterialData } from "./gltf-material.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import { uploadBasisuTexture, type BasisuMaterialData } from "./gltf-ext-basisu.js";

/** @internal */
export async function loadKtx2SpecGloss(sg: any, ktx: BasisuMaterialData, mat: GltfMaterialData, ctx: GltfMatExtCtx): Promise<Partial<PbrMaterialProps>> {
    const [diffuse, specGloss] = await Promise.all([
        ktx.diffuseTexture ? uploadBasisuTexture(ktx, ctx, ktx.diffuseTexture, true) : ctx._texture(sg.diffuseTexture, true),
        ktx.specularGlossinessTexture ? uploadBasisuTexture(ktx, ctx, ktx.specularGlossinessTexture, true) : ctx._texture(sg.specularGlossinessTexture, true),
    ]);
    const out: Partial<PbrMaterialProps> = {};
    if (diffuse) {
        out.baseColorTexture = diffuse;
        const f: [number, number, number, number] | undefined = sg.diffuseFactor;
        if (f) {
            if (f[0] !== 1 || f[1] !== 1 || f[2] !== 1) {
                out.baseColorFactor = [f[0], f[1], f[2], 1];
            }
            if (mat._alphaMode !== "OPAQUE") {
                out.alpha = f[3];
            }
        }
    }
    if (specGloss) {
        out.specGlossTexture = specGloss;
        if (ktx.specularGlossinessTexture && (sg.specularFactor || sg.glossinessFactor !== undefined)) {
            const s: readonly [number, number, number] = sg.specularFactor ?? [1, 1, 1];
            out._specGlossFactors = [s[0], s[1], s[2], sg.glossinessFactor ?? 1];
        }
    }
    return out;
}
