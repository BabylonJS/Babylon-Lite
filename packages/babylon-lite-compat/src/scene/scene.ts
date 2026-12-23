/**
 * Babylon.js-compatible `Scene` implemented over a Babylon Lite `SceneContext`.
 *
 * The wrapper owns a Lite `SceneContext` (`_lite`) and proxies the common
 * Babylon.js scene surface: `clearColor`, `activeCamera`, the before/after-render
 * observables, default camera creation, and disposal. Entities created by the
 * compat light/camera/mesh wrappers register themselves against `_lite`.
 *
 * `scene.render()` is a no-op: Babylon Lite drives rendering through the engine's
 * loop (`runRenderLoop` / `startEngine`). Manual single-frame rendering is not
 * supported in this compat layer.
 */

import {
    createSceneContext,
    disposeScene,
    onBeforeRender,
    createDefaultCamera as liteCreateDefaultCamera,
    setFog,
    setClipPlane,
    setEnvironmentLightingRotation,
    setEnvironmentSkyboxRotation,
    loadEnvironment,
    loadDdsEnvironment,
    loadHdrEnvironment,
    createHemisphericLight,
    addToScene,
    createAnimationManager,
    addAnimationGroup,
    clearAnimationManager,
    enableAnimationBlending,
    updateAnimationManager,
    pickMeshesWithRayPrecise as litePickWithRay,
    createPickingRay as liteCreatePickingRay,
    resolveCameraViewport,
    invertMat4,
    multiplyMat4,
    onPhysicsAfterStep,
    getMeshSkeleton,
    getParticleSystems,
    getMaterialFamily,
    whenSceneBuildsComplete,
    registerScene,
    registerSceneWithShadowSupport,
} from "babylon-lite";
import type {
    SceneContext,
    Camera as LiteCamera,
    ArcRotateCamera as LiteArcRotateCamera,
    FreeCamera as LiteFreeCamera,
    AnimationManager,
    Mesh as LiteMesh,
    PickingInfo as LitePickingInfo,
    Mat4,
    Material as LiteMaterial,
    PbrMaterialProps,
    StandardMaterialProps,
    EngineContext,
    Skeleton as LiteSkeleton,
    ParticleSystem as LiteParticleSystem,
    AnimationGroup as LiteAnimationGroup,
} from "babylon-lite";

import { Color3, Color4 } from "../math/color.js";
import type { Plane } from "../math/plane.js";
import { HavokPlugin, PhysicsEngine } from "../physics/physics.js";
import { unsupported } from "../error.js";
import { Observable } from "../misc/observable.js";
import type { Camera } from "../cameras/cameras.js";
import { ArcRotateCamera, FreeCamera } from "../cameras/cameras.js";
import { PBRMaterial, StandardMaterial } from "../materials/materials.js";
import type { Material } from "../materials/materials.js";
import { Animatable } from "../animations/animation.js";
import type { Animation } from "../animations/animation.js";
import { AnimationGroup } from "../animations/animation.js";
import type { BaseTexture, CubeTexture, HDRCubeTexture } from "../textures/textures.js";
import type { WebGPUEngine } from "../engine/engine.js";
import { AbstractScene } from "./abstract-scene.js";
import { Logger } from "../misc/misc-utils.js";
import { ImageProcessingConfiguration } from "../misc/engine-constants.js";
import type { FluidRenderer } from "../unsupported/unsupported-apis.js";
import { Matrix } from "../math/matrix.js";
import { Ray } from "../math/ray.js";
import { Vector3 } from "../math/vector.js";
import { PickingInfo } from "../culling/picking-info.js";
import { AbstractMesh, Mesh } from "../meshes/meshes.js";
import { PointerEventTypes, PointerInfo } from "../events/pointer-events.js";
import { Skeleton } from "../bones/skeleton.js";
import { ParticleSystem } from "../particles/particle-system.js";
import type { MorphTargetManager } from "../morph/morph.js";
import { PostProcessRenderPipelineManager } from "../post-processes/post-process-render-pipeline-manager.js";

/** Babylon.js EnvironmentHelper default skybox/ground assets (match the Lite ports). */
const DEFAULT_SKYBOX_URL = "https://assets.babylonjs.com/core/environments/backgroundSkybox.dds";
const DEFAULT_GROUND_URL = "https://assets.babylonjs.com/core/environments/backgroundGround.png";
/** Babylon.js `createDefaultEnvironment` IBL fallback when no `environmentTexture` is set. */
const DEFAULT_ENV_URL = "https://assets.babylonjs.com/environments/environmentSpecular.env";
const FLUID_RENDERER_UNSUPPORTED =
    "Fluid rendering requires dedicated depth, thickness, and diffuse passes plus render-target lifecycle and composition policies that Babylon Lite does not define.";
type CompatShadowGenerator = { _build(engine: EngineContext): void; _liteGen?: unknown };

export type MeshPredicate = (mesh: AbstractMesh, thinInstanceIndex: number) => boolean;
export type TrianglePickingPredicate = (p0: Vector3, p1: Vector3, p2: Vector3, ray: Ray, i0: number, i1: number, i2: number) => boolean;

/**
 * Babylon.js resolves the BRDF lookup texture from an embedded Base64 PNG rather than a
 * URL, so PBR materials work with no asset deployment and no network request. Mirror that
 * here instead of exposing a URL option: Babylon.js's `IEnvironmentHelperOptions` has no
 * BRDF field, and a fetched default breaks under SPA dev servers that answer missing files
 * with a 200 HTML page. Loaded lazily so only apps that load an environment pay for it.
 */
async function getBrdfLutUrl(): Promise<string> {
    return (await import("./brdf-lut-data.js")).BRDF_LUT_DATA_URL;
}

interface DefaultEnvironmentOptions {
    createSkybox?: boolean;
    createGround?: boolean;
    skyboxSize?: number;
    /** Babylon.js EnvironmentHelper: set up tone mapping / exposure / contrast (default true). */
    setupImageProcessing?: boolean;
    /** Babylon.js EnvironmentHelper camera exposure (default 0.8). */
    cameraExposure?: number;
    /** Babylon.js EnvironmentHelper camera contrast (default 1.2). */
    cameraContrast?: number;
    /** Babylon.js EnvironmentHelper tone-mapping toggle (default true). */
    toneMappingEnabled?: boolean;
    /** @internal When set, the skybox is the environment texture itself (Babylon.js `createDefaultSkybox`). */
    skyboxFromEnv?: boolean;
    /** @internal Apply EnvironmentHelper image processing (only set by `createDefaultEnvironment`). */
    applyImageProcessing?: boolean;
}

export class Scene extends AbstractScene {
    /** @internal Underlying Babylon Lite scene context. */
    public readonly _lite: SceneContext;

    /** Babylon.js fog-mode constants. */
    public static readonly FOGMODE_NONE = 0;
    public static readonly FOGMODE_EXP = 1;
    public static readonly FOGMODE_EXP2 = 2;
    public static readonly FOGMODE_LINEAR = 3;

    /** Fires before each scene render (wired to Lite's before-render hook). */
    public readonly onBeforeRenderObservable = new Observable<Scene>();
    /** Fires before animations are evaluated each frame (used by ported cross-fade drivers). */
    public readonly onBeforeAnimationsObservable = new Observable<Scene>();
    /** Fires after each scene render. */
    public readonly onAfterRenderObservable = new Observable<Scene>();
    /** Fires after each Lite Havok simulation step. */
    public readonly onAfterPhysicsObservable = new Observable<Scene>();
    /** Fires once when the scene is disposed. */
    public readonly onDisposeObservable = new Observable<Scene>();
    /** Babylon.js scene-level pointer events from the engine rendering canvas. */
    public readonly onPointerObservable = new Observable<PointerInfo>();
    /** @internal Callbacks that must run after Babylon.js-compatible before-render observers. */
    private readonly _beforeRenderFlushCallbacks = new Set<() => void>();
    /** @internal Canvas target that owns this scene's pointer listeners. */
    private _pointerEventTarget: EventTarget | null = null;
    /** @internal Shared listener registered for each supported DOM pointer event. */
    private _pointerEventListener: EventListener | null = null;

    /**
     * Babylon.js `scene.animationGroups` / `scene.animatables`. Loaded glTF /
     * `.babylon` animation clips live on the Lite scene; `animationGroups` returns
     * BJS-shaped `AnimationGroup`s over them (so scenes can `goToFrame`/`pause`/`stop`
     * to freeze a model at a deterministic frame). `animatables` surfaces the
     * native-backed and fallback `Animatable`s started through the scene.
     */
    public get animationGroups(): AnimationGroup[] {
        const liteGroups = this._lite.animationGroups ?? [];
        return liteGroups.map((g) => this._wrapAnimationGroup(g));
    }

    /** Babylon.js `scene.getAnimationGroupByName(name)` — first loaded animation group with a matching name, else `null`. */
    public getAnimationGroupByName(name: string): AnimationGroup | null {
        return this.animationGroups.find((g) => g.name === name) ?? null;
    }

