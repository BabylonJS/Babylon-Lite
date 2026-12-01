/** PBR mesh renderable — builds Renderables from glTF PBR meshes + environment.
 *
 *  `buildPbrRenderables` does shared per-scene setup (extension/fragment imports,
 *  shader composer, scene bind group, multi-light UBO), then delegates per-mesh
 *  work to `buildSinglePbrRenderable`. Both initial build and material-swap
 *  rebuilds go through the same single-mesh function. */

import { F32 } from "../../engine/typed-arrays.js";
import type { EngineContext } from "../../engine/engine.js";
import type { SceneContext } from "../../scene/scene.js";
import type { Mesh } from "../../mesh/mesh.js";
import type { PbrMaterialProps } from "./pbr-material.js";
import { collectPbrBoundTextures } from "./collect-pbr-bound-textures.js";
import type { EnvironmentTextures } from "../../loader-env/load-env.js";

import type { Renderable, DrawBinding, MeshGroupBuildResult, MeshRebuildResources } from "../../render/renderable.js";
import { pbrBindingDecorator } from "./pbr-binding-decorator.js";
import type { ShaderFragment } from "../../shader/fragment-types.js";
import { acquireTexture } from "../../resource/texture-acquire.js";
import { releaseTexture } from "../../resource/texture-release.js";
import { createUniformBuffer } from "../../resource/uniform-buffer.js";
import { getOrCreatePbrBindings, getOrCreatePbrPipeline, createPbrMeshBindGroup, clearPbrPipelineCache, _pbrBindingIdentity } from "./pbr-pipeline.js";
import {
    _registerPbrExt,
    _getPbrExts,
    _getPbrSceneHooks,
    PBR_HAS_NORMAL_MAP,
    PBR_HAS_ALPHA_BLEND,
    PBR2_NO_COLOR_OUTPUT,
    PBR2_HAS_REFRACTION,
    PBR2_HAS_UV2,
    PBR_HAS_ENV,
    PBR_HAS_TONEMAP,
    PBR_HAS_FOG,
    PBR2_ESM_SHADOW_OUTPUT,
    _computePbrMaterialFeatures,
} from "./pbr-flags.js";
import type { PbrExt, _PbrTaskExtension } from "./pbr-flags.js";
import type { PbrBindingDraw } from "./pbr-binding-decorator.js";
import { createPbrComposer, _pbrLazyWgslNeeds, PBR_LAZY_COTANGENT_NORMAL, PBR_LAZY_SPEC_GLOSS, PBR_LAZY_TANGENT_NORMAL } from "./pbr-compose.js";
import { StandardToneMapping, type ToneMapping } from "./tone-mapping.js";
import type { ShadowGenerator } from "../../shadow/shadow-generator.js";
import type { MaterialShadowBindings } from "../../shadow/material-shadow-bindings.js";
import type { ThinInstanceData } from "../../mesh/thin-instance.js";
import type { PbrShadowLightSlot } from "./fragments/pbr-shadow-fragment.js";
import { writeMeshLightSelection } from "../../render/mesh-light-selection.js";
import type { PbrLightMode } from "./pbr-compose.js";
import type { Material, MaterialRenderFeatures } from "../material.js";
import { _computeMeshFeatures, _meshTangentFeature, MSH_HAS_INSTANCE_COLOR, MSH_HAS_THIN_INSTANCES, MSH_HAS_UV2, MSH_HAS_VERTEX_COLOR } from "../mesh-features.js";
import { packMat4IntoF32 } from "../../math/pack-mat4-into-f32.js";
import type { SingleLightShaderSource } from "../../light/lighting-extension.js";

let _pbrTaskExtensionResolver: ((scene: SceneContext, features: number, features2: number) => _PbrTaskExtension | undefined) | null = null;

/** @internal Install only from an opt-in task feature. Keep the nullable seam local for tree-shaking. */
export function _installPbrTaskExtensionResolver(resolve: NonNullable<typeof _pbrTaskExtensionResolver>): void {
    _pbrTaskExtensionResolver = resolve;
}

/** @internal Resolve task state without attaching scene references to materials. */
export function _resolvePbrTaskExtension(scene: SceneContext, features: number, features2: number): _PbrTaskExtension | undefined {
    return _pbrTaskExtensionResolver?.(scene, features, features2);
}

/** Variant-key suffix for per-slot receiver overrides (PBR bindings are cached per device, across scenes), null unless an
 *  opt-in enabler installs it so default bundles fold it away. */
let shadowReceiverKey: ((slots: readonly (PbrShadowLightSlot & { gen: ShadowGenerator })[]) => string) | null = null;

/** @internal Install the receiver-override key suffix; called only by opt-in receiver enablers. */
export function _installPbrShadowReceiverKey(key: (slots: readonly (PbrShadowLightSlot & { gen: ShadowGenerator })[]) => string): void {
    shadowReceiverKey = key;
}

type SingleLightType = string;

// PBR shader paths whose WGSL a group build loads only when one of its meshes needs it. The group's
// synchronous rebuild closure cannot compose a path its build did not load, so `group._w` (consulted on
// material swaps) routes a mesh needing a missing one to the asynchronous group rebuild instead.
// The normal-map / spec-gloss caps come from `_pbrLazyWgslNeeds` — the very rule `composePbr` applies.
const LAZY_CAP_GAMMA = 1;
const ALL_LAZY_CAPS = LAZY_CAP_GAMMA | PBR_LAZY_TANGENT_NORMAL | PBR_LAZY_COTANGENT_NORMAL | PBR_LAZY_SPEC_GLOSS;
interface LoadedLightPaths {
    readonly _s: readonly SingleLightType[];
    readonly _m: boolean;
}
type LazyCapsWidening = ((mesh: Mesh) => unknown) & { _c: number; _p: LoadedLightPaths };

