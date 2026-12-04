/**
 * Babylon.js-compatible engine wrappers.
 *
 * The class hierarchy mirrors Babylon.js exactly: `AbstractEngine` is the base,
 * `ThinEngine extends AbstractEngine`, `Engine extends ThinEngine`, and
 * `WebGPUEngine extends AbstractEngine` (so `Engine` and `WebGPUEngine` are
 * siblings, as in Babylon.js). All shared behaviour lives on `AbstractEngine`;
 * because Babylon Lite is WebGPU-only, every concrete engine is backed by the
 * same Lite WebGPU context, so `new Engine(...)` and `new WebGPUEngine(...)`
 * behave identically.
 *
 * Babylon.js exposes a synchronous constructor plus an async `initAsync()` for
 * WebGPU. Babylon Lite acquires the GPU device in an async `createEngine()`.
 * The wrapper mirrors the Babylon.js shape: construct, then `await initAsync()`.
 *
 * Because Lite drives its own render loop through `startEngine`, `runRenderLoop`
 * is implemented by registering the callback through each scene's
 * before-render hook and kicking off Lite's loop. The startup is async under the
 * hood (Lite must register scenes before the first frame); `runRenderLoop`
 * returns immediately and rendering begins on a subsequent tick.
 */

import {
    createEngine,
    startEngine,
    stopEngine,
    resizeEngine,
    setEngineSize,
    disposeEngine,
    registerScene,
    registerSceneWithShadowSupport,
    enableMirroredMeshes,
    enableRectAreaLights,
    onBeforeRender,
    createNullEngine,
    stepScene,
    uploadImageToArrayLayer,
    onEngineDeviceLost,
    VERSION,
} from "babylon-lite";
import type { EngineContext, EngineOptions as LiteEngineOptions, RenderCanvas, Texture2DArray } from "babylon-lite";

import { LiteCompatError, unsupported } from "../error.js";
import { Logger } from "../misc/misc-utils.js";
import { Observable } from "../misc/observable.js";
import type { Scene } from "../scene/scene.js";

let lastCreatedEngine: AbstractEngine | null = null;

/** @internal Last compat engine constructed in this realm, matching Babylon.js EngineStore support checks. */
export function _getLastCreatedEngine(): AbstractEngine | null {
    return lastCreatedEngine;
}

function setLastCreatedEngine(engine: AbstractEngine): void {
    lastCreatedEngine = engine;
}

/** Babylon.js `EngineFeatures` capability shape. */
export interface EngineFeatures {
    forceBitmapOverHTMLImageElement: boolean;
    supportRenderAndCopyToLodForFloatTextures: boolean;
    supportDepthStencilTexture: boolean;
    supportShadowSamplers: boolean;
    uniformBufferHardCheckMatrix: boolean;
    allowTexturePrefiltering: boolean;
    trackUbosInFrame: boolean;
    checkUbosContentBeforeUpload: boolean;
    supportCSM: boolean;
    basisNeedsPOT: boolean;
    support3DTextures: boolean;
    needTypeSuffixInShaderConstants: boolean;
    supportMSAA: boolean;
    supportSSAO2: boolean;
    supportIBLShadows: boolean;
    supportMeshBlending: boolean;
    supportExtendedTextureFormats: boolean;
    supportSwitchCaseInShader: boolean;
    supportSyncTextureRead: boolean;
    needsInvertingBitmap: boolean;
    useUBOBindingCache: boolean;
    needShaderCodeInlining: boolean;
    needToAlwaysBindUniformBuffers: boolean;
    supportRenderPasses: boolean;
    supportSpriteInstancing: boolean;
    forceVertexBufferStrideAndOffsetMultiple4Bytes: boolean;
    // Babylon.js publishes this underscore-prefixed field as part of EngineFeatures.
    // eslint-disable-next-line babylon-lite/underscore-requires-internal
    _checkNonFloatVertexBuffersDontRecreatePipelineContext: boolean;
}

function createWebGpuEngineFeatures(): EngineFeatures {
    return {
        forceBitmapOverHTMLImageElement: true,
        supportRenderAndCopyToLodForFloatTextures: true,
        supportDepthStencilTexture: true,
        supportShadowSamplers: true,
        uniformBufferHardCheckMatrix: false,
        allowTexturePrefiltering: true,
        trackUbosInFrame: true,
        checkUbosContentBeforeUpload: true,
        supportCSM: true,
        basisNeedsPOT: false,
        support3DTextures: true,
        needTypeSuffixInShaderConstants: true,
        supportMSAA: true,
        supportSSAO2: true,
        supportIBLShadows: false,
        supportMeshBlending: true,
        supportExtendedTextureFormats: true,
        supportSwitchCaseInShader: true,
        supportSyncTextureRead: false,
        needsInvertingBitmap: false,
        useUBOBindingCache: false,
        needShaderCodeInlining: true,
        needToAlwaysBindUniformBuffers: true,
        supportRenderPasses: true,
        supportSpriteInstancing: true,
        forceVertexBufferStrideAndOffsetMultiple4Bytes: true,
        _checkNonFloatVertexBuffersDontRecreatePipelineContext: true,
    };
}