    /** @internal Return the canonical compat wrapper for a loaded Lite animation group. */
    public _wrapAnimationGroup(
        lite: LiteAnimationGroup,
        targetMapper: (target: object | undefined, path: string, componentIndex?: number) => readonly unknown[] = (target, path, componentIndex) =>
            this._wrapAnimationTargets(target, path, componentIndex),
        retained?: AnimationGroup
    ): AnimationGroup {
        let wrapper = retained ?? this._animationGroupCache.get(lite);
        if (!wrapper) {
            wrapper = AnimationGroup._fromLite(lite, this._engine._lite, this, targetMapper);
        } else if (retained) {
            wrapper._rebindLiteHost(this._engine._lite, this, targetMapper);
        }
        this._animationGroupCache.set(lite, wrapper);
        return wrapper;
    }

    /** @internal Map a Lite animation target to Babylon.js node or morph-target wrappers. */
    public _wrapAnimationTargets(target: object | undefined, path: string, componentIndex?: number): readonly unknown[] {
        if (!target) {
            return [target];
        }
        if (path !== "weights" || componentIndex === undefined) {
            return [this._meshWrappers.get(target) ?? target];
        }
        const result: unknown[] = [];
        for (const node of (target as { children?: object[] }).children ?? []) {
            const wrapper = this._meshWrappers.get(node) as (Mesh & { morphTargetManager?: { getTarget(index: number): unknown } | null }) | undefined;
            const morphTarget = wrapper?.morphTargetManager?.getTarget(componentIndex);
            if (morphTarget) {
                result.push(morphTarget);
            }
        }
        return result.length > 0 ? result : [this._meshWrappers.get(target) ?? target];
    }

    public get animatables(): Animatable[] {
        return this._runningAnimatables;
    }

    /** Babylon.js `scene.skeletons` — loader-produced skeletons currently used by scene meshes. */
    public get skeletons(): Skeleton[] {
        if (this._disposed) {
            return this._skeletons;
        }
        for (const mesh of this._lite.meshes) {
            const lite = getMeshSkeleton(mesh);
            if (lite) {
                this._wrapSkeleton(lite);
            }
        }
        return this._skeletons;
    }

    /**
     * Babylon.js `scene.particleSystems` — registered Lite node-particle systems in scene order. Like Babylon.js, a
     * disposed system leaves the collection, including a `disposeOnStop` system that ended on its own.
     */
    public get particleSystems(): ParticleSystem[] {
        if (this._disposed) {
            return this._particleSystems;
        }
        for (let i = this._particleSystems.length - 1; i >= 0; i--) {
            const lite = this._particleSystems[i]!._lite;
            if (lite?._disposed) {
                this._unregisterParticleSystem(lite);
            }
        }
        for (const system of getParticleSystems(this._lite)) {
            if (!system._disposed) {
                this._wrapParticleSystem(system);
            }
        }
        return this._particleSystems;
    }

    private readonly _engine: WebGPUEngine;
    private _activeCamera: Camera | null = null;
    public cameraToUseForPointers: Camera | null = null;
    /** Babylon.js `scene.pointerX` / `pointerY`: the last pointer position in CSS pixels relative to the canvas. */
    public pointerX = 0;
    public pointerY = 0;
    private _defaultMaterial: StandardMaterial | null = null;
    private _fogMode = 0;
    private _fogStart = 0;
    private _fogEnd = 1000;
    private _fogDensity = 0.1;
    private _fogColor = new Color3(0.2, 0.2, 0.3);
    /**
     * @internal Mesh scene-adds deferred until the engine starts. Babylon Lite
     * locks a mesh into a render group (standard vs PBR) at `addToScene` time by
     * reading its material, whereas Babylon.js code routinely creates a mesh and
     * assigns `mesh.material` a line later. Deferring the add until engine start
     * lets those assignments settle so the mesh lands in the correct group.
     */
    private readonly _pendingAdds: Array<() => void> = [];
    private _started = false;
    /** Hooks queued for the Lite registration; `null` once they have run. */
    private _liteRegistrationHooks: Array<() => void> | null = [];
    private _envTexture: CubeTexture | HDRCubeTexture | null = null;
    private _environmentLoaded = false;
    private _loadedEnvironmentTexture: CubeTexture | HDRCubeTexture | null = null;
    private _loadedEnvironmentResources: SceneContext["_envTextures"] = undefined;
    private _environmentLoadTexture: CubeTexture | HDRCubeTexture | null = null;
    private _environmentLoadPromise: Promise<void> | null = null;
    private _environmentLoadRevision = 0;
    private _environmentConfigRevision = 0;
    private _environmentLoadConfigRevision = -1;
    private _loadedEnvironmentConfigRevision = -1;
    /** @internal Active compat SSR owner of the scene output. */
    public _ssrOutputOwner: object | null = null;
    /** @internal Glow layers pending or using the default scene output. */
    public readonly _glowOutputOwners = new Set<object>();
    /** Environment lighting rotation last forwarded to Lite. */
    private _envRotation = 0;
    private _brdfTexture: BaseTexture | null = null;
    private _brdfTextureSource: string | null = null;
    private _defaultEnvOptions: DefaultEnvironmentOptions | null = null;
    private readonly _shadowGenerators: CompatShadowGenerator[] = [];
    private readonly _pendingTextures: Array<Promise<void>> = [];
    private readonly _pendingGroundBakes: Array<() => void> = [];
    private readonly _pendingMorphBuilds: Array<{
        mesh: { _lite: unknown; morphTargetManager: unknown };
        manager: { _build(mesh: never, engine: import("babylon-lite").EngineContext): void };
    }> = [];
    private readonly _ownedMorphTargetManagers = new Set<MorphTargetManager>();
    private _materialPluginsRequested = false;
    private readonly _pendingMaterialPluginReconciliations = new Set<LiteMaterial>();
    private readonly _runningAnimatables: Animatable[] = [];
    /** @internal Lite manager that owns supported compat property animations. */
    private _propertyAnimationManager: AnimationManager | null = null;
    private readonly _animationGroupCache = new WeakMap<object, AnimationGroup>();
    private readonly _skeletonCache = new Map<LiteSkeleton, Skeleton>();
    private readonly _skeletons: Skeleton[] = [];
    private readonly _particleSystemCache = new Map<LiteParticleSystem, ParticleSystem>();
    private readonly _loadedMaterialCache = new WeakMap<LiteMaterial, Material>();
    private readonly _particleSystems: ParticleSystem[] = [];
    /** @internal Set as `dispose()` begins, before its observers run. */
    public _disposed = false;
    /** @internal Structural `AnimationGroup`s stepped + weight-blended each frame. */
    private readonly _structuralGroups: AnimationGroup[] = [];
    /** @internal Lite manager that weight/additive-blends loaded glTF groups (lazily created). */
    private _blendManager: AnimationManager | null = null;
    private _ambientColor = new Color3(0, 0, 0);
    private _environmentIntensity = 1;
    private _imageProcessingConfiguration: ImageProcessingConfiguration | null = null;
    private _postProcessRenderPipelineManager: PostProcessRenderPipelineManager | null = null;
    /** @internal Tracks whether at least one frame has ticked (gates `onAfterRenderObservable`). */
    private _renderedAFrame = false;
    /** @internal `NodeMaterial`s whose async parse the engine drives after shadow generators are built. */
    private readonly _nodeMaterials: Array<{ _parse(engine: import("babylon-lite").EngineContext, shadowGenerators: readonly unknown[]): Promise<void> }> = [];

    /** @internal Process-unique scene-id source (Babylon.js `scene.uniqueId` / `getUniqueId()`). */
    private static _uidCounter = 0;
    /** Babylon.js `scene.uniqueId` — a process-unique numeric id. */
    public readonly uniqueId = ++Scene._uidCounter;

    public constructor(engine: WebGPUEngine) {
        super();
        this._engine = engine;
        this._attachPointerEvents();
        if (engine._headless) {
            // Headless (`NullEngine`): back the scene with a real Lite context that has
            // NO frame-graph render task (`defaultRenderTask: false`), so no swapchain or
            // GPU resource is ever built. The engine drives it via Lite's `stepScene`,
            // which fires the same before-render hook the GPU path uses (CPU animations,
            // physics, render observables). Only the device-less surface works; adding
            // meshes with materials is unsupported (their builders need a device).
            this._lite = createSceneContext(engine._lite, { defaultRenderTask: false });
            onBeforeRender(this._lite, (deltaMs: number) => this._tick(deltaMs));
            engine._registerScene(this);
            return;
        }
        this._lite = createSceneContext(engine._lite);
        // Babylon Lite exposes a before-render hook but no after-render hook. We
        // fire `onBeforeRenderObservable` on each tick, and approximate
        // `onAfterRenderObservable` by firing it at the start of the *next* tick
        // (i.e. after the previous frame has rendered). `addOnce` after-render
        // listeners therefore resolve one frame later than they would in BJS.
        onBeforeRender(this._lite, (deltaMs: number) => this._tick(deltaMs));
        engine._registerScene(this);
    }

