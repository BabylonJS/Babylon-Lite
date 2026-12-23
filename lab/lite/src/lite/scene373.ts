// Scene 373: Point Light Shadows (PCF) — a point light between a ground and two walls; objects all around it cast
// omnidirectional shadows. The receivers are covered by several cube faces: the box and sphere shadows cross the face
// seams on the ground, the cylinder and sphere shadows land on the walls through the horizontal faces.

import {
    addToScene,
    startEngine,
    createEngine,
    createSceneContext,
    createFreeCamera,
    createPointLight,
    createGround,
    createBox,
    createSphere,
    createCylinder,
    createStandardMaterial,
    createPcfPointLightShadowGenerator,
    setShadowTaskCasterMeshes,
    attachFreeControl,
    registerSceneWithShadowSupport,
} from "babylon-lite";
import type { EngineContext, Mesh, SceneContext } from "babylon-lite";

function addReceiver(scene: SceneContext, mesh: Mesh, color: [number, number, number]): void {
    const material = createStandardMaterial();
    material.diffuseColor = color;
    material.specularColor = [0, 0, 0];
    material.emissiveColor = [0.12, 0.12, 0.12];
    mesh.material = material;
    mesh.receiveShadows = true;
    addToScene(scene, mesh);
}

function addCaster(scene: SceneContext, mesh: Mesh, color: [number, number, number], x: number, y: number, z: number): Mesh {
    mesh.position.set(x, y, z);
    const material = createStandardMaterial();
    material.diffuseColor = color;
    material.specularColor = [0.2, 0.2, 0.2];
    mesh.material = material;
    addToScene(scene, mesh);
    return mesh;
}

function buildRoom(engine: EngineContext, scene: SceneContext): Mesh[] {
    addReceiver(scene, createGround(engine, { width: 20, height: 20 }), [0.75, 0.72, 0.66]);
    const backWall = createBox(engine, { width: 20, height: 8, depth: 0.5 });
    backWall.position.set(0, 4, 8);
    addReceiver(scene, backWall, [0.62, 0.68, 0.74]);
    const leftWall = createBox(engine, { width: 0.5, height: 8, depth: 20 });
    leftWall.position.set(-8, 4, 0);
    addReceiver(scene, leftWall, [0.7, 0.66, 0.74]);

    return [
        addCaster(scene, createBox(engine, 1.5), [0.9, 0.25, 0.2], 3, 0.75, 1),
        addCaster(scene, createSphere(engine, { diameter: 1.5, segments: 32 }), [0.25, 0.55, 0.9], -3.5, 2.5, 0.5),
        addCaster(scene, createCylinder(engine, { height: 3, diameter: 0.8, tessellation: 24 }), [0.3, 0.8, 0.35], 0.5, 1.5, 4),
        addCaster(scene, createBox(engine, { width: 1, height: 1, depth: 2.5 }), [0.9, 0.75, 0.2], -1.5, 0.5, -2.5),
    ];
}

async function main(): Promise<void> {
    const __initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);

    const cam = createFreeCamera({ x: 7, y: 10, z: -13 }, { x: -1, y: 1.5, z: 2 });
    cam.nearPlane = 1;
    cam.farPlane = 10000;
    scene.camera = cam;
    attachFreeControl(cam, canvas, scene);

    const casters = buildRoom(engine, scene);

    const light = createPointLight([0, 3, 0], 0.9);
    addToScene(scene, light);
    // `?filteringQuality=low|medium|high` compares the filtering modes; the parity golden uses the default ("high").
    const quality = new URLSearchParams(location.search).get("filteringQuality");
    const filteringQuality = quality === "low" || quality === "medium" ? quality : "high";
    light.shadowGenerator = createPcfPointLightShadowGenerator(engine, light, { mapSize: 512, near: 0.5, far: 40, filteringQuality });
    setShadowTaskCasterMeshes(light.shadowGenerator, casters);

    await registerSceneWithShadowSupport(scene);
    await startEngine(engine);
    canvas.dataset.drawCalls = String(engine.drawCallCount);
    canvas.dataset.initMs = String(performance.now() - __initStart);
    canvas.dataset.ready = "true";
}

main().catch(console.error);
