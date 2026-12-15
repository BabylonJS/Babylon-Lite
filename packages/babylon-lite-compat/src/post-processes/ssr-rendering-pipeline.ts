import {
    addTask,
    buildFrameGraphTask,
    createDepthPyramid,
    createDepthPyramidTask,
    createEnvironmentSpecularTextureDescription,
    createCoverageAwareImageProcessingTask,
    createGeometryRendererTask,
    createScreenSpaceReflectionCompositeTask,
    createScreenSpaceReflectionTask,
    createSurfaceRenderTargetTexture,
    disposePrefilteredCubeTexture,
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
import { CubeTexture, HDRCubeTexture } from "../textures/textures.js";

type CompatEnvironmentTexture = CubeTexture | HDRCubeTexture;
type ResolvedEnvironment = { environment: ScreenSpaceReflectionEnvironment | null; owned: LiteCubeTexture | null };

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
    private _ownedEnvironment: LiteCubeTexture | null = null;
    private _installedEnvironmentTexture: CompatEnvironmentTexture | null = null;
    private _environmentRevision = 0;
    private readonly _disposeBeforeRenderFlush: () => void;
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
    private _environmentTexture: CompatEnvironmentTexture | null = null;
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
    private _recordedCamera: Camera | null = null;

    public constructor(name: string, scene: Scene, cameras?: Camera[], forceGeometryBuffer = false, textureType = 0, useScreenspaceDepth = false) {
        this._name = name;
        this._scene = scene;
        this._forceGeometryBuffer = forceGeometryBuffer;
        this._textureType = textureType;
        this._useScreenspaceDepth = useScreenspaceDepth;
        const manager = scene.postProcessRenderPipelineManager;
        if (manager._getPipeline(name)) {
            throw new Error(`SSRRenderingPipeline '${name}' is already registered.`);
        }
        const attached = cameras ?? scene.cameras;
        this._attachCameras(attached);
        if (scene._ssrOutputOwner || scene._glowOutputOwners.size > 0) {
            throw new Error("SSRRenderingPipeline cannot share a scene output with another SSR pipeline or GlowLayer.");
        }
        scene._ssrOutputOwner = this;
        this._disposeBeforeRenderFlush = scene._registerBeforeRenderFlush(() => this._syncExecution());
        try {
            manager.addPipeline(this);
        } catch (error) {
            this._disposeBeforeRenderFlush();
            manager.removePipeline(this._name, this);
            if (scene._ssrOutputOwner === this) {
                scene._ssrOutputOwner = null;
            }
            throw error;
        }
        if (this._disposed) {
            return;
        }
        const engine = scene.getEngine();
        if (engine._startupComplete) {
            engine._registerLateWork(() => this._initialize(true));
        } else {
            engine._registerPostRegistrationWork(() => this._initializeBeforeFirstFrame());
        }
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
    public get environmentTexture(): CompatEnvironmentTexture | null {
        return this._environmentTexture;
    }
    public set environmentTexture(value: CompatEnvironmentTexture | null) {
        this._environmentTexture = value;
        const revision = ++this._environmentRevision;
        if (this._initialized && !this._disposed) {
            this._scene.getEngine()._registerLateWork(() => this._replaceEnvironment(value, revision));
        }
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
        if (value) {
            this._warnUnsupported("useFresnel", value);
        }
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
        this._syncExecution();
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
    public _attachCameras(cameras: Camera[] | Camera, _unique = false): void {
        const list = Array.isArray(cameras) ? cameras : [cameras];
        const additions = list.filter((camera) => !this.cameras.includes(camera));
        if (this.cameras.length + additions.length > 1) {
            unsupported("SSRRenderingPipeline cameras", "Lite's native SSR frame-graph path supports one fullscreen camera per scene.");
        }
        if (this._initialized && additions.some((camera) => camera !== this._recordedCamera)) {
            unsupported(
                "SSRRenderingPipeline camera replacement",
                "Lite records the SSR and geometry tasks against one camera; changing that camera requires rebuilding the owned frame-graph chain."
            );
        }
        this.cameras.push(...additions);
        this._syncExecution();
    }
    /** @internal */
    public _detachCameras(cameras: Camera[] | Camera): void {
        for (const camera of Array.isArray(cameras) ? cameras : [cameras]) {
            const index = this.cameras.indexOf(camera);
            if (index >= 0) {
                this.cameras.splice(index, 1);
            }
        }
        this._syncExecution();
    }
    /** @internal */
    public _enableEffect(renderEffectName: string, _cameras?: Camera[] | Camera): void {
        unsupported(
            `SSRRenderingPipeline.${renderEffectName}`,
            "Lite exposes SSR as one atomic geometry/reflection/composite chain, so Babylon.js per-effect enablement cannot be mapped without changing the output graph. Use pipeline.isEnabled for the whole chain."
        );
    }
    /** @internal */
    public _disableEffect(renderEffectName: string, _cameras?: Camera[] | Camera): void {
        unsupported(
            `SSRRenderingPipeline.${renderEffectName}`,
            "Lite exposes SSR as one atomic geometry/reflection/composite chain, so Babylon.js per-effect disablement cannot be mapped without changing the output graph. Use pipeline.isEnabled for the whole chain."
        );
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
        this._disposeBeforeRenderFlush();
        if (this._originalTask) {
            this._originalTask.executionEnabled = true;
        }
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
        this._disposeOwnedEnvironment();
        this._reflections = null;
        this._composite = null;
        this.cameras.length = 0;
        if (this._scene._ssrOutputOwner === this) {
            this._scene._ssrOutputOwner = null;
        }
        this._scene.postProcessRenderPipelineManager.removePipeline(this._name, this);
    }

    private async _initializeBeforeFirstFrame(): Promise<void> {
        if (!this._isEnabled) {
            const initialization = this._initialize(true, true);
            void initialization.catch(() => {});
            return;
        }
        await this._initialize(true);
    }

    private async _initialize(liveGraph: boolean, installAfterStartup = false): Promise<void> {
        if (this._disposed || !this.isSupported) {
            return;
        }
        if (this._forceGeometryBuffer || this._useScreenspaceDepth || this._textureType !== 0) {
            this._warnUnsupported("constructor options", `${this._forceGeometryBuffer}/${this._textureType}/${this._useScreenspaceDepth}`);
        }
        const camera = this.cameras[0];
        if (!camera) {
            this.dispose();
            throw new Error("SSRRenderingPipeline requires exactly one attached camera.");
        }
        const scene = this._scene._lite;
        const original = scene.defaultRenderTask;
        if (!original) {
            this.dispose();
            throw new Error("SSRRenderingPipeline requires the scene's default render task.");
        }
        try {
            this._validateInstallState(original, camera);
        } catch (error) {
            this.dispose();
            throw error;
        }
        this._originalTask = original;

        const engineWrapper = this._scene.getEngine();
        const engine = engineWrapper._lite;
        let colorTarget: RenderTargetTextureResult | null = null;
        let ownedEnvironment: LiteCubeTexture | null = null;
        const pendingTasks: Task[] = [];
        let pendingDisposed = false;
        const disposePending = (): void => {
            if (pendingDisposed) {
                return;
            }
            pendingDisposed = true;
            for (const task of pendingTasks) {
                removeTask(scene, task);
                task.dispose();
            }
            if (colorTarget) {
                disposeRenderTargetTexture(colorTarget);
                colorTarget = null;
            }
            if (ownedEnvironment) {
                disposePrefilteredCubeTexture(ownedEnvironment);
                ownedEnvironment = null;
            }
        };
        try {
            colorTarget = createSurfaceRenderTargetTexture(engine, { lbl: `${this._name}-color`, format: "rgba16float", samples: 1, size: engine });
            const color = colorTarget.rt;
            const geometry = createGeometryRendererTask(
                {
                    name: `${this._name}-geometry`,
                    camera: camera._lite,
                    samples: 1,
                    textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }, { type: GeometryTextureType.REFLECTIVITY }, createEnvironmentSpecularTextureDescription()],
                    targetTexture: color,
                    targetTextureClearColor: { r: 0, g: 0, b: 0, a: 0 },
                },
                engine,
                scene
            );
            const pyramid = createDepthPyramid(engine, { width: 1, height: 1, reduce: "nearestFarthest" });
            const depth = createDepthPyramidTask(engine, scene, { name: `${this._name}-depth`, pyramid, source: () => geometry.geometryDepthTexture });
            pendingTasks.push(geometry, depth);
            const environmentRevision = this._environmentRevision;
            const environmentTexture = this._environmentTexture;
            const resolved = await this._resolveEnvironment(environmentTexture, environmentRevision);
            ownedEnvironment = resolved.owned;
            if (this._disposed || environmentRevision !== this._environmentRevision) {
                disposePending();
                if (!this._disposed) {
                    await this._initialize(liveGraph, installAfterStartup);
                }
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
                    environment: resolved.environment,
                    environmentRotationY: environmentTexture?.rotationY ?? 0,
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
            const image = createCoverageAwareImageProcessingTask(
                { name: `${this._name}-image-processing`, source: composite.outputTexture, coverageDepth: geometry.geometryDepthTexture },
                engine,
                scene
            );
            pendingTasks.push(reflections, composite, image);
            for (const task of pendingTasks) {
                task.executionEnabled = false;
                await task._preload?.();
                if (this._disposed) {
                    disposePending();
                    return;
                }
            }
            if (environmentRevision !== this._environmentRevision) {
                disposePending();
                await this._initialize(liveGraph, installAfterStartup);
                return;
            }

            const install = async (): Promise<void> => {
                engineWrapper._pauseForSceneMutation();
                try {
                    try {
                        if (this._disposed) {
                            disposePending();
                            return;
                        }
                        if (environmentRevision !== this._environmentRevision) {
                            disposePending();
                            await this._initialize(liveGraph);
                            return;
                        }
                        this._validateInstallState(original, camera);
                        this._applyNativeControls(reflections, composite);
                        for (const task of pendingTasks) {
                            addTask(scene, task);
                            if (liveGraph) {
                                buildFrameGraphTask(getFrameGraph(scene), task);
                            }
                        }
                        this._tasks.push(...pendingTasks);
                        this._colorTarget = colorTarget;
                        this._ownedEnvironment = ownedEnvironment;
                        this._installedEnvironmentTexture = environmentTexture;
                        this._reflections = reflections;
                        this._composite = composite;
                        this._recordedCamera = camera;
                        this._initialized = true;
                        this._syncExecution();
                    } catch (error) {
                        disposePending();
                        original.executionEnabled = true;
                        this.dispose();
                        throw error;
                    }
                } finally {
                    await engineWrapper._resumeAfterSceneMutation();
                }
            };
            if (installAfterStartup && !engineWrapper._startupComplete) {
                engineWrapper._registerLateWork(install);
                return;
            }
            await install();
        } catch (error) {
            disposePending();
            original.executionEnabled = true;
            this.dispose();
            throw error;
        }
    }

    private _syncExecution(): void {
        if (!this._initialized || !this._originalTask) {
            return;
        }
        const camera = this.cameras[0];
        const active = this._isEnabled && this.cameras.length === 1 && camera === this._scene.activeCamera && this._scene.fogMode === 0;
        if (this._scene.fogMode !== 0) {
            this._warnUnsupported("fog", this._scene.fogMode);
        }
        this._originalTask.executionEnabled = !active;
        for (const task of this._tasks) {
            task.executionEnabled = active;
        }
        if (this._reflections) {
            this._reflections.environmentRotationY = this._installedEnvironmentTexture?.rotationY ?? 0;
        }
    }

    private async _resolveEnvironment(texture: CompatEnvironmentTexture | null, revision: number): Promise<ResolvedEnvironment> {
        if (!texture) {
            return { environment: null, owned: null };
        }
        const pathname = new URL(texture.url, "https://lite.invalid/").pathname.toLowerCase();
        if (texture instanceof HDRCubeTexture || pathname.endsWith(".env") || pathname.endsWith(".dds") || pathname.endsWith(".hdr")) {
            if (this._scene.environmentTexture === texture && !this._scene._hasLoadedEnvironment(texture)) {
                let configRevision: number;
                do {
                    configRevision = this._scene._getEnvironmentConfigRevision();
                    try {
                        await this._scene._loadPendingEnvironment();
                    } catch (error) {
                        if (this._disposed || revision !== this._environmentRevision) {
                            return { environment: null, owned: null };
                        }
                        if (this._scene.environmentTexture === texture && configRevision !== this._scene._getEnvironmentConfigRevision()) {
                            continue;
                        }
                        throw error;
                    }
                    if (this._disposed || revision !== this._environmentRevision) {
                        return { environment: null, owned: null };
                    }
                } while (
                    this._scene.environmentTexture === texture &&
                    !this._scene._hasLoadedEnvironment(texture) &&
                    configRevision !== this._scene._getEnvironmentConfigRevision()
                );
            }
            const loadedSceneEnvironment = this._scene._lite._envTextures as EnvironmentTextures | undefined;
            if (loadedSceneEnvironment && this._scene._hasLoadedEnvironment(texture)) {
                return { environment: loadedSceneEnvironment, owned: null };
            }
            return unsupported(
                "SSRRenderingPipeline.environmentTexture",
                "Lite's .env/.dds/.hdr loaders install scene-owned environment resources, while Babylon.js permits a pipeline-local SSR fallback. Assign the same texture to scene.environmentTexture so the native resources can be shared."
            );
        }
        const owned = prefilterCubeTexture(this._scene.getEngine()._lite, await loadCubeTexture(this._scene.getEngine()._lite, texture.url), {
            gammaSpace: texture.gammaSpace,
        }) as LiteCubeTexture;
        return { environment: owned, owned };
    }

    private async _replaceEnvironment(texture: CompatEnvironmentTexture | null, revision: number): Promise<void> {
        const resolved = await this._resolveEnvironment(texture, revision);
        if (this._disposed || revision !== this._environmentRevision || !this._reflections) {
            if (resolved.owned) {
                disposePrefilteredCubeTexture(resolved.owned);
            }
            return;
        }
        this._reflections.environment = resolved.environment;
        this._reflections.environmentRotationY = texture?.rotationY ?? 0;
        this._disposeOwnedEnvironment();
        this._ownedEnvironment = resolved.owned;
        this._installedEnvironmentTexture = texture;
    }

    private _disposeOwnedEnvironment(): void {
        if (this._ownedEnvironment) {
            disposePrefilteredCubeTexture(this._ownedEnvironment);
            this._ownedEnvironment = null;
        }
    }
    private _validateInstallState(original: Task, camera: Camera): void {
        if (this.cameras.length !== 1 || this.cameras[0] !== camera || (this._initialized && this._recordedCamera !== camera)) {
            throw new Error("SSRRenderingPipeline camera attachment changed while its replacement chain was preparing.");
        }
        const scene = this._scene._lite;
        const tasks = getFrameGraphTasks(getFrameGraph(scene));
        const surface = this._scene.getEngine()._lite.scRT;
        const conflictingTask = tasks.find((task) => {
            if (task === original) {
                return false;
            }
            const candidate = task as Task & { outputTexture?: unknown; resolveTexture?: unknown; targetTexture?: unknown };
            return "_renderables" in task || candidate.outputTexture === surface || candidate.resolveTexture === surface || candidate.targetTexture === surface;
        });
        const transmissionOwner = original as { _config?: { transmission?: unknown }; _executeWithTransmission?: unknown };
        const hasTransmission = !!transmissionOwner._config?.transmission || typeof transmissionOwner._executeWithTransmission === "function";
        if (!tasks.includes(original) || conflictingTask || hasTransmission) {
            unsupported(
                "SSRRenderingPipeline frame graph",
                "Lite can preserve independent shadow/system tasks, but SSR cannot replace a second scene producer, a transmission-owned forward producer, or a task that already owns the scene output without a render-target and task-order ownership contract."
            );
        }
    }
    private _applyNativeControls(reflections: ScreenSpaceReflectionTask, composite: ScreenSpaceReflectionCompositeTask): void {
        reflections.maxDistance = this._maxDistance;
        reflections.maxSteps = Math.min(512, Math.max(1, Math.trunc(this._maxSteps)));
        reflections.thickness = this._thickness;
        reflections.edgeFade = this._attenuateScreenBorders ? 0.05 : 0;
        reflections.minReflectance = this._reflectivityThreshold;
        composite.strength = this._strength;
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
    const numericSettings = [
        "samples",
        "maxDistance",
        "step",
        "thickness",
        "strength",
        "reflectionSpecularFalloffExponent",
        "maxSteps",
        "roughnessFactor",
        "selfCollisionNumSkip",
        "reflectivityThreshold",
        "ssrDownsample",
        "blurDispersionStrength",
        "blurDownsample",
        "backfaceDepthTextureDownsample",
    ] as const;
    const booleanSettings = [
        "enableSmoothReflections",
        "environmentTextureIsProbe",
        "attenuateScreenBorders",
        "attenuateIntersectionDistance",
        "attenuateIntersectionIterations",
        "attenuateFacingCamera",
        "attenuateBackfaceReflection",
        "clipToFrustum",
        "useFresnel",
        "enableAutomaticThicknessComputation",
        "backfaceForceDepthWriteTransparentMeshes",
        "isEnabled",
        "inputTextureColorIsInGammaSpace",
        "generateOutputInGammaSpace",
        "debug",
    ] as const;
    for (const key of numericSettings) {
        const value = source[key];
        if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
            throw new TypeError(`SSRRenderingPipelineParse.${key} must be a finite number.`);
        }
    }
    const nonnegativeSettings = ["strength", "reflectionSpecularFalloffExponent", "roughnessFactor", "reflectivityThreshold", "blurDispersionStrength"] as const;
    for (const key of nonnegativeSettings) {
        const value = source[key];
        if (typeof value === "number" && value < 0) {
            throw new RangeError(`SSRRenderingPipelineParse.${key} must be nonnegative.`);
        }
    }
    const positiveSettings = ["maxDistance", "thickness"] as const;
    for (const key of positiveSettings) {
        const value = source[key];
        if (typeof value === "number" && value <= 0) {
            throw new RangeError(`SSRRenderingPipelineParse.${key} must be positive.`);
        }
    }
    const unitSettings = ["roughnessFactor", "reflectivityThreshold"] as const;
    for (const key of unitSettings) {
        const value = source[key];
        if (typeof value === "number" && value > 1) {
            throw new RangeError(`SSRRenderingPipelineParse.${key} must be between 0 and 1.`);
        }
    }
    const positiveIntegerSettings = ["samples", "maxSteps"] as const;
    for (const key of positiveIntegerSettings) {
        const value = source[key];
        if (typeof value === "number" && (!Number.isInteger(value) || value < 1)) {
            throw new RangeError(`SSRRenderingPipelineParse.${key} must be a positive integer.`);
        }
    }
    const nonnegativeIntegerSettings = ["selfCollisionNumSkip", "ssrDownsample", "blurDownsample", "backfaceDepthTextureDownsample"] as const;
    for (const key of nonnegativeIntegerSettings) {
        const value = source[key];
        if (typeof value === "number" && (!Number.isInteger(value) || value < 0)) {
            throw new RangeError(`SSRRenderingPipelineParse.${key} must be a nonnegative integer.`);
        }
    }
    for (const key of booleanSettings) {
        const value = source[key];
        if (value !== undefined && typeof value !== "boolean") {
            throw new TypeError(`SSRRenderingPipelineParse.${key} must be a boolean.`);
        }
        if (source.enableAutomaticThicknessComputation === true) {
            unsupported(
                "SSRRenderingPipeline.enableAutomaticThicknessComputation",
                "Babylon.js automatic thickness requires a second back-face depth pass and transparent-depth ownership policy; Lite's native SSR accepts an explicit thickness only."
            );
        }
    }
    const environmentTexture = source.environmentTexture;
    if (environmentTexture !== undefined && environmentTexture !== null && !(environmentTexture instanceof CubeTexture) && !(environmentTexture instanceof HDRCubeTexture)) {
        throw new TypeError("SSRRenderingPipelineParse.environmentTexture must be a CubeTexture, HDRCubeTexture, or null.");
    }

    const pipeline = new SSRRenderingPipeline(String(source._name ?? "ssr"), scene);
    const target = pipeline as unknown as Record<string, unknown>;
    for (const key of numericSettings) {
        if (source[key] !== undefined) {
            target[key] = source[key];
        }
    }
    for (const key of booleanSettings) {
        if (source[key] !== undefined) {
            target[key] = source[key];
        }
    }
    if (environmentTexture !== undefined) {
        pipeline.environmentTexture = environmentTexture;
    }
    return pipeline;
}

export function RegisterSsrRenderingPipeline(): void {}
