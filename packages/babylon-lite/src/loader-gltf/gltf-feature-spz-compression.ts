import type { GltfFeature } from "./gltf-feature.js";
import type { GltfSpzData } from "./gltf-spz-decode.js";
import type { GaussianSplattingMesh } from "../mesh/GaussianSplatting/gaussian-splatting-mesh.js";
import type { TransformNode } from "../scene/transform-node.js";
import { _prependEnabledGltfFeature } from "./gltf-feature-hooks.js";
import { decodeGltfSpz } from "./gltf-spz-decode.js";
import { gsSpzCompensationFragment } from "./gltf-spz-compensation.js";
import { addDeferredSceneRenderables } from "../scene/scene-core.js";
import { _registerAssetContainerSceneCleanup } from "./gltf-scene-cleanup.js";
import { attachSpzSplat } from "./gltf-spz-attach.js";
import { setSubtreeVisible } from "../scene/visibility.js";

/** Decoder options for opt-in SPZ-compressed glTF Gaussian splats. */
export interface GltfSpzCompressionOptions {
    /** Optional V4 WASM ES-module URL. Omit for Adobe's default; undefined disables V4. */
    spzLibraryUrl?: string | undefined;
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
    nodes?: { mesh?: number; children?: number[] }[];
    scenes?: { nodes?: number[] }[];
    scene?: number;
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

function getSelectedSceneMeshIndices(json: SpzGltf): Set<number> {
    const nodes = json.nodes ?? [];
    const roots = json.scenes?.[json.scene ?? 0]?.nodes ?? [];
    const pending = roots.slice();
    const visited = new Set<number>();
    const meshes = new Set<number>();
    while (pending.length) {
        const nodeIndex = pending.pop()!;
        if (!Number.isInteger(nodeIndex) || nodeIndex < 0 || nodeIndex >= nodes.length || visited.has(nodeIndex)) {
            continue;
        }
        visited.add(nodeIndex);
        const node = nodes[nodeIndex]!;
        if (Number.isInteger(node.mesh)) {
            meshes.add(node.mesh!);
        }
        if (node.children) {
            for (const child of node.children) {
                pending.push(child);
            }
        }
    }
    return meshes;
}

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
            const selectedMeshes = getSelectedSceneMeshIndices(json);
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
                    if (selectedMeshes.has(meshIndex)) {
                        const bytes = new Uint8Array(binary.buffer, binary.byteOffset + offset, length);
                        records.push({
                            meshIndex,
                            name: `${mesh.name ?? "splat"}_${meshIndex}_${primitiveIndex}`,
                            parsed: await decodeGltfSpz(bytes, optionsForLoad),
                        });
                    }
                }
                mesh.primitives = kept;
            }
            prepared.set(json, records);
        },
        async applyAsset(_meshes, _root, ctx) {
            const json = ctx._json as SpzGltf;
            const records = prepared.get(json) ?? [];
            prepared.delete(json);
            if (!records.length) {
                return {};
            }
            const recordsByMesh = new Map<number, PreparedSplat[]>();
            for (const record of records) {
                const meshRecords = recordsByMesh.get(record.meshIndex);
                if (meshRecords) {
                    meshRecords.push(record);
                } else {
                    recordsByMesh.set(record.meshIndex, [record]);
                }
            }
            return {
                _gaussianSplats: [],
                _sceneSetup(scene, container) {
                    const ready: Promise<GaussianSplattingMesh>[] = (container._gaussianSplats ??= []);
                    // This insertion's attachments; `ready` may also hold other scenes' promises.
                    const pending: Promise<GaussianSplattingMesh>[] = [];
                    const attached: Array<{ parent: TransformNode; mesh: GaussianSplattingMesh; detach: () => void }> = [];
                    let removed = false;
                    let endWait!: () => void;
                    const removal = new Promise<void>((resolve) => (endWait = resolve));
                    for (const [nodeIndex, node] of (json.nodes ?? []).entries()) {
                        const parent = ctx._nodeMap?.[nodeIndex];
                        if (!parent || !Number.isInteger(node.mesh)) {
                            continue;
                        }
                        for (const record of recordsByMesh.get(node.mesh!) ?? []) {
                            const attachment = attachSpzSplat(
                                scene,
                                record.name,
                                record.parsed,
                                record.parsed.trainedWithAntialiasing ? [gsSpzCompensationFragment] : undefined,
                                () => removed
                            ).then(({ mesh, detach }) => {
                                if (removed) {
                                    detach();
                                    return mesh;
                                }
                                // Undo buildSplatGeometry's Y reflection; the glTF parent owns handedness and node transforms.
                                mesh.scaling.y = -1;
                                mesh.parent = parent;
                                parent.children.push(mesh);
                                if (parent.visible === false) {
                                    setSubtreeVisible(mesh, false);
                                }
                                attached.push({ parent, mesh, detach });
                                return mesh;
                            });
                            ready.push(attachment);
                            pending.push(attachment);
                        }
                    }
                    addDeferredSceneRenderables(scene, async () => {
                        // Removal ends the wait; live SPZ attachment errors still fail registration.
                        await Promise.race([Promise.all(pending), removal]);
                        return { renderables: [] };
                    });
                    _registerAssetContainerSceneCleanup(container, scene, () => {
                        removed = true;
                        endWait();
                        for (const { parent, mesh, detach } of attached.splice(0)) {
                            const index = parent.children.indexOf(mesh);
                            if (index >= 0) {
                                parent.children.splice(index, 1);
                            }
                            mesh.parent = null;
                            detach();
                        }
                    });
                },
            };
        },
    };
    _prependEnabledGltfFeature((json: SpzGltf) => !!json.extensionsUsed?.some((name) => name === NAME || name === NAME + "_2"), feature);
}
