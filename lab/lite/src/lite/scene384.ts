// Scene 384: Node Particle Editor - stretched billboard modes with zero and camera-aligned directions.
//
// Per stretched mode (8 left, 9 right), five systems: a moving control, a still one, one moving straight at the camera
// along the Z axis, one parked on an off-axis eye ray with its direction along that ray, and a low-power control. The
// still and aligned ones leave the stretched right axis undefined, and like Babylon.js, Lite draws none of their
// particles.

import {
    addBillboardSystemToScene,
    animateParticleSystem,
    buildNodeParticleSet,
    createEngine,
    createFreeCamera,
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
import { buildScene379TexturePixels, SCENE379_TEXTURE_SIZE } from "../shared/scene379-npe-render-settings.js";
import { createScene384NpeJson, SCENE384_CAMERA_POSITION, SCENE384_CLEAR_COLOR, SCENE384_STEPS, SCENE384_SYSTEMS } from "../shared/scene384-npe-stretched-degenerate.js";
import type { Scene384System } from "../shared/scene384-npe-stretched-degenerate.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);
    scene.clearColor = { r: SCENE384_CLEAR_COLOR[0], g: SCENE384_CLEAR_COLOR[1], b: SCENE384_CLEAR_COLOR[2], a: SCENE384_CLEAR_COLOR[3] };

    const [cx, cy, cz] = SCENE384_CAMERA_POSITION;
    const camera = createFreeCamera({ x: cx, y: cy, z: cz }, { x: 0, y: 0, z: 0 });
    camera.nearPlane = 0.1;
    camera.farPlane = 100;
    scene.camera = camera;
    // This frozen parity fixture mirrors the non-interactive Babylon.js oracle, so controls are intentionally omitted.

    const pixels = buildScene379TexturePixels();
    const buildSystem = async (definition: Scene384System): Promise<ParticleSystem> => {
        const set = await buildNodeParticleSet(engine, scene, parseNodeParticleSource(createScene384NpeJson(definition)), {
            emitter: { x: 0, y: 0, z: 0 },
        });
        const system = set.systems[0]!;
        system.texture = createTexture2DFromPixels(engine, pixels, SCENE379_TEXTURE_SIZE, SCENE379_TEXTURE_SIZE, {
            minFilter: "linear",
            magFilter: "linear",
        });
        return system;
    };
    const systems: ParticleSystem[] = [];
    for (const definition of SCENE384_SYSTEMS) {
        systems.push(await buildSystem(definition));
    }

    // Seed Math.random deterministically (matching the Babylon.js oracle), then step the systems in turn.
    let seed = 1;
    Math.random = () => {
        const value = Math.sin(seed++) * 10000;
        return value - Math.floor(value);
    };
    for (const system of systems) {
        startParticleSystem(system);
    }
    for (let step = 0; step < SCENE384_STEPS; step++) {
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
