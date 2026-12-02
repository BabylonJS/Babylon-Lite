/** PBR feature flag constants + extension registry.
 *  Tiny shared module imported by both pbr-pipeline and PBR fragments. */

import type { ShaderFragment } from "../../shader/fragment-types.js";
import type { PbrBindingDraw } from "./pbr-binding-decorator.js";
import type { Texture2D } from "../../texture/texture-2d.js";
import type { EngineContext } from "../../engine/engine.js";
import type { Mesh } from "../../mesh/mesh.js";
import type { WgslSource } from "../../shader/wgsl.js";
import type { PbrMaterialProps } from "./pbr-material.js";
import {
    PBR2_HAS_BASE_COLOR_FACTOR,
    PBR2_HAS_UV2,
    PBR_HAS_ALPHA_BLEND,
    PBR_HAS_DOUBLE_SIDED,
    PBR_HAS_EMISSIVE,
    PBR_HAS_NORMAL_MAP,
    PBR_HAS_OCCLUSION,
    PBR_HAS_SPECULAR_AA,
    PBR_HAS_SPEC_GLOSS,
} from "./pbr-flag-bits.js";
import type { RenderTargetSignature } from "../../engine/render-target.js";

export * from "./pbr-flag-bits.js";

// ─── Unified PBR Extension Registry ─────────────────────────────────
/** @internal Bind-group phase, matching composer slot layout:
 *  - "vertex": vertex-stage bindings (morph, skeleton) — between material UBO and base textures
 *  - "base-tex": material-phase bindings (between base textures and lightsUBO)
 *  - "ibl": scene-env bindings (after lightsUBO, before fragment-phase exts)
 *  - "fragment": fragment-phase bindings (after IBL, alphabetical by id) */
export type PbrExtPhase = "vertex" | "base-tex" | "ibl" | "fragment";

/** @internal Fragment creation context threaded through `PbrExt.frag`. */
export interface _PbrFragCtx {
    /** @internal Scene-owned extension feature bits. */
    readonly _sceneFeatures?: number;
    /** @internal Effective per-mesh light path; zero means no light declarations are emitted. */
    readonly _lightMode?: number;
    /** @internal */
    readonly _features: number;
    /** @internal */
    readonly _features2: number;
    /** @internal Material-plugin shader variant, separate from native feature bits. */
    readonly _pi?: number;
    /** @internal Mesh feature bits, separate from material feature bits. */
    readonly _meshFeatures: number;
    /** @internal Per-channel UV1 (TEXCOORD_1) selection bitmask (see pbr-material.ts). */
    readonly _uv2Mask?: number;
    /** @internal */
    readonly _hasIbl: boolean;
    /** @internal Whether the scene, rather than only a material extension, supplies IBL. */
    readonly _hasSceneIbl?: boolean;
    /** @internal */
    readonly _hasAnyNormal: boolean;
    /** @internal */
    readonly _hasSpecularAA: boolean;
    /** @internal Aniso bent-normal WGSL (IBL only). */
    readonly _anisoBentNormalCode?: WgslSource;
    /** @internal Pre-baked skybox WGSL (IBL only). */
    readonly _iblSkyboxCalc?: WgslSource;
}

/** @internal Bind-group entry build context threaded through `PbrExt.bind`. */
export interface _PbrBindCtx {
    /** @internal Opaque scene resource identity. */
    _lightingId?: number;
    /** @internal Binding-owned cleanup, including auxiliary material generations. */
    _disposers?: (() => void)[];
    /** @internal */
    readonly _engine: EngineContext;
    /** @internal */
    readonly _features: number;
    /** @internal */
    readonly _features2: number;
    /** @internal Mesh feature bits, separate from material feature bits. */
    readonly _meshFeatures: number;
    /** @internal */
    readonly _material: unknown;
    /** @internal Mesh whose binding is being built, including vertex-phase resources. */
    readonly _mesh?: Mesh | null;
    /** @internal Scene environment, or an active extension's fallback when the scene has none. */
    readonly _env?: { brdfLutView: GPUTextureView; brdfSampler: GPUSampler; specularCubeView: GPUTextureView; cubeSampler: GPUSampler } | null;
    /** @internal Per-render-task scene-color snapshot for transmissive RTT refraction. */
    readonly _refractionTexture?: Texture2D | null;
}

/** @internal Unified PBR extension. All hooks optional.
 *  An ext is registered once (at its dynamic-import site in pbr-renderable)
 *  and invoked by the pipeline/material/renderable hot paths. Zero side
 *  effects at module load — registration is explicit. */
