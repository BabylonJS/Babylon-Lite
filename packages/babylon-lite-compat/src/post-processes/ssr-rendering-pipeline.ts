import {
    addTask,
    buildFrameGraphTask,
    createDepthPyramid,
    createDepthPyramidTask,
    createEnvironmentSpecularTextureDescription,
    createGeometryRendererTask,
    createImageProcessingTask,
    createScreenSpaceReflectionCompositeTask,
    createScreenSpaceReflectionTask,
    createSurfaceRenderTargetTexture,
    disposeRenderTargetTexture,
    GeometryTextureType,
    getFrameGraph,
    getFrameGraphTasks,
    loadCubeTexture,
    prefilterCubeTexture,
    removeTask,
} from "babylon-lite";
import type {
    CubeTexture as LiteCubeTexture,
    EnvironmentTextures,
    RenderTargetTextureResult,
    ScreenSpaceReflectionCompositeTask,
    ScreenSpaceReflectionEnvironment,
    ScreenSpaceReflectionTask,
    Task,
} from "babylon-lite";

import type { Camera } from "../cameras/cameras.js";
import type { AbstractEngine } from "../engine/engine.js";
import { unsupported } from "../error.js";
import { Logger } from "../misc/misc-utils.js";
import type { Scene } from "../scene/scene.js";
import type { CubeTexture } from "../textures/textures.js";

/** Babylon.js `SSRRenderingPipeline` over Lite's native Hi-Z reflection tasks. */
export class SSRRenderingPipeline {
    public static Parse = SSRRenderingPipelineParse;
    public readonly SSRRenderEffect = "SSRRenderEffect";
    public readonly SSRBlurRenderEffect = "SSRBlurRenderEffect";
    public readonly SSRCombineRenderEffect = "SSRCombineRenderEffect";
    /** @internal Babylon.js pipeline registry key. */
    public readonly _name: string;
    public readonly cameras: Camera[] = [];

    private readonly _scene: Scene;
    private readonly _forceGeometryBuffer: boolean;
    private readonly _textureType: number;
    private readonly _useScreenspaceDepth: boolean;
    private readonly _tasks: Task[] = [];
    private _reflections: ScreenSpaceReflectionTask | null = null;
    private _composite: ScreenSpaceReflectionCompositeTask | null = null;
    private _originalTask: Task | null = null;
    private _colorTarget: RenderTargetTextureResult | null = null;
    private _disposed = false;
    private _initialized = false;
    private _samples = 1;
    private _maxDistance = 1000;
    private _step = 1;
    private _thickness = 0.5;
    private _strength = 1;
    private _reflectionSpecularFalloffExponent = 1;
    private _maxSteps = 1000;
    private _roughnessFactor = 0.2;
    private _selfCollisionNumSkip = 1;
    private _reflectivityThreshold = 0.04;
    private _ssrDownsample = 0;
    private _blurDispersionStrength = 0.03;
    private _blurDownsample = 0;
    private _enableSmoothReflections = false;
    private _environmentTexture: CubeTexture | null = null;
    private _environmentTextureIsProbe = false;
    private _attenuateScreenBorders = true;
    private _attenuateIntersectionDistance = true;
    private _attenuateIntersectionIterations = true;
    private _attenuateFacingCamera = false;
    private _attenuateBackfaceReflection = false;
    private _clipToFrustum = true;
    private _useFresnel = false;
    private _enableAutomaticThicknessComputation = false;
    private _backfaceDepthTextureDownsample = 0;
    private _backfaceForceDepthWriteTransparentMeshes = true;
    private _isEnabled = true;
    private _inputTextureColorIsInGammaSpace = true;
    private _generateOutputInGammaSpace = true;
    private _debug = false;
    private readonly _warned = new Set<string>();

