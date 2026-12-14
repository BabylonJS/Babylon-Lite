// Scene 378: Node Particle Editor - camera-dependent blocks.
//
// Arrows fly out in every direction. AlignAngleBlock turns each one along its direction as projected into the view
// of an off-axis camera, and each particle's colour blends by its distance to the CameraPosition system source.

import {
    animateParticleSystem,
    addBillboardSystemToScene,
    buildNodeParticleSet,
    createArcRotateCamera,
    createEngine,
    createParticleBillboard,
    createSceneContext,
    createTexture2DFromPixels,
    parseNodeParticleSource,
    registerScene,
    startEngine,
    startParticleSystem,
    syncParticleBillboard,
} from "babylon-lite";
import { buildScene378TexturePixels, createScene378NpeJson, SCENE378_CAMERA, SCENE378_CLEAR_COLOR, SCENE378_STEPS, SCENE378_TEXTURE_SIZE } from "../shared/scene378-npe-camera.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);
    scene.clearColor = { r: SCENE378_CLEAR_COLOR[0], g: SCENE378_CLEAR_COLOR[1], b: SCENE378_CLEAR_COLOR[2], a: SCENE378_CLEAR_COLOR[3] };

    const camera = createArcRotateCamera(SCENE378_CAMERA.alpha, SCENE378_CAMERA.beta, SCENE378_CAMERA.radius, { x: 0, y: 0, z: 0 });
    camera.nearPlane = 0.1;
    camera.farPlane = 100;
    scene.camera = camera;
    // This frozen parity fixture mirrors the non-interactive Babylon.js oracle, so controls are intentionally omitted.

    const set = await buildNodeParticleSet(engine, scene, parseNodeParticleSource(createScene378NpeJson()), {
        emitter: { x: 0, y: 0, z: 0 },
    });
    const system = set.systems[0]!;
    system.texture = createTexture2DFromPixels(engine, buildScene378TexturePixels(), SCENE378_TEXTURE_SIZE, SCENE378_TEXTURE_SIZE, {
        minFilter: "linear",
        magFilter: "linear",
    });

    // Seed Math.random deterministically (matching the Babylon.js oracle), then step a fixed number of times.
    let seed = 1;
    Math.random = () => {
        const value = Math.sin(seed++) * 10000;
        return value - Math.floor(value);
    };
    startParticleSystem(system);
    for (let step = 0; step < SCENE378_STEPS; step++) {
        animateParticleSystem(system, 1);
    }
    // Babylon.js keeps animating the frozen system (updateSpeed 0) on every rendered frame, re-running the camera-distance
    // colour on every particle and the angle and colour updates on the particle spawned by the last step. Mirror one
    // such zero-step frame.
    system.updateSpeed = 0;
    animateParticleSystem(system, 1);
    const billboard = createParticleBillboard(system);
    syncParticleBillboard(system, billboard);
    addBillboardSystemToScene(scene, billboard);

    await registerScene(scene);
    await startEngine(engine);

    canvas.dataset.drawCalls = String(engine.drawCallCount);
    canvas.dataset.initMs = String(performance.now() - initStart);
    canvas.dataset.animationFrozen = "true";
    canvas.dataset.ready = "true";
}

main().catch((error: unknown) => {
    console.error(error);
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement | null;
    if (canvas) {
        canvas.dataset.error = error instanceof Error ? error.message : String(error);
    }
});
