/**
 * glTF optional-feature registry.
 *
 * The `_features` table maps every optional glTF capability to a `[trigger, load]`
 * pair: a cheap trigger plus a dynamic `import()` of the feature's `GltfFeature`
 * module. A trigger is either an exact `extensionsUsed` name (the common case) or
 * a predicate over the parsed JSON for features that aren't a simple extension
 * membership (ORM compositing, skeletons, morph targets, animations, dielectric
 * material cluster).
 *
 * This whole module is itself dynamically imported by the core loader
 * (`load-gltf.ts`) ONLY when the asset can possibly trigger at least one feature
 * — so assets that use no optional features (plain metallic-roughness GLBs) never
 * pay for the table or its import thunks.
 *
 * The core loader knows zero feature names; new extensions are added here alone.
 */
import type { GltfFeature } from "./gltf-feature.js";
import type { GltfMatExtCtx, GltfMaterialData } from "./gltf-material.js";
import { mat4Determinant3 } from "../math/mat4-determinant3.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import { anyPrimitive, needsOrmComposite } from "./gltf-parser.js";
import { _rightHanded } from "#coordinate-system";

/** Dynamic `import()` of a feature's `GltfFeature` module. */
type Loader = (used: readonly string[]) => Promise<{ default: GltfFeature }>;
/** Either an exact `extensionsUsed` name, or a predicate over the parsed JSON. */
type Trigger = string | ((json: any) => boolean);

const M = "KHR_materials_";
/** Shared with the primitive-topology trigger below, which must exclude these primitives. */
const GS = "KHR_gaussian_splatting";
const BASISU = "KHR_texture_basisu";

const _features: [Trigger, Loader][] = [
    // Pre-parse features (buffer-level): order matters — meshopt decompresses
    // bufferViews first, then sparse accessors are materialized (so their base can
    // read decompressed data), then quantization dequantizes the resulting accessors.
    ["EXT_meshopt_compression", () => import("./gltf-feature-meshopt.js")],
    [(j) => !!(j.accessors as any[] | undefined)?.some((a) => a.sparse), () => import("./gltf-feature-sparse.js")],
    ["KHR_mesh_quantization", () => import("./gltf-ext-quantization.js")],
    // Pre-mesh features (geometry decompression)
    ["KHR_draco_mesh_compression", () => import("./gltf-feature-draco.js")],
    // Material extensions
    [M + "clearcoat", () => import("./gltf-ext-clearcoat.js")],
    [M + "iridescence", () => import("./gltf-ext-iridescence.js")],
    [M + "emissive_strength", () => import("./gltf-ext-emissive-strength.js")],
    [M + "sheen", () => import("./gltf-ext-sheen.js")],
    [M + "anisotropy", () => import("./gltf-ext-anisotropy.js")],
    [M + "diffuse_transmission", () => import("./gltf-ext-diffuse-transmission.js")],
    [M + "unlit", () => import("./gltf-ext-unlit.js")],
    [M + "pbrSpecularGlossiness", (used) => (used.includes(BASISU) ? import("./gltf-ext-spec-gloss-ktx2.js") : import("./gltf-ext-spec-gloss.js"))],
    ["BABYLON_materials_neural_texture", () => import("./gltf-ext-neural-texture.js")],
    // Dielectric cluster (ior/specular/transmission/volume/dispersion) — any of the five triggers the
    // loader; transmission refraction is wired dynamically by the PBR material path when needed.
    [(j) => ["transmission", "volume", "ior", "specular", "dispersion"].some((e) => j.extensionsUsed?.includes(M + e)), () => import("./gltf-ext-dielectric.js")],
    ["KHR_texture_transform", () => import("./gltf-ext-uv-transform.js")],
    [BASISU, () => import("./gltf-ext-basisu.js")],
    [needsOrmComposite, () => import("./gltf-ext-orm.js")],
    // Per-mesh features (predicates inlined to avoid eager imports)
    [(j) => !!j.skins?.length && anyPrimitive(j, (p) => p.attributes?.JOINTS_0 !== undefined), () => import("./gltf-feature-skeleton.js")],
    [(j) => anyPrimitive(j, (p) => !!p.targets?.length), () => import("./gltf-feature-morph.js")],
    // Non-triangle primitive topology (POINTS/LINES/LINE_STRIP/TRIANGLE_STRIP) or a
    // negative-determinant node (negative scale / mirrored matrix): both need the lazy primitive
    // feature (topology threading + winding reversal). Triangle-list positive-winding never triggers.
    //
    // Gaussian-splatting primitives are POINTS-mode by definition, but the GS feature consumes them
    // into a GaussianSplattingMesh with its own pipeline, so they never reach the PBR pipeline that
    // reads the primitive state — loading the feature for them fetches a chunk nothing then reads.
    // A GS asset that ALSO carries a genuinely exotic primitive, or a mirrored node, still triggers.
    //
    // A right-handed engine always loads it: without the RH→LH root flip every ordinary glTF mesh has a
    // positive world determinant, i.e. is "mirrored" relative to the left-handed authoring rule.
    [(j) => _rightHanded || hasNegDetNode(j) || anyPrimitive(j, (p) => p.mode !== undefined && p.mode !== 4 && !p.extensions?.[GS]), () => import("./gltf-feature-primitive.js")],
    // Per-asset features
    [hasGltfExtras, () => import("./gltf-feature-extras.js")],
    ["KHR_lights_punctual", () => import("./gltf-feature-lights-punctual.js")],
    [GS, () => import("./gltf-feature-gaussian-splatting.js")],
    ["EXT_lights_image_based", () => import("./gltf-ext-lights-image-based.js")],
    [(j) => !!j.animations?.length, () => import("./gltf-feature-animations.js")],
    // Non-Float32 / normalized animation sampler accessors (e.g. Animation_SamplerType normalized
    // BYTE/SHORT rotation) need the lazy denorm converter; plain float samplers never load it.
    [hasNonFloatAnimSampler, () => import("./gltf-sampler-denorm.js")],
    [M + "variants", () => import("./gltf-feature-variants.js")],
    ["KHR_node_visibility", () => import("./gltf-ext-node-visibility.js")],
    ["KHR_animation_pointer", () => import("./gltf-feature-animation-pointer.js")],
    ["EXT_mesh_gpu_instancing", () => import("./gltf-feature-gpu-instancing.js")],
    ["KHR_xmp_json_ld", () => import("./gltf-feature-xmp.js")],
    [(j) => !!(j.extensions?.KHR_interactivity || j.extensions?.BABYLON_flow_graph), () => import("./gltf-feature-interactivity.js")],
];