    private _attachPointerEvents(): void {
        const canvas = this._engine.getRenderingCanvas() as Partial<EventTarget>;
        if (typeof canvas.addEventListener !== "function" || typeof canvas.removeEventListener !== "function") {
            return;
        }

        this._pointerEventTarget = canvas as EventTarget;
        this._pointerEventListener = (event) => {
            let type: number;
            switch (event.type) {
                case "pointerdown":
                    type = PointerEventTypes.POINTERDOWN;
                    break;
                case "pointermove":
                    type = PointerEventTypes.POINTERMOVE;
                    break;
                case "pointerup":
                    type = PointerEventTypes.POINTERUP;
                    break;
                case "wheel":
                    type = PointerEventTypes.POINTERWHEEL;
                    break;
                default:
                    return;
            }
            const pointerEvent = event as PointerEvent | WheelEvent;
            const rect = this._engine.getRenderingCanvasClientRect();
            if (rect && typeof pointerEvent.clientX === "number") {
                this.pointerX = pointerEvent.clientX - rect.x;
                this.pointerY = pointerEvent.clientY - rect.y;
            }
            // As in Babylon.js, the pick at this event's position runs only if an observer reads `pickInfo`, through the
            // pointer camera when one is set (`scene.pick` alone prefers the active camera).
            const x = this.pointerX;
            const y = this.pointerY;
            const camera = this.cameraToUseForPointers;
            this.onPointerObservable.notifyObservers(new PointerInfo(type, pointerEvent, null, () => this.pick(x, y, undefined, false, camera)), type);
        };

        for (const type of ["pointerdown", "pointermove", "pointerup", "wheel"]) {
            this._pointerEventTarget.addEventListener(type, this._pointerEventListener);
        }
    }

    private _detachPointerEvents(): void {
        if (!this._pointerEventTarget || !this._pointerEventListener) {
            return;
        }
        for (const type of ["pointerdown", "pointermove", "pointerup", "wheel"]) {
            this._pointerEventTarget.removeEventListener(type, this._pointerEventListener);
        }
        this._pointerEventTarget = null;
        this._pointerEventListener = null;
    }

    /**
     * @internal Per-frame update: advance CPU animations and fire the render
     * observables. Driven by Babylon Lite's before-render hook for GPU engines, or
     * by the `NullEngine` `requestAnimationFrame` loop for headless engines.
     */
    public _tick(deltaMs: number): void {
        // Record the frame delta so `engine.getDeltaTime()` (read inside before-render
        // observers) reflects the current frame.
        this._engine._lastDeltaMs = deltaMs;
        this.onBeforeAnimationsObservable.notifyObservers(this);
        // Which animatables play this frame is settled here, before Lite's manager update: that update only advances the
        // native groups attached now, and it already runs user code (easing functions of native tracks, setters of
        // natively bound properties).
        const running = this._runningAnimatables;
        const count = running.length;
        for (let i = 0; i < count; i++) {
            running[i]!._beginFrame();
        }
        if (this._blendManager) {
            updateAnimationManager(this._blendManager, deltaMs);
        }
        if (this._propertyAnimationManager) {
            updateAnimationManager(this._propertyAnimationManager, deltaMs);
        }
        // Lite stepped the native groups above, in one manager update. The fallback tracks of the same animatables follow
        // in three passes: `_advance` steps them all in time and notes their ends, running no user code; `_applyFrame`
        // writes their values (easing functions, property setters); `_completeFrame` reports the ends, in order. A stop,
        // pause, seek, restart or new animation that user code asks for during the frame therefore changes playback from
        // the next frame on both evaluators. An animatable that is stopped or paused after its tracks were stepped keeps
        // this frame's advance (Babylon.js, which steps animatables one at a time, would not advance it); `stop()` and
        // `pause()` write that pose at once, so what the code writes after them stays. A chain of animations shorter than a
        // frame cannot spin within one tick.
        // The manager update and the passes run user code; a `dispose()` there empties the list.
        for (let i = 0; i < count; i++) {
            running[i]?._advance(deltaMs);
        }
        for (let i = 0; i < count; i++) {
            running[i]?._applyFrame();
        }
        for (let i = 0; i < count; i++) {
            running[i]?._completeFrame();
        }
        if (this._structuralGroups.length > 0) {
            for (const g of this._structuralGroups) {
                g._advanceStructural(deltaMs);
            }
            AnimationGroup._blendStructuralGroups(this._structuralGroups);
        }
        if (this._renderedAFrame) {
            this.onAfterRenderObservable.notifyObservers(this);
        }
        this._renderedAFrame = true;
        this.onBeforeRenderObservable.notifyObservers(this);
        for (const callback of this._beforeRenderFlushCallbacks) {
            callback();
        }
        this._syncEnvironmentRotation();
    }

    /** @internal Register work that must observe all compat before-render mutations before Lite renders. */
    public _registerBeforeRenderFlush(callback: () => void): () => void {
        this._beforeRenderFlushCallbacks.add(callback);
        return () => {
            this._beforeRenderFlushCallbacks.delete(callback);
        };
    }

    /**
     * @internal The Lite-core-owned mesh list backing `scene.meshes`. Babylon Lite's
     * `SceneContext` owns the authoritative array of scene meshes; the base
     * `AbstractScene.meshes` maps it back onto the canonical compat wrappers. Guarded
     * for prototype-only instances that have no `_lite` (GPU-free unit tests).
     */
    protected override _coreMeshList(): readonly object[] {
        return (this._lite?.meshes as readonly object[] | undefined) ?? [];
    }

    public getEngine(): WebGPUEngine {
        return this._engine;
    }

    public get postProcessRenderPipelineManager(): PostProcessRenderPipelineManager {
        this._postProcessRenderPipelineManager ??= new PostProcessRenderPipelineManager();
        return this._postProcessRenderPipelineManager;
    }

    /** Babylon.js `scene.getClassName()`. */
    public getClassName(): string {
        return "Scene";
    }

    /** Babylon.js `scene.getUniqueId()` — the process-unique scene id. */
    public getUniqueId(): number {
        return this.uniqueId;
    }

    /**
     * @internal Whether the engine has started, i.e. deferred mesh adds have been
     * flushed and meshes are live in the Lite scene. Used by the mesh `material`
     * setter and texture-readiness path to decide whether a material change must be
     * reconciled into the running scene (ensure renderable + rebuild) or is still
     * safely handled by the boot-time build.
     */
    public get _hasStarted(): boolean {
        return this._started;
    }

    /**
     * @internal Add a mesh to the Lite scene, deferring until engine start if the
     * engine has not started yet (so a later `mesh.material = …` is captured in the
     * correct render group). After start, adds happen immediately and Lite's
     * material-swap path handles re-routing.
     */
    public _deferAdd(add: () => void): void {
        if (this._started) {
            add();
        } else {
            this._pendingAdds.push(add);
        }
    }

    /** @internal Flush deferred mesh adds. Called by the engine during startup, several awaits before {@link _registerLite}. */
    public _flushPendingAdds(): void {
        this._started = true;
        for (const add of this._pendingAdds) {
            add();
        }
        this._pendingAdds.length = 0;
    }

    /**
     * @internal Queue `hook` to run once when engine startup registers the Lite scene, just before registration, so it
     * sees the scene's final startup state (deferred adds flush several startup awaits earlier). Hooks run in queue
     * order, including hooks queued while they run, and none runs once the scene is disposed. Lite attaches a renderable
     * added to the scene only while the scene registers, so once the hooks have run, `hook` is not queued and this
     * returns `false`.
     */
    public _beforeLiteRegistration(hook: () => void): boolean {
        return !!this._liteRegistrationHooks?.push(hook);
    }

    /** @internal Register the Lite scene, with shadow support when a shadow generator is present. Called by the engine as the last per-scene startup step. */
    public async _registerLite(): Promise<void> {
        this._runLiteRegistrationHooks();
        await (this._hasShadows() ? registerSceneWithShadowSupport(this._lite) : registerScene(this._lite));
    }

    /** @internal Run the hooks queued by {@link _beforeLiteRegistration}, then stop queueing. The first step of {@link _registerLite}. */
    public _runLiteRegistrationHooks(): void {
        const hooks = this._liteRegistrationHooks;
        try {
            // Indexed, so a hook queued by a running hook (a billboard listener starting another system) still runs:
            // nothing is built until the scene registers. A disposed scene, including one a hook disposes, runs no more.
            for (let index = 0; hooks && index < hooks.length && !this._disposed; index++) {
                hooks[index]!();
            }
        } finally {
            this._liteRegistrationHooks = null;
        }
    }

    /** @internal Register a compat `ShadowGenerator` to be built at engine start. */
    public _registerShadowGenerator(gen: CompatShadowGenerator): void {
        this._shadowGenerators.push(gen);
    }

    /** @internal Drop a disposed compat `ShadowGenerator` from the pending/build list. */
    public _unregisterShadowGenerator(gen: CompatShadowGenerator): void {
        const index = this._shadowGenerators.indexOf(gen);
        if (index !== -1) {
            this._shadowGenerators.splice(index, 1);
        }
    }

    /** @internal Track an async texture load so the engine can await it before building the scene. */
    public _trackTextureLoad(promise: Promise<void>): void {
        this._pendingTextures.push(promise);
    }

