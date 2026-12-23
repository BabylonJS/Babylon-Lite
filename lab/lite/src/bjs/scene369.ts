// Scene 369 reference: Playground #PIZ1GK#1116 (SSRRenderingPipeline on Hill Valley), set to match Babylon Lite's scene:
// mirror reflections (no roughness jitter, no blur), a constant thickness instead of the back-depth automatic one, the
// sky cube as the miss fallback, Fresnel-weighted reflections, and an additive combine (the pipeline lerps the color
// toward the reflection; Lite adds the reflection on top, like HDRP). No FXAA and no canvas MSAA.
import { WebGPUEngine } from "@babylonjs/core/Engines/webgpuEngine";
import { ShaderStore } from "@babylonjs/core/Engines/shaderStore";
import { Constants } from "@babylonjs/core/Engines/constants";
import "@babylonjs/core/Loading/loadingScreen";
import "@babylonjs/core/Loading/Plugins/babylonFileLoader";
import { SceneLoader } from "@babylonjs/core/Loading/sceneLoader";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { SSRRenderingPipeline } from "@babylonjs/core/PostProcesses/RenderPipeline/Pipelines/ssrRenderingPipeline";
import "@babylonjs/core/ShadersWGSL/screenSpaceReflection2.fragment";
import type { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import type { CubeTexture } from "@babylonjs/core/Materials/Textures/cubeTexture";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Scene } from "@babylonjs/core/scene";
import "@babylonjs/core/Rendering/geometryBufferRendererSceneComponent";
import "@babylonjs/core/Rendering/prePassRendererSceneComponent";
import "@babylonjs/core/PostProcesses/RenderPipeline/postProcessRenderPipelineManagerSceneComponent";
import "@babylonjs/core/Engines/WebGPU/Extensions/engine.multiRender";

/** Make the unblurred SSR pass add the Fresnel-weighted reflection instead of lerping the color toward it. */
function makeSsrCombineAdditive(): void {
    const name = "screenSpaceReflection2PixelShader";
    const lerp = "var colorMultiplier: vec3f=1.0-reflectionMultiplier;";
    const source = ShaderStore.ShadersStoreWGSL[name];
    if (!source?.includes(lerp)) {
        throw new Error(`Babylon.js's ${name} WGSL changed: cannot make its combine additive.`);
    }
    ShaderStore.ShadersStoreWGSL[name] = source.replace(lerp, "var colorMultiplier: vec3f=vec3f(1.0);");
}

(async function () {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    makeSsrCombineAdditive();
    const engine = new WebGPUEngine(canvas, { antialias: false, adaptToDeviceRatio: false });
    await engine.initAsync();
    engine.displayLoadingUI = function () {};

    const scene = new Scene(engine);
    scene.skipPointerMovePicking = true;
    await SceneLoader.AppendAsync("https://www.babylonjs.com/Scenes/hillvalley/", "HillValley.babylon", scene);
    const camera = scene.activeCamera as FreeCamera;
    camera.position.set(-26.695675321687403, 2.7769661153192278, 21.145217983348115);
    camera.setTarget(new Vector3(-27.038161178180832, 2.7243780642457263, 20.20716786084526));
    scene.getMeshByName("Fils001")!.material!.backFaceCulling = false;
    // Babylon Lite's StandardMaterial writes no depth for alpha-blended surfaces (opacity texture or alpha < 1), so its
    // rays cannot hit them; the power lines would otherwise be reflected here only.
    for (const material of scene.materials) {
        if (material instanceof StandardMaterial && (material.opacityTexture || material.alpha < 1)) {
            material.disableDepthWrite = true;
        }
    }

    const ssr = new SSRRenderingPipeline("ssr", scene, [camera], false, Constants.TEXTURETYPE_UNSIGNED_BYTE);
    ssr.environmentTexture = scene.getTextureByName("cubmap_hhv") as CubeTexture;
    ssr.thickness = 0.1;
    ssr.selfCollisionNumSkip = 2;
    ssr.maxDistance = 1000;
    // The march takes one-pixel steps along the ray's major screen axis: the default 1000 steps cut the rays crossing a
    // taller or wider canvas (they fall back to the sky), 4096 covers any ray on canvases up to 4096 pixels.
    ssr.maxSteps = 4096;
    ssr.enableAutomaticThicknessComputation = false;
    ssr.roughnessFactor = 0;
    ssr.blurDispersionStrength = 0;
    ssr.useFresnel = true;
    ssr.attenuateScreenBorders = false;
    ssr.attenuateIntersectionDistance = false;
    ssr.attenuateIntersectionIterations = false;

    await scene.whenReadyAsync();
    engine.runRenderLoop(() => scene.render());
    // Large scene: let every texture finish uploading before declaring the frame ready.
    for (let i = 0; i < 30; i++) {
        await new Promise<void>((resolve) => scene.onAfterRenderObservable.addOnce(() => resolve()));
    }
    canvas.dataset.initMs = String(performance.now() - initStart);
    canvas.dataset.ready = "true";
})().catch((error: unknown) => {
    console.error(error);
    document.getElementById("renderCanvas")!.dataset.error = String(error);
});
