import { loadKtx2Texture2D, markMaterialUboDirty, releaseTexture } from "babylon-lite";
import type { EngineContext, MaterialPlugin, PbrMaterialProps, Texture2D } from "babylon-lite";

interface GroundTextureInfo {
    /** Name of the image embedded in the forest GLB. */
    image: string;
    width: number;
    height: number;
}

interface GroundLayerInfo {
    repeats: number;
    color: GroundTextureInfo;
    normalRoughness: GroundTextureInfo;
}

/** Tiled-terrain manifest stored in the cropped forest GLB (`asset.extras.pineForest.tiledTerrain`). */
export interface PineForestGroundInfo {
    control: GroundTextureInfo;
    layers: GroundLayerInfo[];
}

interface GroundLayer {
    repeats: number;
    color: Texture2D;
    normalRoughness: Texture2D;
}

function uv(texture: Texture2D, coordinate: string): string {
    return texture.invertY ? `vec2<f32>(${coordinate}.x,1.0-${coordinate}.y)` : coordinate;
}

export function createPineForestGroundPlugin(control: Texture2D, layers: readonly GroundLayer[]): MaterialPlugin {
    if (layers.length !== 3 || layers.some((layer) => !Number.isFinite(layer.repeats) || layer.repeats <= 0)) {
        throw new RangeError("Pine Forest ground requires three positive, finite layer repeats.");
    }
    const textures = [control, ...layers.flatMap((layer) => [layer.color, layer.normalRoughness])];
    const names = ["terrainControl", ...layers.flatMap((_, index) => [`terrainColor${index}`, `terrainNormalRough${index}`])];
    const samples = layers
        .map(
            (layer, index) => `let terrainUv${index}=input.uv*${layer.repeats.toFixed(8)};
let terrainColorValue${index}=textureSample(terrainColor${index}T,terrainColor${index}S,${uv(layer.color, `terrainUv${index}`)}).rgb;
let terrainNR${index}=textureSample(terrainNormalRough${index}T,terrainNormalRough${index}S,${uv(layer.normalRoughness, `terrainUv${index}`)});
`
        )
        .join("");
    const normalUv = uv(layers[0]!.normalRoughness, "input.uv");
    const code = `let terrainMaskUv=clamp(${uv(control, "input.uv")},vec2<f32>(${(0.5 / control.width).toFixed(9)},${(0.5 / control.height).toFixed(9)}),vec2<f32>(${(1 - 0.5 / control.width).toFixed(9)},${(1 - 0.5 / control.height).toFixed(9)}));
let terrainMasks=clamp(textureSample(terrainControlT,terrainControlS,terrainMaskUv).rg,vec2<f32>(0.0),vec2<f32>(1.0));
${samples}
baseColor=mix(mix(terrainColorValue0,terrainColorValue1,terrainMasks.r),terrainColorValue2,terrainMasks.g);
roughness=clamp(mix(mix(terrainNR0.a,terrainNR1.a,terrainMasks.r),terrainNR2.a,terrainMasks.g),0.04,1.0);
let terrainTangentNormal=normalize(mix(mix(terrainNR0.xyz*2.0-1.0,terrainNR1.xyz*2.0-1.0,terrainMasks.r),terrainNR2.xyz*2.0-1.0,terrainMasks.g));
let terrainDp1=dpdx(input.worldPos);
let terrainDp2=dpdy(input.worldPos);
let terrainDuv1=dpdx(${normalUv});
let terrainDuv2=dpdy(${normalUv});
let terrainDp2perp=cross(terrainDp2,N_geom);
let terrainDp1perp=cross(N_geom,terrainDp1);
let terrainTangent=terrainDp2perp*terrainDuv1.x+terrainDp1perp*terrainDuv2.x;
let terrainBitangent=-(terrainDp2perp*terrainDuv1.y+terrainDp1perp*terrainDuv2.y);
let terrainDet=max(dot(terrainTangent,terrainTangent),dot(terrainBitangent,terrainBitangent));
let terrainInv=select(inverseSqrt(terrainDet),0.0,terrainDet==0.0);
N=normalize(mat3x3<f32>(terrainTangent*terrainInv,terrainBitangent*terrainInv,N_geom)*terrainTangentNormal);`;
    return {
        name: "pine-forest-tiled-pbr-ground",
        getSamplers: () => names.map((name) => ({ texture: `${name}T`, sampler: `${name}S` })),
        getCustomCode: (stage) => (stage === "fragment" ? { CUSTOM_FRAGMENT_UPDATE_DIFFUSE: code } : null),
        bindTextures: (out) => {
            for (const texture of textures) {
                out.push({ texture });
            }
        },
        getActiveTextures: (out) => {
            out.push(...textures);
        },
    };
}

/** `imageUrl` resolves an embedded image name to a URL the KTX2 loader can fetch (a blob URL of the GLB's bytes). */
export async function installPineForestGround(
    engine: EngineContext,
    material: PbrMaterialProps,
    info: PineForestGroundInfo,
    imageUrl: (image: string) => string
): Promise<() => void> {
    const layerInfo = info.layers;
    if (layerInfo.length !== 3) {
        throw new Error("Missing Pine Forest ground layers.");
    }
    const requests = [
        { info: info.control, srgb: false },
        ...layerInfo.flatMap((layer) => [
            { info: layer.color, srgb: true },
            { info: layer.normalRoughness, srgb: false },
        ]),
    ];
    const settled = await Promise.allSettled(requests.map((request) => loadKtx2Texture2D(engine, imageUrl(request.info.image), request.srgb)));
    const textures: Texture2D[] = [];
    const errors: unknown[] = [];
    for (const result of settled) {
        if (result.status === "fulfilled") {
            textures.push(result.value);
        } else {
            errors.push(result.reason);
        }
    }
    let disposed = false;
    const dispose = (): void => {
        if (disposed) {
            return;
        }
        disposed = true;
        for (const texture of textures) {
            releaseTexture(texture);
        }
    };
    if (errors.length) {
        dispose();
        throw new AggregateError(errors, "Pine Forest tiled ground textures could not be loaded.");
    }
    for (let index = 0; index < requests.length; index++) {
        if (textures[index]!.width !== requests[index]!.info.width || textures[index]!.height !== requests[index]!.info.height) {
            dispose();
            throw new Error("Pine Forest ground texture dimensions do not match the manifest.");
        }
    }
    const layers = layerInfo.map((layer, index) => ({
        repeats: layer.repeats,
        color: textures[1 + index * 2]!,
        normalRoughness: textures[2 + index * 2]!,
    }));
    material.baseColorTexture = undefined;
    material.normalTexture = undefined;
    material.ormTexture = undefined;
    material.baseColorFactor = [1, 1, 1, 1];
    material.metallicFactor = 0;
    material.roughnessFactor = 1;
    material.plugins = [...(material.plugins ?? []), createPineForestGroundPlugin(textures[0]!, layers)];
    markMaterialUboDirty(material);
    return dispose;
}
