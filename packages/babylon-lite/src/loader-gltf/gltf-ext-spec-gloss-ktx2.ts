/** KTX2 (KHR_texture_basisu) textures for KHR_materials_pbrSpecularGlossiness.
 *
 *  Loaded lazily by the spec-gloss feature only when KHR_texture_basisu selected a spec-gloss slot
 *  during preMesh, so the basisu uploader is already resident. This path forwards `diffuseFactor`
 *  (RGB as baseColorFactor, A as alpha for non-OPAQUE materials) for either KTX2 or image diffuse.
 */
import type { GltfMatExtCtx, GltfMaterialData } from "./gltf-material.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import { uploadBasisuTexture, type BasisuMaterialData } from "./gltf-ext-basisu.js";
import uvTransform from "./gltf-ext-uv-transform.js";

/** @internal */
export async function loadKtx2SpecGloss(sg: any, ktx: BasisuMaterialData, mat: GltfMaterialData, ctx: GltfMatExtCtx): Promise<Partial<PbrMaterialProps>> {
    const load = async (info: unknown, compressed: boolean) => {
        if (!compressed) {
            return ctx._texture(info, true);
        }
        const texture = await uploadBasisuTexture(ktx, ctx, info, true);
        return texture ? uvTransform.wrapTexture!(texture, info) : undefined;
    };
    const [diffuse, specGloss] = await Promise.all([load(sg.diffuseTexture, !!ktx.diffuseTexture), load(sg.specularGlossinessTexture, !!ktx.specularGlossinessTexture)]);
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
