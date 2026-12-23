import { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import { Constants } from "@babylonjs/core/Engines/constants";
import { WebGPUEngine } from "@babylonjs/core/Engines/webgpuEngine";
import "@babylonjs/core/Engines/WebGPU/Extensions/engine.multiRender";
import { ImageProcessingConfiguration } from "@babylonjs/core/Materials/imageProcessingConfiguration";
import { PBRMaterial } from "@babylonjs/core/Materials/PBR/pbrMaterial";
import { CubeTexture } from "@babylonjs/core/Materials/Textures/cubeTexture";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { CreateBox } from "@babylonjs/core/Meshes/Builders/boxBuilder";
import { SSAO2RenderingPipeline } from "@babylonjs/core/PostProcesses/RenderPipeline/Pipelines/ssao2RenderingPipeline";
import { TAARenderingPipeline } from "@babylonjs/core/PostProcesses/RenderPipeline/Pipelines/taaRenderingPipeline";
import "@babylonjs/core/PostProcesses/RenderPipeline/postProcessRenderPipelineManagerSceneComponent";
import { Scene } from "@babylonjs/core/scene";
import { accumulationFrames, environmentUrl, setupScene367Page, trim, wall } from "../shared/scene367-ssao-taa.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const { canvas, ssao, taa, markReady } = setupScene367Page("scene367.html", "Babylon Lite");
    const engine = new WebGPUEngine(canvas, { antialias: false });
    await engine.initAsync();
    engine.setHardwareScalingLevel(2);
    engine.displayLoadingUI = () => {};
    const scene = new Scene(engine);
    scene.clearColor = new Color4(0, 0, 0, 1);
    const camera = new FreeCamera("camera", new Vector3(0, 0, -4), scene);
    camera.setTarget(Vector3.Zero());
    camera.minZ = 0.1;
    camera.maxZ = 20;

    for (const { gray, size, z, angle } of [wall, trim]) {
        const mesh = CreateBox("geometry", { width: size[0], height: size[1], depth: size[2] }, scene);
        mesh.position.z = z;
        mesh.rotation.z = angle;
        const material = new PBRMaterial("paint", scene);
        material.albedoColor = new Color3(gray, gray, gray);
        material.metallic = 0;
        material.roughness = 0.9;
        mesh.material = material;
    }

    scene.environmentTexture = CubeTexture.CreateFromPrefilteredData(environmentUrl, scene);
    scene.imageProcessingConfiguration.toneMappingEnabled = true;
    scene.imageProcessingConfiguration.toneMappingType = ImageProcessingConfiguration.TONEMAPPING_STANDARD;
    scene.imageProcessingConfiguration.exposure = 0.8;
    scene.imageProcessingConfiguration.contrast = 1.2;

    if (ssao) {
        // SSAO2 builds its kernel and noise texture with Math.random.
        const random = Math.random;
        let seed = 321;
        Math.random = () => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed / 4294967296;
        };
        try {
            const ao = new SSAO2RenderingPipeline("ssao", scene, { ssaoRatio: 1, blurRatio: 1 }, [camera], false, Constants.TEXTURETYPE_HALF_FLOAT);
            // Match the width of Lite's contact shadow, not its XeGTAO radius.
            ao.radius = 0.28;
            ao.bilateralSamples = 8;
            ao.totalStrength = 1.5;
            ao.samples = 16;
        } finally {
            Math.random = random;
        }
    }
    if (taa) {
        // Attach after SSAO2 so TAA accumulates the composited ambient occlusion.
        const pipeline = new TAARenderingPipeline("taa", scene, [camera], Constants.TEXTURETYPE_HALF_FLOAT);
        pipeline.samples = 8;
        pipeline.factor = 0.05;
    }

    await scene.whenReadyAsync();
    let frames = 0;
    engine.runRenderLoop(() => {
        scene.render();
        if (++frames === accumulationFrames) {
            engine.stopRenderLoop();
            markReady(initStart);
        }
    });
}

main().catch((error: unknown) => {
    console.error(error);
    document.getElementById("renderCanvas")!.dataset.error = error instanceof Error ? error.message : String(error);
});