function createNullEngineFeatures(): EngineFeatures {
    return {
        forceBitmapOverHTMLImageElement: false,
        supportRenderAndCopyToLodForFloatTextures: false,
        supportDepthStencilTexture: false,
        supportShadowSamplers: false,
        uniformBufferHardCheckMatrix: false,
        allowTexturePrefiltering: false,
        trackUbosInFrame: false,
        checkUbosContentBeforeUpload: false,
        supportCSM: false,
        basisNeedsPOT: false,
        support3DTextures: false,
        needTypeSuffixInShaderConstants: false,
        supportMSAA: false,
        supportSSAO2: false,
        supportIBLShadows: false,
        supportMeshBlending: false,
        supportExtendedTextureFormats: false,
        supportSwitchCaseInShader: false,
        supportSyncTextureRead: false,
        needsInvertingBitmap: false,
        useUBOBindingCache: false,
        needShaderCodeInlining: false,
        needToAlwaysBindUniformBuffers: false,
        supportRenderPasses: true,
        supportSpriteInstancing: false,
        forceVertexBufferStrideAndOffsetMultiple4Bytes: false,
        _checkNonFloatVertexBuffersDontRecreatePipelineContext: false,
    };
}

/** Babylon.js `AbstractEngineOptions` subset accepted by the compat engine. */
export interface AbstractEngineOptions extends LiteEngineOptions {
    antialias?: boolean;
    adaptToDeviceRatio?: boolean;
    useLargeWorldRendering?: boolean;
    useReverseDepthBuffer?: boolean;
}

/** Babylon.js `EngineOptions` subset accepted by the compat engine. */
export interface EngineOptions extends AbstractEngineOptions {
    useNDCHalfZRange?: boolean;
}

/** Babylon.js `WebGPUEngineOptions` subset accepted by the compat engine. */
export interface WebGPUEngineOptions extends AbstractEngineOptions {
    canvasToneMapping?: GPUCanvasToneMapping;
    canvasColorSpace?: PredefinedColorSpace;
}

interface CompatEngineOptions extends WebGPUEngineOptions {
    useNDCHalfZRange?: boolean;
}

/**
 * Late work (utility-layer registration) is best-effort: it must never fail engine startup, and it
 * runs from two places — folded into `_startCore` when registered before startup completes, and
 * immediately after. Both go through this helper, so neither a rejection nor a synchronous throw
 * can escape unattributed.
 */
async function runLateWork(work: () => Promise<void>): Promise<void> {
    // `work()` is invoked inside the try so a synchronous throw is reported the same way as a
    // rejection; a trailing `.catch` on the returned promise would never see it.
    try {
        await work();
    } catch (error) {
        Logger.Error(`Late engine work failed: ${error instanceof Error ? error.message : String(error)}`);
    }
}

export abstract class AbstractEngine {
    /**
     * Babylon.js `AbstractEngine.Version` — reports the underlying Babylon Lite
     * runtime version (the build-time-resolved `VERSION` exported by
     * `@babylonjs/lite`), not the upstream `@babylonjs/core` release it targets.
     */
    public static get Version(): string {
        return VERSION;
    }

    /** Babylon.js `AbstractEngine.NpmPackage` — the npm package + version string. */
    public static get NpmPackage(): string {
        return `@babylonjs/lite-compat@${this.Version}`;
    }

    /** @internal The underlying Lite engine context. Populated by `initAsync()`. */
    public _lite!: EngineContext;

    /** Babylon.js engine capability flags for Lite's WebGPU backend. */
    // Babylon.js publishes this underscore-prefixed property on AbstractEngine.
    // eslint-disable-next-line babylon-lite/underscore-requires-internal
    public _features: EngineFeatures = createWebGpuEngineFeatures();

    /**
     * @internal Whether this engine has no GPU device (a {@link NullEngine}). Headless
     * engines build their Lite scene context with no frame-graph render task and are
     * advanced by a pure-JS loop that steps Lite's simulation (see {@link NullEngine}).
     */
    public _headless = false;

    protected readonly _canvas: RenderCanvas;
    private readonly _options: LiteEngineOptions | undefined;
    protected readonly _scenes: Scene[] = [];
    protected readonly _loopCallbacks: Array<() => void> = [];
    protected _initialized = false;
    private _disposed = false;
    /** @internal Whether startup registration and the first frame have completed. */
    public _startupComplete = false;
    /** @internal Whether startup work can still join the pre-registration drain. */
    private _acceptingStartupWork = true;
    /** @internal Whether work can still join the post-registration, pre-first-frame drain. */
    private _acceptingPostRegistrationWork = true;
    private _startPromise: Promise<void> | null = null;