    public constructor(name: string, scene: Scene, cameras?: Camera[], forceGeometryBuffer = false, textureType = 0, useScreenspaceDepth = false) {
        this._name = name;
        this._scene = scene;
        this._forceGeometryBuffer = forceGeometryBuffer;
        this._textureType = textureType;
        this._useScreenspaceDepth = useScreenspaceDepth;
        const attached = cameras ?? scene.cameras;
        this._attachCameras(attached);
        scene.postProcessRenderPipelineManager.addPipeline(this);
        const engine = scene.getEngine();
        engine._registerStartupWork(() => this._initialize(engine._startupComplete));
    }

    public get isSupported(): boolean {
        return !this._scene.getEngine()._headless;
    }
    public get name(): string {
        return this._name;
    }
    public get engine(): AbstractEngine {
        return this._scene.getEngine();
    }
    public get scene(): Scene {
        return this._scene;
    }
    public get samples(): number {
        return this._samples;
    }
    public set samples(value: number) {
        this._samples = value;
        if (value !== 1) {
            this._warnUnsupported("samples", value);
        }
    }
    public get maxDistance(): number {
        return this._maxDistance;
    }
    public set maxDistance(value: number) {
        this._maxDistance = value;
        if (this._reflections) {
            this._reflections.maxDistance = value;
        }
    }
    public get step(): number {
        return this._step;
    }
    public set step(value: number) {
        this._step = value;
        if (value !== 1) {
            this._warnUnsupported("step", value);
        }
    }
    public get thickness(): number {
        return this._thickness;
    }
    public set thickness(value: number) {
        this._thickness = value;
        if (this._reflections) {
            this._reflections.thickness = value;
        }
    }
    public get strength(): number {
        return this._strength;
    }
    public set strength(value: number) {
        this._strength = value;
        if (this._composite) {
            this._composite.strength = value;
        }
    }
    public get reflectionSpecularFalloffExponent(): number {
        return this._reflectionSpecularFalloffExponent;
    }
    public set reflectionSpecularFalloffExponent(value: number) {
        this._reflectionSpecularFalloffExponent = value;
        if (value !== 1) {
            this._warnUnsupported("reflectionSpecularFalloffExponent", value);
        }
    }
    public get maxSteps(): number {
        return this._maxSteps;
    }
    public set maxSteps(value: number) {
        this._maxSteps = value;
        if (this._reflections) {
            this._reflections.maxSteps = Math.min(512, Math.max(1, Math.trunc(value)));
        }
    }
    public get roughnessFactor(): number {
        return this._roughnessFactor;
    }
    public set roughnessFactor(value: number) {
        this._roughnessFactor = value;
        if (value !== 0.2) {
            this._warnUnsupported("roughnessFactor", value);
        }
    }
    public get selfCollisionNumSkip(): number {
        return this._selfCollisionNumSkip;
    }
    public set selfCollisionNumSkip(value: number) {
        this._selfCollisionNumSkip = value;
        if (value !== 1 && value !== 2) {
            this._warnUnsupported("selfCollisionNumSkip", value);
        }
    }
    public get reflectivityThreshold(): number {
        return this._reflectivityThreshold;
    }
    public set reflectivityThreshold(value: number) {
        this._reflectivityThreshold = value;
        if (this._reflections) {
            this._reflections.minReflectance = value;
        }
    }
    public get ssrDownsample(): number {
        return this._ssrDownsample;
    }
    public set ssrDownsample(value: number) {
        this._ssrDownsample = value;
        if (value !== 0) {
            this._warnUnsupported("ssrDownsample", value);
        }
    }
    public get blurDispersionStrength(): number {
        return this._blurDispersionStrength;
    }
    public set blurDispersionStrength(value: number) {
        this._blurDispersionStrength = value;
        if (value !== 0 && value !== 0.03) {
            this._warnUnsupported("blurDispersionStrength", value);
        }
    }
    public get blurDownsample(): number {
        return this._blurDownsample;
    }
    public set blurDownsample(value: number) {
        this._blurDownsample = value;
        if (value !== 0) {
            this._warnUnsupported("blurDownsample", value);
        }
    }
    public get enableSmoothReflections(): boolean {
        return this._enableSmoothReflections;
    }
    public set enableSmoothReflections(value: boolean) {
        this._enableSmoothReflections = value;
        if (value) {
            this._warnUnsupported("enableSmoothReflections", value);
        }
    }
    public get environmentTexture(): CubeTexture | null {
        return this._environmentTexture;
    }
    public set environmentTexture(value: CubeTexture | null) {
        this._environmentTexture = value;
    }
    public get environmentTextureIsProbe(): boolean {
        return this._environmentTextureIsProbe;
    }
    public set environmentTextureIsProbe(value: boolean) {
        this._environmentTextureIsProbe = value;
        if (value) {
            this._warnUnsupported("environmentTextureIsProbe", value);
        }
    }
    public get attenuateScreenBorders(): boolean {
        return this._attenuateScreenBorders;
    }
    public set attenuateScreenBorders(value: boolean) {
        this._attenuateScreenBorders = value;
        if (this._reflections) {
            this._reflections.edgeFade = value ? 0.05 : 0;
        }
    }
    public get attenuateIntersectionDistance(): boolean {
        return this._attenuateIntersectionDistance;
    }
    public set attenuateIntersectionDistance(value: boolean) {
        this._attenuateIntersectionDistance = value;
        if (!value) {
            this._warnUnsupported("attenuateIntersectionDistance", value);
        }
    }
    public get attenuateIntersectionIterations(): boolean {
        return this._attenuateIntersectionIterations;
    }
    public set attenuateIntersectionIterations(value: boolean) {
        this._attenuateIntersectionIterations = value;
        if (!value) {
            this._warnUnsupported("attenuateIntersectionIterations", value);
        }
    }
    public get attenuateFacingCamera(): boolean {
        return this._attenuateFacingCamera;
    }
    public set attenuateFacingCamera(value: boolean) {
        this._attenuateFacingCamera = value;
        if (value) {
            this._warnUnsupported("attenuateFacingCamera", value);
        }
    }
    public get attenuateBackfaceReflection(): boolean {
        return this._attenuateBackfaceReflection;
    }
    public set attenuateBackfaceReflection(value: boolean) {
        this._attenuateBackfaceReflection = value;
        if (value) {
            this._warnUnsupported("attenuateBackfaceReflection", value);
        }
    }
    public get clipToFrustum(): boolean {
        return this._clipToFrustum;
    }
    public set clipToFrustum(value: boolean) {
        this._clipToFrustum = value;
        if (!value) {
            this._warnUnsupported("clipToFrustum", value);
        }
    }
    public get useFresnel(): boolean {
        return this._useFresnel;
    }
    public set useFresnel(value: boolean) {
        this._useFresnel = value;
    }
    public get enableAutomaticThicknessComputation(): boolean {
        return this._enableAutomaticThicknessComputation;
    }
    public set enableAutomaticThicknessComputation(value: boolean) {
        if (value) {
            unsupported(
                "SSRRenderingPipeline.enableAutomaticThicknessComputation",
                "Babylon.js automatic thickness requires a second back-face depth pass and transparent-depth ownership policy; Lite's native SSR accepts an explicit thickness only."
            );
        }
        this._enableAutomaticThicknessComputation = false;
    }
    public get backfaceDepthRenderer(): null {
        return null;
    }
    public get backfaceDepthTextureDownsample(): number {
        return this._backfaceDepthTextureDownsample;
    }
    public set backfaceDepthTextureDownsample(value: number) {
        this._backfaceDepthTextureDownsample = value;
        if (value !== 0) {
            this._warnUnsupported("backfaceDepthTextureDownsample", value);
        }
    }
    public get backfaceForceDepthWriteTransparentMeshes(): boolean {
        return this._backfaceForceDepthWriteTransparentMeshes;
    }
    public set backfaceForceDepthWriteTransparentMeshes(value: boolean) {
        this._backfaceForceDepthWriteTransparentMeshes = value;
        if (!value) {
            this._warnUnsupported("backfaceForceDepthWriteTransparentMeshes", value);
        }
    }
    public get isEnabled(): boolean {
        return this._isEnabled;
    }
    public set isEnabled(value: boolean) {
        this._isEnabled = value;
        if (this._reflections) {
            this._reflections.enabled = value;
        }
    }
    public get inputTextureColorIsInGammaSpace(): boolean {
        return this._inputTextureColorIsInGammaSpace;
    }
    public set inputTextureColorIsInGammaSpace(value: boolean) {
        this._inputTextureColorIsInGammaSpace = value;
        if (!value) {
            this._warnUnsupported("inputTextureColorIsInGammaSpace", value);
        }
    }
    public get generateOutputInGammaSpace(): boolean {
        return this._generateOutputInGammaSpace;
    }
    public set generateOutputInGammaSpace(value: boolean) {
        this._generateOutputInGammaSpace = value;
        if (!value) {
            this._warnUnsupported("generateOutputInGammaSpace", value);
        }
    }
    public get debug(): boolean {
        return this._debug;
    }
    public set debug(value: boolean) {
        this._debug = value;
        if (value) {
            this._warnUnsupported("debug", value);
        }
    }