    /** @internal Await all in-flight texture loads (so material maps are GPU-ready at build). */
    public async _awaitPendingTextures(): Promise<void> {
        if (this._pendingTextures.length > 0) {
            await Promise.all(this._pendingTextures);
            this._pendingTextures.length = 0;
        }
    }

    /** @internal Rebind resolved textures for loaded materials that entered Lite outside compat's deferred mesh-add path. */
    public _ensureRegisteredMaterialsRenderable(): void {
        const engine = this._engine._lite;
        for (const material of this.materials) {
            material._ensureRenderable(engine);
        }
    }

    /**
     * @internal Register a deferred ground-UV bake (for `CreateGroundFromHeightMap` with a
     * PBR `albedoTexture` whose `uScale`/`vScale` tiling must be baked into the geometry,
     * since Babylon Lite's PBR pipeline has no material-level UV scale). Run by
     * {@link _bakeGroundUvs} after textures load, so the material's `albedoTexture` (assigned
     * by user code after the heightmap resolves) is in place and its tiling is read correctly.
     */
    public _registerGroundUvBake(bake: () => void): void {
        this._pendingGroundBakes.push(bake);
    }

    /** @internal Run deferred ground-UV bakes. Called by the engine after `_awaitPendingTextures`. */
    public _bakeGroundUvs(): void {
        for (const bake of this._pendingGroundBakes) {
            bake();
        }
        this._pendingGroundBakes.length = 0;
    }

    /**
     * @internal Register a mesh's compat `MorphTargetManager` to be built at engine
     * start. Building is deferred so the mesh's base CPU geometry (set by primitive
     * builders / `VertexData.applyToMesh`) exists when per-target deltas are computed.
     */
    public _registerMorphTargetManager(mesh: { _lite: unknown; morphTargetManager: unknown }, manager: { _build(mesh: never, engine: EngineContext): void } | null): void {
        const index = this._pendingMorphBuilds.findIndex((pending) => pending.mesh === mesh);
        if (index !== -1) {
            this._pendingMorphBuilds.splice(index, 1);
        }
        if (manager) {
            this._pendingMorphBuilds.push({ mesh, manager });
        }
    }

    /** @internal Retain manager-wrapper ownership until scene teardown, independently of mesh lifetime. */
    public _retainMorphTargetManagerOwnership(manager: MorphTargetManager): void {
        this._ownedMorphTargetManagers.add(manager);
    }

    /** @internal Return the Lite engine used to update loader-produced resources. */
    public _getLiteEngine(): EngineContext {
        return this._engine._lite;
    }

    /** @internal Return the canonical compat wrapper for a loader-produced skeleton. */
    public _wrapSkeleton(lite: LiteSkeleton, preferred?: Skeleton): Skeleton {
        let wrapper = this._skeletonCache.get(lite);
        if (!wrapper) {
            wrapper = preferred ?? Skeleton._fromLite(lite, this._skeletonCache.size);
            this._skeletonCache.set(lite, wrapper);
            this._skeletons.push(wrapper);
        }
        return wrapper;
    }

    /** @internal Remove a disposed asset-container skeleton from the scene collection. */
    public _unregisterSkeleton(lite: LiteSkeleton): void {
        const wrapper = this._skeletonCache.get(lite);
        if (wrapper) {
            this._skeletonCache.delete(lite);
            const index = this._skeletons.indexOf(wrapper);
            if (index !== -1) {
                this._skeletons.splice(index, 1);
            }
        }
    }

    /** @internal Return the canonical compat wrapper for a registered Lite particle system. */
    public _wrapParticleSystem(lite: LiteParticleSystem): ParticleSystem {
        if (this._disposed) {
            return ParticleSystem._fromLite(lite, this);
        }
        let wrapper = this._particleSystemCache.get(lite);
        if (!wrapper) {
            wrapper = ParticleSystem._fromLite(lite, this);
            this._particleSystemCache.set(lite, wrapper);
            this._particleSystems.push(wrapper);
        }
        return wrapper;
    }

    /** @internal The canonical compat wrapper for a Lite particle system, if one was built and has not been disposed. */
    public _particleSystemWrapper(lite: LiteParticleSystem): ParticleSystem | undefined {
        return this._particleSystemCache.get(lite);
    }

    /** @internal Return the canonical compat wrapper for a loader-produced material when its family is adaptable. */
    public _wrapLoadedMaterial(lite: LiteMaterial): Material | null {
        let wrapper = this._loadedMaterialCache.get(lite);
        if (wrapper) {
            return wrapper;
        }
        const family = getMaterialFamily(lite);
        if (family === "standard") {
            wrapper = StandardMaterial._fromLite(lite.name ?? "loaded material", lite as StandardMaterialProps, this);
        } else if (family === "pbr") {
            wrapper = PBRMaterial._fromLite(lite.name ?? "loaded material", lite as PbrMaterialProps, this);
        } else {
            return null;
        }
        this._loadedMaterialCache.set(lite, wrapper);
        return wrapper;
    }

    /** @internal Remove a disposed particle system from the Babylon.js scene collection. */
    public _unregisterParticleSystem(lite: LiteParticleSystem): void {
        const wrapper = this._particleSystemCache.get(lite);
        if (wrapper) {
            this._particleSystemCache.delete(lite);
            const index = this._particleSystems.indexOf(wrapper);
            if (index !== -1) {
                this._particleSystems.splice(index, 1);
            }
        }
    }

    /** @internal Build all registered morph-target managers. Called by the engine before registration. */
    public _buildMorphTargets(): void {
        const engine = this._engine._lite;
        for (const { mesh, manager } of this._pendingMorphBuilds) {
            if (mesh.morphTargetManager === manager) {
                manager._build(mesh as never, engine);
            }
        }
        this._pendingMorphBuilds.length = 0;
    }

    /**
     * @internal Request Lite's opt-in material-plugin bridges for this scene.
     * Once the engine is live, reconcile the changed material through Lite's
     * runtime rebuild path rather than leaving the startup-only request stranded.
     */
    public _requestMaterialPlugins(material?: LiteMaterial): void {
        this._materialPluginsRequested = true;
        if (material && this._engine._hasStarted) {
            this._engine._registerLateWork(async () => {
                const { reconcileMaterialPlugins } = await import("babylon-lite");
                await reconcileMaterialPlugins(this._lite, material);
            });
        } else if (material && this._started) {
            this._pendingMaterialPluginReconciliations.add(material);
        }
    }

    /** @internal Enable requested material plugins after meshes are added and before scene registration. */
    public async _enableMaterialPlugins(): Promise<void> {
        if (this._materialPluginsRequested) {
            const { enableMaterialPlugins } = await import("babylon-lite");
            enableMaterialPlugins(this._lite);
            this._materialPluginsRequested = false;
            this._pendingMaterialPluginReconciliations.clear();
        }
    }

    /** @internal Reconcile plugin requests raised by first-frame callbacks before engine startup completes. */
    public async _reconcilePendingMaterialPlugins(): Promise<void> {
        while (this._pendingMaterialPluginReconciliations.size > 0) {
            const materials = [...this._pendingMaterialPluginReconciliations];
            this._pendingMaterialPluginReconciliations.clear();
            const { reconcileMaterialPlugins } = await import("babylon-lite");
            await Promise.all(materials.map((material) => reconcileMaterialPlugins(this._lite, material)));
        }
        this._materialPluginsRequested = false;
    }

    /** @internal Whether this scene queued plugin changes during the engine startup transition. */
    public get _hasPendingMaterialPluginReconciliations(): boolean {
        return this._pendingMaterialPluginReconciliations.size > 0;
    }

    /** @internal Clustered light containers to register on the Lite scene at engine start. */
    private readonly _pendingClusteredContainers: Array<{ _build(): void; isDisposed(): boolean }> = [];

    /** @internal Register a compat `ClusteredLightContainer` to be wired into the scene at engine start. */
    public _registerClusteredLightContainer(container: { _build(): void; isDisposed(): boolean }): void {
        this._pendingClusteredContainers.push(container);
    }

    /** @internal Drop a container from the pending list (it was disposed before engine start). */
    public _unregisterClusteredLightContainer(container: { _build(): void; isDisposed(): boolean }): void {
        const i = this._pendingClusteredContainers.indexOf(container);
        if (i !== -1) {
            this._pendingClusteredContainers.splice(i, 1);
        }
    }

    /**
     * @internal Register all clustered light containers on the Lite scene. Called by
     * the engine after meshes/materials are settled (clustered wiring reads the
     * scene's materials) and before `registerScene`. Containers disposed before this
     * point are skipped — registering one would build GPU state for an object the
     * caller has already thrown away. The list is drained up front so a container
     * disposed while another builds cannot perturb the iteration.
     */
    public _buildClusteredContainers(): void {
        const containers = this._pendingClusteredContainers.splice(0);
        for (const container of containers) {
            if (!container.isDisposed()) {
                container._build();
            }
        }
    }

    /** @internal Whether any shadow generator is present (engine uses shadow-aware registration). */
    public _hasShadows(): boolean {
        return this._shadowGenerators.length > 0;
    }

    /** @internal Build all registered shadow generators. Called after meshes are added. */
    public _buildShadowGenerators(): void {
        const engine = this._engine._lite;
        for (const gen of this._shadowGenerators) {
            gen._build(engine);
        }
    }

