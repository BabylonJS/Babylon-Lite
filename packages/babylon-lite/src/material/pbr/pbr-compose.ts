/** PBR shader composer factory — extracts the per-feature-set shader composition
 *  from pbr-renderable.ts. All dynamic dependencies (ACES, anisotropy, shadow,
 *  multi-light, template-ext, thin-instance) are passed in via a deps object,
 *  already resolved by the caller. Nothing is snapshotted at module load. */

import type { ShaderFragment, ComposedShader } from "../../shader/fragment-types.js";
import type { PbrShadowLightSlot } from "./fragments/pbr-shadow-fragment.js";
import { composeShader } from "../../shader/shader-composer.js";
import { createPbrTemplate, type PbrCotangentNormalWgsl, type PbrSpecGlossWgsl, type PbrTangentNormalWgsl } from "./pbr-template.js";
import type { MeshVbLayout } from "../../mesh/mesh.js";
import {
    PBR_HAS_NORMAL_MAP,
    PBR_HAS_ALPHA_BLEND,
    PBR2_HAS_UV_TRANSFORM,
    PBR2_HAS_REFLECTANCE_FACTORS,
    PBR2_HAS_UV2,
    PBR2_HAS_BASE_COLOR_FACTOR,
    PBR_HAS_METALLIC_REFLECTANCE_MAP,
    PBR_HAS_REFLECTANCE_MAP,
    PBR_HAS_SPECULAR_AA,
    PBR_HAS_EMISSIVE_COLOR,
    PBR_HAS_GAMMA_ALBEDO,
    PBR_HAS_ANISOTROPY,
    PBR_HAS_DOUBLE_SIDED,
    PBR_HAS_EMISSIVE,
    PBR_HAS_ENV,
    PBR_HAS_TONEMAP,
    PBR_HAS_FOG,
    PBR_HAS_SPEC_GLOSS,
    PBR_HAS_OCCLUSION,
    PBR_HAS_SKYBOX,
    PBR2_ESM_SHADOW_OUTPUT,
    PBR2_NO_COLOR_OUTPUT,
} from "./pbr-flag-bits.js";
import { _getPbrExts, _registerPbrExt, type _PbrFragCtx, type PbrExt } from "./pbr-flags.js";
import type { AnisoTemplateHooks } from "./fragments/anisotropy-fragment.js";
import type { GammaTemplateHooks } from "./fragments/gamma-fragment.js";
import type { SkyboxTemplateHooks } from "./fragments/skybox-fragment.js";
import type { ToneMapping } from "./tone-mapping.js";
import {
    MSH_HAS_TANGENTS,
    MSH_HAS_MORPH_TARGETS,
    MSH_RECEIVE_SHADOWS,
    MSH_HAS_THIN_INSTANCES,
    MSH_HAS_INSTANCE_COLOR,
    MSH_HAS_VERTEX_COLOR,
    MSH_HAS_UV2,
    MSH_FLAT_NORMAL,
} from "../mesh-features.js";

interface PbrComposerDeps {
    readonly _singleLightWGSL: string;
    readonly _getSingleLightBlock: ((type: string) => string) | null;
    readonly _multiLightWGSL: string;
    readonly _multiLightLoop: string;
    /** Resolved scene tone mapping; compact key keeps this dependency bundle-neutral. */
    readonly _tm?: ToneMapping;
    /** Fog WGSL (calcFogFactor helper + blend block), dynamically loaded by pbr-renderable only
     *  when scene.fog is set; "" otherwise so non-fog scenes bundle zero fog bytes. */
    readonly _fogHelper: string;
    readonly _fogBlock: string;
    readonly _createPbrTemplateExt: typeof import("./pbr-template-ext.js").createPbrTemplateExt | null;
    /** Flat-normal WGSL (face normal from derivatives), dynamically loaded by pbr-renderable only
     *  when a no-NORMAL mesh is present; "" otherwise so normal-having scenes bundle zero bytes. */
    readonly _flatNormalWgsl: string;
    /** Normal-map and specular-glossiness WGSL, dynamically loaded by pbr-renderable only when a mesh
     *  of the group needs that path; absent otherwise so scenes without them bundle zero bytes. */
    readonly _tangentNormal?: PbrTangentNormalWgsl;
    readonly _cotangentNormal?: PbrCotangentNormalWgsl;
    readonly _specGloss?: PbrSpecGlossWgsl;
    readonly _createPbrShadowFragment: ((slots: PbrShadowLightSlot[]) => ShaderFragment) | null;
    readonly _shadowLights: readonly PbrShadowLightSlot[];
    readonly _createThinInstanceFragment: ((hasColor: boolean) => ShaderFragment) | null;
}