    /** @internal Whether scene registration and the first engine start have completed. */
    public get _hasStarted(): boolean {
        return this._startupComplete;
    }
    /** @internal Active `requestAnimationFrame` id for the scene-less loop, if any. */
    protected _rafId: number | null = null;

    /**
     * Babylon.js `engine.useReverseDepthBuffer`. Babylon Lite owns its depth
     * configuration internally, so this is a settable no-op kept for API shape.
     */
    public useReverseDepthBuffer = false;
    private _maxFramesInFlight = 0;
    public get maxFramesInFlight(): number {
        return this._maxFramesInFlight;
    }
    public set maxFramesInFlight(value: number) {
        if (value !== 0) {
            unsupported(
                "WebGPUEngine.maxFramesInFlight",
                "Lite's frame graph owns command submission and GPU-resource retirement; a nonzero limit needs a renderer-wide scheduling and lifetime policy in existing hot paths."
            );
        }
        this._maxFramesInFlight = value;
    }

    /** Babylon.js `engine.onResizeObservable` — fires after `resize()` / `setSize()`. */
    public readonly onResizeObservable = new Observable<AbstractEngine>();
    /** Babylon.js context-loss signal, forwarded from Lite's device-loss subscription. */
    public readonly onContextLostObservable = new Observable<AbstractEngine>();
    /** Babylon.js context-restored signal. Lite does not expose a completed-recovery event, so this remains shape-only. */
    public readonly onContextRestoredObservable = new Observable<AbstractEngine>();
    /** @internal Device-loss unsubscriber installed by `initAsync`. */
    private _unsubscribeDeviceLost: (() => void) | null = null;

    /** @internal Babylon.js hardware-scaling level. Babylon Lite manages device-pixel-ratio itself; stored for parity. */
    private _hardwareScalingLevel = 1;

    /** @internal Latest per-frame delta in ms, updated by each scene's before-render hook. */
    public _lastDeltaMs = 16;

    /** @internal Last clear colour passed to `engine.clear(...)` (consumed by the scene-less sprite path). */
    public _lastClearColor: { r: number; g: number; b: number; a: number } = { r: 0, g: 0, b: 0, a: 1 };

    /** @internal Whether `engine.clear(...)` was ever called (sprite renderers overlay a scene if not). */
    public _clearRequested = false;

    /** @internal Deferred startup work (thunks) awaited before the engine starts — e.g. sprite-atlas loads. */
    private readonly _startupWork: Array<() => Promise<void>> = [];

    /** @internal Best-effort work run after scene registration but before the first frame. */
    private readonly _postRegistrationWork: Array<() => Promise<void>> = [];

    /**
     * @internal Deferred work awaited after the main engine renders its first frame
     * — e.g. utility-layer registration, which must follow the main scene but must
     * not block engine startup.
     */
    private readonly _lateWork: Array<() => Promise<void>> = [];
    /** @internal Number of scene mutations currently holding the Lite render loop paused. */
    private _sceneMutationPauseCount = 0;
    /** @internal Whether the render loop was active when the outermost scene mutation paused it. */
    private _shouldResumeAfterSceneMutation = false;
    /** @internal Changes whenever a caller explicitly stops the render loop. */
    private _renderLoopStopRevision = 0;
    /** @internal Stop revision captured by the outermost scene mutation pause. */
    private _sceneMutationPauseRevision = 0;

    public constructor(canvas: RenderCanvas, options?: WebGPUEngineOptions | boolean) {
        setLastCreatedEngine(this);
        this._canvas = canvas;
        // Babylon.js's WebGPUEngine takes an options object as the second arg;
        // accept a bare boolean too (some older call sites pass `antialias`).
        const opts: CompatEngineOptions | undefined = typeof options === "object" ? { ...options } : options === false ? { msaaSamples: 1 } : undefined;
        this.useReverseDepthBuffer = opts?.useReverseDepthBuffer ?? false;
        if (opts) {
            if (opts.canvasToneMapping !== undefined || opts.canvasColorSpace !== undefined) {
                unsupported(
                    "WebGPUEngineOptions.canvasToneMapping/canvasColorSpace",
                    "Supporting WebGPU canvas presentation options requires changing Lite's existing surface configuration hot path; it cannot be added as an independently tree-shakeable compat capability."
                );
            }
            const antialias = opts.antialias;
            delete opts.antialias;
            delete opts.canvasToneMapping;
            delete opts.canvasColorSpace;
            delete opts.useReverseDepthBuffer;
            delete opts.useNDCHalfZRange;
            if (antialias === false) {
                opts.msaaSamples = 1;
            }
        }
        // Babylon.js exposes floating-origin / large-world rendering through a
        // single `useLargeWorldRendering` flag. Babylon Lite splits it into
        // `useHighPrecisionMatrix` + `useFloatingOrigin` (the latter requires the
        // former). Translate so compat scenes that pass the BJS flag light up LWR.
        if (opts?.useLargeWorldRendering) {
            delete opts.useLargeWorldRendering;
            opts.useHighPrecisionMatrix = true;
            opts.useFloatingOrigin = true;
        }
        this._options = opts;
    }