/** The feature bits `rebuildSingle` hands to `composePbr`; read without populating the cache, since extensions this build
 *  registers later may still contribute `detect` bits. */
const peekFeatures = (mat: PbrMaterialProps): MaterialRenderFeatures => (mat._renderFeatures as MaterialRenderFeatures | undefined) ?? _computePbrMaterialFeatures(mat);

/** @internal Lazy caps a mesh's current material needs (exported for the composition-parity test). */
export function _lazyPbrCaps(mesh: Mesh): number {
    const mat = mesh.material as PbrMaterialProps | null;
    if (!mat) {
        return 0;
    }
    return (mat._gammaAlbedo ? LAZY_CAP_GAMMA : 0) | _pbrLazyWgslNeeds(peekFeatures(mat).features, _meshTangentFeature(mesh));
}

function _neededLightPath(scene: SceneContext, mesh: Mesh, hasShadows: boolean): SingleLightType | true | null {
    const mat = mesh.material as PbrMaterialProps | null;
    if (!mat) {
        return null;
    }
    const features2 = (peekFeatures(mat).features2 ?? 0) as number;
    const lr = writeMeshLightSelection(mesh, scene.lights);
    const lightCount = lr > 0 ? 1 : -lr;
    if (!lightCount) {
        return null;
    }
    const shadowOutput = (features2 & (PBR2_NO_COLOR_OUTPUT | PBR2_ESM_SHADOW_OUTPUT)) !== 0;
    const receiveShadows = !shadowOutput && mesh.receiveShadows && hasShadows;
    // `true` stands for the multi-light loop; a type string for that single-light block.
    return lightCount === 1 && !receiveShadows ? getPackedSingleLightType(scene.lights, lr - 1) : true;
}

/** Widening predicate for a closure built with `caps` and `paths` loaded (null when nothing can be missing). */
function lazyCapsWidening(scene: SceneContext, caps: number, paths: LoadedLightPaths, hasShadows: boolean): LazyCapsWidening | null {
    const missesLightPath = (mesh: Mesh): boolean => {
        const needed = _neededLightPath(scene, mesh, hasShadows);
        return needed === null ? false : needed === true ? !paths._m : !paths._s.includes(needed);
    };
    return Object.assign((mesh: Mesh) => (caps === ALL_LAZY_CAPS ? 0 : _lazyPbrCaps(mesh) & ~caps) || missesLightPath(mesh), { _c: caps, _p: paths });
}

type SyncThinInstanceBuffers = (
    engine: EngineContext,
    ti: ThinInstanceData,
    pass: GPURenderPassEncoder | GPURenderBundleEncoder,
    slot: number,
    hasColor: boolean,
    drawBuffers?: import("../../mesh/thin-instance-gpu.js").ThinInstanceDrawBuffers | null
) => number;

