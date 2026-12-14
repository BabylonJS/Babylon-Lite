import { beforeEach, describe, expect, it, vi } from "vitest";

const lite = vi.hoisted(() => {
    const task = (name: string) => ({
        name,
        _passes: [],
        record: vi.fn(),
        execute: vi.fn(() => 0),
        dispose: vi.fn(),
        engine: {},
        enabled: true,
        executionEnabled: true,
        _preload: vi.fn(),
    });
    const original = task("original");
    const color = {};
    const target = { rt: color };
    const geometry = {
        ...task("geometry"),
        execute: vi.fn(),
        geometryDepthTexture: {},
        geometryViewNormalTexture: {},
        geometryReflectivityTexture: {},
        geometryEnvironmentSpecularTexture: {},
    };
    const depth = task("depth");
    const reflections = {
        ...task("reflections"),
        maxDistance: 0,
        maxSteps: 0,
        thickness: 0,
        minReflectance: 0,
        roughnessBlur: 0,
        edgeFade: 0,
        environment: null as unknown,
        environmentRotationY: 0,
    };
    const composite = { ...task("composite"), outputTexture: {}, strength: 0 };
    const image = task("image");
    const glow = Object.assign(task("glow"), { outputTexture: null as unknown, resolveTexture: null as unknown, includedOnlyMeshes: new Set(), excludedMeshes: new Set() });
    const surface = {};
    Object.assign(original, { config: { rt: surface, rst: undefined } });
    const tasks = [original] as Array<ReturnType<typeof task> & Record<string, unknown>>;
    return {
        original,
        target,
        geometry,
        depth,
        reflections,
        composite,
        image,
        glow,
        surface,
        tasks,
        addTask: vi.fn((_scene: unknown, added: (typeof tasks)[number]) => tasks.push(added)),
        removeTask: vi.fn((_scene: unknown, removed: (typeof tasks)[number]) => {
            const index = tasks.indexOf(removed);
            if (index >= 0) {
                tasks.splice(index, 1);
            }
        }),
        buildFrameGraphTask: vi.fn(),
        disposeRenderTargetTexture: vi.fn(),
        disposePrefilteredCubeTexture: vi.fn(),
        loadEnvironment: vi.fn(),
        loadCubeTexture: vi.fn(async () => ({})),
        prefilterCubeTexture: vi.fn(() => ({})),
        createGeometryRendererTask: vi.fn(() => geometry),
        createGlowPostProcessTask: vi.fn((config: { targetTexture: unknown; resolveTexture?: unknown }) =>
            Object.assign(glow, { outputTexture: config.targetTexture, resolveTexture: config.resolveTexture })
        ),
        registerScene: vi.fn(async (_scene: unknown) => {}),
        startEngine: vi.fn(async () => {}),
        addTaskAfter: vi.fn((_scene: unknown, added: (typeof tasks)[number], anchor: (typeof tasks)[number]) => {
            const index = tasks.indexOf(anchor);
            tasks.splice(index + 1, 0, added);
        }),
    };
});

vi.mock("babylon-lite", async (importOriginal) => ({
    ...(await importOriginal<typeof import("babylon-lite")>()),
    addTask: lite.addTask,
    removeTask: lite.removeTask,
    buildFrameGraphTask: lite.buildFrameGraphTask,
    getFrameGraph: vi.fn(() => ({})),
    getFrameGraphTasks: vi.fn(() => lite.tasks),
    createSurfaceRenderTargetTexture: vi.fn(() => lite.target),
    disposeRenderTargetTexture: lite.disposeRenderTargetTexture,
    createEnvironmentSpecularTextureDescription: vi.fn(() => ({ type: 12 })),
    createGeometryRendererTask: lite.createGeometryRendererTask,
    createDepthPyramid: vi.fn(() => ({})),
    createDepthPyramidTask: vi.fn(() => lite.depth),
    createScreenSpaceReflectionTask: vi.fn((config: { environment: unknown; environmentRotationY?: number }) =>
        Object.assign(lite.reflections, { environment: config.environment, environmentRotationY: config.environmentRotationY ?? 0 })
    ),
    createScreenSpaceReflectionCompositeTask: vi.fn(() => lite.composite),
    createCoverageAwareImageProcessingTask: vi.fn(() => lite.image),
    disposePrefilteredCubeTexture: lite.disposePrefilteredCubeTexture,
    loadEnvironment: lite.loadEnvironment,
    loadCubeTexture: lite.loadCubeTexture,
    prefilterCubeTexture: lite.prefilterCubeTexture,
    createGlowPostProcessTask: lite.createGlowPostProcessTask,
    registerScene: lite.registerScene,
    startEngine: lite.startEngine,
    addTaskAfter: lite.addTaskAfter,
}));

import { SSRRenderingPipeline, SSRRenderingPipelineParse } from "../src/post-processes/ssr-rendering-pipeline";
import { PostProcessRenderPipelineManager } from "../src/post-processes/post-process-render-pipeline-manager";
import { GlowLayer } from "../src/layers/glow-layer";
import { createPbrMaterial, createSceneContext, enableSceneTransmission, setPbrTransmission } from "babylon-lite";
import type { EngineContext, Mesh, SceneContext, SurfaceContext, Task } from "babylon-lite";
import type { Camera } from "../src/cameras/cameras";
import { Scene } from "../src/scene/scene";
import { WebGPUEngine } from "../src/engine/engine";
import { CubeTexture, HDRCubeTexture } from "../src/textures/textures";