    public getClassName(): string {
        return "SSRRenderingPipeline";
    }
    public getScene(): Scene {
        return this._scene;
    }
    public isReady(): boolean {
        return this._initialized && !this._disposed;
    }
    public addCamera(camera: Camera): void {
        this._attachCameras(camera, true);
    }
    public removeCamera(camera: Camera): void {
        this._detachCameras(camera);
    }
    public serialize(): Record<string, unknown> {
        return {
            customType: "SSRRenderingPipeline",
            _name: this._name,
            samples: this.samples,
            maxDistance: this.maxDistance,
            step: this.step,
            thickness: this.thickness,
            strength: this.strength,
            reflectionSpecularFalloffExponent: this.reflectionSpecularFalloffExponent,
            maxSteps: this.maxSteps,
            roughnessFactor: this.roughnessFactor,
            selfCollisionNumSkip: this.selfCollisionNumSkip,
            reflectivityThreshold: this.reflectivityThreshold,
            ssrDownsample: this.ssrDownsample,
            blurDispersionStrength: this.blurDispersionStrength,
            blurDownsample: this.blurDownsample,
            enableSmoothReflections: this.enableSmoothReflections,
            environmentTextureIsProbe: this.environmentTextureIsProbe,
            attenuateScreenBorders: this.attenuateScreenBorders,
            attenuateIntersectionDistance: this.attenuateIntersectionDistance,
            attenuateIntersectionIterations: this.attenuateIntersectionIterations,
            attenuateFacingCamera: this.attenuateFacingCamera,
            attenuateBackfaceReflection: this.attenuateBackfaceReflection,
            clipToFrustum: this.clipToFrustum,
            useFresnel: this.useFresnel,
            enableAutomaticThicknessComputation: this.enableAutomaticThicknessComputation,
            backfaceDepthTextureDownsample: this.backfaceDepthTextureDownsample,
            backfaceForceDepthWriteTransparentMeshes: this.backfaceForceDepthWriteTransparentMeshes,
            isEnabled: this.isEnabled,
            inputTextureColorIsInGammaSpace: this.inputTextureColorIsInGammaSpace,
            generateOutputInGammaSpace: this.generateOutputInGammaSpace,
            debug: this.debug,
        };
    }