    /** @internal Register a `NodeMaterial` whose parse the engine drives after shadow build. */
    public _registerNodeMaterial(material: { _parse(engine: import("babylon-lite").EngineContext, shadowGenerators: readonly unknown[]): Promise<void> }): void {
        if (this._started) {
            this._engine._registerLateWork(() => material._parse(this._engine._lite, this._liteShadowGenerators()));
            return;
        }
        this._nodeMaterials.push(material);
    }

    private _liteShadowGenerators(): unknown[] {
        return this._shadowGenerators.map((g) => g._liteGen).filter((g): g is unknown => g !== undefined);
    }

    /**
     * @internal Parse all registered `NodeMaterial`s, passing the scene's built Lite
     * shadow generators so NME shadow-receiver blocks sample them (Babylon.js wires
     * shadows into the scene globally; Babylon Lite takes them at NME parse time).
     * Must run after `_buildShadowGenerators` so the Lite generators exist.
     */
    public async _parseNodeMaterials(): Promise<void> {
        if (this._nodeMaterials.length === 0) {
            return;
        }
        const engine = this._engine._lite;
        const liteGens = this._liteShadowGenerators();
        await Promise.all(this._nodeMaterials.map((m) => m._parse(engine, liteGens)));
        this._nodeMaterials.length = 0;
    }

    /**
     * Babylon.js `scene.defaultMaterial` — a shared `StandardMaterial` applied to
     * meshes that have no material assigned. Babylon Lite requires every mesh to
     * carry a material to render, so the mesh wrappers assign this lazily-created
     * default; reading it (or assigning a replacement) matches Babylon.js.
     */
    public get defaultMaterial(): StandardMaterial {
        if (!this._defaultMaterial) {
            this._defaultMaterial = new StandardMaterial("default material", this);
        }
        return this._defaultMaterial;
    }
    public set defaultMaterial(value: StandardMaterial) {
        this._defaultMaterial = value;
        // A replacement built Babylon.js-style with no scene is owned by this scene from now on: it is the
        // effective material of every mesh without its own, none of which goes through a material setter.
        value?._adoptScene(this);
    }

    public get clearColor(): Color4 {
        const c = this._lite.clearColor;
        return new Color4(c.r, c.g, c.b, c.a ?? 1);
    }
    public set clearColor(value: Color4) {
        // Babylon.js accepts a `Color3` here (alpha defaults to 1). A `Color3` has no
        // `a`, which would otherwise reach WebGPU's render pass as `undefined`.
        this._lite.clearColor = { r: value.r, g: value.g, b: value.b, a: value.a ?? 1 };
    }

    public get activeCamera(): Camera | null {
        return this._activeCamera;
    }
    public set activeCamera(camera: Camera | null) {
        this._activeCamera = camera;
        this._lite.camera = (camera?._lite as LiteCamera | undefined) ?? null;
    }

    /**
     * @internal Surface a camera parsed from a loaded asset (`.babylon` files carry
     * their own camera) as the compat `scene.activeCamera`. Babylon Lite's
     * `addToScene` sets `scene._lite.camera` from the asset, but the compat scene
     * only tracks cameras created through the wrapper classes — so after a load with
     * no explicit camera we wrap the Lite one here. Loaded `.babylon` cameras are
     * always free cameras (see `parseBabylonCamera`).
     */
    public _surfaceLoadedCamera(): void {
        if (this._activeCamera || !this._lite.camera) {
            return;
        }
        FreeCamera._adopt("camera", this._lite.camera as LiteFreeCamera, this);
    }

    /** Babylon.js image-processing facade over the scene's Lite state. */
    public get imageProcessingConfiguration(): ImageProcessingConfiguration {
        this._imageProcessingConfiguration ??= new ImageProcessingConfiguration()._attach(this._lite.imageProcessing);
        return this._imageProcessingConfiguration;
    }

    public get fluidRenderer(): FluidRenderer | null {
        return null;
    }
    public set fluidRenderer(value: FluidRenderer | null) {
        if (value !== null) {
            unsupported("Scene.fluidRenderer", FLUID_RENDERER_UNSUPPORTED);
        }
    }

    public enableFluidRenderer(): FluidRenderer | null {
        return unsupported("Scene.enableFluidRenderer", FLUID_RENDERER_UNSUPPORTED);
    }

    public disableFluidRenderer(): void {}

    /** Babylon.js `scene.performancePriority` — accepted for parity; Babylon Lite tunes its own pipeline. */
    public performancePriority = 0;

    /**
     * Babylon.js `scene.ambientColor` — the scene-wide ambient term multiplied into
     * each material's ambient contribution. Babylon Lite bakes ambient at the
     * material level (the `.babylon` loader folds `scene.ambientColor` into each
     * material), so this is stored for parity; the BJS default `(0,0,0)` is a no-op.
     */
    public get ambientColor(): Color3 {
        return this._ambientColor;
    }
    public set ambientColor(value: Color3) {
        this._ambientColor = value;
    }

    /**
     * Babylon.js `scene.environmentIntensity` — a global multiplier on IBL
     * contribution. Babylon Lite applies environment intensity per PBR material;
     * this is stored for parity (the BJS default `1` is a no-op).
     */
    public get environmentIntensity(): number {
        return this._environmentIntensity;
    }
    public set environmentIntensity(value: number) {
        this._environmentIntensity = value;
    }

    /**
     * Babylon.js `scene.useRightHandedSystem`. Babylon Lite's coordinate system is
     * fixed; this is stored for parity (the BJS WebGPU default is left-handed —
     * `false` — so the common case is a no-op).
     */
    public useRightHandedSystem = false;

    /** Babylon.js `scene.registerBeforeRender(cb)` — convenience over `onBeforeRenderObservable`. */
    public registerBeforeRender(callback: () => void): void {
        this.onBeforeRenderObservable.add(callback);
    }

    /** Babylon.js `scene.unregisterBeforeRender(cb)`. */
    public unregisterBeforeRender(callback: () => void): void {
        this.onBeforeRenderObservable.removeCallback(callback);
    }

    /** Babylon.js `scene.registerAfterRender(cb)` — convenience over `onAfterRenderObservable`. */
    public registerAfterRender(callback: () => void): void {
        this.onAfterRenderObservable.add(callback);
    }

    /** Babylon.js `scene.unregisterAfterRender(cb)`. */
    public unregisterAfterRender(callback: () => void): void {
        this.onAfterRenderObservable.removeCallback(callback);
    }

    /** Babylon.js `scene.attachControl` — camera input is attached per-camera in the compat layer; no-op. */
    public attachControl(_attachUp?: boolean, _attachDown?: boolean, _attachMove?: boolean): void {
        // Camera control is wired through `camera.attachControl(canvas)`.
    }

    /** Babylon.js `scene.detachControl` — no-op (see {@link attachControl}). */
    public detachControl(): void {
        // No-op.
    }

    // ── Fog (Babylon.js `scene.fogMode/fogStart/fogEnd/fogDensity/fogColor`) ──

    public get fogMode(): number {
        return this._fogMode;
    }
    public set fogMode(value: number) {
        this._fogMode = value;
        this._applyFog();
    }

    public get fogStart(): number {
        return this._fogStart;
    }
    public set fogStart(value: number) {
        this._fogStart = value;
        this._applyFog();
    }

    public get fogEnd(): number {
        return this._fogEnd;
    }
    public set fogEnd(value: number) {
        this._fogEnd = value;
        this._applyFog();
    }

    public get fogDensity(): number {
        return this._fogDensity;
    }
    public set fogDensity(value: number) {
        this._fogDensity = value;
        this._applyFog();
    }

    public get fogColor(): Color3 {
        return this._fogColor;
    }
    public set fogColor(value: Color3) {
        this._fogColor = value;
        this._applyFog();
    }

    /** @internal Push the current fog config into the Lite scene UBO. */
    private _applyFog(): void {
        setFog(this._lite, {
            mode: this._fogMode as 0 | 1 | 2 | 3,
            density: this._fogDensity,
            start: this._fogStart,
            end: this._fogEnd,
            color: [this._fogColor.r, this._fogColor.g, this._fogColor.b],
        });
    }

    // ── Clip plane (Babylon.js `scene.clipPlane`) ──

    private _clipPlane: Plane | null = null;

    /**
     * Babylon.js `scene.clipPlane` — a single world-space clip plane
     * (`normal · p + d = 0`); fragments on the negative side are discarded.
     * Routed to Babylon Lite's opt-in `setClipPlane`.
     */
    public get clipPlane(): Plane | null {
        return this._clipPlane;
    }
    public set clipPlane(value: Plane | null) {
        this._clipPlane = value;
        if (value) {
            setClipPlane(this._lite, [value.normal.x, value.normal.y, value.normal.z, value.d]);
        } else {
            setClipPlane(this._lite, [0, 0, 0, 0]);
        }
    }

    // ── Environment / IBL (Babylon.js `scene.environmentTexture` + `createDefaultEnvironment`) ──