    /** Acquire the GPU device and build the Lite engine context. */
    public async initAsync(): Promise<void> {
        if (this._initialized) {
            return;
        }
        if (this._disposed) {
            throw new LiteCompatError(`${this.constructor.name}.initAsync`, "The engine has been disposed.");
        }
        const lite = await createEngine(this._canvas, this._options);
        if (this._disposed) {
            disposeEngine(lite);
            throw new LiteCompatError(`${this.constructor.name}.initAsync`, "The engine was disposed during initialization.");
        }
        this._lite = lite;
        this._unsubscribeDeviceLost = onEngineDeviceLost(lite, () => this.onContextLostObservable.notifyObservers(this));
        this._initialized = true;
    }

    public getRenderingCanvas(): RenderCanvas {
        return this._canvas;
    }

    /**
     * Babylon.js `engine.getDeltaTime()` — milliseconds elapsed since the previous
     * frame. Updated from each scene's Lite before-render hook (which receives the
     * frame delta); defaults to ~16ms before the first frame.
     */
    public getDeltaTime(): number {
        return this._lastDeltaMs;
    }

    /**
     * Babylon.js `engine.isNDCHalfZRange`. WebGPU's clip space uses a `[0, 1]`
     * depth range, so this is always `true` under Babylon Lite.
     */
    public get isNDCHalfZRange(): boolean {
        return true;
    }

    /** Babylon.js `engine.isWebGPU` — Babylon Lite is WebGPU-only, so always `true`. */
    public get isWebGPU(): boolean {
        return true;
    }

    /**
     * Babylon.js `engine.getCaps()` — engine capability flags. Only the
     * compressed-texture-format flags ported scenes branch on are derived (from the
     * Lite WebGPU device's enabled features); the rest report Babylon Lite's fixed
     * WebGPU baseline. A headless `NullEngine` has no device, so all flags are off.
     */
    public getCaps(): Record<string, unknown> {
        const device = (this._lite as { _device?: { features?: { has(name: string): boolean }; limits?: { maxUniformBuffersPerShaderStage?: number } } } | undefined)?._device;
        const has = (name: string): boolean => !!device?.features?.has(name);
        return {
            astc: has("texture-compression-astc"),
            s3tc: has("texture-compression-bc"),
            bc7: has("texture-compression-bc"),
            etc2: has("texture-compression-etc2"),
            // ETC1 is a distinct format family with no WebGPU feature flag — never
            // report it as available (an ETC2 device can decode ETC1 content, but
            // advertising `etc1` can steer upstream selection to a non-existent path).
            etc1: false,
            pvrtc: false,
            // WebGPU baseline capabilities Babylon Lite always provides.
            textureFloat: true,
            textureHalfFloat: true,
            textureFloatLinearFiltering: true,
            maxTextureSize: 8192,
            // Maximum uniform buffers bindable to a single shader stage. BJS reports this
            // only for engines that enforce it as a hard limit (WebGPU); Babylon Lite is
            // WebGPU-only, so it forwards the device's reported limit, and leaves it
            // undefined for a device-less NullEngine — matching BJS's "left undefined
            // elsewhere" contract.
            maxUniformBuffersPerShaderStage: device?.limits?.maxUniformBuffersPerShaderStage,
            instancedArrays: true,
            uintIndices: true,
        };
    }

    /** Babylon.js `engine.scenes` — every scene created against this engine. */
    public get scenes(): Scene[] {
        return this._scenes;
    }

    /** Babylon.js `engine.getRenderWidth()` — backing render-target width in pixels. */
    public getRenderWidth(): number {
        return (this._canvas as { width?: number }).width ?? 0;
    }

    /** Babylon.js `engine.getRenderHeight()` — backing render-target height in pixels. */
    public getRenderHeight(): number {
        return (this._canvas as { height?: number }).height ?? 0;
    }

    /** Babylon.js `engine.getScreenAspectRatio()` — render-target width / height. */
    public getScreenAspectRatio(): number {
        const h = this.getRenderHeight();
        return h !== 0 ? this.getRenderWidth() / h : 1;
    }

