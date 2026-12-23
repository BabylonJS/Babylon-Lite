// Scene 379: Node Particle Editor - SystemBlock render settings.
//
// Two NPE systems under an elevated camera. The left one uses Babylon.js BILLBOARDMODE_Y with a translation pivot,
// so its glyphs stand upright and turn only around world Y. The right one faces the camera with another pivot and a
// texture mask that lifts green and makes the transparent texels partly opaque.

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
import type { ParticleSystem } from "babylon-lite";
import {
    buildScene379TexturePixels,
    createScene379NpeJson,
    SCENE379_CAMERA_ALPHA,
    SCENE379_CAMERA_BETA,
    SCENE379_CAMERA_RADIUS,
    SCENE379_CLEAR_COLOR,
    SCENE379_STEPS,
    SCENE379_TEXTURE_SIZE,
} from "../shared/scene379-npe-render-settings.js";
import type { Scene379Variant } from "../shared/scene379-npe-render-settings.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);
    scene.clearColor = { r: SCENE379_CLEAR_COLOR[0], g: SCENE379_CLEAR_COLOR[1], b: SCENE379_CLEAR_COLOR[2], a: SCENE379_CLEAR_COLOR[3] };

    const camera = createArcRotateCamera(SCENE379_CAMERA_ALPHA, SCENE379_CAMERA_BETA, SCENE379_CAMERA_RADIUS, { x: 0, y: 0, z: 0 });
    camera.nearPlane = 0.1;
    camera.farPlane = 100;
    scene.camera = camera;
    // This frozen parity fixture mirrors the non-interactive Babylon.js oracle, so controls are intentionally omitted.

    const pixels = buildScene379TexturePixels();
    const buildSystem = async (variant: Scene379Variant): Promise<ParticleSystem> => {
        const set = await buildNodeParticleSet(engine, scene, parseNodeParticleSource(createScene379NpeJson(variant)), {
            emitter: { x: 0, y: 0, z: 0 },
        });
        const system = set.systems[0]!;
        system.texture = createTexture2DFromPixels(engine, pixels, SCENE379_TEXTURE_SIZE, SCENE379_TEXTURE_SIZE, {
            minFilter: "linear",
            magFilter: "linear",
        });
        return system;
    };
    const systems = [await buildSystem("billboard-y"), await buildSystem("texture-mask")];

    // Seed Math.random deterministically (matching the Babylon.js oracle), then step both systems in turn.
    let seed = 1;
    Math.random = () => {
        const value = Math.sin(seed++) * 10000;
        return value - Math.floor(value);
    };
    for (const system of systems) {
        startParticleSystem(system);
    }
    for (let step = 0; step < SCENE379_STEPS; step++) {
        for (const system of systems) {
            animateParticleSystem(system, 1);
        }
    }
    for (const system of systems) {
        const billboard = createParticleBillboard(system);
        syncParticleBillboard(system, billboard);
        addBillboardSystemToScene(scene, billboard);
    }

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
