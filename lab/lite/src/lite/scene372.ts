// Scene 372: Node Particle Editor lifecycle settings and core update blocks.
//
// One set, four systems: a pre-warmed fountain updated by BasicPositionUpdate, BasicColorUpdate, UpdateAge and
// UpdateScale; a manual-emit-count burst with dispose-on-stop; a doNoStart system; and a system whose start delay
// outlasts the test. Deterministic and frozen to match the Babylon.js oracle.

import {
    addBillboardSystemToScene,
    animateParticleSystem,
    buildNodeParticleSet,
    createArcRotateCamera,
    createEngine,
    createParticleBillboard,
    createSceneContext,
    parseNodeParticleSource,
    registerScene,
    startEngine,
    startParticleSystem,
    syncParticleBillboard,
} from "babylon-lite";
import { createScene372NpeJson, SCENE372_STEPS } from "../shared/scene372-lifecycle-npe.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);
    scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };

    const camera = createArcRotateCamera(-Math.PI / 2, 1.3, 5.5, { x: 0, y: 1.2, z: 0 });
    camera.nearPlane = 0.1;
    camera.farPlane = 100;
    scene.camera = camera;
    // This frozen parity fixture mirrors the non-interactive Babylon.js oracle, so controls are intentionally omitted.

    const set = await buildNodeParticleSet(engine, scene, parseNodeParticleSource(createScene372NpeJson()), {
        emitter: { x: 0, y: 0, z: 0 },
        textureBaseUrl: "https://playground.babylonjs.com/",
    });

    // Seed Math.random deterministically (matching the Babylon.js oracle). Starting pre-warms the fountain, the
    // doNoStart system stays stopped, and the delayed system only schedules its start. The steps then interleave
    // the systems in set order, exactly as the oracle does, so both engines draw the same random sequence.
    let seed = 1;
    Math.random = () => {
        const value = Math.sin(seed++) * 10000;
        return value - Math.floor(value);
    };

    for (const system of set.systems) {
        startParticleSystem(system);
    }
    for (let step = 0; step < SCENE372_STEPS; step++) {
        for (const system of set.systems) {
            animateParticleSystem(system, 1);
        }
    }
    // Babylon.js keeps animating the frozen systems (updateSpeed 0) on every rendered frame, re-running the fountain's
    // absolute age and scale updates on the particles spawned by the last step. Mirror one such zero-step frame.
    for (const system of set.systems) {
        system.updateSpeed = 0;
        animateParticleSystem(system, 1);
    }

    for (const system of set.systems) {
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

main().catch((error) => {
    console.error(error);
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement | null;
    if (canvas) {
        canvas.dataset.error = String(error instanceof Error ? error.message : error);
    }
});