    /**
     * Babylon.js `engine.getAspectRatio(camera?, useScreen?)`. Babylon Lite renders
     * each scene through a single full-canvas viewport, so the camera viewport does
     * not subdivide the surface — this is the screen aspect ratio.
     */
    public getAspectRatio(_camera?: unknown, _useScreen?: boolean): number {
        return this.getScreenAspectRatio();
    }

    /** Babylon.js `engine.getFps()` — frames-per-second estimate from the last frame delta. */
    public getFps(): number {
        return this._lastDeltaMs > 0 ? 1000 / this._lastDeltaMs : 60;
    }

    /**
     * Babylon.js `engine.getHardwareScalingLevel()`. Babylon Lite manages its own
     * device-pixel-ratio scaling, so this returns the stored parity value.
     */
    public getHardwareScalingLevel(): number {
        return this._hardwareScalingLevel;
    }

    /** Babylon.js `engine.setHardwareScalingLevel(level)` — stored for parity (Lite self-manages DPR). */
    public setHardwareScalingLevel(level: number): void {
        this._hardwareScalingLevel = level;
    }

    /** Babylon.js `engine.getRenderingCanvasClientRect()` — the canvas client rect, or `null` for offscreen canvases. */
    public getRenderingCanvasClientRect(): { x: number; y: number; width: number; height: number } | null {
        const c = this._canvas as { getBoundingClientRect?: () => { x: number; y: number; width: number; height: number } };
        return typeof c.getBoundingClientRect === "function" ? c.getBoundingClientRect() : null;
    }

    /**
     * Babylon.js `engine.clear(color?, backBuffer?, depth?, stencil?)`. Babylon
     * Lite owns clearing through its render contexts (scenes / sprite renderers),
     * so this records the requested clear colour (used by the scene-less sprite
     * renderer path) and is otherwise a no-op.
     */
    public clear(color?: { r: number; g: number; b: number; a: number }, _backBuffer?: boolean, _depth?: boolean, _stencil?: boolean): void {
        this._clearRequested = true;
        if (color) {
            this._lastClearColor = { r: color.r, g: color.g, b: color.b, a: color.a ?? 1 };
        }
    }

    /** @internal Register deferred startup work (a thunk) awaited before the engine starts. */
    public _registerStartupWork(work: () => Promise<void>): void {
        if (!this._acceptingStartupWork) {
            this._registerLateWork(work);
            return;
        }
        this._startupWork.push(work);
    }

    /** @internal Register best-effort work that needs the registered scene graph before the first frame. */
    public _registerPostRegistrationWork(work: () => Promise<void>): void {
        if (!this._acceptingPostRegistrationWork) {
            this._registerLateWork(work);
            return;
        }
        this._postRegistrationWork.push(work);
    }

    /** @internal Register work that must run after the main scene is rendering. */
    public _registerLateWork(work: () => Promise<void>): void {
        // This gates on startup having completed, not on the render loop currently spinning:
        // `_lateWork` is only ever drained by `_startCore`, so once startup is past that point
        // queueing would strand the work forever — including after a `stopRenderLoop`, where the
        // registering feature (e.g. a utility layer) still needs to be wired up for the next frame.
        if (this._startupComplete) {
            // There is no startup promise left to fold this into. Surface a rejection through the
            // logger rather than letting it escape as an unhandled rejection, which is hard to
            // attribute back to the registering feature.
            void runLateWork(work);
            return;
        }
        this._lateWork.push(work);
    }

    /** @internal Pause rendering across an asynchronous scene topology/resource mutation. */
    public _pauseForSceneMutation(): void {
        if (this._disposed) {
            return;
        }
        if (this._sceneMutationPauseCount++ > 0) {
            return;
        }
        this._sceneMutationPauseRevision = this._renderLoopStopRevision;
        this._shouldResumeAfterSceneMutation = this._initialized && !this._headless && this._lite._animFrameId !== 0;
        if (this._shouldResumeAfterSceneMutation) {
            stopEngine(this._lite);
        }
    }

    /** @internal Release a scene-mutation pause, resuming only if the caller did not stop rendering. */
    public async _resumeAfterSceneMutation(): Promise<void> {
        if (this._sceneMutationPauseCount === 0 || --this._sceneMutationPauseCount > 0) {
            return;
        }
        const shouldResume = !this._disposed && this._shouldResumeAfterSceneMutation && this._sceneMutationPauseRevision === this._renderLoopStopRevision;
        this._shouldResumeAfterSceneMutation = false;
        if (shouldResume) {
            await startEngine(this._lite);
        }
    }

    /** @internal Scenes register themselves on construction. */
    public _registerScene(scene: Scene): void {
        this._scenes.push(scene);
        // Wire already-registered loop callbacks into the new scene.
        for (const cb of this._loopCallbacks) {
            onBeforeRender(scene._lite, () => cb());
        }
    }