/** Build PBR Renderable(s) + a SceneUniformUpdater from PBR meshes. */
export async function buildPbrRenderables(scene: SceneContext, meshes: Mesh[], envTextures: EnvironmentTextures | undefined): Promise<MeshGroupBuildResult> {
    const engine = scene.surface.engine;
    const device = engine._device;
    // Per-size scratch buffers for material UBO re-writes (zero allocation per frame).
    const materialScratch = new Map<number, Float32Array>();
    const hasEnv = !!envTextures;
    const shadowLights: (PbrShadowLightSlot & { gen: ShadowGenerator })[] = [];
    for (let i = 0; i < scene.lights.length; i++) {
        const sg = scene.lights[i]!.shadowGenerator;
        if (sg) {
            shadowLights.push({ lightIndex: i, shadowType: sg._shadowType, gen: sg });
        }
    }
    const hasSomeShadows = shadowLights.length > 0;
    let hasAnyAffectedLight = false;
    let needsSingleLightPath = false;
    let needsMultiLightPath = false;
    const singleLightTypes: SingleLightType[] = [];

    const scanLightPaths = (): void => {
        for (const mesh of meshes) {
            const lr = writeMeshLightSelection(mesh, scene.lights);
            const affectedCount = lr > 0 ? 1 : -lr;
            hasAnyAffectedLight ||= affectedCount > 0;
            if (affectedCount === 1) {
                needsSingleLightPath = true;
                const type = getPackedSingleLightType(scene.lights, lr - 1);
                if (!singleLightTypes.includes(type)) {
                    singleLightTypes.push(type);
                }
                needsMultiLightPath ||= mesh.receiveShadows && hasSomeShadows;
            } else if (affectedCount > 0) {
                needsMultiLightPath = true;
            }
        }
    };
    scanLightPaths();

    // ── Single O(N) scan over meshes for all scene-wide feature flags ──
    // Flags are plain locals (not an object return) so terser can mangle their names.
    // Replaces ~11 sequential meshes.some() loops (was O(11N)).
    let hasSomeSkeletons = false;
    let hasSomeMorphs = false;
    let hasSomeThinInstances = false;
    let hasCullingTI = false;
    // Only gates the shared `pbr-template-ext` lazy import below (alongside vertex-color
    // and uv2); the uv-transform *ext* is registered by `enableMaterialUvTransform`, not by a scan.
    let hasAnyUvTransform = false;
    let hasAnyUv2 = false;
    let hasAnyVertexColor = false;
    let hasAnyFlatNormal = false;
    let lazyCaps = 0;
    for (let i = 0; i < meshes.length; i++) {
        const m = meshes[i]!;
        const mat = m.material as PbrMaterialProps;
        hasSomeSkeletons ||= !!m.skeleton;
        hasSomeMorphs ||= !!m.morphTargets;
        hasSomeThinInstances ||= !!m.thinInstances;
        hasCullingTI ||= !!m.thinInstances?._gpuCullingEnabled;
        hasAnyUvTransform ||= !!mat._hasUvTx;
        // UV2 counts when ANY PBR channel samples texCoord 1 (occlusion included, via `_uv2Mask`
        // bit 32) — precomputed as `_uv2Mask` on the material by the glTF slow path (0/undefined on
        // the fast path). Occlusion-on-UV1 (incl. KHR_texture_basisu) always routes through that slow
        // path, so its UV2 usage is already reflected here without a separate occlusionTexCoord check.
        hasAnyUv2 ||= !!m._gpu.uv2Buffer && !!(mat as { _uv2Mask?: number })._uv2Mask;
        hasAnyVertexColor ||= !!m._gpu.colorBuffer;
        hasAnyFlatNormal ||= !!(m as { _flatNormal?: boolean })._flatNormal;
        lazyCaps |= _lazyPbrCaps(m);
    }
    const group = scene._groups.get(meshes[0]!.material!._buildGroup)!;
    // While a previous build's closure is still live (`group.r`), a swap must also route around what IT
    // lacks; the committed result's own predicate replaces this one (scene-rebuild).
    const livePredicate = group.r ? (group._w as LazyCapsWidening | null | undefined) : undefined;
    const liveCaps = lazyCaps & (group.r ? (livePredicate?._c ?? ALL_LAZY_CAPS) : ALL_LAZY_CAPS);
    // Without a live closure nothing reaches a synchronous rebuild (the swap routes a group with no `r`
    // to the runtime build), so only the live closure's own light WGSL can be the limit here.
    group._w = lazyCapsWidening(scene, liveCaps, livePredicate?._p ?? { _s: singleLightTypes, _m: needsMultiLightPath }, hasSomeShadows);

    // ── Dynamically import fragment creators based on scene capabilities ──

    // IBL fragment.
    if (hasEnv) {
        const mod = await import("./fragments/ibl-fragment.js");
        _registerPbrExt(mod.pbrExt);
    }

    // Flat-normal WGSL is only loaded when at least one mesh lacks a NORMAL attribute
    // (glTF flat-shading) — normal-having scenes bundle zero bytes.
    let _flatNormalWgsl = "";
    if (hasAnyFlatNormal) {
        const flatNormal = await import("./fragments/flat-normal-wgsl.js");
        _flatNormalWgsl = flatNormal.FLAT_NORMAL_WGSL;
    }

    // Light/shadow helpers stay dynamic so single-light and non-shadow bundles stay lean.
    let _createPbrShadowFragment: ((slots: PbrShadowLightSlot[]) => ShaderFragment) | null = null;
    let shadowBindings: MaterialShadowBindings | undefined;
    let shadowKey = "";
    let _singleLightWGSL = "";
    let _getSingleLightBlock: ((type: string) => string) | null = null;
    const singleLightBlocks: Partial<Record<SingleLightType, () => string>> = {};
    let _multiLightWGSL = "";
    let _multiLightLoop = "";
    let multiLightLoaded = false;

    const loadLightPaths = async (): Promise<void> => {
        if (needsSingleLightPath) {
            for (const type of singleLightTypes) {
                if (singleLightBlocks[type]) {
                    continue;
                }
                const single = scene._lighting?._single?.(type) ?? (await importSingleLightWgsl(type));
                _singleLightWGSL = single.SINGLE_LIGHT_STRUCTS;
                singleLightBlocks[type] = single.getSingleLightBlock;
            }
            _getSingleLightBlock = (type) => singleLightBlocks[type]?.() ?? "";
        }
        if (needsMultiLightPath && !multiLightLoaded) {
            multiLightLoaded = true;
            const contribution = scene._lighting?._multi?.();
            if (contribution) {
                _multiLightWGSL = contribution._helpers;
                _multiLightLoop = contribution._loop;
            } else {
                const wgslMod = await import("./fragments/multilight-wgsl.js");
                _multiLightWGSL = wgslMod.MULTI_LIGHT_STRUCTS() + wgslMod.COMPUTE_PBR_LIGHT;
                _multiLightLoop = wgslMod.getMultiLightLoop();
            }
        }
        if (hasAnyAffectedLight && hasSomeShadows && !_createPbrShadowFragment) {
            const shadowMod = await import("./fragments/pbr-shadow-fragment.js");
            _createPbrShadowFragment = await shadowMod.preparePbrShadowFragment(shadowLights);
            shadowBindings = shadowMod.createMaterialShadowBindings(engine, shadowLights);
            shadowKey = shadowMod.shadowVariantKey(shadowLights) + (shadowReceiverKey?.(shadowLights) ?? "");
        }
    };
    /** Whether a light path the current selection needs has not been loaded yet. */
    const lightPathsMissing = (): boolean =>
        (needsSingleLightPath && singleLightTypes.some((type) => !singleLightBlocks[type])) ||
        (needsMultiLightPath && !multiLightLoaded) ||
        (hasAnyAffectedLight && hasSomeShadows && !_createPbrShadowFragment);
    await loadLightPaths();

    // ── Per-mesh fragment creators (imported if any mesh needs them) ──
    // Each optional PBR fragment module exports a uniform `pbrExt`, so registration
    // collapses to a single data-driven loop over [flag, loader] pairs. The `import()`
    // specifiers stay literal (required for Vite code-splitting) and the shared
    // `_registerPbrExt((await load()).pbrExt)` glue is emitted once instead of per
    // feature, keeping this management layer small as features are added.
    // Registration order is the iteration order consumed by `_getPbrExts().values()`
    // on the hot paths (composePbr, writeMaterialData, collectPbrBoundTextures).
    type PbrExtLoad = () => Promise<{ pbrExt: PbrExt }>;
    const _drainPbrExts = async (loaders: Array<readonly [boolean, PbrExtLoad]>) => {
        for (const [flag, load] of loaders) {
            if (flag) {
                _registerPbrExt((await load()).pbrExt);
            }
        }
    };

    // Scene-level PBR features (transmission) opt in via `_registerPbrSceneHook` from
    // their setter, which has no scene context. Drained here — ahead of `_drainPbrExts`
    // so hook-contributed exts keep their historical registration order. Each hook
    // re-gates on `meshes` itself, so the shared chunk carries no feature predicate.
    for (const hook of _getPbrSceneHooks()) {
        // A hook returning true needs the shared `pbr-template-ext` (see the gate below).
        hasAnyUv2 ||= (await hook(scene as SceneContext, engine, meshes)) as boolean;
    }
    await _drainPbrExts([
        [hasSomeSkeletons, () => import("./fragments/skeleton-fragment.js")],
        [hasSomeMorphs, () => import("./fragments/morph-fragment.js")],
    ]);

    // Lazy-load pbr-template-ext when any advanced features are present.
    // Scene1 has none of these, so it won't pay the ~1.5KB cost.
    let _createPbrTemplateExt: typeof import("./pbr-template-ext.js").createPbrTemplateExt | null = null;
    if (hasAnyUvTransform || hasAnyVertexColor || hasAnyUv2) {
        const extMod = await import("./pbr-template-ext.js");
        _createPbrTemplateExt = extMod.createPbrTemplateExt;
    }

    let _createThinInstanceFragment: ((hasColor: boolean) => ShaderFragment) | null = null;
    let _syncThinInstanceBuffers: SyncThinInstanceBuffers | null = null;
    let _cull: typeof import("../../mesh/thin-instance-cull-binding.js") | undefined;
    // Per-frame thin-instance matrix/color UPLOAD (no pass — just writeBuffer of the dirty range).
    // The bundle-recorded draw only re-binds the buffer; animated instances (e.g. wind-swayed flora)
    // mutate their matrices every frame, but the cached opaque bundle is NOT re-recorded each frame,
    // so the draw-time sync never runs on a steady frame. We therefore upload dirty thin-instance data
    // from the per-frame update() below (which always runs). It is version-gated, so static instances
    // cost nothing, and it never recreates the buffer for a same-capacity update — keeping the cached
    // bundle's setVertexBuffer reference valid.
    let _syncThinInstanceForDraw: ((engine: EngineContext, ti: ThinInstanceData, hasColor: boolean, gpu: Mesh["_gpu"]) => GPUBuffer | null) | null = null;
    if (hasSomeThinInstances) {
        const mod = await import("../../shader/fragments/thin-instance-fragment.js");
        _createThinInstanceFragment = mod.createThinInstanceFragment;
        const gpuMod = await import("../../mesh/thin-instance-gpu.js");
        _syncThinInstanceBuffers = gpuMod.syncThinInstanceBuffers;
        if (hasCullingTI) {
            _cull = await import("../../mesh/thin-instance-cull-binding.js");
        }
        _syncThinInstanceForDraw = gpuMod.syncThinInstanceForDraw;
    }

    // Tone mapping WGSL comes from the pluggable `imageProcessing.toneMapping` value, so a bundle only
    // carries the algorithm it references (e.g. AcesToneMapping's ~0.5 KB is bundled only when the app
    // imports it). When tone mapping is enabled but no algorithm was chosen, fall back to the default
    // StandardToneMapping — the single source of the standard exponential WGSL (pbr-template no longer
    // bakes its own copy).
    const toneMapping: ToneMapping | undefined = scene.imageProcessing.toneMappingEnabled ? (scene.imageProcessing.toneMapping ?? StandardToneMapping) : undefined;

    // Fog WGSL is dynamically imported only when the scene has fog, so non-fog PBR scenes
    // bundle zero fog bytes (a static import would defeat tree-shaking — see pbr-fog-wgsl.ts).
    let _fogHelper = "";
    let _fogBlock = "";
    if (scene.fog) {
        const fogMod = await import("./pbr-fog-wgsl.js");
        _fogHelper = fogMod.PBR_FOG_HELPER;
        _fogBlock = fogMod.PBR_FOG_BLOCK;
    }

    // Recomputed now that this build's extensions are registered, so any `detect` bit they add is seen.
    let loadCaps = 0;
    for (const m of meshes) {
        loadCaps |= _lazyPbrCaps(m);
    }
    // Normal-map and spec-gloss WGSL
    const _tangentNormal = loadCaps & PBR_LAZY_TANGENT_NORMAL ? await import("./fragments/pbr-normal-tangent-wgsl.js") : undefined;
    const _cotangentNormal = loadCaps & PBR_LAZY_COTANGENT_NORMAL ? await import("./fragments/pbr-normal-cotangent-wgsl.js") : undefined;
    const _specGloss = loadCaps & PBR_LAZY_SPEC_GLOSS ? await import("./fragments/pbr-spec-gloss-wgsl.js") : undefined;
    scanLightPaths();
    while (lightPathsMissing()) {
        await loadLightPaths();
        scanLightPaths();
    }
    const composePbr = createPbrComposer({
        _singleLightWGSL,
        _getSingleLightBlock,
        _multiLightWGSL,
        _multiLightLoop,
        _tm: toneMapping,
        _fogHelper,
        _fogBlock,
        _createPbrTemplateExt,
        _flatNormalWgsl,
        _tangentNormal,
        _cotangentNormal,
        _specGloss,
        _createPbrShadowFragment,
        _shadowLights: shadowLights,
        _createThinInstanceFragment,
    });

    const sceneFeatures = (hasEnv ? PBR_HAS_ENV : 0) | (toneMapping ? PBR_HAS_TONEMAP : 0) | (scene.fog ? PBR_HAS_FOG : 0);
    const syncThinInstanceBuffers = _syncThinInstanceBuffers;
    const syncThinInstanceForDraw = _syncThinInstanceForDraw;
    // The per-scene PBR context the geometry-renderer path reuses (published on the scene below). Created
    // before the renderables so each one can be stamped with the context it was composed against.
    const geometryContext: _PbrGeometryContext = {
        _composePbr: composePbr,
        _sceneFeatures: sceneFeatures,
        _envTextures: envTextures ?? null,
        _shadowLights: shadowLights,
        _syncThinInstanceBuffers: _syncThinInstanceBuffers,
        _syncThinInstanceForDraw,
    };

    // Closure used both for the initial per-mesh build below AND for later
    // material-swap / per-pass-override rebuilds (set on pbrGroupBuilder._rebuildSingle).
    // Captures the per-scene context — no separate WeakMap needed.
    const rebuildSingle = (s: SceneContext, mesh: Mesh, materialOverride?: Material, resources?: MeshRebuildResources): Renderable => {
        const mat = (materialOverride ?? mesh.material) as PbrMaterialProps;
        const renderFeatures = (mat._renderFeatures ??= _computePbrMaterialFeatures(mat)) as MaterialRenderFeatures;
        const isOverride = materialOverride != null;

        const lr = writeMeshLightSelection(mesh, s.lights);
        const sceneFeatures = geometryContext._sceneFeatures | (s._lighting?._pbrFeatures?.(mesh) ?? 0);
        const lightCount = lr > 0 ? 1 : -lr;
        const features2 = renderFeatures.features2 ?? 0;
        const shadowOutput = (features2 & (PBR2_NO_COLOR_OUTPUT | PBR2_ESM_SHADOW_OUTPUT)) !== 0;
        const receiveShadows = !shadowOutput && mesh.receiveShadows && hasSomeShadows;
        const meshFeatures = _computeMeshFeatures(mesh, receiveShadows) | ((mesh as Mesh & { _primitiveFeatures?: number })._primitiveFeatures ?? 0);
        const features = renderFeatures.features | (!(features2 & (PBR2_NO_COLOR_OUTPUT | PBR2_ESM_SHADOW_OUTPUT)) ? (meshFeatures >>> 16) & PBR_HAS_ALPHA_BLEND : 0);
        const taskExtension = _pbrTaskExtensionResolver?.(s, features, features2);
        const lightMode: PbrLightMode = lightCount === 0 ? 0 : lightCount === 1 && !receiveShadows ? 1 : 2;
        const singleLightType = lightMode === 1 ? getPackedSingleLightType(s.lights, lr - 1) : "";
        // The lazy glTF primitive feature's bits (topology index, uint32-strip flag, load-time mirror
        // bit) are folded in HERE rather than inside `_computeMeshFeatures`, because they exist only
        // to key the composed shader variant and the Standard path has no equivalent — reading them
        // there cost every Standard-only scene ~11 bytes for a value that is always zero in it.
        // `_computeMeshFeatures` is evaluated first, so `enableMirroredMeshes` has already reconciled
        // the mirror bit against the live world matrix by the time it is read.
        const esmShadowDepthCode = (features2 & PBR2_ESM_SHADOW_OUTPUT) !== 0 ? (mat as PbrMaterialProps & { readonly _esmShadowDepthCode: string })._esmShadowDepthCode : "";

        // Genuine GPU interleaving. Tight meshes have `_vbLayout` undefined → vbKey ""
        // → composed shader, bindings, and pipeline cache keys are byte-identical to
        // today. Interleaved meshes carry a precomputed vbKey from the loader module.
        const vbLayout = mesh._gpu._vbLayout;
        const vbKey = mesh._gpu._vbKey ?? "";
        const uv2Mask = (mat as { _uv2Mask?: number })._uv2Mask ?? 0;
        const pluginIndex = mat._pi ?? 0;

        const composed = composePbr(
            features,
            features2,
            meshFeatures,
            sceneFeatures,
            lightMode,
            singleLightType,
            esmShadowDepthCode,
            vbLayout,
            vbKey,
            uv2Mask,
            pluginIndex,
            taskExtension
        );
        // Non-triangle topology rides on the composed variant (see ComposedShader._prim). The
        // composition key folds in meshFeatures, whose topology bits this mirrors, so this is only
        // ever written with the same value for a given variant.
        (composed as { _prim?: GPUPrimitiveState })._prim = (mesh as Mesh & { _primitive?: GPUPrimitiveState })._primitive;
        const bindings = getOrCreatePbrBindings(
            engine,
            features,
            features2,
            meshFeatures,
            sceneFeatures,
            composed,
            `${lightMode}:${singleLightType}${vbKey}:${uv2Mask}:${toneMapping?.id ?? 0}:${pluginIndex}:${receiveShadows ? shadowKey : ""}${taskExtension ? ":" + taskExtension.id : ""}`,
            mat.stencil ?? null
        );

        // Mesh UBO (world matrix at offset 0; spec.totalBytes covers any extra fields).
        const meshUboData = new F32(composed._meshUboSpec._totalBytes / 4);
        const _packMeshWorld = engine._makePackMeshWorld?.(s as SceneContext) ?? packMat4IntoF32;
        _packMeshWorld(meshUboData, mesh.worldMatrix, 0, 0);
        writeMeshLightSelection(mesh, s.lights, meshUboData);
        const disposers = resources?._lifetimeDisposers ?? [];
        if (!resources) {
            s._meshDisposables.set(mesh, disposers);
        }
        const meshUBO = createUniformBuffer(engine, meshUboData);
        disposers.push(() => meshUBO.destroy());

        // Material UBO.
        const materialSpec = composed._materialUboSpec!;
        const matInitData = new F32(materialSpec._totalBytes / 4);
        _writeMaterialData(matInitData, mat, materialSpec);
        const materialUBO = createUniformBuffer(engine, matInitData);
        disposers.push(() => materialUBO.destroy());

        const needsTaskRefraction = !!mat._transmissive && (features2 & PBR2_HAS_REFRACTION) !== 0;
        if (pbrBindingDecorator) {
            pbrBindingDecorator._prepare(mat._preparedPlugins, s);
        }
        const materialBindGroupStatic =
            needsTaskRefraction || taskExtension
                ? null
                : createPbrMeshBindGroup(
                      engine,
                      bindings,
                      composed,
                      meshUBO,
                      materialUBO,
                      mat,
                      envTextures ?? null,
                      mesh,
                      undefined,
                      _pbrBindingIdentity?.(s._lighting?._bindingId),
                      disposers
                  );

        const shadowBindGroup = receiveShadows && bindings._shadowBGL ? shadowBindings!(bindings._shadowBGL) : null;

        const boundTextures = collectPbrBoundTextures(mat);
        for (const t of boundTextures) {
            acquireTexture(t);
        }
        disposers.push(() => {
            for (const t of boundTextures) {
                releaseTexture(t);
            }
        });

        const isTransparent = (features2 & (PBR2_NO_COLOR_OUTPUT | PBR2_ESM_SHADOW_OUTPUT)) === 0 && (features & PBR_HAS_ALPHA_BLEND) !== 0;
        const order = mesh.renderOrder ?? (isTransparent || needsTaskRefraction ? 150 : 100);

        const hasNormalMap = (features & PBR_HAS_NORMAL_MAP) !== 0;
        const hasUV2 = (features2 & PBR2_HAS_UV2) !== 0 && (meshFeatures & MSH_HAS_UV2) !== 0;
        const hasVertexColor = (meshFeatures & MSH_HAS_VERTEX_COLOR) !== 0;
        const hasTI = (meshFeatures & MSH_HAS_THIN_INSTANCES) !== 0;
        const hasTIColor = (meshFeatures & MSH_HAS_INSTANCE_COLOR) !== 0;

        let _lastWorldVersion = mesh.worldMatrixVersion;
        let _lastLightsCount = s.lights.length;
        let thinDrawArgs: GPUBuffer | null = null;
        const sortCenter = isTransparent || needsTaskRefraction ? ([mesh.worldMatrix[12]!, mesh.worldMatrix[13]!, mesh.worldMatrix[14]!] as [number, number, number]) : null;
        const _baseUpdate = (): void => {
            const worldVersion = mesh.worldMatrixVersion;
            if (worldVersion !== _lastWorldVersion || s.lights.length !== _lastLightsCount) {
                if (sortCenter) {
                    sortCenter[0] = mesh.worldMatrix[12]!;
                    sortCenter[1] = mesh.worldMatrix[13]!;
                    sortCenter[2] = mesh.worldMatrix[14]!;
                }
                _packMeshWorld(meshUboData, mesh.worldMatrix, 0, 0);
                writeMeshLightSelection(mesh, s.lights, meshUboData);
                device.queue.writeBuffer(meshUBO, 0, meshUboData as Float32Array<ArrayBuffer>);
                _lastWorldVersion = worldVersion;
                _lastLightsCount = s.lights.length;
            }
            const uboVersion = mat._uboVersion;
            if (uboVersion !== _lastUboVersion) {
                _lastUboVersion = uboVersion;
                let data = materialScratch.get(materialSpec._totalBytes);
                if (!data) {
                    data = new F32(materialSpec._totalBytes / 4);
                    materialScratch.set(materialSpec._totalBytes, data);
                } else {
                    data.fill(0);
                }
                _writeMaterialData(data, mat, materialSpec);
                device.queue.writeBuffer(materialUBO, 0, data.buffer, 0, data.byteLength);
            }
            // Upload any dirty thin-instance matrices/colors every frame (version-gated; see the
            // _syncThinInstanceForDraw declaration above). This is what makes per-frame animated
            // instance transforms (wind sway) actually reach the GPU despite the cached draw bundle.
            if (hasTI) {
                thinDrawArgs = syncThinInstanceForDraw!(engine, mesh.thinInstances!, hasTIColor, mesh._gpu);
            }
        };
        // FO-version wrapper applied only when the engine has floating-origin
        // on (see standard-renderable for the rationale).
        const _invalidate = (): void => {
            _lastWorldVersion = -1;
        };
        const update = engine._wrapRenderableForFO?.(_baseUpdate, s as SceneContext, _invalidate) ?? _baseUpdate;

        const drawWith = (
            pass: GPURenderPassEncoder | GPURenderBundleEncoder,
            materialBindGroup: GPUBindGroup,
            cullBinding?: import("../../mesh/thin-instance-cull-binding.js").TiCullBinding
        ): number => {
            if (!isOverride && mesh.material !== mat) {
                return 0;
            }
            const gpu = mesh._gpu;
            pass.setBindGroup(1, materialBindGroup);
            if (shadowBindGroup) {
                pass.setBindGroup(2, shadowBindGroup);
            }
            let slot = 0;
            // Interleaved meshes share one GPU buffer across attributes; the per-attribute
            // byte offset is baked into the pipeline vertex layout (attributes[].offset), so
            // every slot binds at offset 0. This matches Babylon.js WebGPU and avoids a
            // non-zero setVertexBuffer bind offset, which corrupts vertex fetch on some
            // AMD (Renoir) / Dawn paths (interleaved ClearCoatTest labels went black/garbage).
            pass.setVertexBuffer(slot++, gpu.positionBuffer);
            pass.setVertexBuffer(slot++, gpu.normalBuffer);
            if (hasNormalMap && gpu.tangentBuffer) {
                pass.setVertexBuffer(slot++, gpu.tangentBuffer);
            }
            pass.setVertexBuffer(slot++, gpu.uvBuffer);
            if (hasUV2 && gpu.uv2Buffer) {
                pass.setVertexBuffer(slot++, gpu.uv2Buffer);
            }
            if (hasVertexColor && gpu.colorBuffer) {
                pass.setVertexBuffer(slot++, gpu.colorBuffer);
            }
            // Skinning vertex buffers: live skeleton OR baked VAT (same field names, mutually exclusive).
            const skin = mesh.skeleton ?? mesh.vat;
            if (skin) {
                pass.setVertexBuffer(slot++, skin.jointsBuffer);
                pass.setVertexBuffer(slot++, skin.weightsBuffer);
                if (skin.joints1Buffer && skin.weights1Buffer) {
                    pass.setVertexBuffer(slot++, skin.joints1Buffer);
                    pass.setVertexBuffer(slot++, skin.weights1Buffer);
                }
            }

            const ti = hasTI ? mesh.thinInstances : null;
            if (ti && syncThinInstanceBuffers) {
                slot = syncThinInstanceBuffers(engine, ti, pass, slot, hasTIColor, cullBinding?.cullDrawBufs);
            }

            pass.setIndexBuffer(gpu.indexBuffer, gpu.indexFormat);
            if (cullBinding) {
                cullBinding.draw(pass, gpu, ti!.count);
            } else if (thinDrawArgs) {
                pass.drawIndexedIndirect(thinDrawArgs, 0);
            } else {
                pass.drawIndexed(gpu.indexCount, ti?.count ?? 1, gpu._firstIndex ?? 0, gpu._baseVertex);
            }
            return 1;
        };

        const r: Renderable = {
            order,
            isTransparent,
            _transmissive: needsTaskRefraction,
            mesh,
            _gen: [geometryContext, meshFeatures, lightMode, singleLightType, renderFeatures],
            bind(eng, sig) {
                if (pbrBindingDecorator) {
                    pbrBindingDecorator._prepare(mat._preparedPlugins, s);
                }
                const pipeline = getOrCreatePbrPipeline(eng as EngineContext, sig, bindings, mat);
                const makeGroup = (): GPUBindGroup =>
                    createPbrMeshBindGroup(
                        engine,
                        bindings,
                        composed,
                        meshUBO,
                        materialUBO,
                        mat,
                        envTextures ?? null,
                        mesh,
                        sig._transmissionTexture,
                        _pbrBindingIdentity?.(s._lighting?._bindingId),
                        disposers,
                        taskExtension
                    );
                const materialBindGroup = !taskExtension && needsTaskRefraction ? makeGroup() : materialBindGroupStatic;
                // Opaque-only GPU culling (opt-in): tryBind returns a per-binding lifecycle or undefined.
                const cb = _cull?.tryBind(r, s, mesh, engine, hasTIColor, isTransparent || needsTaskRefraction, update, sig);
                const drawGroup: PbrBindingDraw["_drawResource"] = (pass, group) => drawWith(pass, group as GPUBindGroup, cb);
                const taskDraw = taskExtension?._bindDraw(sig, makeGroup, drawGroup, () => pbrBindingDecorator?._prepare(mat._preparedPlugins, s));
                const binding: DrawBinding = {
                    renderable: r,
                    pipeline,
                    ...(cb ? { _updateBatches: [cb._updateBatch] } : {}),
                    update: cb ? cb.update : update,
                    draw: taskDraw?._makeResource() ?? ((pass) => drawGroup(pass, materialBindGroup!)),
                };
                if (!pbrBindingDecorator) {
                    return binding;
                }
                return pbrBindingDecorator(
                    binding,
                    engine,
                    mat._preparedPlugins,
                    composed._fragmentKey,
                    features,
                    features2,
                    taskDraw?._makeResource ?? makeGroup,
                    taskDraw?._drawResource ?? drawGroup,
                    disposers,
                    s
                );
            },
        };
        if (sortCenter) {
            r._worldCenter = sortCenter;
        }
        let _lastUboVersion = mat._uboVersion;
        return r;
    };

    const renderables = meshes.map((m) => rebuildSingle(scene, m));
    geometryContext._b = new Set(composePbr._c.keys());

    // Stash the per-scene PBR context on the scene so the PBR geometry-renderer
    // path can reuse the same composer / env / shadow setup without re-running
    // the scene-wide scan above. Stored on the scene (not on pbrGroupBuilder)
    // to avoid a static cycle: pbrGroupBuilder lives in pbr-material.ts which
    // already dynamic-imports this module.
    (scene as SceneContext & { _pbrGeomContext?: _PbrGeometryContext })._pbrGeomContext = geometryContext;

    scene._disposables.push(clearPbrPipelineCache);

    return { renderables, rebuildSingle, _w: lazyCapsWidening(scene, loadCaps, { _s: singleLightTypes.slice(), _m: needsMultiLightPath }, hasSomeShadows) };
}

