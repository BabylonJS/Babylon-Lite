/**
 * KHR_materials_variants — glTF parsing + GPU upload for variant materials.
 *
 * Dynamically imported by load-gltf.ts ONLY when the extension is present.
 * This keeps variant code fully tree-shaken from bundles that don't use it.
 */

import type { Mesh } from "../mesh/mesh.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import type { GltfImageCache, GltfMaterialData, GltfMatExtCtx } from "./gltf-material.js";
import { assembleMaterial, makeImageFetcher } from "./gltf-material.js";
import type { GltfFeature, GltfMaterialFeatureRunner } from "./gltf-feature.js";
import type { MaterialVariantData, VariantMeshEntry } from "./material-variants.js";
import type { EngineContext } from "../engine/engine.js";
import { getOrCreateSampler } from "../resource/texture-sampler-pool.js";
import { uploadTex, type GenerateMipmapsFn, type TextureWrapFn, identityTexWrap, applyGltfOptInPbrFeatures } from "./gltf-pbr-builder.js";
import { buildDefaultPbrTexturesExt, assemblePbrPropsExt, applyGltfUvTransform } from "./gltf-pbr-builder-ext.js";

/**
 * Self-contained variant material loader.
 * Parses variant mappings from glTF JSON primitives, assembles + uploads variant materials,
 * and builds MaterialVariantData. Called only when KHR_materials_variants is present.
 */
export async function loadVariantMaterials(
    json: any,
    binChunk: DataView,
    baseUrl: string,
    variantNames: string[],
    meshes: Mesh[],
    engine: EngineContext,
    exts: GltfFeature[],
    runMatExts: GltfMaterialFeatureRunner,
    wrapTex: TextureWrapFn = identityTexWrap,
    samplerFor?: (texInfo: unknown) => GPUSampler
): Promise<MaterialVariantData> {
    const generateMipmaps: GenerateMipmapsFn = (await import("../texture/generate-mipmaps.js")).generateMipmaps;

    const sampler = getOrCreateSampler(engine, {
        magFilter: "linear",
        minFilter: "linear",
        mipmapFilter: "linear",
        addressModeU: "repeat",
        addressModeV: "repeat",
        maxAnisotropy: 4,
    });

    // The core fast path accepts LINEAR/repeat, but variants must still clamp those
    // explicit non-mipmapped samplers to level zero.
    if (!samplerFor && json.samplers?.some((entry: { minFilter?: number }) => entry.minFilter === 9729)) {
        const { makeSamplerFor } = await import("./gltf-sampler-desc.js");
        samplerFor = makeSamplerFor(engine, json, sampler);
    }

    const matCache: Promise<GltfMaterialData>[] = [];
    const imageCache: GltfImageCache = [];
    const fetchImg = makeImageFetcher(json, binChunk, baseUrl, imageCache);
    const getCachedTex = (bitmap: ImageBitmap, srgb: boolean) => uploadTex(engine, bitmap, srgb, sampler, generateMipmaps);
    const extCtx: GltfMatExtCtx = {
        _engine: engine,
        async _texture(texInfo, sRGB) {
            if (!texInfo) {
                return undefined;
            }
            const img = await fetchImg(texInfo);
            return img ? wrapTex(uploadTex(engine, img, sRGB, sampler, generateMipmaps), texInfo) : undefined;
        },
        _uploadImage(bitmap, sRGB, texInfo) {
            return wrapTex(uploadTex(engine, bitmap, sRGB, samplerFor?.(texInfo) ?? sampler, generateMipmaps), texInfo);
        },
    };
    const getMat = (matIdx: number): Promise<GltfMaterialData> => {
        return (matCache[matIdx] ??= assembleMaterial(json, binChunk, matIdx, baseUrl, imageCache));
    };

    const pbrCache = new Map<GltfMaterialData, Promise<PbrMaterialProps>>();
    const getPbr = (gltfMat: GltfMaterialData): Promise<PbrMaterialProps> => {
        let p = pbrCache.get(gltfMat);
        if (!p) {
            p = (async () => {
                // Material features first: a factor fallback for a slot they supply would be
                // displaced in assembly and leak, so the builder skips it.
                const layers = await runMatExts(gltfMat, exts, extCtx);
                const tex = buildDefaultPbrTexturesExt(engine, gltfMat, sampler, generateMipmaps, getCachedTex, wrapTex, layers, samplerFor);
                const props = assemblePbrPropsExt(gltfMat, tex, layers);
                // UV-transform and emissive are opt-in — see the matching gates in load-gltf.ts.
                // Order matters: uv-transform registers its ext first, as it did when both lived
                // inside assemblePbrPropsExt.
                await applyGltfUvTransform(props);
                // Opt-in PBR features decided from the glTF material data — shared with
                // load-gltf.ts so a variant material can't silently lose one.
                await applyGltfOptInPbrFeatures(props, gltfMat);
                return props;
            })();
            pbrCache.set(gltfMat, p);
        }
        return p;
    };

    const originals: VariantMeshEntry[] = [];
    const variants: Record<string, VariantMeshEntry[]> = {};
    for (const name of variantNames) {
        variants[name] = [];
    }

    let meshIdx = 0;
    for (let nodeIdx = 0; nodeIdx < json.nodes.length; nodeIdx++) {
        const node = json.nodes[nodeIdx];
        if (node.mesh === undefined) {
            continue;
        }
        const gltfMesh = json.meshes[node.mesh];
        for (const primitive of gltfMesh.primitives) {
            const mesh = meshes[meshIdx]!;
            const variantExt = primitive.extensions?.KHR_materials_variants;
            if (variantExt?.mappings) {
                originals.push({ mesh, material: mesh.material });
                for (const mapping of variantExt.mappings as { material: number; variants: number[] }[]) {
                    const gltfMat = await getMat(mapping.material);
                    const pbrMat = await getPbr(gltfMat);
                    for (const vi of mapping.variants) {
                        const name = variantNames[vi];
                        if (name) {
                            variants[name]!.push({ mesh, material: pbrMat });
                        }
                    }
                }
            }
            meshIdx++;
        }
    }

    return { names: variantNames, variants, originals };
}
