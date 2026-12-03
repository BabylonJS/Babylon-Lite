import type { Texture2D } from "../texture/texture-2d.js";
import type { EngineContext } from "../engine/engine.js";
import type { ShadowAlgorithm } from "../shader/fragments/shadow-algorithms.js";

interface ShadowGeneratorRuntimeConfig {
    _mapSize: number;
    _bias: number;
    _orthoMinZ?: number;
    _orthoMaxZ?: number;
    _forceRefreshEveryFrame: boolean;
}

export interface ShadowTaskInternalState {
    /** @internal */
    _task: {
        record(): void;
        execute?(): number;
        dispose(): void;
    };
    /** @internal */
    _casterMeshes: readonly import("../mesh/mesh.js").Mesh[];
    /** @internal Scene version captured before the last fully successful inner-task recording. */
    _recordedVersion?: number;
}

/** @internal Runtime shadow enablement state installed only by `setShadowGeneratorEnabled`. */
export interface ShadowGeneratorEnabledState {
    enabled: boolean;
    uploadedEnabled?: boolean;
    uploadedUbo?: GPUBuffer;
    readonly uploadData: Float32Array;
    renderShadowMap(engine: import("../engine/engine.js").EngineContext, state: ShadowTaskInternalState): number;
}

/** Runtime state for a light's shadow generator: shadow technique, map textures, light matrix, and per-frame task hooks. */
export interface ShadowGenerator {
    /** @internal Engine that owns the CSM cache and attachments. */
    readonly _engine?: EngineContext;
    /** @internal Optional surface receiver owned by its explicit enabler. */
    _receiverAlgorithm?: ShadowAlgorithm;
    /** @internal Shadow technique: 'esm' (exponential, default), 'pcf' (percentage closer filtering), or 'csm' (cascaded). */
    _shadowType: "esm" | "pcf" | "csm";
    /** @internal The light that owns this shadow generator. */
    _light: import("../light/types.js").LightBase;
    /** @internal Receiver-facing shadow map texture. PCF uses the depth texture; ESM uses the final blurred ESM texture; CSM uses the depth array texture. */
    _depthTexture: GPUTexture;
    /** @internal Number of cascades — set by the CSM generator, undefined otherwise. */
    _csmCascadeCount?: number;
    /** @internal Lazily-created borrowed Texture2D wrapper for custom CSM receivers. */
    _csmReceiverTexture?: Texture2D;
    /** @internal Receiver-facing shadow map sampler. */
    _depthSampler: GPUSampler;
    /** @internal */
    _lightMatrix: Float32Array;
    /** @internal */
    _shadowsInfo: Float32Array;
    /** @internal */
    _depthValues: Float32Array;
    /** @internal */
    _shadowParamsUBO: GPUBuffer;
    /** @internal Shared shadow UBO (96 bytes) for receiver meshes: _lightMatrix(16) + _depthValues(4) + _shadowsInfo(4).
     *  Updated once per version bump; all receivers bind this same buffer. */
    _shadowUBO: GPUBuffer;
    /** @internal */
    _config: ShadowGeneratorRuntimeConfig;
    /** @internal Monotonically increasing version — bumped each time _lightMatrix/_shadowsInfo/_depthValues changes.
     *  Consumers compare against a stashed version to skip redundant UBO uploads. */
    _version: number;
    /** @internal */
    _shadowTaskState?: ShadowTaskInternalState;
    /** @internal State owned by the runtime shadow enablement module. */
    _runtimeEnabledState?: ShadowGeneratorEnabledState;
    /** @internal Opt-in CSM cache state; undefined for the default path and other techniques. */
    _csmCache?: {
        /** @internal */
        _refitAngle: number;
        /** @internal */
        _refitMaxIntervalMs: number;
        /** @internal Static cascades re-rendered per frame after a drift-only refit; 0 = all in one frame. */
        _staticCascadesPerFrame?: number;
        /** @internal Camera-coverage refit padding (`cascadeCoveragePadding`); 0 or undefined = every camera change refits. */
        _cascadeCoveragePadding?: number;
        /** @internal */
        _loaded?: boolean;
    };
    /** @internal Optional callbacks invoked each frame the receiver UBO is (re)written, after the
     *  GPU upload and before the shadow map / main pass render. Used by custom ShaderMaterial
     *  receivers (e.g. CSM) to mirror the fresh transforms into their own uniforms without a
     *  one-frame lag. Registered via the public `onCsmReceiverUpdate()`. */
    _onReceiverData?: ((data: Float32Array) => void)[];
    /** @internal Dynamically imports and prepares the shadow-map render task for the given caster meshes. */
    _preloadShadowTask?(casterMeshes: readonly import("../mesh/mesh.js").Mesh[]): Promise<void>;
    /** @internal Caster set whose lazily-imported material views are still loading. While set, the
     *  generator is skipped by the shadow task so the pass cannot reach an unassigned no-colour factory. */
    _preloadPending?: readonly import("../mesh/mesh.js").Mesh[];
    /** @internal Active preparation of `_preloadPending`, unique per preparation (its identity tells a superseded one
     *  apart); rejects when its import fails. */
    _preloadReady?: Promise<void>;
    /** @internal Wakes `whenShadowGeneratorReady` waiters when the active preparation changes; installed only by them. */
    _onPreloadChange?: () => void;
    /** @internal Shared wait of `whenShadowGeneratorReady` for one preparation: the `_preloadReady` it covers, and a
     *  promise that settles with it or at the next change. Dropped by `_onPreloadChange`. */
    _preloadWait?: readonly [Promise<void> | undefined, Promise<void>];
    /** @internal Lazily creates (or returns the cached) shadow-task state for rendering the shadow map this frame. */
    _ensureShadowTaskState?(
        engine: import("../engine/engine.js").EngineContext,
        scene: import("../scene/scene-core.js").SceneContext,
        casterMeshes: readonly import("../mesh/mesh.js").Mesh[]
    ): ShadowTaskInternalState;
    /** @internal Records the shadow-map render pass for the given task state and returns the number of draw calls issued. */
    _renderShadowMap?(engine: import("../engine/engine.js").EngineContext, state: ShadowTaskInternalState): number;
    /** @internal Replaces the innermost task hooks while preserving installed caster adapters. */
    _replaceShadowTaskHooks?(ensure: NonNullable<ShadowGenerator["_ensureShadowTaskState"]>, render: NonNullable<ShadowGenerator["_renderShadowMap"]>): void;
}