    public runRenderLoop(callback: () => void): void {
        this._ensureInitialized("runRenderLoop");
        this._loopCallbacks.push(callback);
        for (const scene of this._scenes) {
            onBeforeRender(scene._lite, () => callback());
        }
        void this._start().then(() => {
            // Scene-less render loops (e.g. the `SpriteRenderer` 2D path) have no
            // scene before-render hook to drive the callback. Run them on a
            // `requestAnimationFrame` loop so per-frame work (e.g. sprite-sheet
            // animation that mutates `cellIndex` each tick) actually advances.
            // Babylon Lite's own render loop draws the registered sprite renderer;
            // we just need to push the updated sprite data before each frame.
            if (!this._disposed && this._scenes.length === 0 && this._rafId === null && typeof requestAnimationFrame === "function") {
                const tick = (): void => {
                    for (const cb of this._loopCallbacks) {
                        cb();
                    }
                    this._rafId = requestAnimationFrame(tick);
                };
                this._rafId = requestAnimationFrame(tick);
            }
        });
    }

    public stopRenderLoop(): void {
        this._renderLoopStopRevision++;
        this._shouldResumeAfterSceneMutation = false;
        if (this._rafId !== null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(this._rafId);
            this._rafId = null;
        }
        if (this._initialized) {
            stopEngine(this._lite);
        }
    }

    public resize(): void {
        this._ensureInitialized("resize");
        resizeEngine(this._lite);
        this.onResizeObservable.notifyObservers(this);
    }

    public setSize(width: number, height: number): void {
        this._ensureInitialized("setSize");
        setEngineSize(this._lite, width, height);
        this.onResizeObservable.notifyObservers(this);
    }

    public dispose(): void {
        if (this._disposed) {
            return;
        }
        this._disposed = true;
        this._renderLoopStopRevision++;
        this._shouldResumeAfterSceneMutation = false;
        if (this._rafId !== null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(this._rafId);
            this._rafId = null;
        }
        this._unsubscribeDeviceLost?.();
        this._unsubscribeDeviceLost = null;
        if (this._initialized) {
            disposeEngine(this._lite);
        }
        if (lastCreatedEngine === this) {
            lastCreatedEngine = null;
        }
    }

    /** Babylon.js manual frame-pump entry point — unsupported (Lite's frame graph owns the frame). */
    public beginFrame(): never {
        return unsupported("WebGPUEngine.beginFrame", "Babylon Lite's frame graph owns the frame loop; drive rendering with `runRenderLoop`.");
    }

    /** Babylon.js manual frame-pump exit point — unsupported (Lite's frame graph owns the frame). */
    public endFrame(): never {
        return unsupported("WebGPUEngine.endFrame", "Babylon Lite's frame graph owns the frame loop; drive rendering with `runRenderLoop`.");
    }

    /** Babylon.js `engine.currentSampleCount` — the active surface's MSAA sample count. */
    public get currentSampleCount(): number {
        return this._headless ? 1 : this._lite.msaaSamples;
    }

    /**
     * Babylon.js `engine.getAlphaToCoverage()` — alpha-to-coverage state. Lite's API is scoped to
     * individual material/sprite/text pipeline owners, not the engine-wide state BJS exposes.
     */
    public getAlphaToCoverage(): never {
        return unsupported(
            "AbstractEngine.getAlphaToCoverage",
            "Lite's alpha-to-coverage API is target-scoped; mapping BJS's engine-wide state requires a pipeline-owner lifecycle policy."
        );
    }

    /**
     * Babylon.js `engine.setAlphaToCoverage(enable)` — toggle alpha-to-coverage. Lite's target-
     * scoped API cannot reproduce the engine-wide state without a pipeline-owner lifecycle policy.
     */
    public setAlphaToCoverage(_enable: boolean): never {
        return unsupported(
            "AbstractEngine.setAlphaToCoverage",
            "Lite's alpha-to-coverage API is target-scoped; mapping BJS's engine-wide state requires a pipeline-owner lifecycle policy."
        );
    }

    /**
     * Babylon.js `engine.isOcclusionQueryVisible(query)` — Lite does not expose
     * occlusion-query allocation, render-pass encoding, or asynchronous result state.
     */
    public isOcclusionQueryVisible(_query: unknown): never {
        return unsupported(
            "AbstractEngine.isOcclusionQueryVisible",
            "Lite has no occlusion-query subsystem; supporting this requires query allocation, render-pass encoding, and asynchronous result-lifetime policy."
        );
    }

