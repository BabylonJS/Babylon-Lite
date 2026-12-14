import { _registerPbrExt } from "../material/pbr/pbr-flags.js";
import { registerPbrPlugins } from "../material/plugin/pbr-plugin-bridge.js";
import type { GltfMaterialData } from "./gltf-material.js";

export type SpecGlossFactors = readonly [number, number, number, number];

/** Use the glossiness factor directly when an unmodified KTX2 occupies the ORM slot for AO only. */
export function enableGltfSpecGlossOcclusion(material: GltfMaterialData): void {
    registerPbrPlugins(_registerPbrExt);
    const previous = material._onMaterialCreated;
    material._onMaterialCreated = (props) => {
        previous?.(props);
        // A later feature (e.g. neural decode) can still supply sampled glossiness.
        if (!props.specGlossTexture) {
            (props.plugins ??= []).push({
                name: "gltf-spec-gloss-occlusion",
                getCustomCode: (stage) => (stage === "fragment" ? { CUSTOM_FRAGMENT_UPDATE_DIFFUSE: "roughness=clamp(material.roughnessFactor,0.0,1.0);" } : null),
            });
        }
    };
}

/** Enroll only materials whose sampled specular RGB or glossiness still needs a factor. */
export function enableGltfSpecGlossFactors(material: GltfMaterialData, factors: SpecGlossFactors): void {
    registerPbrPlugins(_registerPbrExt);
    const previous = material._onMaterialCreated;
    material._onMaterialCreated = (props) => {
        previous?.(props);
        (props.plugins ??= []).push({
            name: "gltf-spec-gloss-factors",
            getUniforms: () => ({ ubo: [{ name: "specGlossFactors", type: "vec4<f32>" }] }),
            getCustomCode: (stage) =>
                stage === "fragment"
                    ? {
                          CUSTOM_FRAGMENT_UPDATE_DIFFUSE: `specGloss*=material.specGlossFactors;
roughness=clamp(1.0-specGloss.a,0.0,1.0);`,
                      }
                    : null,
            writeUbo(data, offsets) {
                const offset = offsets.get("specGlossFactors");
                if (offset !== undefined) {
                    data.set(factors, offset / 4);
                }
            },
        });
    };
}