    /** @internal */
    public _attachCameras(cameras: Camera[] | Camera, unique = false): void {
        const list = Array.isArray(cameras) ? cameras : [cameras];
        for (const camera of list) {
            if (!unique || !this.cameras.includes(camera)) {
                this.cameras.push(camera);
            }
        }
        if (this.cameras.length > 1) {
            unsupported("SSRRenderingPipeline cameras", "Lite's native SSR frame-graph path supports one fullscreen camera per scene.");
        }
    }
    /** @internal */
    public _detachCameras(cameras: Camera[] | Camera): void {
        for (const camera of Array.isArray(cameras) ? cameras : [cameras]) {
            const index = this.cameras.indexOf(camera);
            if (index >= 0) {
                this.cameras.splice(index, 1);
            }
        }
    }
    /** @internal */
    public _enableEffect(): void {
        this.isEnabled = true;
    }
    /** @internal */
    public _disableEffect(): void {
        this.isEnabled = false;
    }
    /** @internal */
    public _update(): void {}
    /** @internal */
    public _rebuild(): void {}

    public dispose(_disableGeometryBufferRenderer = false): void {
        if (this._disposed) {
            return;
        }
        this._disposed = true;
        const scene = this._scene._lite;
        for (const task of this._tasks) {
            removeTask(scene, task);
            task.dispose();
        }
        this._tasks.length = 0;
        if (this._colorTarget) {
            disposeRenderTargetTexture(this._colorTarget);
        }
        this._colorTarget = null;
        this._restoreOriginalTask(this._scene.getEngine()._startupComplete);
        this._reflections = null;
        this._composite = null;
        this.cameras.length = 0;
        this._scene.postProcessRenderPipelineManager.removePipeline(this._name);
    }