/** @internal Lazily loaded WGSL paths a variant composes. */
export const PBR_LAZY_TANGENT_NORMAL = 2;
export const PBR_LAZY_COTANGENT_NORMAL = 4;
export const PBR_LAZY_SPEC_GLOSS = 8;

/** @internal The single rule mapping feature bits to the lazy WGSL modules a variant needs — shared by
 *  `composePbr` (which consumes the modules) and the group build (which decides which ones to load). */
export function _pbrLazyWgslNeeds(features: number, meshFeatures: number): number {
    return (
        ((features & PBR_HAS_NORMAL_MAP) !== 0 ? ((meshFeatures & MSH_HAS_TANGENTS) !== 0 ? PBR_LAZY_TANGENT_NORMAL : PBR_LAZY_COTANGENT_NORMAL) : 0) |
        ((features & PBR_HAS_SPEC_GLOSS) !== 0 ? PBR_LAZY_SPEC_GLOSS : 0)
    );
}

export type PbrLightMode = 0 | 1 | 2;

interface PbrTaskComposition {
    key(extension?: PbrExt): string;
    append(extension: PbrExt | undefined, context: _PbrFragCtx, fragments: ShaderFragment[]): void;
}

let taskComposition: PbrTaskComposition | null = null;

/** @internal Install task-specific composition only from its enabler. */
export function _installPbrTaskComposition(hooks: PbrTaskComposition): void {
    taskComposition = hooks;
}

/** @internal The key a composer caches a variant under: also how `_pbrRebuildsComposed` asks whether one was composed. */
export function _pbrComposeKey(
    features: number,
    features2: number,
    meshFeatures: number,
    sceneFeatures: number,
    lightMode: PbrLightMode,
    singleLightType: string,
    vbKey: string,
    uv2Mask: number,
    pluginIndex: number,
    taskExtension?: PbrExt
): string {
    return `${features}:${features2}:${meshFeatures}:${sceneFeatures}:${lightMode}:${singleLightType}${vbKey}:${uv2Mask}:${pluginIndex}${taskComposition?.key(taskExtension) ?? ""}`;
}

type PbrComposeFn = ((
    _features: number,
    _features2?: number,
    _meshFeatures?: number,
    _sceneFeatures?: number,
    _lightMode?: PbrLightMode,
    _singleLightType?: string,
    _esmShadowDepthCode?: string,
    _vbStrides?: MeshVbLayout,
    _vbKey?: string,
    _uv2Mask?: number,
    _pi?: number,
    _taskExtension?: PbrExt
) => ComposedShader) & {
    /** @internal The variants composed so far, by `_pbrComposeKey`. */
    readonly _c: ReadonlyMap<string, ComposedShader>;
};

/** Local-IBL resolver installed only by `enablePbrLocalCubemap`, keeping extension
 * detection behind the opt-in feature seam instead of scanning every PBR extension. */
let _extensionIblResolver: ((features: number, features2: number) => boolean) | null = null;
/** @internal */
export function _installPbrExtensionIblResolver(resolve: (features: number, features2: number) => boolean): void {
    _extensionIblResolver = resolve;
}

