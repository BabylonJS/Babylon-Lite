import {
    addBillboardSystemToScene,
    addToScene,
    animateParticleSystem,
    buildNodeParticleSet,
    createArcRotateCamera,
    createEngine,
    createOverlayScene,
    createParticleBillboard,
    createSceneContext,
    createSphere,
    createStandardMaterial,
    onBeforeRender,
    parseNodeParticleSource,
    registerScene,
    startEngine,
    startParticleSystem,
    syncParticleBillboard,
} from "babylon-lite";
import { SUN_EMITTER, SUN_NPE } from "../shared/scene388-sun-npe.js";
import { createSunPlayback, reportSunError, SUN_RADIUS } from "../shared/scene388-sun.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.querySelector("canvas")!;
    const engine = await createEngine(canvas);
    const corona = createSceneContext(engine);
    corona.clearColor = { r: 0, g: 0, b: 0, a: 1 };
    const camera = createArcRotateCamera(-Math.PI / 2, Math.PI / 2, SUN_RADIUS, { x: 0, y: 0, z: 0 });
    camera.nearPlane = 0.1;
    camera.farPlane = 100;
    corona.camera = camera;

    // The preset's last rendering group clears depth, draws the solid emitter, then depth-tests its surface
    // particles against the sphere. An overlay implements that group with its own local group zero.
    const { rt, rst } = corona.defaultRenderTask!.config;
    const surface = createOverlayScene(corona, { rt, rst });
    surface.camera = camera;
    const { diameter, segments, color } = SUN_EMITTER.options;
    const sphere = createSphere(engine, { diameter, segments });
    const material = createStandardMaterial();
    material.emissiveColor = [...color];
    sphere.material = material;
    addToScene(surface, sphere);

    const graph: { blocks: { customType: string; id: number; renderingGroupId?: number }[] } = JSON.parse(SUN_NPE);
    const surfaceIds = new Set<number>();
    for (const block of graph.blocks) {
        if (block.customType === "BABYLON.SystemBlock" && block.renderingGroupId === SUN_EMITTER.renderingGroupId) {
            surfaceIds.add(block.id);
            block.renderingGroupId = 0;
        }
    }
    const parsed = parseNodeParticleSource(graph);
    const { systems } = await buildNodeParticleSet(engine, corona, parsed);
    const billboards = systems.map((system, index) => {
        const billboard = createParticleBillboard(system);
        addBillboardSystemToScene(surfaceIds.has(parsed.systemBlockIds[index]!) ? surface : corona, billboard);
        return billboard;
    });
    const advance = createSunPlayback(
        canvas,
        () => systems.forEach(startParticleSystem),
        () => {
            for (const system of systems) {
                animateParticleSystem(system, 1);
            }
        }
    );
    onBeforeRender(corona, () => {
        advance();
        for (const [i, system] of systems.entries()) {
            syncParticleBillboard(system, billboards[i]!);
        }
    });

    await registerScene(corona);
    await registerScene(surface);
    await startEngine(engine);
    canvas.dataset.particles = systems.map((system) => system.buffer.alive).join(",");
    canvas.dataset.drawCalls = String(engine.drawCallCount);
    canvas.dataset.initMs = String(performance.now() - initStart);
    canvas.dataset.ready = "true";
}

main().catch(reportSunError);
