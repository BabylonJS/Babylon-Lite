import {
    addTask,
    addToScene,
    createBox,
    createCopyToTextureTask,
    createEngine,
    createFreeCamera,
    createGeometryRendererTask,
    createPbrMaterial,
    createRenderTarget,
    createRenderTask,
    createSceneContext,
    createSsaoTask,
    createTaaPostProcessTask,
    enablePbrSsao,
    enableSsaoTaa,
    GeometryTextureType,
    loadEnvironment,
    onBeforeRender,
    registerScene,
    startEngine,
    stopEngine,
    waitForGpuIdle,
} from "babylon-lite";
import { accumulationFrames, environmentUrl, ssaoRadius, trim, wall, setupScene367Page } from "../shared/scene367-ssao-taa.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const { canvas, ssao, taa, markReady } = setupScene367Page("babylon-ref-scene367.html", "Babylon.js reference");

    // Display each render pixel at twice its size so the edge is easy to inspect.
    const engine = await createEngine(canvas, { msaaSamples: 1, maxDevicePixelRatio: 0.5 });
    const scene = createSceneContext(engine, { defaultRenderTask: false });
    scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
    const camera = createFreeCamera({ x: 0, y: 0, z: -4 }, { x: 0, y: 0, z: 0 });
    camera.nearPlane = 0.1;
    camera.farPlane = 20;
    scene.camera = camera;

    for (const { gray, size, z, angle } of [wall, trim]) {
        const mesh = createBox(engine);
        mesh.material = createPbrMaterial({ baseColorFactor: [gray, gray, gray, 1], metallicFactor: 0, roughnessFactor: 0.9 });
        mesh.scaling.set(size[0], size[1], size[2]);
        mesh.position.z = z;
        mesh.rotation.z = angle;
        addToScene(scene, mesh);
    }

    await loadEnvironment(scene, environmentUrl, { brdfUrl: "/brdf-lut.png", skipSkybox: true, skipGround: true });

    let linkAo: ((taaTask: ReturnType<typeof createTaaPostProcessTask>) => void) | undefined;
    if (ssao) {
        const geometry = createGeometryRendererTask({ name: "ssao-geometry", samples: 1, textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }] }, engine, scene);
        const ao = createSsaoTask({ depthTexture: geometry.geometryDepthTexture, normalTexture: geometry.geometryViewNormalTexture!, camera, radius: ssaoRadius }, engine, scene);
        await enablePbrSsao(scene, ao);
        addTask(scene, geometry);
        addTask(scene, ao);
        linkAo = (taaTask) => enableSsaoTaa(ao, geometry, taaTask);
    }

    const colorTarget = createRenderTarget({ lbl: "scene-color", format: engine.format, dFormat: "depth32float", samples: 1, size: engine });
    const color = createRenderTask({ name: "scene-color", rt: colorTarget, clr: true }, engine, scene);
    addTask(scene, color);
    if (taa) {
        const taaTask = createTaaPostProcessTask({ sourceTexture: colorTarget, sourceRenderTask: color, targetTexture: engine.scRT }, engine, scene);
        addTask(scene, taaTask);
        linkAo?.(taaTask);
    } else {
        addTask(scene, createCopyToTextureTask({ name: "present", sourceTexture: colorTarget, targetTexture: engine.scRT }, engine, scene));
    }

    let frames = 0;
    onBeforeRender(scene, () => {
        if (++frames === accumulationFrames) {
            stopEngine(engine);
            requestAnimationFrame(() => {
                canvas.dataset.drawCalls = String(engine.drawCallCount);
                markReady(initStart);
            });
        }
    });
    await registerScene(scene);
    await startEngine(engine);
    // All runtime chunks have been loaded by the first completed frame; parity still waits for convergence.
    await waitForGpuIdle(engine);
    canvas.dataset.bundleReady = "true";
}

main().catch((error: unknown) => {
    console.error(error);
    document.getElementById("renderCanvas")!.dataset.error = error instanceof Error ? error.message : String(error);
});
