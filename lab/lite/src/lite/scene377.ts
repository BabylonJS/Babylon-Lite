// Scene 377: Node Particle Editor - standard alpha blending with rotated particles.
//
// Overlapping opaque "F" glyphs at random positive angles, blended with Babylon.js BLENDMODE_STANDARD. Babylon.js
// draws particles in buffer order without depth sorting and turns positive angles counter-clockwise, so the frozen
// frame shows both the draw order and the rotation direction.

import {
    addBillboardSystemToScene,
    animateParticleSystem,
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
import {
    buildScene377TexturePixels,
    createScene377NpeJson,
    SCENE377_CAMERA_RADIUS,
    SCENE377_CLEAR_COLOR,
    SCENE377_STEPS,
    SCENE377_TEXTURE_SIZE,
} from "../shared/scene377-npe-alpha-rotation.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);
    scene.clearColor = { r: SCENE377_CLEAR_COLOR[0], g: SCENE377_CLEAR_COLOR[1], b: SCENE377_CLEAR_COLOR[2], a: SCENE377_CLEAR_COLOR[3] };

    const camera = createArcRotateCamera(-Math.PI / 2, Math.PI / 2, SCENE377_CAMERA_RADIUS, { x: 0, y: 0, z: 0 });
    camera.nearPlane = 0.1;
    camera.farPlane = 100;
    scene.camera = camera;
    // This frozen parity fixture mirrors the non-interactive Babylon.js oracle, so controls are intentionally omitted.

    const set = await buildNodeParticleSet(engine, scene, parseNodeParticleSource(createScene377NpeJson()), {
        emitter: { x: 0, y: 0, z: 0 },
    });
    const system = set.systems[0]!;
    system.texture = createTexture2DFromPixels(engine, buildScene377TexturePixels(), SCENE377_TEXTURE_SIZE, SCENE377_TEXTURE_SIZE, {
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
    for (let step = 0; step < SCENE377_STEPS; step++) {
        animateParticleSystem(system, 1);
    }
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