/** Dynamic-import every feature the asset triggers. */
export async function loadGltfFeatures(json: any): Promise<GltfFeature[]> {
    const used: string[] = json.extensionsUsed ?? [];
    const mods = await Promise.all(_features.flatMap(([t, load]) => ((typeof t === "string" ? used.includes(t) : t(json)) ? [load(used)] : [])));
    return mods.map((m) => m.default);
}

/** Run every active material feature and merge its PBR fragment. */
export async function runGltfMaterialFeatures(mat: GltfMaterialData, features: GltfFeature[], ctx: GltfMatExtCtx): Promise<Partial<PbrMaterialProps> | undefined> {
    const fragments = await Promise.all(features.map((feature) => feature.applyMaterial!(mat, ctx)));
    let layers: Partial<PbrMaterialProps> | undefined;
    for (const fragment of fragments) {
        if (fragment) {
            Object.assign((layers ??= {}), fragment);
        }
    }
    return layers;
}

function hasGltfExtras(json: any): boolean {
    const hasExtras = (item: any): boolean => item?.extras !== undefined;
    // One flattened scan rather than a chain of `?.some()` per collection: this predicate rides in a
    // chunk almost every glTF scene fetches, and the chain costs ~34 more bytes there. `flat()`
    // leaves a missing collection as a single `undefined` element, which `hasExtras` reads as false.
    return [json.asset, json.nodes, json.materials, json.animations, json.meshes].flat().some(hasExtras) || anyPrimitive(json, hasExtras);
}

/** True if any animation sampler reads a non-Float32 input/output accessor (normalized BYTE/SHORT
 *  rotation output, normalized UNSIGNED_BYTE flags, …) — the only case that needs the lazy sampler
 *  denorm converter. Plain Float32 samplers (the overwhelming majority) skip it. */
function hasNonFloatAnimSampler(json: any): boolean {
    const accessors = json.accessors;
    return !!(json.animations as any[] | undefined)?.some((a) =>
        a.samplers?.some((s: any) => accessors[s.input]?.componentType !== 5126 || accessors[s.output]?.componentType !== 5126)
    );
}

/** True if any node introduces a negative-determinant local transform — a
 *  negative scale (odd number of negative components) or a `matrix` with a
 *  negative 3x3 determinant. Such a node (or a child of one) can flip a mesh's
 *  net world determinant positive, reversing its triangle winding. Gates the
 *  lazy negative-winding feature so positive-scale / pure-TRS assets never load
 *  it. A negative-determinant node whose meshes' net world determinant stays
 *  negative over-triggers harmlessly (the feature then finds a non-positive
 *  determinant per mesh and flags nothing). */
function hasNegDetNode(json: any): boolean {
    return !!(json.nodes as any[] | undefined)?.some((n) => {
        if (n.scale) {
            return n.scale[0] * n.scale[1] * n.scale[2] < 0;
        }
        if (n.matrix) {
            return mat4Determinant3(n.matrix) < 0;
        }
        return false;
    });
}
