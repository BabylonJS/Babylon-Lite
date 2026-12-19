import {
    addBillboardSystemToScene,
    animateParticleSystem,
    buildNodeParticleSet,
    createArcRotateCamera,
    createEngine,
    createParticleBillboard,
    createSceneContext,
    getParticleSystems,
    parseNodeParticleSource,
    registerScene,
    startEngine,
    startParticleSystem,
    syncParticleBillboard,
} from "babylon-lite";
import { createScene387NpeJson } from "../shared/scene387-triggers-npe.js";
import { simulateScene387 } from "../shared/scene387-simulation.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);
    scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
    const camera = createArcRotateCamera(-Math.PI / 2, Math.PI / 2, 5, { x: 0, y: 1.2, z: 0 });
    camera.nearPlane = 0.1;
    camera.farPlane = 100;
    scene.camera = camera;

    const set = await buildNodeParticleSet(engine, scene, parseNodeParticleSource(createScene387NpeJson()));
    for (const system of set.systems) {
        startParticleSystem(system);
    }
    simulateScene387(() => {
        for (const system of set.systems) {
            animateParticleSystem(system, 1);
        }
        // Unregistered roots are stepped by hand. Walk their live sub-emitter list after them in the same frame.
        for (const child of getParticleSystems(scene)) {
            animateParticleSystem(child, 1);
        }
    });
    const children = getParticleSystems(scene);
    for (const system of [...set.systems, ...children]) {
        if (system.buffer.alive) {
            const billboard = createParticleBillboard(system);
            syncParticleBillboard(system, billboard);
            addBillboardSystemToScene(scene, billboard);
        }
    }
    await registerScene(scene);
    await startEngine(engine);
    canvas.dataset.bursts = String(children.length);
    canvas.dataset.drawCalls = String(engine.drawCallCount);
    canvas.dataset.initMs = String(performance.now() - initStart);
    canvas.dataset.animationFrozen = "true";
    canvas.dataset.ready = "true";
}

main().catch((error) => {
    console.error(error);
    document.querySelector("canvas")!.dataset.error = String(error);
});