function fakeScene(started = false): {
    scene: Scene;
    startup: Array<() => Promise<void>>;
    engine: { _startupComplete: boolean; _resumeAfterSceneMutation: () => Promise<void> };
    flush: () => void;
    addPipeline: ReturnType<typeof vi.fn>;
    disposeBeforeRender: ReturnType<typeof vi.fn>;
} {
    const camera = {} as Camera;
    const startup: Array<() => Promise<void>> = [];
    let beforeRender: (() => void) | undefined;
    const addPipeline = vi.fn();
    const pipelines = new Map<string, unknown>();
    addPipeline.mockImplementation((pipeline: { name: string }) => {
        pipelines.set(pipeline.name, pipeline);
    });
    const disposeBeforeRender = vi.fn(() => {
        beforeRender = undefined;
    });
    const engine = {
        _headless: false,
        _startupComplete: started,
        _lite: { scRT: lite.surface },
        _registerStartupWork: vi.fn((work: () => Promise<void>) => startup.push(work)),
        _registerPostRegistrationWork: vi.fn((work: () => Promise<void>) => startup.push(work)),
        _registerLateWork: vi.fn((work: () => Promise<void>) => startup.push(work)),
        _pauseForSceneMutation: vi.fn(),
        _resumeAfterSceneMutation: vi.fn(async () => {}),
    };
    const scene = {
        activeCamera: camera,
        cameras: [camera],
        fogMode: 0,
        environmentTexture: null,
        _ssrOutputOwner: null,
        _glowOutputOwners: new Set(),
        onDisposeObservable: { add: vi.fn(), remove: vi.fn() },
        _lite: {
            defaultRenderTask: lite.original,
            clearColor: { r: 0.2, g: 0.2, b: 0.3, a: 1 },
            imageProcessing: { exposure: 1, contrast: 1, toneMappingEnabled: false },
            _envTextures: undefined,
            meshes: [],
        },
        getEngine: () => engine,
        _registerBeforeRenderFlush: vi.fn((callback: () => void) => {
            beforeRender = callback;
            return disposeBeforeRender;
        }),
        _hasLoadedEnvironment: vi.fn(() => false),
        _getEnvironmentConfigRevision: vi.fn(() => 0),
        _loadPendingEnvironment: vi.fn(async () => {}),
        postProcessRenderPipelineManager: {
            _getPipeline: vi.fn((name: string) => pipelines.get(name)),
            addPipeline,
            removePipeline: vi.fn((name: string, pipeline: unknown) => {
                if (pipelines.get(name) === pipeline) {
                    pipelines.delete(name);
                }
            }),
        },
    } as unknown as Scene;
    return { scene, startup, engine, flush: () => beforeRender?.(), addPipeline, disposeBeforeRender };
}

