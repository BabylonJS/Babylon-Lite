// Scene 386: Node Particle Editor - SystemBlock rendering groups and the draw order between particle systems.
//
// Four overlapping NPE systems behind an opaque box. Like Babylon.js, the group-0 systems draw first, in registration
// order, and the box hides part of them; then the group-1 and group-2 systems draw over everything.

import {
    addBillboardSystemToScene,
    animateParticleSystem,
    buildNodeParticleSet,
    addToScene,
    createArcRotateCamera,
    createBox,
    createEngine,
    createHemisphericLight,
    createParticleBillboard,
    createSceneContext,
    createStandardMaterial,
    createTexture2DFromPixels,
    parseNodeParticleSource,
    registerScene,
    startEngine,
    startParticleSystem,
    syncParticleBillboard,
} from "babylon-lite";
import type { ParticleSystem } from "babylon-lite";
import { buildScene379TexturePixels, SCENE379_TEXTURE_SIZE } from "../shared/scene379-npe-render-settings.js";
import {
    createScene386NpeJson,
    SCENE386_BOX_COLOR,
    SCENE386_BOX_POSITION,
    SCENE386_BOX_SIZE,
    SCENE386_CAMERA_ALPHA,
    SCENE386_CAMERA_BETA,
    SCENE386_CAMERA_RADIUS,
    SCENE386_CLEAR_COLOR,
    SCENE386_STEPS,
    SCENE386_SYSTEMS,
} from "../shared/scene386-npe-rendering-groups.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);
    scene.clearColor = { r: SCENE386_CLEAR_COLOR[0], g: SCENE386_CLEAR_COLOR[1], b: SCENE386_CLEAR_COLOR[2], a: SCENE386_CLEAR_COLOR[3] };

    const camera = createArcRotateCamera(SCENE386_CAMERA_ALPHA, SCENE386_CAMERA_BETA, SCENE386_CAMERA_RADIUS, { x: 0, y: 0, z: 0 });
    camera.nearPlane = 0.1;
    camera.farPlane = 100;
    scene.camera = camera;
    // This frozen parity fixture mirrors the non-interactive Babylon.js oracle, so controls are intentionally omitted.

    addToScene(scene, createHemisphericLight([0, 1, 0]));
    const box = createBox(engine, SCENE386_BOX_SIZE);
    const material = createStandardMaterial();
    material.diffuseColor = [...SCENE386_BOX_COLOR];
    material.specularColor = [0, 0, 0];
    box.material = material;
    box.position.set(...SCENE386_BOX_POSITION);
    addToScene(scene, box);

    const pixels = buildScene379TexturePixels();
    const buildSystem = async (index: number): Promise<ParticleSystem> => {
        const set = await buildNodeParticleSet(engine, scene, parseNodeParticleSource(createScene386NpeJson(index)), {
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
    for (let index = 0; index < SCENE386_SYSTEMS.length; index++) {
        systems.push(await buildSystem(index));
    }

    // Seed Math.random deterministically (matching the Babylon.js oracle), then step both systems in turn.
    let seed = 1;
    Math.random = () => {
        const value = Math.sin(seed++) * 10000;
        return value - Math.floor(value);
    };
    for (const system of systems) {
        startParticleSystem(system);
    }
    for (let step = 0; step < SCENE386_STEPS; step++) {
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
