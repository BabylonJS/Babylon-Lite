import { beforeEach, describe, expect, it, vi } from "vitest";

const lite = vi.hoisted(() => {
    const task = (name: string) => ({ name, _passes: [], record: vi.fn(), dispose: vi.fn(), engine: {}, enabled: true });
    const original = task("original");
    const color = {};
    const target = { rt: color };
    const geometry = {
        ...task("geometry"),
        geometryDepthTexture: {},
        geometryViewNormalTexture: {},
        geometryReflectivityTexture: {},
        geometryEnvironmentSpecularTexture: {},
    };
    const depth = task("depth");
    const reflections = { ...task("reflections"), maxDistance: 0, maxSteps: 0, thickness: 0, minReflectance: 0, roughnessBlur: 0, edgeFade: 0 };
    const composite = { ...task("composite"), outputTexture: {}, strength: 0 };
    const image = task("image");
    return {
        original,
        target,
        geometry,
        depth,
        reflections,
        composite,
        image,
        addTask: vi.fn(),
        removeTask: vi.fn(),
        buildFrameGraphTask: vi.fn(),
        disposeRenderTargetTexture: vi.fn(),
    };
});

vi.mock("babylon-lite", async (importOriginal) => ({
    ...(await importOriginal<typeof import("babylon-lite")>()),
    addTask: lite.addTask,
    removeTask: lite.removeTask,
    buildFrameGraphTask: lite.buildFrameGraphTask,
    getFrameGraph: vi.fn(() => ({})),
    getFrameGraphTasks: vi.fn(() => [lite.original]),
    createSurfaceRenderTargetTexture: vi.fn(() => lite.target),
    disposeRenderTargetTexture: lite.disposeRenderTargetTexture,
    createEnvironmentSpecularTextureDescription: vi.fn(() => ({ type: 12 })),
    createGeometryRendererTask: vi.fn(() => lite.geometry),
    createDepthPyramid: vi.fn(() => ({})),
    createDepthPyramidTask: vi.fn(() => lite.depth),
    createScreenSpaceReflectionTask: vi.fn(() => lite.reflections),
    createScreenSpaceReflectionCompositeTask: vi.fn(() => lite.composite),
    createImageProcessingTask: vi.fn(() => lite.image),
}));

import { SSRRenderingPipeline, SSRRenderingPipelineParse } from "../src/post-processes/ssr-rendering-pipeline";
import type { Camera } from "../src/cameras/cameras";
import type { Scene } from "../src/scene/scene";
import type { CubeTexture } from "../src/textures/textures";

function fakeScene(started = false): { scene: Scene; startup: Array<() => Promise<void>>; engine: { _startupComplete: boolean } } {
    const camera = {} as Camera;
    const startup: Array<() => Promise<void>> = [];
    const engine = {
        _headless: false,
        _startupComplete: started,
        _lite: {},
        _registerStartupWork: vi.fn((work: () => Promise<void>) => startup.push(work)),
        _registerLateWork: vi.fn((work: () => Promise<void>) => startup.push(work)),
    };
    const scene = {
        activeCamera: camera,
        cameras: [camera],
        environmentTexture: null,
        _lite: { defaultRenderTask: lite.original, clearColor: {}, _envTextures: undefined },
        getEngine: () => engine,
        postProcessRenderPipelineManager: {
            addPipeline: vi.fn(),
            removePipeline: vi.fn(),
        },
    } as unknown as Scene;
    return { scene, startup, engine };
}

describe("SSRRenderingPipeline", () => {
    beforeEach(() => vi.clearAllMocks());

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
        const pipeline = SSRRenderingPipelineParse({ _name: "parsed", thickness: 0.25, maxDistance: 42, useFresnel: true }, fakeScene().scene);
        expect(pipeline.name).toBe("parsed");
        expect(pipeline.thickness).toBe(0.25);
        expect(pipeline.maxDistance).toBe(42);
        expect(pipeline.useFresnel).toBe(true);
    });

    it("builds the native task chain and restores a live default task on disposal", async () => {
        const { scene, startup, engine } = fakeScene();
        const pipeline = new SSRRenderingPipeline("ssr", scene);

        expect(startup).toHaveLength(1);
        await startup[0]!();

        expect(lite.removeTask).toHaveBeenCalledWith(scene._lite, lite.original);
        expect(lite.addTask).toHaveBeenCalledTimes(5);
        expect(pipeline.isReady()).toBe(true);

        engine._startupComplete = true;
        pipeline.dispose();

        expect(lite.disposeRenderTargetTexture).toHaveBeenCalledWith(lite.target);
        expect(lite.addTask).toHaveBeenLastCalledWith(scene._lite, lite.original);
        expect(lite.buildFrameGraphTask).toHaveBeenCalledWith(expect.anything(), lite.original);
    });

    it("records every task when constructed after engine startup", async () => {
        const { scene, startup } = fakeScene(true);
        new SSRRenderingPipeline("ssr", scene);

        expect(startup).toHaveLength(1);
        await startup[0]!();

        expect(lite.buildFrameGraphTask).toHaveBeenCalledTimes(5);
    });

    it("rejects a pipeline-local .env fallback instead of treating it as six cube faces", async () => {
        const { scene, startup } = fakeScene();
        const pipeline = new SSRRenderingPipeline("ssr", scene);
        pipeline.environmentTexture = { url: "environment.env" } as CubeTexture;

        await expect(startup[0]!()).rejects.toThrow(/pipeline-local SSR fallback/);
        expect(lite.addTask).toHaveBeenLastCalledWith(scene._lite, lite.original);
    });
});
