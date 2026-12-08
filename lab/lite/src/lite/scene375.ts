import { addToScene, attachControl, createArcRotateCamera, createEngine, createSceneContext, enableGltfSpzCompression, loadGltf, registerScene, startEngine } from "babylon-lite";

const ASSET = "https://raw.githubusercontent.com/BabylonJS/Assets/a45d9d3fed7de80bd001e2a1fd54f6fe4651ae23/splats/gltf/KHR_gaussian_splatting_compression_spz_2/hornedlizard.glb";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);
    scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
    const camera = createArcRotateCamera(4.6, 0.956, 3, { x: 0, y: -0.2, z: 0.2 });
    camera.nearPlane = 0.001;
    camera.farPlane = 1000;
    scene.camera = camera;
    attachControl(camera, canvas, scene);

    enableGltfSpzCompression();
    const container = await loadGltf(engine, ASSET);
    addToScene(scene, container);
    const splats = await Promise.all(container._gaussianSplats ?? []);
    if (splats.length !== 1 || splats[0]!.vertexCount !== 786233 || splats[0]!.shDegree !== 3) {
        throw new Error("Scene 375: expected the complete degree-three horned-lizard cloud");
    }

    await registerScene(scene);
    await startEngine(engine);
    await Promise.all(splats.map((mesh) => mesh.firstSortReady));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    canvas.dataset.splatCount = String(splats[0]!.vertexCount);
    canvas.dataset.shDegree = String(splats[0]!.shDegree);
    canvas.dataset.drawCalls = String(engine.drawCallCount);
    canvas.dataset.initMs = String(performance.now() - initStart);
    canvas.dataset.ready = "true";
}

main().catch(console.error);
