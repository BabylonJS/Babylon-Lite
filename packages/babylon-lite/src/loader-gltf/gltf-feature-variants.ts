/** KHR_materials_variants feature.
 *  Triggered when the root extension carries variant definitions. Per-asset
 *  hook builds variant material data shared with the material-ext driver. */

import type { AssetContainer } from "../asset-container.js";
import { collectPbrBoundTextures } from "../material/pbr/collect-pbr-bound-textures.js";
import { type PbrMaterialProps } from "../material/pbr/pbr-material.js";
import { acquireTexture } from "../resource/texture-acquire.js";
import { releaseTexture } from "../resource/texture-release.js";
import type { GltfFeature } from "./gltf-feature.js";
import { _registerAssetContainerSceneCleanup } from "./gltf-scene-cleanup.js";
import type { MaterialVariantData } from "./material-variants.js";

function createVariantTextureSetup(data: MaterialVariantData): NonNullable<AssetContainer["_sceneSetup"]> {
    const textures = [data.originals, ...Object.values(data.variants)].flat().flatMap(({ material }) => {
        const pbr = material as PbrMaterialProps;
        const bound = collectPbrBoundTextures(pbr);
        if (!pbr._preparedPlugins) {
            // Variants can own plugin textures before the material builds a renderable.
            for (const plugin of pbr.plugins ?? []) {
                if (plugin.isEnabled !== false) {
                    plugin.getActiveTextures?.(bound);
                }
            }
        }
        return bound;
    });

    return (scene, container) => {
        textures.forEach(acquireTexture);
        _registerAssetContainerSceneCleanup(container, scene, () => textures.forEach(releaseTexture));
    };
}

const feature: GltfFeature = {
    id: "KHR_materials_variants",
    async applyAsset(meshes, _root, ctx) {
        const variantNames: string[] | undefined = ctx._json.extensions?.KHR_materials_variants?.variants?.map((v: { name: string }) => v.name);
        if (!variantNames?.length) {
            return {};
        }
        const { loadVariantMaterials } = await import("./gltf-variants.js");
        const materialVariants = await loadVariantMaterials(
            ctx._json,
            ctx._binChunk,
            ctx._baseUrl,
            variantNames,
            meshes,
            ctx._engine,
            ctx._matExts,
            ctx._runMatExts!,
            ctx._wrapTex,
            ctx._samplerFor
        );
        return { materialVariants, _sceneSetup: createVariantTextureSetup(materialVariants) };
    },
};
export default feature;