    private async _initialize(liveGraph: boolean): Promise<void> {
        if (this._disposed || !this.isSupported) {
            return;
        }
        if (this._forceGeometryBuffer || this._useScreenspaceDepth || this._textureType !== 0) {
            this._warnUnsupported("constructor options", `${this._forceGeometryBuffer}/${this._textureType}/${this._useScreenspaceDepth}`);
        }
        const camera = this.cameras[0] ?? this._scene.activeCamera;
        if (!camera) {
            throw new Error("SSRRenderingPipeline requires an active camera.");
        }
        const scene = this._scene._lite;
        const tasks = getFrameGraphTasks(getFrameGraph(scene));
        const original = scene.defaultRenderTask;
        if (!original || tasks.length !== 1 || tasks[0] !== original) {
            unsupported(
                "SSRRenderingPipeline frame graph",
                "Lite can back SSR on the default scene graph, but safely composing it with an already-customized frame graph requires an explicit task-order and render-target ownership contract."
            );
        }
        this._originalTask = original;
        removeTask(scene, original);

        try {
            const engine = this._scene.getEngine()._lite;
            this._colorTarget = createSurfaceRenderTargetTexture(engine, { lbl: `${this._name}-color`, format: "rgba16float", samples: 1, size: engine });
            const color = this._colorTarget.rt;
            const geometry = createGeometryRendererTask(
                {
                    name: `${this._name}-geometry`,
                    samples: 1,
                    textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }, { type: GeometryTextureType.REFLECTIVITY }, createEnvironmentSpecularTextureDescription()],
                    targetTexture: color,
                    targetTextureClearColor: scene.clearColor,
                },
                engine,
                scene
            );
            const pyramid = createDepthPyramid(engine, { width: 1, height: 1, reduce: "nearestFarthest" });
            const depth = createDepthPyramidTask(engine, scene, { name: `${this._name}-depth`, pyramid, source: () => geometry.geometryDepthTexture });
            this._tasks.push(geometry, depth);
            const environment = await this._resolveEnvironment();
            if (this._disposed) {
                for (const task of this._tasks) {
                    task.dispose();
                }
                this._tasks.length = 0;
                if (this._colorTarget) {
                    disposeRenderTargetTexture(this._colorTarget);
                }
                this._colorTarget = null;
                this._restoreOriginalTask(liveGraph);
                return;
            }
            const reflections = createScreenSpaceReflectionTask(
                {
                    name: this._name,
                    sourceTexture: color,
                    depthPyramid: pyramid,
                    normalTexture: geometry.geometryViewNormalTexture!,
                    reflectivityTexture: geometry.geometryReflectivityTexture!,
                    camera: camera._lite,
                    maxDistance: this._maxDistance,
                    maxSteps: Math.min(512, Math.max(1, Math.trunc(this._maxSteps))),
                    thickness: this._thickness,
                    edgeFade: this._attenuateScreenBorders ? 0.05 : 0,
                    minReflectance: this._reflectivityThreshold,
                    roughnessBlur: 0,
                    environment,
                },
                engine,
                scene
            );
            const composite = createScreenSpaceReflectionCompositeTask(
                {
                    name: `${this._name}-composite`,
                    reflections,
                    specularTexture: geometry.geometryEnvironmentSpecularTexture!,
                    colorTexture: color,
                    strength: this._strength,
                },
                engine,
                scene
            );
            const image = createImageProcessingTask({ name: `${this._name}-image-processing`, source: composite.outputTexture }, engine, scene);
            reflections.enabled = this._isEnabled;
            this._tasks.push(reflections, composite, image);
            for (const task of this._tasks) {
                addTask(scene, task);
                if (liveGraph) {
                    await task._preload?.();
                    buildFrameGraphTask(getFrameGraph(scene), task);
                }
            }
            this._reflections = reflections;
            this._composite = composite;
            this._initialized = true;
        } catch (error) {
            for (const task of this._tasks) {
                removeTask(scene, task);
                task.dispose();
            }
            this._tasks.length = 0;
            if (this._colorTarget) {
                disposeRenderTargetTexture(this._colorTarget);
            }
            this._colorTarget = null;
            this._restoreOriginalTask(liveGraph);
            throw error;
        }
    }

    private _restoreOriginalTask(liveGraph: boolean): void {
        if (!this._originalTask) {
            return;
        }
        addTask(this._scene._lite, this._originalTask);
        if (liveGraph) {
            buildFrameGraphTask(getFrameGraph(this._scene._lite), this._originalTask);
        }
        this._originalTask = null;
    }

    private async _resolveEnvironment(): Promise<ScreenSpaceReflectionEnvironment | null> {
        const texture = this._environmentTexture;
        if (!texture) {
            return null;
        }
        const url = texture.url.toLowerCase();
        if (url.endsWith(".env") || url.endsWith(".dds") || url.endsWith(".hdr")) {
            if (!this._scene._lite._envTextures && this._scene.environmentTexture === texture) {
                await this._scene._loadPendingEnvironment();
            }
            const loadedSceneEnvironment = this._scene._lite._envTextures as EnvironmentTextures | undefined;
            if (loadedSceneEnvironment && this._scene.environmentTexture === texture) {
                return loadedSceneEnvironment;
            }
            return unsupported(
                "SSRRenderingPipeline.environmentTexture",
                "Lite's .env/.dds/.hdr loaders install scene-owned environment resources, while Babylon.js permits a pipeline-local SSR fallback. Assign the same texture to scene.environmentTexture so the native resources can be shared."
            );
        }
        return prefilterCubeTexture(this._scene.getEngine()._lite, await loadCubeTexture(this._scene.getEngine()._lite, texture.url)) as LiteCubeTexture;
    }
    private _warnUnsupported(setting: string, value: unknown): void {
        if (this._warned.has(setting)) {
            return;
        }
        this._warned.add(setting);
        Logger.Warn(`SSRRenderingPipeline.${setting}=${String(value)} has no direct Lite equivalent and is retained for readback only.`);
    }
}

export function SSRRenderingPipelineParse(source: Record<string, unknown>, scene: Scene, _rootUrl = ""): SSRRenderingPipeline {
    const pipeline = new SSRRenderingPipeline(String(source._name ?? "ssr"), scene);
    for (const key of Object.keys(source)) {
        if (key in pipeline && key !== "_name") {
            (pipeline as unknown as Record<string, unknown>)[key] = source[key];
        }
    }
    return pipeline;
}

export function RegisterSsrRenderingPipeline(): void {}