export interface PbrExt {
    readonly id: string;
    readonly phase: PbrExtPhase;
    /** Contribute feature bits for a given material. Returns `{f,f2}` to OR in. */
    detect?(mat: unknown): { f: number; f2: number };
    /** Contribute a ShaderFragment (null if gated off for this variant). */
    frag?(ctx: _PbrFragCtx): ShaderFragment | null;
    /** Write this ext's slice of the material UBO. */
    writeUbo?(data: Float32Array, mat: unknown, offsets: ReadonlyMap<string, number>): void;
    /** Push group-1 bind entries starting at binding `b`; return new b. */
    bind?(ctx: _PbrBindCtx, entries: GPUBindGroupEntry[], b: number): number;
    /** Enumerate textures for acquire/release. */
    textures?(mat: unknown, out: Texture2D[]): void;
}

/** @internal Material-owned extension whose bindings depend on the active render task. Produced by the
 *  per-scene task-extension multiplexer (`pbr-task-extensions.ts`) from one or more contributors. */
export interface _PbrTaskExtension extends PbrExt {
    /** @internal Adapt the deferred task draw to the resource lifecycle used by the PBR plugin decorator. */
    _bindDraw(target: RenderTargetSignature, createBindGroup: () => GPUBindGroup, draw: PbrBindingDraw["_drawResource"], prepare: () => void): PbrBindingDraw;
    /** @internal Own deferred binding and generation caching outside the shared renderer. */
    _createDraw(
        target: RenderTargetSignature,
        createBindGroup: () => GPUBindGroup,
        draw: (pass: GPURenderPassEncoder | GPURenderBundleEncoder, group: GPUBindGroup) => number
    ): (pass: GPURenderPassEncoder | GPURenderBundleEncoder) => number;
}

/** @internal One opt-in, task-dependent PBR feature, composed into a `_PbrTaskExtension` by the multiplexer. */
export interface _PbrTaskContributor extends PbrExt {
    /** @internal Prepare live resources for `target` and return their stable bind-group generation. */
    _prepareBindGroup(target: RenderTargetSignature): object;
}

// Lazy-init: a module-level `new Map()` would defeat tree-shaking for any
// consumer that imports from pbr-flags.ts without actually registering or
// iterating extensions. See GUIDANCE.md §4 ("Zero module-level side effects").
let _pbrExts: Map<string, PbrExt> | null = null;
let _pbrExtsSorted: readonly PbrExt[] | null = null;
/** @internal Register a PBR extension. Idempotent (keyed by id). */
export function _registerPbrExt(ext: PbrExt): void {
    (_pbrExts ??= new Map()).set(ext.id, ext);
    _pbrExtsSorted = null;
}
/** @internal Iterate the registered extensions. */
export function _getPbrExts(): ReadonlyMap<string, PbrExt> {
    return (_pbrExts ??= new Map());
}
/** @internal Return extensions sorted by id (alphabetical, stable within a build). Memoised. */
export function _getPbrExtsSorted(): readonly PbrExt[] {
    if (!_pbrExtsSorted) {
        const map = _pbrExts;
        _pbrExtsSorted = map ? Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id)) : [];
    }
    return _pbrExtsSorted;
}

export { _registerPbrSceneHook, _getPbrSceneHooks } from "./pbr-scene-hooks.js";
export type { PbrSceneHook } from "./pbr-scene-hooks.js";

/** @internal Compute PBR material-only feature bits. Mesh/pass bits are added per renderable.
 *  Lives with the flags (already shared by the renderable and the lazy shadow-view factories) so the
 *  factories reuse it without the bundler splitting a separate shared chunk. */
export function _computePbrMaterialFeatures(mat: PbrMaterialProps): { features: number; features2: number } {
    let features =
        (mat.emissiveTexture ? PBR_HAS_EMISSIVE : 0) |
        (mat.normalTexture ? PBR_HAS_NORMAL_MAP : 0) |
        (mat.alphaBlend === true || ((mat._alphaCutOff ?? 0) <= 0 && mat.alpha! < 1) ? PBR_HAS_ALPHA_BLEND : 0) |
        (mat.specGlossTexture ? PBR_HAS_SPEC_GLOSS : 0) |
        (mat.doubleSided ? PBR_HAS_DOUBLE_SIDED : 0);
    if ((mat.occlusionStrength ?? 1.0) > 0) {
        features |= PBR_HAS_OCCLUSION;
    }
    if (mat.enableSpecularAA) {
        features |= PBR_HAS_SPECULAR_AA;
    }

    let features2 = 0;
    for (const ext of _getPbrExts().values()) {
        if (ext.detect) {
            const d = ext.detect(mat);
            features |= d.f;
            features2 |= d.f2;
        }
    }
    // gltf-pbr-builder-ext precomputes every texture channel that requires UV2,
    // including occlusion in bit 32; any set bit enables the shared UV2 attribute.
    if ((mat as { _uv2Mask?: number })._uv2Mask) {
        features2 |= PBR2_HAS_UV2;
    }
    if (mat.baseColorFactor) {
        features2 |= PBR2_HAS_BASE_COLOR_FACTOR;
    }
    return { features, features2 };
}
