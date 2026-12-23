import { ArcRotateCamera } from "@babylonjs/core/Cameras/arcRotateCamera";
import { WebGPUEngine } from "@babylonjs/core/Engines/webgpuEngine";
import { Color4 } from "@babylonjs/core/Maths/math.color";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { Scene } from "@babylonjs/core/scene";
import { ImportMeshAsync } from "@babylonjs/core/Loading/sceneLoader";
import "@babylonjs/loaders/glTF";

const ASSET = "https://raw.githubusercontent.com/BabylonJS/Assets/a45d9d3fed7de80bd001e2a1fd54f6fe4651ae23/splats/gltf/KHR_gaussian_splatting_compression_spz_2/hornedlizard.glb";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = new WebGPUEngine(canvas, { antialias: true, adaptToDeviceRatio: true });
    await engine.initAsync();
    engine.displayLoadingUI = () => {};
    const scene = new Scene(engine);
    scene.clearColor = new Color4(0, 0, 0, 1);
    const camera = new ArcRotateCamera("camera", 4.6, 0.956, 3, new Vector3(0, -0.2, 0.2), scene);
    camera.minZ = 0.001;
    camera.maxZ = 1000;
    camera.attachControl(canvas, true);

    const result = await ImportMeshAsync(ASSET, scene, {
        pluginOptions: {
            gltf: {
                extensionOptions: {
                    KHR_gaussian_splatting_compression_spz_2: { spzLibraryUrl: undefined },
                    KHR_gaussian_splatting_compression_spz: { spzLibraryUrl: undefined },
                },
            },
        },
    });
    const splat = result.meshes.find((mesh) => mesh.getClassName() === "GaussianSplattingMesh");
    if (!splat) {
        throw new Error("Scene 375: missing Babylon.js GaussianSplattingMesh");
    }
    await scene.whenReadyAsync();
    engine.runRenderLoop(() => scene.render());
    window.addEventListener("resize", () => engine.resize());
    const start = performance.now();
    while ((splat as unknown as { _canPostToWorker: boolean })._canPostToWorker !== true) {
        if (performance.now() - start > 10000) {
            throw new Error("Scene 375: Babylon.js splat sort timed out");
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 16));
    }
    await new Promise<void>((resolve) => scene.onAfterRenderObservable.addOnce(() => resolve()));
    canvas.dataset.initMs = String(performance.now() - initStart);
    canvas.dataset.ready = "true";
}

main().catch(console.error);
