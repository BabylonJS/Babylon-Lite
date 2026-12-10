// Babylon.js reference for scene 378: NPE camera-dependent blocks (AlignAngleBlock and the CameraPosition source).

import { ArcRotateCamera } from "@babylonjs/core/Cameras/arcRotateCamera";
import { WebGPUEngine } from "@babylonjs/core/Engines/webgpuEngine";
import { RawTexture } from "@babylonjs/core/Materials/Textures/rawTexture";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import { Color4 } from "@babylonjs/core/Maths/math.color";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { NodeParticleSystemSet } from "@babylonjs/core/Particles/Node/nodeParticleSystemSet";
import type { ParticleSystem } from "@babylonjs/core/Particles/particleSystem";
import { Scene } from "@babylonjs/core/scene";
import "@babylonjs/core/Particles/Node/Blocks";
import "@babylonjs/core/Shaders/particles.vertex";
import "@babylonjs/core/Shaders/particles.fragment";
import { buildScene378TexturePixels, createScene378NpeJson, SCENE378_CAMERA, SCENE378_CLEAR_COLOR, SCENE378_STEPS, SCENE378_TEXTURE_SIZE } from "../shared/scene378-npe-camera.js";

(async function () {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = new WebGPUEngine(canvas, { antialias: true, adaptToDeviceRatio: true });
    await engine.initAsync();
    engine.displayLoadingUI = function () {};

    const scene = new Scene(engine);
    scene.clearColor = new Color4(...SCENE378_CLEAR_COLOR);

    // The camera is fully placed by its constructor, which also computes the view matrix and globalPosition that the
    // particle steps below read before the first render.
    const camera = new ArcRotateCamera("camera", SCENE378_CAMERA.alpha, SCENE378_CAMERA.beta, SCENE378_CAMERA.radius, Vector3.Zero(), scene);
    camera.minZ = 0.1;
    camera.maxZ = 100;

    const set = NodeParticleSystemSet.Parse(createScene378NpeJson());
    const built = await set.buildAsync(scene);
    const system = built.systems[0] as ParticleSystem;
    // The pixels run top to bottom. Babylon.js particles map texture v = 0 to the bottom corner, so invertY keeps the
    // arrow upright, as Lite draws it.
    system.particleTexture = RawTexture.CreateRGBATexture(
        buildScene378TexturePixels(),
        SCENE378_TEXTURE_SIZE,
        SCENE378_TEXTURE_SIZE,
        scene,
        false,
        true,
        Texture.BILINEAR_SAMPLINGMODE
    );

    let seed = 1;
    Math.random = () => {
        const value = Math.sin(seed++) * 10000;
        return value - Math.floor(value);
    };
    system.start();
    for (let step = 0; step < SCENE378_STEPS; step++) {
        system.animate(true);
    }
    system.updateSpeed = 0;

    const engineWithDrawCalls = engine as unknown as { _drawCalls?: { current: number; fetchNewFrame?: () => void } };
    scene.onBeforeRenderObservable.add(() => {
        engineWithDrawCalls._drawCalls?.fetchNewFrame?.();
    });
    scene.onAfterRenderObservable.add(() => {
        canvas.dataset.drawCalls = String(engineWithDrawCalls._drawCalls?.current ?? 0);
    });

    await scene.whenReadyAsync();
    engine.runRenderLoop(() => scene.render());
    window.addEventListener("resize", () => engine.resize());
    await new Promise<void>((resolve) => scene.onAfterRenderObservable.addOnce(() => resolve()));
    canvas.dataset.initMs = String(performance.now() - initStart);
    canvas.dataset.animationFrozen = "true";
    canvas.dataset.ready = "true";
})().catch((error: unknown) => {
    console.error(error);
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement | null;
    if (canvas) {
        canvas.dataset.error = error instanceof Error ? error.message : String(error);
    }
});