describe("SSRRenderingPipeline", () => {
    const submitFrame = (): void => {
        for (const task of lite.tasks) {
            if (task.executionEnabled !== false) {
                task.execute?.();
            }
        }
    };

    beforeEach(() => {
        vi.clearAllMocks();
        lite.tasks.splice(0, lite.tasks.length, lite.original);
        lite.original.executionEnabled = true;
        delete (lite.original as typeof lite.original & { _config?: unknown })._config;
        delete (lite.original as typeof lite.original & { _executeWithTransmission?: unknown })._executeWithTransmission;
        lite.geometry.executionEnabled = true;
    });

    it("preserves Babylon.js defaults and forwards mutable native controls", () => {
        const { scene } = fakeScene();
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        const native = {
            maxDistance: 0,
            maxSteps: 0,
            thickness: 0,
            minReflectance: 0,
            roughnessBlur: 0,
            edgeFade: 0,
        };
        (pipeline as unknown as { _reflections: typeof native })._reflections = native;

        expect(pipeline.maxDistance).toBe(1000);
        expect(pipeline.maxSteps).toBe(1000);
        expect(pipeline.thickness).toBe(0.5);
        expect(pipeline.blurDispersionStrength).toBe(0.03);

        pipeline.maxDistance = 20;
        pipeline.maxSteps = 4096;
        pipeline.thickness = 0.1;
        pipeline.reflectivityThreshold = 0.08;
        pipeline.roughnessFactor = 0.4;
        pipeline.blurDispersionStrength = 0;
        pipeline.attenuateScreenBorders = false;

        expect(native).toMatchObject({ maxDistance: 20, maxSteps: 512, thickness: 0.1, minReflectance: 0.08, roughnessBlur: 0, edgeFade: 0 });
    });

    it("rejects automatic thickness with its structural blocker", () => {
        const pipeline = new SSRRenderingPipeline("ssr", fakeScene().scene);
        expect(() => {
            pipeline.enableAutomaticThicknessComputation = true;
        }).toThrow(/second back-face depth pass/);
    });

    it("uses the full scene camera list when cameras are omitted", () => {
        const { scene } = fakeScene();
        scene.cameras.push({} as Camera);
        expect(() => new SSRRenderingPipeline("ssr", scene)).toThrow(/one fullscreen camera/);
    });

    it("parses serialized Babylon.js settings", () => {
        const environment = new HDRCubeTexture("environment.hdr");
        const pipeline = SSRRenderingPipelineParse({ _name: "parsed", thickness: 0.25, maxDistance: 42, useFresnel: true, environmentTexture: environment }, fakeScene().scene);
        expect(pipeline.name).toBe("parsed");
        expect(pipeline.thickness).toBe(0.25);
        expect(pipeline.maxDistance).toBe(42);
        expect(pipeline.useFresnel).toBe(true);
        expect(pipeline.environmentTexture).toBe(environment);
    });

    it("validates parse settings before registering a pipeline", () => {
        const { scene, addPipeline } = fakeScene();
        expect(() => SSRRenderingPipelineParse({ _name: "parsed", thickness: "wide" }, scene)).toThrow(/finite number/);
        expect(() => SSRRenderingPipelineParse({ _name: "parsed", reflectivityThreshold: 2 }, scene)).toThrow(/between 0 and 1/);
        expect(() => SSRRenderingPipelineParse({ _name: "parsed", maxSteps: 0 }, scene)).toThrow(/positive integer/);
        expect(() => SSRRenderingPipelineParse({ _name: "parsed", maxDistance: 0 }, scene)).toThrow(/must be positive/);
        expect(() => SSRRenderingPipelineParse({ _name: "parsed", thickness: 0 }, scene)).toThrow(/must be positive/);
        expect(addPipeline).not.toHaveBeenCalled();
    });

    it("omits the unsupported environment wrapper from serialized settings", () => {
        const pipeline = new SSRRenderingPipeline("ssr", fakeScene().scene);
        pipeline.environmentTexture = new CubeTexture("environment.env");
        expect(pipeline.serialize()).not.toHaveProperty("environmentTexture");
    });

    it("allows manager observers to dispose before startup work is queued", () => {
        const { scene, startup } = fakeScene();
        const manager = new PostProcessRenderPipelineManager();
        Object.defineProperty(scene, "postProcessRenderPipelineManager", { value: manager });
        manager.onNewPipelineAddedObservable.add((pipeline) => pipeline.dispose());

        new SSRRenderingPipeline("ssr", scene);
        expect(manager.supportedPipelines).toEqual([]);
        expect(startup).toHaveLength(0);
        expect(() => new SSRRenderingPipeline("ssr", scene)).not.toThrow();
    });

    it("rolls back registry ownership and the frame subscription when publication throws", () => {
        const { scene, startup, disposeBeforeRender } = fakeScene();
        const manager = new PostProcessRenderPipelineManager();
        Object.defineProperty(scene, "postProcessRenderPipelineManager", { value: manager });
        manager.onNewPipelineAddedObservable.add(() => {
            throw new Error("observer failed");
        });

        expect(() => new SSRRenderingPipeline("ssr", scene)).toThrow("observer failed");
        expect(manager.supportedPipelines).toEqual([]);
        expect(startup).toHaveLength(0);
        expect(disposeBeforeRender).toHaveBeenCalledOnce();
    });

    it("builds the native task chain and restores a live default task on disposal", async () => {
        const { scene, startup, engine } = fakeScene();
        const pipeline = new SSRRenderingPipeline("ssr", scene);

        expect(startup).toHaveLength(1);
        await startup[0]!();

        expect(lite.addTask).toHaveBeenCalledTimes(5);
        expect(pipeline.isReady()).toBe(true);
        expect(lite.original.executionEnabled).toBe(false);

        engine._startupComplete = true;
        pipeline.dispose();

        expect(lite.disposeRenderTargetTexture).toHaveBeenCalledWith(lite.target);
        expect(lite.original.executionEnabled).toBe(true);
    });

    it("installs a preconfigured pipeline after registration and before the first frame", async () => {
        const { scene, startup } = fakeScene();
        const engine = scene.getEngine();
        new SSRRenderingPipeline("ssr", scene);

        expect(engine._registerPostRegistrationWork).toHaveBeenCalledOnce();
        expect(engine._registerLateWork).not.toHaveBeenCalled();
        await startup[0]!();

        expect(lite.original.executionEnabled).toBe(false);
        expect(lite.buildFrameGraphTask).toHaveBeenCalledTimes(5);
    });

    it("defers disabled fallback preparation until after the first frame", async () => {
        const nativeEngineState = {
            canvas: { width: 4, height: 4 },
            format: "bgra8unorm",
            msaaSamples: 1,
            _device: { createBuffer: vi.fn(() => ({ destroy: vi.fn() })) },
            scRT: {
                _descriptor: { format: "bgra8unorm", samples: 1, size: { width: 4, height: 4 } },
                _colorTexture: null,
                _colorView: {},
                _depthTexture: null,
                _depthView: null,
                _width: 4,
                _height: 4,
            },
            _animFrameId: null,
        };
        const nativeEngine = Object.assign(nativeEngineState, { engine: nativeEngineState }) as unknown as EngineContext & SurfaceContext;
        const engine = Object.create(WebGPUEngine.prototype) as WebGPUEngine;
        Object.assign(engine, {
            _canvas: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
            _lite: nativeEngine,
            _initialized: true,
            _disposed: false,
            _headless: false,
            _startupComplete: false,
            _startPromise: null,
            _startupWork: [],
            _postRegistrationWork: [],
            _lateWork: [],
            _acceptingStartupWork: true,
            _acceptingPostRegistrationWork: true,
            _scenes: [],
            _loopCallbacks: [],
            _sceneMutationPauseCount: 0,
            _shouldResumeAfterSceneMutation: false,
            _renderLoopStopRevision: 0,
            _sceneMutationPauseRevision: 0,
        });
        const scene = new Scene(engine);
        const camera = { _lite: {} } as Camera;
        scene.cameras.push(camera);
        scene.activeCamera = camera;
        Object.assign(scene._lite, { defaultRenderTask: lite.original });
        lite.tasks.splice(0, lite.tasks.length, lite.original);
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        pipeline.environmentTexture = new CubeTexture("/sky/day");
        pipeline.isEnabled = false;
        let release!: () => void;
        lite.loadCubeTexture.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = () => resolve({});
                })
        );
        lite.startEngine.mockImplementationOnce(async () => submitFrame());

        const starting = (engine as unknown as { _start(): Promise<void> })._start();
        await vi.waitFor(() => expect(lite.startEngine).toHaveBeenCalledWith(nativeEngine));

        expect(lite.original.executionEnabled).toBe(true);
        expect(lite.original.execute).toHaveBeenCalledOnce();
        expect(lite.geometry.execute).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(release).toBeTypeOf("function"));
        release();
        await starting;
    });

    it("starts a supported scene with the SSR producer owning the first submitted frame", async () => {
        const nativeEngineState = {
            canvas: { width: 4, height: 4 },
            format: "bgra8unorm",
            msaaSamples: 1,
            _device: { createBuffer: vi.fn(() => ({ destroy: vi.fn() })) },
            scRT: {
                _descriptor: { format: "bgra8unorm", samples: 1, size: { width: 4, height: 4 } },
                _colorTexture: null,
                _colorView: {},
                _depthTexture: null,
                _depthView: null,
                _width: 4,
                _height: 4,
            },
            _animFrameId: null,
        };
        const nativeEngine = Object.assign(nativeEngineState, { engine: nativeEngineState }) as unknown as EngineContext & SurfaceContext;
        const engine = Object.create(WebGPUEngine.prototype) as WebGPUEngine;
        Object.assign(engine, {
            _canvas: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
            _lite: nativeEngine,
            _initialized: true,
            _disposed: false,
            _headless: false,
            _startupComplete: false,
            _startPromise: null,
            _startupWork: [],
            _postRegistrationWork: [],
            _lateWork: [],
            _acceptingStartupWork: true,
            _acceptingPostRegistrationWork: true,
            _scenes: [],
            _loopCallbacks: [],
            _sceneMutationPauseCount: 0,
            _shouldResumeAfterSceneMutation: false,
            _renderLoopStopRevision: 0,
            _sceneMutationPauseRevision: 0,
        });
        const scene = new Scene(engine);
        const camera = { _lite: {} } as Camera;
        scene.cameras.push(camera);
        scene.activeCamera = camera;
        Object.assign(scene._lite, { defaultRenderTask: lite.original });
        lite.tasks.splice(0, lite.tasks.length, lite.original);
        new SSRRenderingPipeline("ssr", scene);
        lite.startEngine.mockImplementationOnce(async () => submitFrame());

        await (engine as unknown as { _start(): Promise<void> })._start();

        expect(lite.registerScene).toHaveBeenCalledWith(scene._lite);
        expect(lite.startEngine).toHaveBeenCalledWith(nativeEngine);
        expect(lite.original.execute).not.toHaveBeenCalled();
        expect(lite.geometry.execute).toHaveBeenCalledOnce();
        expect(lite.image.execute).toHaveBeenCalledOnce();
    });

    it("records every task when constructed after engine startup", async () => {
        const { scene, startup } = fakeScene(true);
        new SSRRenderingPipeline("ssr", scene);

        expect(startup).toHaveLength(1);
        await startup[0]!();

        expect(lite.buildFrameGraphTask).toHaveBeenCalledTimes(5);
    });

    it("keeps ordinary rendering active until every replacement task is prepared", async () => {
        const { scene, startup } = fakeScene(true);
        let release!: () => void;
        lite.geometry._preload.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
        new SSRRenderingPipeline("ssr", scene);

        const initialization = startup[0]!();
        await Promise.resolve();
        expect(lite.original.executionEnabled).toBe(true);
        expect(lite.addTask).not.toHaveBeenCalled();

        release();
        await initialization;
        expect(lite.original.executionEnabled).toBe(false);
    });

    it("keeps the original producer when disposed while replacement preparation is held", async () => {
        const { scene, startup } = fakeScene(true);
        let release!: () => void;
        lite.geometry._preload.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
        const pipeline = new SSRRenderingPipeline("ssr", scene);

        const initialization = startup[0]!();
        await vi.waitFor(() => expect(release).toBeTypeOf("function"));
        pipeline.dispose();
        release();
        await initialization;

        expect(lite.tasks).toEqual([lite.original]);
        expect(lite.original.executionEnabled).toBe(true);
        expect(lite.addTask).not.toHaveBeenCalled();
    });

    it("applies control changes made while replacement tasks preload", async () => {
        const { scene, startup } = fakeScene(true);
        let release!: () => void;
        lite.geometry._preload.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
        const pipeline = new SSRRenderingPipeline("ssr", scene);

        const initialization = startup[0]!();
        await Promise.resolve();
        pipeline.strength = 0;
        pipeline.maxDistance = 25;
        release();
        await initialization;

        expect(lite.composite.strength).toBe(0);
        expect(lite.reflections.maxDistance).toBe(25);
    });

    it("restarts preparation when the fallback changes during preload", async () => {
        const { scene, startup } = fakeScene(true);
        let release!: () => void;
        lite.geometry._preload.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        pipeline.environmentTexture = new CubeTexture("/sky/day");

        const initialization = startup[0]!();
        await vi.waitFor(() => expect(release).toBeTypeOf("function"));
        pipeline.environmentTexture = new CubeTexture("/sky/night");
        release();
        await initialization;

        expect(lite.reflections.environment).toBe(lite.prefilterCubeTexture.mock.results[1]!.value);
        expect(lite.disposePrefilteredCubeTexture).toHaveBeenCalledWith(lite.prefilterCubeTexture.mock.results[0]!.value);
    });

    it("rolls back the graph before rendering resumes when live recording fails", async () => {
        const { scene, startup, engine } = fakeScene(true);
        let restoredAtResume = false;
        engine._resumeAfterSceneMutation = vi.fn(async () => {
            restoredAtResume = lite.original.executionEnabled && lite.tasks.length === 1;
        });
        lite.buildFrameGraphTask.mockImplementationOnce(() => {
            throw new Error("record failed");
        });
        new SSRRenderingPipeline("ssr", scene);

        await expect(startup[0]!()).rejects.toThrow("record failed");
        expect(restoredAtResume).toBe(true);
        expect(lite.tasks).toEqual([lite.original]);
    });

    it("rejects output-owning tasks added before commit", async () => {
        const { scene, startup } = fakeScene(true);
        let release!: () => void;
        lite.geometry._preload.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
        new SSRRenderingPipeline("ssr", scene);
        const initialization = startup[0]!();
        await Promise.resolve();
        lite.tasks.push({ ...lite.geometry, name: "glow", outputTexture: lite.surface });
        release();

        await expect(initialization).rejects.toThrow(/already owns the scene output/);
        expect(lite.original.executionEnabled).toBe(true);
    });

    it("releases output ownership when installation fails", async () => {
        const { scene, startup } = fakeScene();
        lite.tasks.push({ ...lite.geometry, name: "conflict", outputTexture: lite.surface });
        new SSRRenderingPipeline("failed", scene);

        await expect(startup[0]!()).rejects.toThrow(/already owns the scene output/);
        expect(scene._ssrOutputOwner).toBeNull();
        expect(scene.postProcessRenderPipelineManager._getPipeline("failed")).toBeUndefined();

        lite.tasks.splice(1, 1);
        expect(() => new SSRRenderingPipeline("replacement", scene)).not.toThrow();
    });

    it("releases output ownership when asynchronous fallback preparation fails", async () => {
        const { scene, startup } = fakeScene();
        lite.loadCubeTexture.mockRejectedValueOnce(new Error("fallback failed"));
        const failed = new SSRRenderingPipeline("failed", scene);
        failed.environmentTexture = new CubeTexture("/sky/failure");

        await expect(startup[0]!()).rejects.toThrow("fallback failed");
        expect(scene._ssrOutputOwner).toBeNull();
        expect(scene.postProcessRenderPipelineManager._getPipeline("failed")).toBeUndefined();

        const replacement = new SSRRenderingPipeline("replacement", scene);
        await expect(startup[1]!()).resolves.toBeUndefined();
        expect(scene._ssrOutputOwner).toBe(replacement);
        expect(lite.original.executionEnabled).toBe(false);
    });

    it("rejects a pending GlowLayer before either output graph is installed", () => {
        const { scene, startup } = fakeScene();
        const glow = new GlowLayer("glow", scene);

        expect(() => new SSRRenderingPipeline("ssr", scene)).toThrow(/share a scene output/);
        expect(startup).toHaveLength(1);
        expect(lite.tasks).toEqual([lite.original]);
        glow.dispose();
    });

    it("reserves scene output for an explicit Glow target or resolve", () => {
        const { scene } = fakeScene();
        const direct = new GlowLayer("direct", scene, { afterTask: lite.original as never, targetTexture: lite.surface as never });

        expect(() => new SSRRenderingPipeline("ssr", scene)).toThrow(/share a scene output/);
        direct.dispose();

        const resolved = new GlowLayer("resolved", scene, { afterTask: lite.original as never, targetTexture: {} as never, resolveTexture: lite.surface as never });
        expect(() => new SSRRenderingPipeline("ssr-resolved", scene)).toThrow(/share a scene output/);
        resolved.dispose();
    });

    it("installs SSR after a failed Glow initialization releases output ownership", async () => {
        const { scene, startup } = fakeScene();
        lite.createGlowPostProcessTask.mockImplementationOnce(() => {
            throw new Error("unsupported destination");
        });
        new GlowLayer("glow", scene, { mainTextureType: 1 });
        await expect(startup[0]!()).rejects.toThrow("unsupported destination");

        new SSRRenderingPipeline("ssr", scene);
        await expect(startup[1]!()).resolves.toBeUndefined();
        expect(lite.original.executionEnabled).toBe(false);
        expect(lite.tasks).toContain(lite.geometry);
    });

    it("rejects a working GlowLayer without changing its graph", async () => {
        const { scene, startup } = fakeScene(true);
        const glow = new GlowLayer("glow", scene);
        await startup[0]!();
        expect(lite.tasks).toEqual([lite.original, lite.glow]);

        expect(() => new SSRRenderingPipeline("ssr", scene)).toThrow(/share a scene output/);
        expect(lite.tasks).toEqual([lite.original, lite.glow]);
        expect(lite.original.executionEnabled).toBe(true);
        glow.dispose();
    });

    it("checks native transmission after a pre-start transmissive scene is registered", async () => {
        const { scene, startup, engine } = fakeScene();
        const nativeEngineState = {
            canvas: { width: 4, height: 4 },
            format: "bgra8unorm",
            msaaSamples: 1,
            _device: { createBuffer: vi.fn(() => ({ destroy: vi.fn() })) },
            scRT: {
                _descriptor: { format: "bgra8unorm", samples: 1, size: { width: 4, height: 4 } },
                _colorTexture: null,
                _colorView: {},
                _depthTexture: null,
                _depthView: null,
                _width: 4,
                _height: 4,
            },
        };
        const nativeEngine = Object.assign(nativeEngineState, { engine: nativeEngineState }) as unknown as EngineContext & SurfaceContext;
        const nativeScene = createSceneContext(nativeEngine);
        const glass = createPbrMaterial();
        setPbrTransmission(glass, { intensity: 1 });
        expect(glass._transmissive).toBe(true);
        nativeScene.meshes.push({ material: glass } as Mesh);
        Object.assign(scene, { _lite: nativeScene });
        Object.assign(engine, { _lite: nativeEngine });
        lite.registerScene.mockImplementationOnce(async (registered: unknown) => {
            const registeredScene = registered as SceneContext;
            expect(registeredScene.meshes).toContainEqual(expect.objectContaining({ material: glass }));
            enableSceneTransmission(registeredScene, nativeEngine);
            (lite.tasks as unknown as Task[]).splice(0, lite.tasks.length, ...registeredScene._frameGraph._tasks);
        });
        new SSRRenderingPipeline("ssr", scene);

        await lite.registerScene(nativeScene);
        const original = nativeScene.defaultRenderTask!;
        const transmissionPresent = nativeScene._frameGraph._tasks.find((task) => task.name === "transmission-image-processing");
        expect(typeof (original as typeof original & { _executeWithTransmission?: unknown })._executeWithTransmission).toBe("function");
        expect(transmissionPresent).toBeDefined();
        await expect(startup[0]!()).rejects.toThrow(/transmission-owned forward producer/);
        expect(lite.tasks).toContain(original);
        expect(lite.tasks).toContain(transmissionPresent);
        expect(original.executionEnabled).not.toBe(false);
    });

    it("rejects camera changes made while replacement tasks preload", async () => {
        const { scene, startup } = fakeScene(true);
        let release!: () => void;
        lite.geometry._preload.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        const initialization = startup[0]!();
        await Promise.resolve();
        pipeline.removeCamera(pipeline.cameras[0]!);
        pipeline.addCamera({} as Camera);
        release();

        await expect(initialization).rejects.toThrow(/camera attachment changed/);
    });

    it("allows the recorded camera to detach and reattach", async () => {
        const { scene, startup } = fakeScene();
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        await startup[0]!();
        const camera = pipeline.cameras[0]!;

        pipeline.removeCamera(camera);
        expect(() => pipeline.addCamera(camera)).not.toThrow();
        expect(pipeline.cameras).toEqual([camera]);
    });

    it("records the camera attached when pre-start installation begins", async () => {
        const { scene, startup } = fakeScene();
        const cameraA = scene.cameras[0]!;
        const cameraB = { _lite: {} } as unknown as Camera;
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        pipeline.removeCamera(cameraA);
        pipeline.addCamera(cameraB);
        scene.activeCamera = cameraB;

        await expect(startup[0]!()).resolves.toBeUndefined();
        expect(lite.createGeometryRendererTask).toHaveBeenCalledWith(
            expect.objectContaining({ camera: (cameraB as unknown as { _lite: unknown })._lite }),
            expect.anything(),
            expect.anything()
        );
        expect(pipeline.cameras).toEqual([cameraB]);
    });

    it("falls back to the original producer while disabled, detached, inactive, or fogged", async () => {
        const { scene, startup, flush } = fakeScene();
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        await startup[0]!();

        pipeline.isEnabled = false;
        expect(lite.original.executionEnabled).toBe(true);
        expect(lite.geometry.executionEnabled).toBe(false);

        pipeline.isEnabled = true;
        scene.activeCamera = {} as Camera;
        flush();
        expect(lite.original.executionEnabled).toBe(true);

        scene.activeCamera = pipeline.cameras[0]!;
        scene.fogMode = 1;
        flush();
        expect(lite.original.executionEnabled).toBe(true);

        scene.fogMode = 0;
        flush();
        expect(lite.original.executionEnabled).toBe(false);
    });

    it("keeps SSR active and delegates uncovered pixels to the display-space clear", async () => {
        const { scene, startup, flush } = fakeScene();
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        await startup[0]!();

        expect(lite.original.executionEnabled).toBe(false);
        scene._lite.clearColor = { r: 0, g: 0, b: 0, a: 1 };
        scene._lite.imageProcessing = { exposure: 1, contrast: 0.5, toneMappingEnabled: false };
        flush();
        expect(lite.original.executionEnabled).toBe(false);
        const imageConfig = vi.mocked((await import("babylon-lite")).createCoverageAwareImageProcessingTask).mock.calls[0]![0];
        expect(imageConfig).toMatchObject({ source: lite.composite.outputTexture, coverageDepth: lite.geometry.geometryDepthTexture });
        expect(pipeline.isReady()).toBe(true);
    });

    it("rejects unsupported per-effect toggles and duplicate registry ownership", () => {
        const { scene } = fakeScene();
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        expect(() => pipeline._disableEffect(pipeline.SSRBlurRenderEffect, scene.cameras)).toThrow(/atomic/);

        (scene.postProcessRenderPipelineManager._getPipeline as ReturnType<typeof vi.fn>).mockReturnValue(pipeline);
        expect(() => new SSRRenderingPipeline("ssr", scene)).toThrow(/already registered/);
    });

    it("reserves one installed SSR output owner per scene regardless of pipeline name", async () => {
        const { scene, startup } = fakeScene();
        const first = new SSRRenderingPipeline("first", scene);
        await startup[0]!();
        const installedTasks = [...lite.tasks];
        expect(() => new SSRRenderingPipeline("second", scene)).toThrow(/cannot share a scene output/);
        expect(scene._ssrOutputOwner).toBe(first);
        expect(scene.postProcessRenderPipelineManager._getPipeline("first")).toBe(first);
        expect(scene.postProcessRenderPipelineManager._getPipeline("second")).toBeUndefined();
        expect(lite.tasks).toEqual(installedTasks);
        first.dispose();
        expect(() => new SSRRenderingPipeline("second", scene)).not.toThrow();
    });

    it("rejects a pipeline-local .env fallback instead of treating it as six cube faces", async () => {
        const { scene, startup } = fakeScene();
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        pipeline.environmentTexture = new CubeTexture("environment.env?cache=1");

        await expect(startup[0]!()).rejects.toThrow(/pipeline-local SSR fallback/);
        expect(lite.original.executionEnabled).toBe(true);
    });

    it.each([
        ["HDR", new HDRCubeTexture("environment.hdr")],
        ["cache-busted ENV", new CubeTexture("environment.env?cache=1#revision")],
        ["cache-busted DDS", new CubeTexture("environment.dds?cache=1#revision")],
    ])("reuses the scene-owned %s environment and forwards its rotation", async (_kind, environment) => {
        const { scene, startup, flush } = fakeScene();
        const loadedEnvironment = {};
        environment.rotationY = 0.75;
        scene.environmentTexture = environment;
        scene._lite._envTextures = loadedEnvironment as never;
        (scene._hasLoadedEnvironment as ReturnType<typeof vi.fn>).mockReturnValue(true);
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        pipeline.environmentTexture = environment;

        await startup[0]!();

        expect(lite.reflections.environment).toBe(loadedEnvironment);
        expect(lite.reflections.environmentRotationY).toBe(0.75);
        expect(lite.loadCubeTexture).not.toHaveBeenCalled();
        environment.rotationY = 1.25;
        flush();
        expect(lite.reflections.environmentRotationY).toBe(1.25);
    });

    it("waits for the final A resource instead of binding B during an A-to-B-to-A scene load", async () => {
        const { scene, startup } = fakeScene();
        const environmentA = new CubeTexture("a.env");
        const environmentB = new CubeTexture("b.env");
        const resourcesA1 = { revision: "a1" };
        const resourcesB = { revision: "b" };
        const resourcesA2 = { revision: "a2" };
        let releaseA1!: () => void;
        let releaseB!: () => void;
        let releaseA2!: () => void;
        lite.loadEnvironment
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        releaseA1 = () => {
                            scene._lite._envTextures = resourcesA1 as never;
                            resolve(resourcesA1);
                        };
                    })
            )
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        releaseB = () => {
                            scene._lite._envTextures = resourcesB as never;
                            resolve(resourcesB);
                        };
                    })
            )
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        releaseA2 = () => {
                            scene._lite._envTextures = resourcesA2 as never;
                            resolve(resourcesA2);
                        };
                    })
            );
        Object.assign(scene, {
            _envTexture: null,
            _environmentLoaded: false,
            _loadedEnvironmentTexture: null,
            _loadedEnvironmentResources: undefined,
            _environmentLoadTexture: null,
            _environmentLoadPromise: null,
            _environmentLoadRevision: 0,
            _environmentConfigRevision: 0,
            _environmentLoadConfigRevision: -1,
            _loadedEnvironmentConfigRevision: -1,
            _brdfTexture: null,
            _brdfTextureSource: null,
            _defaultEnvOptions: null,
        });
        delete (scene as unknown as { environmentTexture?: unknown }).environmentTexture;
        delete (scene as unknown as { _hasLoadedEnvironment?: unknown })._hasLoadedEnvironment;
        delete (scene as unknown as { _getEnvironmentConfigRevision?: unknown })._getEnvironmentConfigRevision;
        delete (scene as unknown as { _loadPendingEnvironment?: unknown })._loadPendingEnvironment;
        scene._lite._frameGraph = { _tasks: [] } as never;
        Object.setPrototypeOf(scene, Scene.prototype);

        scene.environmentTexture = environmentA;
        const firstA = scene._loadPendingEnvironment();
        await vi.waitFor(() => expect(releaseA1).toBeTypeOf("function"));
        scene.environmentTexture = environmentB;
        const loadB = scene._loadPendingEnvironment();
        scene.environmentTexture = environmentA;
        const finalA = scene._loadPendingEnvironment();
        releaseA1();
        await firstA;
        await vi.waitFor(() => expect(releaseB).toBeTypeOf("function"));
        releaseB();
        await loadB;
        await vi.waitFor(() => expect(releaseA2).toBeTypeOf("function"));
        expect(scene._lite._envTextures).toBe(resourcesB);

        const pipeline = new SSRRenderingPipeline("ssr", scene);
        pipeline.environmentTexture = environmentA;
        const initializing = startup[0]!();
        await Promise.resolve();
        expect(lite.original.executionEnabled).toBe(true);
        expect(lite.reflections.environment).not.toBe(resourcesB);

        releaseA2();
        await finalA;
        await initializing;
        expect(lite.reflections.environment).toBe(resourcesA2);
        expect(pipeline.isReady()).toBe(true);
    });

    it("waits for a superseding scene BRDF load after the obsolete request rejects", async () => {
        const { scene, startup } = fakeScene();
        const environment = new CubeTexture("environment.env");
        const updatedResources = { revision: 2 };
        let reject!: () => void;
        lite.loadEnvironment
            .mockImplementationOnce(
                () =>
                    new Promise((_resolve, rejectLoad) => {
                        reject = () => rejectLoad(new Error("obsolete BRDF load failed"));
                    })
            )
            .mockImplementationOnce(async () => {
                scene._lite._envTextures = updatedResources as never;
                return updatedResources;
            });
        Object.assign(scene, {
            _envTexture: null,
            _environmentLoaded: false,
            _loadedEnvironmentTexture: null,
            _loadedEnvironmentResources: undefined,
            _environmentLoadTexture: null,
            _environmentLoadPromise: null,
            _environmentLoadRevision: 0,
            _environmentConfigRevision: 0,
            _environmentLoadConfigRevision: -1,
            _loadedEnvironmentConfigRevision: -1,
            _brdfTexture: null,
            _brdfTextureSource: null,
            _defaultEnvOptions: null,
        });
        delete (scene as unknown as { environmentTexture?: unknown }).environmentTexture;
        delete (scene as unknown as { _hasLoadedEnvironment?: unknown })._hasLoadedEnvironment;
        delete (scene as unknown as { _getEnvironmentConfigRevision?: unknown })._getEnvironmentConfigRevision;
        delete (scene as unknown as { _loadPendingEnvironment?: unknown })._loadPendingEnvironment;
        scene._lite._frameGraph = { _tasks: [] } as never;
        Object.setPrototypeOf(scene, Scene.prototype);
        scene.environmentTexture = environment;
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        pipeline.environmentTexture = environment;
        const initializing = startup[0]!();
        await vi.waitFor(() => expect(reject).toBeTypeOf("function"));

        scene.environmentBRDFTexture = { name: "updated-brdf.png" } as never;
        reject();
        await initializing;

        expect(lite.loadEnvironment).toHaveBeenCalledTimes(2);
        expect(lite.loadEnvironment.mock.calls[1]![2]).toEqual(expect.objectContaining({ brdfUrl: "updated-brdf.png" }));
        expect(lite.reflections.environment).toBe(updatedResources);
        expect(pipeline.isReady()).toBe(true);
    });

    it("does not retry a superseded scene environment load after the SSR request is canceled", async () => {
        const { scene, startup } = fakeScene();
        const environment = new CubeTexture("environment.env");
        let release!: () => void;
        lite.loadEnvironment.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = () => resolve({});
                })
        );
        Object.assign(scene, {
            _envTexture: null,
            _environmentLoaded: false,
            _loadedEnvironmentTexture: null,
            _loadedEnvironmentResources: undefined,
            _environmentLoadTexture: null,
            _environmentLoadPromise: null,
            _environmentLoadRevision: 0,
            _environmentConfigRevision: 0,
            _environmentLoadConfigRevision: -1,
            _loadedEnvironmentConfigRevision: -1,
            _brdfTexture: null,
            _brdfTextureSource: null,
            _defaultEnvOptions: null,
        });
        delete (scene as unknown as { environmentTexture?: unknown }).environmentTexture;
        delete (scene as unknown as { _hasLoadedEnvironment?: unknown })._hasLoadedEnvironment;
        delete (scene as unknown as { _getEnvironmentConfigRevision?: unknown })._getEnvironmentConfigRevision;
        delete (scene as unknown as { _loadPendingEnvironment?: unknown })._loadPendingEnvironment;
        scene._lite._frameGraph = { _tasks: [] } as never;
        Object.setPrototypeOf(scene, Scene.prototype);
        scene.environmentTexture = environment;
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        pipeline.environmentTexture = environment;
        const initializing = startup[0]!();
        await vi.waitFor(() => expect(release).toBeTypeOf("function"));

        scene.environmentBRDFTexture = { name: "updated-brdf.png" } as never;
        pipeline.dispose();
        release();
        await initializing;

        expect(lite.loadEnvironment).toHaveBeenCalledTimes(1);
        expect(pipeline.isReady()).toBe(false);
    });

    it("updates and releases pipeline-owned fallback environments by revision", async () => {
        const { scene, startup } = fakeScene(true);
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        pipeline.environmentTexture = new CubeTexture("/sky/day");
        await startup[0]!();
        const first = lite.prefilterCubeTexture.mock.results[0]!.value;

        pipeline.environmentTexture = new CubeTexture("/sky/night");
        await startup[1]!();

        expect(lite.reflections.environment).toBe(lite.prefilterCubeTexture.mock.results[1]!.value);
        expect(lite.disposePrefilteredCubeTexture).toHaveBeenCalledWith(first);
    });

    it("keeps the installed cubemap rotation while a replacement loads or fails", async () => {
        const { scene, startup, flush } = fakeScene(true);
        const firstTexture = new CubeTexture("/sky/day");
        firstTexture.rotationY = 0.25;
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        pipeline.environmentTexture = firstTexture;
        await startup[0]!();

        const replacement = new CubeTexture("/sky/night");
        replacement.rotationY = 1.5;
        let reject!: (reason: Error) => void;
        lite.loadCubeTexture.mockImplementationOnce(() => new Promise((_, fail) => (reject = fail)));
        pipeline.environmentTexture = replacement;
        const replacing = startup[1]!();
        await vi.waitFor(() => expect(reject).toBeTypeOf("function"));
        flush();
        expect(lite.reflections.environmentRotationY).toBe(0.25);

        reject(new Error("replacement failed"));
        await expect(replacing).rejects.toThrow("replacement failed");
        flush();
        expect(lite.reflections.environmentRotationY).toBe(0.25);
    });
});
