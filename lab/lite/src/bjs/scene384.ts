// Babylon.js reference for scene 384: NPE stretched billboard modes with zero and camera-aligned directions.

import { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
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
import { buildScene379TexturePixels, SCENE379_TEXTURE_SIZE } from "../shared/scene379-npe-render-settings.js";
import { createScene384NpeJson, SCENE384_CAMERA_POSITION, SCENE384_CLEAR_COLOR, SCENE384_STEPS, SCENE384_SYSTEMS } from "../shared/scene384-npe-stretched-degenerate.js";
import type { Scene384System } from "../shared/scene384-npe-stretched-degenerate.js";

(async function () {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = new WebGPUEngine(canvas, { antialias: true, adaptToDeviceRatio: true });
    await engine.initAsync();
    engine.displayLoadingUI = function () {};

    const scene = new Scene(engine);
    scene.clearColor = new Color4(...SCENE384_CLEAR_COLOR);

    const camera = new FreeCamera("camera", new Vector3(...SCENE384_CAMERA_POSITION), scene);
    camera.setTarget(Vector3.Zero());
    camera.minZ = 0.1;
    camera.maxZ = 100;

    const pixels = buildScene379TexturePixels();
    const buildSystem = async (definition: Scene384System): Promise<ParticleSystem> => {
        const set = NodeParticleSystemSet.Parse(createScene384NpeJson(definition));
        const built = await set.buildAsync(scene);
        const system = built.systems[0] as ParticleSystem;
        // The pixels run top to bottom. Babylon.js particles map texture v = 0 to the bottom corner, so invertY keeps the
        // glyph upright, as Lite draws it.
        system.particleTexture = RawTexture.CreateRGBATexture(pixels, SCENE379_TEXTURE_SIZE, SCENE379_TEXTURE_SIZE, scene, false, true, Texture.BILINEAR_SAMPLINGMODE);
        return system;
    };
    const systems: ParticleSystem[] = [];
    for (const definition of SCENE384_SYSTEMS) {
        systems.push(await buildSystem(definition));
    }

    let seed = 1;
    Math.random = () => {
        const value = Math.sin(seed++) * 10000;
        return value - Math.floor(value);
    };
    for (const system of systems) {
        system.start();
    }
    for (let step = 0; step < SCENE384_STEPS; step++) {
        for (const system of systems) {
            system.animate(true);
        }
    }
    for (const system of systems) {
        system.updateSpeed = 0;
    }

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