    public get environmentTexture(): CubeTexture | HDRCubeTexture | null {
        return this._envTexture;
    }
    public set environmentTexture(value: CubeTexture | HDRCubeTexture | null) {
        if (this._envTexture === value) {
            this._syncEnvironmentRotation();
            return;
        }
        this._envTexture = value;
        this._invalidateEnvironmentLoad();
        this._syncEnvironmentRotation();
    }

    /**
     * Forward the environment texture's `rotationY` to the image-based lighting only. As in Babylon.js, a skybox keeps the
     * orientation it was created with (see {@link createDefaultSkybox}) and the `createDefaultEnvironment` background never
     * turns. Also runs every frame, so the texture needs no link back to the scenes that use it. A scene whose
     * environment is never rotated never calls Lite.
     */
    private _syncEnvironmentRotation(): void {
        const rotation = this._envTexture?.rotationY ?? 0;
        if (rotation !== this._envRotation) {
            this._envRotation = rotation;
            setEnvironmentLightingRotation(this._lite, rotation);
        }
    }

    /**
     * Babylon.js `scene.environmentBRDFTexture` — the BRDF lookup used by PBR materials.
     * Babylon.js defaults this to an embedded Base64 LUT and lets apps swap in one of the
     * published variants (e.g. `https://assets.babylonjs.com/environments/correlatedMSBRDF_RGBD.png`).
     *
     * Two deliberate divergences: the getter returns `null` while unset (Babylon.js
     * populates it with the decoded default once a PBR material is created, whereas Lite
     * keeps the default as an embedded data URL and never materialises a texture object),
     * and the assigned texture's own GPU upload goes unused because Babylon Lite decodes
     * the LUT itself, from the URL, as part of building the environment.
     */
    public get environmentBRDFTexture(): BaseTexture | null {
        return this._brdfTexture;
    }
    public set environmentBRDFTexture(value: BaseTexture | null) {
        const source = this._getBrdfTextureSource(value);
        if (this._brdfTexture === value && this._brdfTextureSource === source) {
            return;
        }
        this._brdfTexture = value;
        this._brdfTextureSource = source;
        this._invalidateEnvironmentLoad();
    }

    private _getBrdfTextureSource(texture: BaseTexture | null): string | null {
        return texture ? ((texture as unknown as { url?: string }).url ?? texture.name).trim() : null;
    }

