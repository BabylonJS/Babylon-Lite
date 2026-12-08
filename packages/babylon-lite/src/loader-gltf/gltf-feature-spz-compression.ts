import type { GltfFeature } from "./gltf-feature.js";
import type { GltfSpzData } from "./gltf-spz-decode.js";
import type { GaussianSplattingMesh } from "../mesh/GaussianSplatting/gaussian-splatting-mesh.js";
import { attachParsedSplat } from "../loader-splat/load-splat.js";
import { _prependEnabledGltfFeature } from "./gltf-feature-hooks.js";
import { decodeGltfSpz } from "./gltf-spz-decode.js";
import { gsSpzCompensationFragment } from "./gltf-spz-compensation.js";

/** Decoder options for opt-in SPZ-compressed glTF Gaussian splats. */
export interface GltfSpzCompressionOptions {
    /** Optional V4 WASM ES-module URL. Omit for Adobe's default; explicitly undefined disables V4. */
    spzLibraryUrl?: string;
}

interface Primitive {
    mode?: number;
    extensions?: {
        KHR_gaussian_splatting?: { extensions?: Record<string, { bufferView: number } | undefined> };
    };
}

interface SpzGltf {
    extensionsUsed?: string[];
    meshes?: { name?: string; primitives: Primitive[] }[];
    nodes?: { mesh?: number }[];
    bufferViews?: { byteOffset?: number; byteLength: number }[];
}

interface PreparedSplat {
    meshIndex: number;
    name: string;
    parsed: GltfSpzData;
}

let enabled = false;
let decoderOptions: GltfSpzCompressionOptions = {};

const NAME = "KHR_gaussian_splatting_compression_spz";

/** Enable both draft names of SPZ-compressed glTF splats before calling loadGltf.
 * Unused scenes ship no extension dispatch, decoder or codec code. */
export function enableGltfSpzCompression(options: GltfSpzCompressionOptions = {}): void {
    decoderOptions = { ...options };
    if (enabled) {
        return;
    }
    enabled = true;
    const prepared = new WeakMap<object, PreparedSplat[]>();
    const feature: GltfFeature = {
        id: NAME,
        async preParse(json: SpzGltf, binary) {
            const records: PreparedSplat[] = [];
            const optionsForLoad = decoderOptions;
            for (const [meshIndex, mesh] of (json.meshes ?? []).entries()) {
                const kept: Primitive[] = [];
                for (const [primitiveIndex, primitive] of mesh.primitives.entries()) {
                    const extensions = primitive.extensions?.KHR_gaussian_splatting?.extensions;
                    const extension = extensions?.[NAME + "_2"] ?? extensions?.[NAME];
                    if (!extension) {
                        kept.push(primitive);
                        continue;
                    }
                    if (primitive.mode !== undefined && primitive.mode !== 0) {
                        throw new Error("glTF SPZ: Gaussian splats require POINTS mode");
                    }
                    const view = Number.isInteger(extension.bufferView) ? json.bufferViews?.[extension.bufferView] : undefined;
                    const offset = view?.byteOffset ?? 0;
                    const length = view?.byteLength ?? 0;
                    if (!view || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length <= 0 || offset + length > binary.byteLength) {
                        throw new Error("glTF SPZ: invalid bufferView");
                    }
                    const bytes = new Uint8Array(binary.buffer, binary.byteOffset + offset, length);
                    records.push({
                        meshIndex,
                        name: `${mesh.name ?? "splat"}_${meshIndex}_${primitiveIndex}`,
                        parsed: await decodeGltfSpz(bytes, optionsForLoad),
                    });
                }
                mesh.primitives = kept;
            }
            prepared.set(json, records);
        },
        async applyAsset(_meshes, _root, ctx) {
            const json = ctx._json as SpzGltf;
            const records = prepared.get(json) ?? [];
            prepared.delete(json);
            return {
                _gaussianSplats: [],
                _sceneSetup(scene, container) {
                    const ready: Promise<GaussianSplattingMesh>[] = (container._gaussianSplats ??= []);
                    for (const [nodeIndex, node] of (json.nodes ?? []).entries()) {
                        const parent = ctx._nodeMap?.[nodeIndex];
                        if (!parent) {
                            continue;
                        }
                        for (const record of records) {
                            if (record.meshIndex !== node.mesh) {
                                continue;
                            }
                            ready.push(
                                attachParsedSplat(scene, record.name, record.parsed, record.parsed.trainedWithAntialiasing ? [gsSpzCompensationFragment] : undefined).then(
                                    (mesh) => {
                                        // Undo buildSplatGeometry's Y reflection; the glTF parent owns handedness and node transforms.
                                        mesh.scaling.y = -1;
                                        mesh.parent = parent;
                                        parent.children.push(mesh);
                                        return mesh;
                                    }
                                )
                            );
                        }
                    }
                },
            };
        },
    };
    _prependEnabledGltfFeature((json: SpzGltf) => !!json.extensionsUsed?.some((name) => name === NAME || name === NAME + "_2"), feature);
}