    /**
     * Babylon.js `engine.updateTextureArrayLayerFromImageSource(texture, source, layer, invertY, premultiplyAlpha)`
     * — the engine extension that uploads a decoded image source into one layer of a 2D array
     * texture. Forwards to Babylon Lite's `uploadImageToArrayLayer`.
     *
     * Babylon.js passes an `InternalTexture`; the compat layer's equivalent handle is the Lite
     * `Texture2DArray` returned by `RawTexture2DArray.getInternalTexture()`, so ported code that
     * goes through `UploadImageToTexture2DArrayLayer` (which is exactly what Babylon.js's helper
     * does) works unchanged.
     */
    public updateTextureArrayLayerFromImageSource(texture: Texture2DArray, source: GPUCopyExternalImageSource, layer: number, invertY = false, premultiplyAlpha = false): void {
        uploadImageToArrayLayer(this._lite, texture, layer, source, { invertY, premultiplyAlpha });
    }

    private _start(): Promise<void> {
        this._startPromise ??= this._startCore();
        return this._startPromise;
    }

    private async _startCore(): Promise<void> {
        // Run deferred startup work (e.g. sprite-atlas loads) first, so any
        // resources a render context needs exist before the first frame.
        while (this._startupWork.length > 0) {
            const work = this._startupWork.splice(0);
            await Promise.all(work.map((run) => run()));
        }
        this._acceptingStartupWork = false;
        for (const scene of this._scenes) {
            // Build shadow generators first so NME materials can sample them at parse
            // time (Babylon Lite wires shadow receivers into the NME graph on parse).
            scene._buildShadowGenerators();
            await scene._parseNodeMaterials();
            await scene._awaitPendingTextures();
            scene._ensureRegisteredMaterialsRenderable();
            scene._bakeGroundUvs();
            scene._flushPendingAdds();
            scene._buildMorphTargets();
            scene._buildClusteredContainers();
            await scene._enableMaterialPlugins();
            await scene._loadPendingEnvironment();
            if (scene._lite.lights.some((light) => light.lightType === "rectArea")) {
                await enableRectAreaLights(scene._lite);
            }
            // Babylon.js reverses triangle winding for negative-determinant (mirrored) world
            // transforms so a `scaling.x = -1` mesh renders upright rather than inside-out. Enable
            // Lite's equivalent opt-in per scene (after all assets are added, before registerScene)
            // to match that behaviour for Standard/procedural meshes; non-mirrored meshes are
            // unaffected, and the glTF loader's own load-time winding handling is not double-flipped.
            await enableMirroredMeshes(scene._lite);
            if (scene._hasShadows()) {
                await registerSceneWithShadowSupport(scene._lite);
            } else {
                await registerScene(scene._lite);
            }
        }
        while (this._postRegistrationWork.length > 0) {
            const work = this._postRegistrationWork.splice(0);
            await Promise.all(work.map(runLateWork));
        }
        this._acceptingPostRegistrationWork = false;
        if (this._disposed) {
            return;
        }
        // Start the main render loop before utility-layer registration. Utility
        // layers are overlays and can join on a subsequent frame; awaiting them
        // here would deadlock any registration path that depends on the first frame.
        await startEngine(this._lite);
        do {
            await Promise.all(this._scenes.map((scene) => scene._reconcilePendingMaterialPlugins()));
        } while (this._scenes.some((scene) => scene._hasPendingMaterialPluginReconciliations));
        this._startupComplete = true;
        // Late work now runs after the main render loop has started.
        // Late work is explicitly allowed to fail without taking startup with it: a rejection here
        // would otherwise poison `_startPromise` forever and resurface as an unhandled rejection
        // from `runRenderLoop`, which only does `void this._start()`.
        if (this._lateWork.length > 0) {
            await Promise.all(this._lateWork.map(runLateWork));
            this._lateWork.length = 0;
        }
    }

    private _ensureInitialized(api: string): void {
        if (!this._initialized) {
            throw new LiteCompatError(`${this.constructor.name}.${api}`, "Call `await engine.initAsync()` before using the engine.");
        }
    }
}

/**
 * Babylon.js's headless/abstract WebGL engine layer. In Babylon.js
 * `ThinEngine extends AbstractEngine` and is the lightweight (no scene-graph)
 * engine; the compat layer carries no extra behaviour over {@link AbstractEngine}
 * (everything is WebGPU-backed), so this exists purely to reproduce the class
 * name and inheritance chain.
 */
export class ThinEngine extends AbstractEngine {
    public constructor(canvas: RenderCanvas, options?: EngineOptions);
    public constructor(canvas: RenderCanvas, antialias?: boolean, options?: EngineOptions, adaptToDeviceRatio?: boolean);
    public constructor(canvas: RenderCanvas, antialiasOrOptions?: boolean | EngineOptions, options?: EngineOptions, adaptToDeviceRatio?: boolean) {
        if (typeof antialiasOrOptions === "object") {
            super(canvas, antialiasOrOptions);
            return;
        }
        if (!options && adaptToDeviceRatio === undefined) {
            super(canvas, antialiasOrOptions);
            return;
        }
        super(canvas, {
            ...options,
            antialias: antialiasOrOptions ?? options?.antialias,
            ...(adaptToDeviceRatio === undefined ? {} : { adaptToDeviceRatio }),
        });
    }
}

