import {
    addBillboardSystemToScene,
    animateParticleSystem,
    buildNodeParticleSet,
    createArcRotateCamera,
    createEngine,
    createParticleBillboard,
    createSceneContext,
    createTranslationMat4,
    getParticleSystems,
    parseNodeParticleSource,
    registerScene,
    startEngine,
    startParticleSystem,
    syncParticleBillboard,
    withNodeParticleEmitterProvider,
} from "babylon-lite";
import { createScene389NpeJson } from "../shared/scene389-system-triggers-npe.js";
import { simulateScene389 } from "../shared/scene389-simulation.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);
    scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
    const camera = createArcRotateCamera(-Math.PI / 2, Math.PI / 2, 5, { x: 0, y: -0.15, z: 0 });
    camera.nearPlane = 0.1;
    camera.farPlane = 100;
    scene.camera = camera;

    let emitter = createTranslationMat4(0, 0, 0);
    const set = await buildNodeParticleSet(
        engine,
        scene,
        parseNodeParticleSource(createScene389NpeJson()),
        withNodeParticleEmitterProvider(() => emitter)
    );
    simulateScene389(
        (x, y) => {
            emitter = createTranslationMat4(x, y, 0);
        },
        () => {
            for (const system of set.systems) {
                startParticleSystem(system);
            }
        },
        () => {
            for (const system of set.systems) {
                animateParticleSystem(system, 1);
            }
            for (const child of getParticleSystems(scene)) {
                animateParticleSystem(child, 1);
            }
        }
    );
    const children = getParticleSystems(scene);
    const systems = [...set.systems, ...children];
    for (const system of systems) {
        if (system.buffer.alive) {
            const billboard = createParticleBillboard(system);
            syncParticleBillboard(system, billboard);
            addBillboardSystemToScene(scene, billboard);
        }
    }
    await registerScene(scene);
    await startEngine(engine);
    canvas.dataset.bursts = String(children.length);
    canvas.dataset.particles = systems.map((system) => system.buffer.alive).join(",");
    canvas.dataset.drawCalls = String(engine.drawCallCount);
    canvas.dataset.initMs = String(performance.now() - initStart);
    canvas.dataset.animationFrozen = "true";
    canvas.dataset.ready = "true";
}

main().catch((error) => {
    console.error(error);
    document.querySelector("canvas")!.dataset.error = String(error);
});