    /**
     * Resolve the BRDF LUT URL for the environment loaders: an app-supplied
     * `environmentBRDFTexture`, else the embedded Babylon.js-style default.
     */
    private async _resolveBrdfUrl(override = this._brdfTexture): Promise<string> {
        if (!override) {
            return await getBrdfLutUrl();
        }
        // Compat `Texture` records its source URL as `name`; `CubeTexture`-likes expose `url`.
        // Procedural textures (`RawTexture`, `DynamicTexture`) have no source at all and leave
        // `name` empty, which would otherwise resolve to a fetch of the page itself.
        const url = this._getBrdfTextureSource(override)!;
        if (!url) {
            Logger.Warn(
                `scene.environmentBRDFTexture: the assigned ${override.getClassName()} has no source URL, so the built-in LUT is used instead. ` +
                    `Assign a \`Texture\` created from a URL to override it.`
            );
            return await getBrdfLutUrl();
        }
        // Babylon.js also publishes `.dds` LUTs, but Babylon Lite decodes the BRDF LUT with
        // `createImageBitmap`, which cannot read DDS. Warn and keep the built-in LUT rather
        // than failing engine startup — the default is the same correlated-MS variant most
        // apps select anyway, so the scene still renders correctly.
        if (url.split(/[?#]/)[0]!.toLowerCase().endsWith(".dds")) {
            Logger.Warn(
                `scene.environmentBRDFTexture '${url}': Babylon Lite decodes the BRDF LUT from an RGBD-encoded PNG and cannot read DDS, ` +
                    `so the built-in LUT is used instead. Use the PNG variant (e.g. https://assets.babylonjs.com/environments/correlatedMSBRDF_RGBD.png) to silence this.`
            );
            return await getBrdfLutUrl();
        }
        return url;
    }

    /**
     * Babylon.js `scene.createDefaultEnvironment` — adds an IBL skybox and ground.
     * Babylon Lite performs this through `loadEnvironment` (deferred to engine start),
     * combining the environment URL recorded via `scene.environmentTexture` with
     * Babylon.js's default skybox/ground assets.
     */
    public createDefaultEnvironment(options: DefaultEnvironmentOptions = {}): { dispose(): void } {
        this._defaultEnvOptions = {
            createSkybox: true,
            createGround: true,
            ...options,
            // Babylon.js EnvironmentHelper sets up image processing by default.
            applyImageProcessing: options.setupImageProcessing !== false,
        };
        this._invalidateEnvironmentLoad();
        return { dispose(): void {} };
    }

    /**
     * Babylon.js `scene.createDefaultSkybox(texture, pbr?, scale?, blur?, setGlobalEnv?)` —
     * adds a skybox built from the given environment texture. Babylon Lite reuses the
     * loaded `.env` specular cubemap as an HDR skybox, so this records the env URL (if
     * not already set) and flags a skybox-from-environment load at engine start.
     */
    public createDefaultSkybox(texture?: CubeTexture | HDRCubeTexture, _pbr?: boolean, scale?: number, _blur?: number, _setGlobalEnv?: boolean): { dispose(): void } {
        if (texture) {
            this.environmentTexture = texture;
        }
        // Babylon.js builds the skybox from a clone of the texture, so the skybox keeps the rotation of this moment while
        // later `rotationY` changes only turn the lighting.
        const skyboxRotation = (texture ?? this._envTexture)?.rotationY ?? 0;
        if (skyboxRotation) {
            setEnvironmentSkyboxRotation(this._lite, skyboxRotation);
        }
        this._defaultEnvOptions = {
            ...(this._defaultEnvOptions ?? {}),
            createSkybox: true,
            createGround: false,
            skyboxFromEnv: true,
            ...(scale !== undefined ? { skyboxSize: scale } : {}),
        };
        this._invalidateEnvironmentLoad();
        return { dispose(): void {} };
    }

    /**
     * @internal Load the pending environment (IBL + skybox/ground) into the Lite
     * scene. Awaited by the engine before `registerScene` so the GPU env textures
     * exist when the scene builds.
     */
    public async _loadPendingEnvironment(): Promise<void> {
        const texture = this._envTexture;
        const configRevision = this._environmentConfigRevision;
        if (
            this._environmentLoaded &&
            this._loadedEnvironmentTexture === texture &&
            this._loadedEnvironmentConfigRevision === configRevision &&
            this._loadedEnvironmentResources !== undefined &&
            this._loadedEnvironmentResources === this._lite._envTextures
        ) {
            return;
        }
        // Babylon.js `createDefaultEnvironment` lights the scene from a built-in
        // environment even when no `environmentTexture` is assigned; fall back to
        // the default specular env so IBL-only scenes are lit correctly.
        const envUrl = texture?.url ?? (this._defaultEnvOptions ? DEFAULT_ENV_URL : undefined);
        if (!envUrl) {
            return;
        }
        if (this._environmentLoadPromise && this._environmentLoadTexture === texture && this._environmentLoadConfigRevision === configRevision) {
            return this._environmentLoadPromise;
        }
        const previousLoad = this._environmentLoadPromise;
        const options = this._defaultEnvOptions ? { ...this._defaultEnvOptions } : null;
        const load = this._loadEnvironmentRequest(texture, envUrl, previousLoad, options, this._brdfTexture, configRevision);
        const loadRevision = ++this._environmentLoadRevision;
        this._environmentLoadTexture = texture;
        this._environmentLoadConfigRevision = configRevision;
        this._environmentLoadPromise = load;
        try {
            await load;
        } finally {
            if (this._environmentLoadRevision === loadRevision) {
                this._environmentLoadPromise = null;
                this._environmentLoadTexture = null;
                this._environmentLoadConfigRevision = -1;
            }
        }
    }

    private async _loadEnvironmentRequest(
        texture: CubeTexture | HDRCubeTexture | null,
        envUrl: string,
        previousLoad: Promise<void> | null,
        opts: DefaultEnvironmentOptions | null,
        brdfTexture: BaseTexture | null,
        configRevision: number
    ): Promise<void> {
        if (previousLoad) {
            try {
                await previousLoad;
            } catch {
                // A newer assignment must still get a chance to load after an older request fails.
            }
        }
        const skyboxUrl = opts?.skyboxFromEnv ? envUrl : opts?.createSkybox ? DEFAULT_SKYBOX_URL : undefined;
        // Babylon.js `scene.environmentTexture = …` / `CubeTexture.CreateFromPrefilteredData`
        // does NOT change image processing — tone mapping stays at the scene's current
        // value (Babylon.js default: off). Babylon Lite's `loadEnvironment`/`loadDdsEnvironment`,
        // however, force tone mapping on (exposure 0.8 / contrast 1.2). That side effect is
        // wrong for ported code that only assigns `environmentTexture` (e.g. NME scenes), but it
        // happens to mirror what Babylon.js's `createDefaultEnvironment` (EnvironmentHelper) does.
        // Snapshot the scene's image-processing state and restore it after the env load so the
        // side effect is invisible; if `createDefaultEnvironment` was used we re-apply the
        // EnvironmentHelper image processing explicitly below — matching Babylon.js semantics.
        const ip = this._lite.imageProcessing;
        const ipSnapshot = { exposure: ip.exposure, contrast: ip.contrast, toneMappingEnabled: ip.toneMappingEnabled };
        // Babylon.js `CubeTexture.CreateFromPrefilteredData` accepts both `.env`
        // and `.dds` prefiltered environments. Babylon Lite splits these into two
        // loaders: `loadEnvironment` (`.env`) and `loadDdsEnvironment` (`.dds`).
        let loadedResources: NonNullable<SceneContext["_envTextures"]>;
        if (texture?._envLoaderKind === "hdr") {
            loadedResources = await loadHdrEnvironment(this._lite, envUrl, {
                // Forward the BJS `HDRCubeTexture` `size` as Lite's cubemap `faceSize`
                // so callers that request e.g. 512 are honoured (Lite otherwise defaults
                // to 256). Only `HDRCubeTexture` carries `_envLoaderKind === "hdr"`.
                faceSize: (texture as HDRCubeTexture).size,
                skyboxSize: opts?.skyboxSize ?? 1000,
                useCubemapSkybox: !!skyboxUrl,
                skipGround: !opts?.createGround,
            });
        } else if (new URL(envUrl, "https://lite.invalid/").pathname.toLowerCase().endsWith(".dds")) {
            loadedResources = await loadDdsEnvironment(this._lite, envUrl, {
                brdfUrl: await this._resolveBrdfUrl(brdfTexture),
                skipSkybox: !opts?.createSkybox,
                skipGround: !opts?.createGround,
            });
        } else {
            loadedResources = await loadEnvironment(this._lite, envUrl, {
                brdfUrl: await this._resolveBrdfUrl(brdfTexture),
                skyboxUrl,
                skipSkybox: !opts?.createSkybox,
                groundTextureUrl: opts?.createGround ? DEFAULT_GROUND_URL : undefined,
                skipGround: !opts?.createGround,
                skyboxSize: opts?.skyboxSize ?? 1000,
            });
        }
        ip.exposure = ipSnapshot.exposure;
        ip.contrast = ipSnapshot.contrast;
        ip.toneMappingEnabled = ipSnapshot.toneMappingEnabled;
        // Babylon.js EnvironmentHelper (`createDefaultEnvironment`) sets up image processing
        // by default: tone mapping on with exposure 0.8 / contrast 1.2 (all overridable). Apply
        // it here so `createDefaultEnvironment` scenes (e.g. PBR sphere grids) keep their tone
        // mapping while plain `environmentTexture` scenes (e.g. NME) do not.
        if (opts?.applyImageProcessing) {
            ip.toneMappingEnabled = opts.toneMappingEnabled ?? true;
            ip.exposure = opts.cameraExposure ?? 0.8;
            ip.contrast = opts.cameraContrast ?? 1.2;
        }
        if (this._envTexture === texture && this._environmentConfigRevision === configRevision) {
            this._loadedEnvironmentTexture = texture;
            this._loadedEnvironmentResources = loadedResources;
            this._loadedEnvironmentConfigRevision = configRevision;
            this._environmentLoaded = true;
        }
    }

    private _invalidateEnvironmentLoad(): void {
        this._environmentLoaded = false;
        this._environmentConfigRevision++;
    }

    /** @internal Whether the native scene environment belongs to this exact compat texture. */
    public _hasLoadedEnvironment(texture: CubeTexture | HDRCubeTexture): boolean {
        return (
            this._environmentLoaded &&
            this._loadedEnvironmentTexture === texture &&
            this._loadedEnvironmentConfigRevision === this._environmentConfigRevision &&
            this._loadedEnvironmentResources !== undefined &&
            this._loadedEnvironmentResources === this._lite._envTextures
        );
    }

    /** @internal Revision of the inputs that determine the native environment resources. */
    public _getEnvironmentConfigRevision(): number {
        return this._environmentConfigRevision;
    }

    /** Create and activate a default arc-rotate camera framing the scene. */
    public createDefaultCamera(_createArcRotateCamera = true, _replace = true, _attachControl = false): Camera {
        const lite = liteCreateDefaultCamera(this._lite) as LiteArcRotateCamera;
        const camera = ArcRotateCamera._adopt("default camera", lite, this);
        this._activeCamera = camera;
        return camera;
    }

    /** Babylon.js `createDefaultCameraOrLight` — default framing camera plus a default hemispheric light. */
    public createDefaultCameraOrLight(createArcRotateCamera = false, replace = false, attachControl = false): void {
        this.createDefaultCamera(createArcRotateCamera, replace, attachControl);
        addToScene(this._lite, createHemisphericLight([0, 1, 0], 1.0));
    }

    /** Babylon.js render hook. No-op under Babylon Lite's engine-driven loop. */
    public render(): void {
        // Intentionally empty: Lite renders registered scenes via startEngine.
    }

    /**
     * Babylon.js readiness gate over Lite's runtime mesh/material build queue.
     * Render-target readiness and initial scene registration are not represented by Lite's queue.
     */
    public whenReadyAsync(_checkRenderTargets = false): Promise<void> {
        return whenSceneBuildsComplete(this._lite);
    }

    /** Babylon.js synchronous readiness check — always ready in the compat layer. */
    public isReady(): boolean {
        return true;
    }

    /** Babylon.js synchronous screen-coordinate picking over Lite's CPU ray picker. */
    public pick(x: number, y: number, predicate?: MeshPredicate, fastCheck = false, camera: Camera | null = null, trianglePredicate?: TrianglePickingPredicate): PickingInfo {
        const cameraToUse = camera ?? this.activeCamera ?? this.cameraToUseForPointers;
        if (!cameraToUse) {
            return new PickingInfo();
        }

        return this.pickWithRay(this.createPickingRay(x, y, null, cameraToUse), predicate, fastCheck, trianglePredicate);
    }

    /**
     * Babylon.js `Scene.createPickingRay` — translate CSS coordinates and camera
     * transforms into Lite's reverse-Z unprojection helper.
     */
    public createPickingRay(x: number, y: number, world: Matrix | null = null, camera: Camera | null = null, cameraViewSpace = false): Ray {
        const cameraToUse = camera ?? this.activeCamera ?? this.cameraToUseForPointers;
        if (!cameraToUse) {
            return Ray.Zero();
        }

        const scale = this._engine.getHardwareScalingLevel();
        const width = this._engine.getRenderWidth();
        const height = this._engine.getRenderHeight();
        const viewport = resolveCameraViewport(cameraToUse._lite, width, height);
        const worldMatrix = (world ?? Matrix.Identity()).m as unknown as Mat4;
        const projectionMatrix = cameraToUse.getProjectionMatrix().m as unknown as Mat4;
        let viewMatrix = Matrix.Identity().m as unknown as Mat4;
        if (!cameraViewSpace && cameraToUse._lite._useFloatingOrigin) {
            const absoluteView = invertMat4(cameraToUse._lite.worldMatrix);
            if (!absoluteView) {
                return Ray.Zero();
            }
            viewMatrix = absoluteView;
        } else if (!cameraViewSpace) {
            viewMatrix = cameraToUse.getViewMatrix().m as unknown as Mat4;
        }
        // Compat matrices use Babylon.js's row-vector multiplication order, while
        // Lite's kernel is column-major, so reverse the operands for the same bytes.
        const transform = multiplyMat4(projectionMatrix, multiplyMat4(viewMatrix, worldMatrix));
        const liteRay = liteCreatePickingRay(x / scale - viewport.x, y / scale - viewport.y, transform, viewport.width, viewport.height);
        if (!liteRay) {
            return Ray.Zero();
        }

        return new Ray(new Vector3(liteRay.origin[0], liteRay.origin[1], liteRay.origin[2]), new Vector3(liteRay.direction[0], liteRay.direction[1], liteRay.direction[2]));
    }

    /** Synchronous CPU ray picking over Babylon Lite's scene-mesh picker. */
    public pickWithRay(ray: Ray, predicate?: MeshPredicate, fastCheck = false, trianglePredicate?: TrianglePickingPredicate): PickingInfo {
        const candidates = new Set<LiteMesh>(this._lite.meshes);
        for (const wrapper of this.meshes) {
            if (wrapper instanceof AbstractMesh) {
                candidates.add(wrapper._lite);
            }
        }

        const wrappers = new Map<NonNullable<LitePickingInfo["pickedMesh"]>, AbstractMesh>();
        for (const candidate of candidates) {
            const registered = this._meshWrappers.get(candidate);
            const wrapper = registered instanceof AbstractMesh ? registered : Mesh._fromLite(candidate, undefined, this);
            wrappers.set(candidate, wrapper);
        }

        const info = litePickWithRay(
            candidates,
            {
                origin: ray.origin.asArray(),
                direction: ray.direction.asArray(),
                length: ray.length,
            },
            {
                predicate: (mesh, thinInstanceIndex) => {
                    const wrapper = wrappers.get(mesh);
                    return !!wrapper && (predicate ? predicate(wrapper, thinInstanceIndex) : wrapper.isEnabled() && wrapper.isVisible && wrapper.isPickable);
                },
                skipPickableCheck: !!predicate,
                fastCheck,
                trianglePredicate: trianglePredicate
                    ? (p0, p1, p2, localRay, i0, i1, i2) =>
                          trianglePredicate(
                              Vector3.FromArray(p0),
                              Vector3.FromArray(p1),
                              Vector3.FromArray(p2),
                              new Ray(Vector3.FromArray(localRay.origin), Vector3.FromArray(localRay.direction), localRay.length),
                              i0,
                              i1,
                              i2
                          )
                    : undefined,
            }
        );
        return PickingInfo._fromLite(info, info.pickedMesh ? (wrappers.get(info.pickedMesh) ?? null) : null, ray);
    }

    /** @internal The active Physics V2 engine, once `enablePhysics` has wired one. */
    private _physicsEngine: PhysicsEngine | null = null;

    /**
     * Babylon.js `scene.enablePhysics(gravity, plugin)`. Wires the given Havok V2
     * {@link HavokPlugin} to this scene, creating the native Lite physics world and
     * registering per-frame stepping. The plugin's `useDeltaForWorldStep` flag
     * controls whether the world advances by elapsed frame time (refresh-rate
     * independent — issue #332) or a fixed `1/60` step.
     *
     * Bodies are created with the native `createPhysicsAggregate` /
     * `createPhysicsBody` API against `scene.getPhysicsEngine().getPhysicsPlugin().world`.
     * @returns `true` once physics is enabled.
     */
    public enablePhysics(gravity?: { x: number; y: number; z: number } | null, plugin?: HavokPlugin): boolean {
        if (this._engine._headless) {
            return unsupported("Scene.enablePhysics", "A headless (NullEngine) scene has no render loop to step physics.");
        }
        if (!(plugin instanceof HavokPlugin)) {
            return unsupported("Scene.enablePhysics", "Pass a `HavokPlugin` instance (Babylon Lite physics is Havok-V2 only).");
        }
        const g = gravity ?? { x: 0, y: -9.81, z: 0 };
        plugin._attachToLiteScene(this._lite, g);
        onPhysicsAfterStep(plugin.world!, () => this.onAfterPhysicsObservable.notifyObservers(this));
        this._physicsEngine = new PhysicsEngine(plugin, g);
        return true;
    }

    /** Babylon.js `scene.getPhysicsEngine()` — the active Physics V2 engine, or `null`. */
    public getPhysicsEngine(): PhysicsEngine | null {
        return this._physicsEngine;
    }

    /** Babylon.js `scene.isPhysicsEnabled()`. */
    public isPhysicsEnabled(): boolean {
        return this._physicsEngine !== null;
    }

    /** Babylon.js `scene.disablePhysicsEngine()` — release the active physics world. */
    public disablePhysicsEngine(): void {
        if (this._physicsEngine) {
            this._physicsEngine.dispose();
            this._physicsEngine = null;
        }
    }

    /**
     * Babylon.js `scene.beginDirectAnimation(target, animations, from, to, loop, speedRatio?, onAnimationEnd?)`.
     * Delegates supported tracks to Babylon Lite property animation and retains
     * explicit compat evaluation only for unsupported tracks. Returns one facade
     * coordinating both subsets.
     */
    public beginDirectAnimation(target: unknown, animations: Animation[], from: number, to: number, loop = false, speedRatio = 1, onAnimationEnd?: () => void): Animatable {
        if (speedRatio < 0) {
            [from, to] = [to, from];
            speedRatio = -speedRatio;
        }
        if (from > to) {
            speedRatio = -speedRatio;
        }
        const blockedNativeBindings = this._runningAnimatables.flatMap((animatable) => animatable._getBlockingFallbackBindings());
        const animatable = Animatable._create(
            () => (this._propertyAnimationManager ??= createAnimationManager()),
            target,
            animations,
            from,
            to,
            loop,
            speedRatio,
            blockedNativeBindings
        );
        animatable.onAnimationEnd = onAnimationEnd ?? null;
        this._runningAnimatables.push(animatable);
        return animatable;
    }

    /** @internal Register a structural `AnimationGroup` to be stepped + blended each frame. */
    public _registerStructuralGroup(group: AnimationGroup): void {
        if (!this._structuralGroups.includes(group)) {
            this._structuralGroups.push(group);
        }
    }

    /** @internal Re-run weighted blending across all structural groups (after a seek/weight change). */
    public _recomputeStructuralBlends(): void {
        AnimationGroup._blendStructuralGroups(this._structuralGroups);
    }

    /**
     * @internal Route the scene's loaded Lite animation groups through a
     * scene-owned `AnimationManager` with weighted/additive blending enabled.
     *
     * Babylon.js treats the scene as an implicit animation mixer, so any loaded
     * group whose weight ≠ 1 (or that is made additive) must blend with its
     * siblings on the shared skeleton. Babylon Lite makes the manager explicit and
     * blending opt-in (`enableAnimationBlending`). When a glTF container is added,
     * Lite installs a per-group last-writer-wins tick (scene-core `addToScene`); we
     * detach each group's controller (`_ctrl`) so that tick skips them and the
     * weighted mixer — which drives groups via `_gltfMixer`, not `_ctrl` — owns the
     * pose instead. Idempotent.
     */
    public _enableLoadedBlend(): void {
        const liteGroups = this._lite.animationGroups ?? [];
        if (liteGroups.length === 0) {
            return;
        }
        if (!this._blendManager) {
            this._blendManager = createAnimationManager({ engine: this._engine._lite });
            enableAnimationBlending(this._blendManager);
        }
        for (const g of liteGroups) {
            addAnimationGroup(this._blendManager, g);
            (g as { _ctrl?: unknown })._ctrl = undefined;
        }
    }

    /**
     * Babylon.js `scene.beginAnimation(target, from, to, loop, speedRatio?, onAnimationEnd?, animatable?, stopCurrent?)`.
     * Runs the animations already attached to `target.animations`. As in Babylon.js, the target's running animatables
     * are stopped first unless `stopCurrent` is false. Appending to an existing `animatable` is not supported.
     */
    public beginAnimation(
        target: { animations?: Animation[] },
        from: number,
        to: number,
        loop = false,
        speedRatio = 1,
        onAnimationEnd?: () => void,
        animatable?: Animatable | null,
        stopCurrent = true
    ): Animatable {
        if (animatable) {
            unsupported("Scene.beginAnimation(…, animatable)", "Appending animations to an existing Animatable is not supported: start a new one.");
        }
        if (stopCurrent) {
            this.stopAnimation(target);
        }
        return this.beginDirectAnimation(target, target.animations ?? [], from, to, loop, speedRatio, onAnimationEnd);
    }

    /**
     * Babylon.js `scene.stopAnimation(target)`: stops every running animatable of `target`, which raises their
     * `onAnimationEnd`. Stopping only the tracks matching `animationName` or `targetMask` is not supported.
     */
    public stopAnimation(target: unknown, animationName?: string, targetMask?: (target: unknown) => boolean): void {
        if (animationName !== undefined || targetMask) {
            unsupported("Scene.stopAnimation(…, animationName | targetMask)", "Only whole animatables can be stopped: call `stopAnimation(target)`.");
        }
        // A snapshot: an `onAnimationEnd` raised here may start a new animation on the same target, which must keep running.
        for (const running of this._runningAnimatables.slice()) {
            if (running._animates(target)) {
                running.stop();
            }
        }
    }

    public dispose(): void {
        if (this._disposed) {
            return;
        }
        this._disposed = true;
        let hasError = false;
        let firstError: unknown;
        const runCleanup = (cleanup: () => void): void => {
            try {
                cleanup();
            } catch (error) {
                if (!hasError) {
                    hasError = true;
                    firstError = error;
                }
            }
        };

        runCleanup(() => this._detachPointerEvents());
        const observerResult = this.onDisposeObservable._notifyObserversSafely(this);
        if (observerResult.hasError && !hasError) {
            hasError = true;
            firstError = observerResult.error;
        }
        runCleanup(() => this.onDisposeObservable.clear());
        runCleanup(() => this.onPointerObservable.clear());
        runCleanup(() => this._beforeRenderFlushCallbacks.clear());
        if (this._propertyAnimationManager) {
            runCleanup(() => clearAnimationManager(this._propertyAnimationManager!));
        }
        if (this._blendManager) {
            runCleanup(() => clearAnimationManager(this._blendManager!));
        }
        if (this._postProcessRenderPipelineManager) {
            runCleanup(() => this._postProcessRenderPipelineManager!.dispose());
        }
        this._runningAnimatables.length = 0;
        runCleanup(() => this._skeletons.splice(0));
        runCleanup(() => this._skeletonCache.clear());
        runCleanup(() => this._particleSystems.splice(0));
        runCleanup(() => this._particleSystemCache.clear());
        runCleanup(() => this._pendingMorphBuilds.splice(0));
        for (const manager of this._ownedMorphTargetManagers) {
            runCleanup(() => manager.dispose());
        }
        this._ownedMorphTargetManagers.clear();
        runCleanup(() => disposeScene(this._lite));
        if (hasError) {
            throw firstError;
        }
    }
}
