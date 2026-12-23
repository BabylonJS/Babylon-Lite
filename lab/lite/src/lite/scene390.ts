import {
    animateParticleSystem,
    buildNodeParticleSetWithBlendModes,
    createArcRotateCamera,
    createEngine,
    createSceneContext,
    onSceneDispose,
    parseNodeParticleSource,
    registerNodeParticleSet,
    registerScene,
    startEngine,
    startParticleSystem,
} from "babylon-lite";
import { createExplosionPlayback, EXPLOSION_CAMERA } from "../shared/scene390-explosion.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.querySelector("canvas")!;
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);
    scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
    const { beta, radius, targetY } = EXPLOSION_CAMERA;
    const camera = createArcRotateCamera(-Math.PI / 2, beta, radius, { x: 0, y: targetY, z: 0 });
    camera.nearPlane = 0.1;
    camera.farPlane = 100;
    scene.camera = camera;

    const { graph, play, frozen } = createExplosionPlayback();
    const set = await buildNodeParticleSetWithBlendModes(engine, scene, parseNodeParticleSource(graph));
    const { systems } = set;
    for (const system of systems) {
        if (!system.texture) {
            throw new Error(`Explosion texture failed to load for ${system.name}`);
        }
    }
    registerNodeParticleSet(scene, set, { autoStart: false });
    await registerScene(scene);
    const cancelReplay = play(
        systems.length,
        (i) => startParticleSystem(systems[i]!),
        (i) => animateParticleSystem(systems[i]!, 1)
    );
    if (cancelReplay) {
        onSceneDispose(scene, cancelReplay);
    }
    if (frozen) {
        for (const system of systems) {
            system.updateSpeed = 0;
        }
        canvas.dataset.animationFrozen = "true";
        canvas.dataset.particles = systems.map((system) => system.buffer.alive).join(",");
    }
    await startEngine(engine);
    canvas.dataset.drawCalls = String(engine.drawCallCount);
    canvas.dataset.initMs = String(performance.now() - initStart);
    canvas.dataset.ready = "true";
}

main().catch((error) => {
    console.error(error);
    document.querySelector("canvas")!.dataset.error = String(error);
});