/** @internal Per-scene PBR context stashed on the singleton `pbrGroupBuilder`
 *  after `buildPbrRenderables` runs. Consumed by the PBR geometry-renderer
 *  module — the only way to reuse the per-scene `composePbr` closure (env,
 *  shadows, lights, anisotropy, sub-features) without duplicating the heavy
 *  scene-wide dep-gathering scan. Overwritten on each scene build, matching
 *  the same pattern used for `_rebuildSingle`. */
export interface _PbrGeometryContext {
    /** @internal */
    readonly _composePbr: ReturnType<typeof createPbrComposer>;
    /** @internal */
    readonly _sceneFeatures: number;
    /** @internal */
    readonly _envTextures: EnvironmentTextures | null;
    /** @internal */
    readonly _shadowLights: readonly (PbrShadowLightSlot & { readonly gen: ShadowGenerator })[];
    /** @internal */
    readonly _syncThinInstanceBuffers: SyncThinInstanceBuffers | null;
    /** @internal */
    readonly _syncThinInstanceForDraw: ((engine: EngineContext, ti: ThinInstanceData, hasColor: boolean, gpu: Mesh["_gpu"]) => GPUBuffer | null) | null;
    /** @internal The variant keys (`_pbrComposeKey`) this context's group build composed, each with everything it needs
     *  loaded. A variant composed later through the build's closure (a runtime material assignment) may lack something
     *  the build never loaded, so it is not listed. */
    _b?: ReadonlySet<string>;
}