/**
 * Babylon.js's full WebGL engine. In Babylon.js `Engine extends ThinEngine`
 * (sibling to {@link WebGPUEngine}, both rooted at {@link AbstractEngine}).
 * Babylon Lite is WebGPU-only, so a compat `Engine` is still backed by the same
 * Lite WebGPU context; this class exists to mirror Babylon.js's name + hierarchy.
 */
export class Engine extends ThinEngine {
    public constructor(canvas: RenderCanvas, antialiasOrOptions?: boolean | EngineOptions, options?: EngineOptions, adaptToDeviceRatio?: boolean) {
        if (typeof antialiasOrOptions === "object") {
            super(canvas, antialiasOrOptions.antialias, antialiasOrOptions, antialiasOrOptions.adaptToDeviceRatio);
            return;
        }
        super(canvas, antialiasOrOptions, options, adaptToDeviceRatio);
    }
}

/**
 * Babylon.js's WebGPU engine. In Babylon.js `WebGPUEngine extends AbstractEngine`
 * (sibling to {@link Engine}). This is the natural engine for the compat layer
 * since Babylon Lite is WebGPU-only.
 */
export class WebGPUEngine extends AbstractEngine {
    private _asynchronousPipelineCreation = false;

    /** Babylon.js opt-in asynchronous render-pipeline creation. */
    public get asynchronousPipelineCreation(): boolean {
        return this._asynchronousPipelineCreation;
    }

    public set asynchronousPipelineCreation(value: boolean) {
        if (value) {
            unsupported(
                "WebGPUEngine.asynchronousPipelineCreation",
                "Lite's renderer creates pipelines inside its existing draw and frame-graph hot paths; omitting draws while pipelines compile requires a renderer-owned pass-replay, mesh-coherence, and snapshot-lifecycle policy."
            );
        }
        this._asynchronousPipelineCreation = false;
    }
}

/** A degenerate canvas stand-in for the deviceless {@link NullEngine}. */
const NULL_CANVAS = { width: 0, height: 0 } as unknown as RenderCanvas;

/**
 * Babylon.js's `NullEngine` — a headless engine with no GPU device, used to run
 * scene logic (animations, observables, physics stepping, frame timing) without
 * rendering. Backed by Babylon Lite's real device-less headless engine
 * (`createNullEngine`): scenes constructed against it build a Lite scene context
 * with **no** frame-graph render task (`defaultRenderTask: false`), so no swapchain
 * or GPU resource is ever allocated. The compat `NullEngine` drives a pure-JS
 * `requestAnimationFrame` loop that advances each scene by the wall-clock delta
 * between frames via Lite's `stepScene` (which fires the scene's `onBeforeRender`
 * callbacks — CPU animations,
 * physics steps, user logic). Only the device-less simulation surface works; adding
 * meshes with materials (whose deferred GPU builders need a device) is unsupported,
 * matching Babylon.js's `NullEngine` limitations. Extends {@link WebGPUEngine} so it
 * is accepted everywhere a compat engine is (e.g. `new Scene(engine)`).
 */
export class NullEngine extends WebGPUEngine {
    public constructor() {
        super(NULL_CANVAS);
        this._headless = true;
        this._features = createNullEngineFeatures();
        // Back the headless engine with Lite's real device-less engine context. No GPU
        // device to acquire — usable immediately, no `initAsync()` needed.
        this._lite = createNullEngine();
        this._initialized = true;
    }

    /** No GPU device to acquire. */
    public override async initAsync(): Promise<void> {
        // Headless: nothing to initialise.
    }

    /**
     * Drive a pure-JS frame loop: each tick advances every registered scene by the
     * wall-clock delta between frames through Lite's `stepScene` (which fires the scene's before-render
     * callbacks: CPU animations, physics, render observables), then runs the user
     * callback(s). No GPU work is recorded or submitted.
     */
    public override runRenderLoop(callback: () => void): void {
        this._loopCallbacks.push(callback);
        if (this._rafId !== null || typeof requestAnimationFrame !== "function") {
            return;
        }
        const now = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());
        let last = now();
        const tick = (): void => {
            const current = now();
            const deltaMs = current - last;
            last = current;
            for (const scene of this._scenes) {
                stepScene(this._lite, scene._lite, deltaMs);
            }
            for (const cb of this._loopCallbacks) {
                cb();
            }
            this._rafId = requestAnimationFrame(tick);
        };
        this._rafId = requestAnimationFrame(tick);
    }

    /** @internal Track the scene for the headless tick loop (no Lite before-render wiring). */
    public override _registerScene(scene: Scene): void {
        if (!this._scenes.includes(scene)) {
            this._scenes.push(scene);
        }
    }
}