/** Create a memoized shader composer for a given scene's resolved PBR deps. */
export function createPbrComposer(deps: PbrComposerDeps): PbrComposeFn {
    const cache = new Map<string, ComposedShader>();
    const {
        _singleLightWGSL,
        _getSingleLightBlock,
        _multiLightWGSL,
        _multiLightLoop,
        _tm,
        _fogHelper,
        _fogBlock,
        _createPbrTemplateExt,
        _flatNormalWgsl,
        _tangentNormal,
        _cotangentNormal,
        _specGloss,
        _createPbrShadowFragment,
        _shadowLights,
        _createThinInstanceFragment,
    } = deps;

    if (_specGloss) {
        _registerPbrExt(_specGloss.pbrExt);
    }

    function composePbr(
        features: number,
        features2: number = 0,
        meshFeatures = 0,
        sceneFeatures = 0,
        lightMode: PbrLightMode = 0,
        singleLightType = "",
        _esmShadowDepthCode = "",
        vbStrides?: MeshVbLayout,
        vbKey = "",
        uv2Mask = 0,
        pluginIndex = 0,
        taskExtension?: PbrExt
    ): ComposedShader {
        const ckey = _pbrComposeKey(features, features2, meshFeatures, sceneFeatures, lightMode, singleLightType, vbKey, uv2Mask, pluginIndex, taskExtension);
        const cached = cache.get(ckey);
        if (cached) {
            return cached;
        }

        const has = (bit: number) => (features & bit) !== 0;
        const hasMesh = (bit: number) => (meshFeatures & bit) !== 0;
        const hasScene = (bit: number) => (sceneFeatures & bit) !== 0;
        const lazyNeeds = _pbrLazyWgslNeeds(features, meshFeatures);
        const hasNormal = (lazyNeeds & PBR_LAZY_TANGENT_NORMAL) !== 0;
        const hasCotangent = (lazyNeeds & PBR_LAZY_COTANGENT_NORMAL) !== 0;
        const _hasAnyNormal = hasNormal || hasCotangent;
        const hasSpecGloss = (lazyNeeds & PBR_LAZY_SPEC_GLOSS) !== 0;
        const _hasReflectanceExt = has(PBR_HAS_METALLIC_REFLECTANCE_MAP | PBR_HAS_REFLECTANCE_MAP) || (features2 & PBR2_HAS_REFLECTANCE_FACTORS) !== 0;
        const extensionIbl = _extensionIblResolver?.(features, features2) ?? false;
        const _hasIbl = hasScene(PBR_HAS_ENV) || extensionIbl;
        const _hasMorph = hasMesh(MSH_HAS_MORPH_TARGETS);
        const hasShadow = hasMesh(MSH_RECEIVE_SHADOWS);
        const _hasAnisotropy = has(PBR_HAS_ANISOTROPY);
        const _anisoHooks = _hasAnisotropy ? (_getPbrExts().get("anisotropy") as AnisoTemplateHooks | undefined) : undefined;
        const _gammaHooks = has(PBR_HAS_GAMMA_ALBEDO) ? (_getPbrExts().get("gamma-albedo") as GammaTemplateHooks | undefined) : undefined;
        const _skyboxHooks = has(PBR_HAS_SKYBOX) ? (_getPbrExts().get("skybox") as SkyboxTemplateHooks | undefined) : undefined;
        const _hasEmissiveColor = has(PBR_HAS_EMISSIVE_COLOR);
        const _hasEmissiveTexture = has(PBR_HAS_EMISSIVE);
        const hasTI = hasMesh(MSH_HAS_THIN_INSTANCES);

        const _hasUvTransform = (features2 & PBR2_HAS_UV_TRANSFORM) !== 0;
        const _hasVertexColor = hasMesh(MSH_HAS_VERTEX_COLOR);
        const _hasUv2 = (features2 & PBR2_HAS_UV2) !== 0 && hasMesh(MSH_HAS_UV2);
        const needsExt = _hasUvTransform || _hasVertexColor || _hasUv2;
        const _hasSpecularAA = has(PBR_HAS_SPECULAR_AA);
        const _ext =
            needsExt && _createPbrTemplateExt
                ? _createPbrTemplateExt({
                      _hasUvTransform,
                      _hasVertexColor,
                      _hasUv2,
                      _uv2Mask: uv2Mask,
                      _features2: features2,
                      _hasAnyNormal,
                      _hasEmissiveTexture,
                      _hasSpecGloss: hasSpecGloss,
                  })
                : undefined;

        const template = createPbrTemplate({
            _hasSingleLight: lightMode === 1,
            _hasMultiLight: lightMode === 2,
            _singleLightWGSL,
            _singleLightBlock: lightMode === 1 && _getSingleLightBlock ? _getSingleLightBlock(singleLightType) : "",
            _multiLightWGSL,
            _multiLightLoop,
            _tangentNormal: hasNormal ? _tangentNormal : undefined,
            _cotangentNormal: hasCotangent ? _cotangentNormal : undefined,
            _flatGeometricNormal: !_hasAnyNormal && hasMesh(MSH_FLAT_NORMAL),
            _flatNormalWgsl,
            _hasEmissiveTexture,
            _specGloss: hasSpecGloss ? _specGloss : undefined,
            _hasDoubleSided: has(PBR_HAS_DOUBLE_SIDED),
            _hasTonemap: hasScene(PBR_HAS_TONEMAP),
            _fogHelper: hasScene(PBR_HAS_FOG) ? _fogHelper : "",
            _fogBlock: hasScene(PBR_HAS_FOG) ? _fogBlock : "",
            _toneMappingHelpers: _tm?.helpersWGSL,
            _toneMappingCall: _tm?.callWGSL,
            _hasAlphaBlend: has(PBR_HAS_ALPHA_BLEND),
            _hasSpecularAA,
            _hasGammaAlbedo: has(PBR_HAS_GAMMA_ALBEDO),
            _hasBaseColorFactor: (features2 & PBR2_HAS_BASE_COLOR_FACTOR) !== 0,
            _hasMorph,
            _hasOcclusion: has(PBR_HAS_OCCLUSION) && !_hasReflectanceExt,
            _hasEmissiveColor,
            _hasReflectanceExt,
            _hasIbl,
            _hasAnisotropy,
            _anisoBrdfFunctions: _anisoHooks?._anisoBrdf,
            _anisoTBBlock: _anisoHooks?._anisoTB(hasNormal, (features2 & _anisoHooks._anisoTexBit) !== 0),
            _ext,
            _gammaBaseColor: _gammaHooks?._gammaBaseColor,
            _noColorOutput: (features2 & PBR2_NO_COLOR_OUTPUT) !== 0,
            _esmShadowOutput: (features2 & PBR2_ESM_SHADOW_OUTPUT) !== 0,
            _esmShadowDepthCode,
        });

        const frags: ShaderFragment[] = [];
        const fragCtx: _PbrFragCtx = {
            _sceneFeatures: sceneFeatures,
            _lightMode: lightMode,
            _features: features,
            _features2: features2,
            _pi: pluginIndex,
            _meshFeatures: meshFeatures,
            _uv2Mask: _hasUv2 ? uv2Mask : 0,
            _hasIbl: _hasIbl,
            _hasAnyNormal,
            _hasSpecularAA,
            _anisoBentNormalCode: _anisoHooks?._anisoBentNormal,
            _iblSkyboxCalc: _skyboxHooks?._skyboxCalc,
        };
        if (extensionIbl) {
            (fragCtx as { _hasSceneIbl?: boolean })._hasSceneIbl = hasScene(PBR_HAS_ENV);
        }
        // Registration order defines iteration order; callers register in composer-matching order.
        for (const regExt of _getPbrExts().values()) {
            if (regExt.frag) {
                const fr = regExt.frag(fragCtx);
                if (fr) {
                    frags.push(fr);
                }
            }
        }
        if (hasShadow && _createPbrShadowFragment) {
            // The slots keep their generator so an opt-in receiver override can resolve its algorithm.
            frags.push(_createPbrShadowFragment([..._shadowLights]));
        }
        if (hasTI && _createThinInstanceFragment) {
            frags.push(_createThinInstanceFragment(hasMesh(MSH_HAS_INSTANCE_COLOR)));
        }
        taskComposition?.append(taskExtension, fragCtx, frags);

        const composed = frags.reduce((shader, fragment) => fragment._pc?.(shader) ?? shader, composeShader(template, frags, vbStrides));
        cache.set(ckey, composed);
        return composed;
    }
    return Object.assign(composePbr, { _c: cache });
}