function getPackedSingleLightType(lights: SceneContext["lights"], packedIndex: number): SingleLightType {
    let packed = 0;
    for (const light of lights) {
        if (!light._writeLightUbo) {
            continue;
        }
        if (packed === packedIndex) {
            return light.lightType;
        }
        packed++;
    }
    return "point";
}

async function importSingleLightWgsl(type: SingleLightType): Promise<SingleLightShaderSource> {
    if (type === "hemispheric") {
        return import("./fragments/singlelight-hemispheric-wgsl.js");
    }
    if (type === "directional") {
        return import("./fragments/singlelight-directional-wgsl.js");
    }
    if (type === "spot") {
        return import("./fragments/singlelight-spot-wgsl.js");
    }
    return import("./fragments/singlelight-point-wgsl.js");
}

/** @internal Write material properties into a pre-allocated Float32Array.
 *  Core fields only; per-extension slices are contributed by registered
 *  writers. Exported for the PBR geometry-renderer path. */
export function _writeMaterialData(data: Float32Array, material: PbrMaterialProps, spec: import("../../shader/fragment-types.js").UboSpec): void {
    data[0] = material.environmentIntensity ?? 1.0;
    data[1] = material.directIntensity ?? 1.0;
    data[2] = material.reflectance ?? 0.04;
    data[3] = material.alpha ?? 1.0;
    const baseColorFactorOffset = spec._offsets.get("baseColorFactor");
    if (baseColorFactorOffset !== undefined) {
        const off = baseColorFactorOffset / 4;
        const factor = material.baseColorFactor;
        data[off] = factor ? factor[0]! : 1.0;
        data[off + 1] = factor ? factor[1]! : 1.0;
        data[off + 2] = factor ? factor[2]! : 1.0;
        data[off + 3] = factor ? factor[3]! : 1.0;
    }
    if (spec._offsets.has("metallicFactor")) {
        const off = spec._offsets.get("metallicFactor")! / 4;
        data[off] = material.metallicFactor ?? 1.0;
        data[off + 1] = material.roughnessFactor ?? 1.0;
        data[off + 2] = material.normalTextureScale ?? 1.0;
        data[off + 3] = material.usePhysicalLightFalloff === false ? 0 : 1;
    }
    for (const ext of _getPbrExts().values()) {
        if (ext.writeUbo) {
            ext.writeUbo(data, material, spec._offsets);
        }
    }
}
