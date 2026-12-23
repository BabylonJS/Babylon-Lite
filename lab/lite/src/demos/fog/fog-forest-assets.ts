/** The forest's files, by their path in the BabylonJS/Assets repository (served from assets.babylonjs.com): the cropped
 *  Poly Haven Pine Forest (CC0) and its caster models, the sky HDRI and the starry night sky. The main GLB also embeds
 *  the tiled-terrain layers and the crop outline (`asset.extras.pineForest`). See
 *  docs/lite/architecture/56-volumetric-fog.md. */
export const FOREST_FILES = {
    main: "meshes/PineForest/pine-forest-ruins-f35-b10.glb",
    casters: "meshes/PineForest/pine-forest-ruins-f35-b10-casters.glb",
    environment: "ibl/evening_road_01_puresky_1k.hdr",
    nightSky: "skyboxes/starry_night_skybox.png",
} as const;

const ASSETS_URL = "https://assets.babylonjs.com/";

export function forestAssetUrl(file: string): string {
    return ASSETS_URL + file;
}

/** The subset of a glTF document the forest reads from a GLB's JSON chunk. */
export interface GltfJson {
    asset: { extras?: Record<string, unknown> };
    nodes?: { name?: string; mesh?: number; extras?: Record<string, unknown> }[];
    meshes?: { name?: string; primitives: { indices?: number }[] }[];
    accessors?: { count: number }[];
    images?: { name?: string; bufferView?: number; mimeType?: string }[];
    bufferViews?: { byteOffset?: number; byteLength: number }[];
}

export interface Glb {
    /** The whole file, for `loadGltf`. */
    readonly data: ArrayBuffer;
    readonly json: GltfJson;
    readonly bin: Uint8Array;
}

/** Fetches a forest GLB and splits its JSON and binary chunks, so the demo can read `extras` and embedded images that
 *  the loader does not expose. */
export async function fetchForestGlb(file: string): Promise<Glb> {
    const response = await fetch(forestAssetUrl(file));
    if (!response.ok) {
        throw new Error(`${file} could not be downloaded (HTTP ${response.status}).`);
    }
    const data = await response.arrayBuffer();
    const view = new DataView(data);
    if (data.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67 || view.getUint32(16, true) !== 0x4e4f534a) {
        throw new Error(`${file} is not a GLB.`);
    }
    const jsonLength = view.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, jsonLength))) as GltfJson;
    const binHeader = 20 + jsonLength;
    const bin = binHeader + 8 <= data.byteLength ? new Uint8Array(data, binHeader + 8, view.getUint32(binHeader, true)) : new Uint8Array(0);
    return { data, json, bin };
}

/** A copy of the GLB image named `name` (images embedded through a buffer view only). */
export function glbImage(glb: Glb, name: string): Blob {
    const image = glb.json.images?.find((item) => item.name === name);
    const view = image?.bufferView === undefined ? undefined : glb.json.bufferViews?.[image.bufferView];
    if (!image || !view) {
        throw new Error(`Missing embedded image ${name}.`);
    }
    const offset = view.byteOffset ?? 0;
    return new Blob([glb.bin.slice(offset, offset + view.byteLength)], { type: image.mimeType ?? "application/octet-stream" });
}

/** Unique triangles of every indexed primitive in a GLB. */
export function glbTriangles(glb: Glb): number {
    let triangles = 0;
    for (const mesh of glb.json.meshes ?? []) {
        for (const primitive of mesh.primitives) {
            triangles += primitive.indices === undefined ? 0 : (glb.json.accessors?.[primitive.indices]?.count ?? 0) / 3;
        }
    }
    return triangles;
}
