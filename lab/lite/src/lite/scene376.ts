// Scene 376: LWR Physics with Parent Nodes

import HavokPhysics from "@babylonjs/havok";
import {
    addToScene,
    createBox,
    createEngine,
    createFreeCamera,
    createGround,
    createHavokWorld,
    createHemisphericLight,
    createPhysicsAggregate,
    createPhysicsViewer,
    createSceneContext,
    createStandardMaterial,
    createTransformNode,
    enableHavokFloatingOrigin,
    enableHavokParentedPhysics,
    enableMirroredMeshes,
    eulerXYZToQuatTuple,
    onBeforeRender,
    onPhysicsAfterStep,
    type PhysicsBody,
    PhysicsMotionType,
    PhysicsPrestepType,
    PhysicsShapeType,
    registerScene,
    type SceneNode,
    setParent,
    setPhysicsBodyMotionType,
    setPhysicsBodyPreStep,
    setPhysicsBodyPrestepType,
    showPhysicsBody,
    startEngine,
    stopEngine,
} from "babylon-lite";

const PHYSICS_FPS = 60;
const OFFSET = 5_000_000;

/** Parents `child` under `parent` and then sets its local TRS (setParent alone preserves the world transform). */
function attach(child: SceneNode, parent: SceneNode, x = 0, y = 0, z = 0, q: readonly number[] = [0, 0, 0, 1]): void {
    setParent(child, parent);
    child.position.set(x, y, z);
    child.rotationQuaternion.set(q[0]!, q[1]!, q[2]!, q[3]!);
    child.scaling.set(1, 1, 1);
}

function readCaptureAfterFrames(): number | null {
    const params = new URLSearchParams(window.location.search);
    const frameValue = params.get("captureFrame");
    if (frameValue !== null) {
        const frame = Number(frameValue);
        return Number.isFinite(frame) && frame >= 0 ? Math.round(frame) : null;
    }
    const value = params.get("captureAfter");
    if (value === null) {
        return null;
    }
    const seconds = Number(value);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * PHYSICS_FPS) : null;
}

async function main(): Promise<void> {
    const __initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = await createEngine(canvas, { useHighPrecisionMatrix: true, useFloatingOrigin: true });
    const scene = createSceneContext(engine);
    scene.fixedDeltaMs = 1000 / PHYSICS_FPS;
    const captureAfterFrames = readCaptureAfterFrames();

    // Camera — FreeCamera at (-2, 8, -16) targeting origin
    scene.camera = createFreeCamera({ x: OFFSET - 2, y: 8, z: OFFSET - 16 }, { x: OFFSET, y: 0, z: OFFSET });

    // Hemispheric light — intensity 0.7
    const light = createHemisphericLight([0, 1, 0]);
    light.intensity = 0.7;
    addToScene(scene, light);

    // Ground — 16x16
    const ground = createGround(engine, { width: 16, height: 16 });
    ground.material = createStandardMaterial();
    ground.position.set(OFFSET, 0, OFFSET);

    addToScene(scene, ground);

    let simulatedFrames = 0;
    let captureQueued = false;

    // Per-frame draw-call readout for the harness.
    onBeforeRender(scene, () => {
        canvas.dataset.drawCalls = String(engine.drawCallCount);
    });

    // Havok physics — gravity (0, -9.8, 0)
    const hknp = await HavokPhysics({ locateFile: () => "/HavokPhysics.wasm" });
    const world = createHavokWorld(scene, hknp, { x: 0, y: -9.8, z: 0 });
    await enableHavokFloatingOrigin(world);
    // Opt in to bodies on parented nodes.
    await enableHavokParentedPhysics(world);

    // Static ground
    const groundAggregate = createPhysicsAggregate(world, ground, PhysicsShapeType.BOX, {
        mass: 0,
        friction: 0.6,
    });
    const bodies: PhysicsBody[] = [groundAggregate.body];

    // cube material
    const cubeMat = createStandardMaterial();

    // dynamic cube1 without parent
    const cube1 = createBox(engine, 1);
    cube1.material = cubeMat;
    cube1.position.set(OFFSET - 6, 3, OFFSET);
    addToScene(scene, cube1);
    bodies.push(createPhysicsAggregate(world, cube1, PhysicsShapeType.BOX, { mass: 1, friction: 0.5, restitution: 0.1 }).body);

    // dynamic cube2 with offset parent
    const parent2 = createTransformNode("parent2", OFFSET - 4, 3, OFFSET);
    const rotQ = eulerXYZToQuatTuple(0, (20 * Math.PI) / 180, 0);
    parent2.rotationQuaternion.set(rotQ[0], rotQ[1], rotQ[2], rotQ[3]);
    addToScene(scene, parent2);
    const cube2 = createBox(engine, 1);
    cube2.material = cubeMat;
    attach(cube2, parent2);
    addToScene(scene, cube2);
    bodies.push(createPhysicsAggregate(world, cube2, PhysicsShapeType.BOX, { mass: 1, friction: 0.5, restitution: 0.1 }).body);

    // dynamic cube3 with simulated glTF root
    const root = createTransformNode("root");
    root.scaling.x = -1;
    addToScene(scene, root);
    const cube3 = createBox(engine, 1);
    attach(cube3, root, 2 - OFFSET, 3, OFFSET, eulerXYZToQuatTuple(0, (40 * Math.PI) / 180, 0));
    cube3.material = cubeMat;
    addToScene(scene, cube3);
    bodies.push(createPhysicsAggregate(world, cube3, PhysicsShapeType.BOX, { mass: 1, friction: 0.5, restitution: 0.1 }).body);

    // dynamic cube4 with offset parents and pre-step
    const parent4a = createTransformNode("parent4a");
    addToScene(scene, parent4a);
    const parent4b = createTransformNode("parent4b");
    attach(parent4b, parent4a, OFFSET + 2, 3, OFFSET);
    addToScene(scene, parent4b);
    const cube4 = createBox(engine, 1);
    cube4.material = cubeMat;
    attach(cube4, parent4b);
    addToScene(scene, cube4);
    const agg4 = createPhysicsAggregate(world, cube4, PhysicsShapeType.BOX, { mass: 1, friction: 0.5, restitution: 0.1 });
    setPhysicsBodyPreStep(agg4.body, true);
    bodies.push(agg4.body);

    // animated cube5 with offset parents
    const parent5a = createTransformNode("parent5a");
    addToScene(scene, parent5a);
    const parent5b = createTransformNode("parent5b");
    attach(parent5b, parent5a, OFFSET + 4, 2, OFFSET);
    addToScene(scene, parent5b);
    const cube5 = createBox(engine, 1);
    cube5.material = cubeMat;
    attach(cube5, parent5b);
    addToScene(scene, cube5);
    const agg5 = createPhysicsAggregate(world, cube5, PhysicsShapeType.BOX, { mass: 1, friction: 0.5, restitution: 0.1 });
    setPhysicsBodyPreStep(agg5.body, false);
    setPhysicsBodyPrestepType(agg5.body, PhysicsPrestepType.ACTION);
    setPhysicsBodyMotionType(world, agg5.body, PhysicsMotionType.ANIMATED);
    bodies.push(agg5.body);

    // dynamic cube6 with offset parent, driven toward a target pose (BJS setTargetTransform)
    const parent6 = createTransformNode("parent6", OFFSET + 6, 3, OFFSET);
    const rotQ6 = eulerXYZToQuatTuple(0, (40 * Math.PI) / 180, 0);
    parent6.rotationQuaternion.set(rotQ6[0], rotQ6[1], rotQ6[2], rotQ6[3]);
    addToScene(scene, parent6);
    const cube6 = createBox(engine, 1);
    cube6.material = cubeMat;
    attach(cube6, parent6);
    addToScene(scene, cube6);
    const agg6 = createPhysicsAggregate(world, cube6, PhysicsShapeType.BOX, { mass: 1, friction: 0.5, restitution: 0.1 });
    // ACTION pre-step sets the body velocity so it reaches the node's pose (Havok SetTargetQTransform).
    setPhysicsBodyPreStep(agg6.body, true);
    setPhysicsBodyPrestepType(agg6.body, PhysicsPrestepType.ACTION);
    bodies.push(agg6.body);
    // Before-render callbacks run newest-first, so this one (registered after the world) runs ahead of
    // the physics step: author cube6's next ACTION target before the solver step instead of after the
    // body-to-node sync, so each frame renders its simulated pose. Drive it toward a world target:
    // identity rotation, bobbing above parent6 (local = inverse(parent6) * target).
    onBeforeRender(scene, () => {
        if (!captureQueued && simulatedFrames > 0) {
            cube6.position.set(0, 0.2 * Math.sin((simulatedFrames * Math.PI) / 180), 0);
            cube6.rotationQuaternion.set(-rotQ6[0], -rotQ6[1], -rotQ6[2], rotQ6[3]);
        }
    });

    // physics debug viewer
    const physViewer = createPhysicsViewer(scene, world, { color: [1, 1, 1, 1] });
    for (const body of bodies) {
        showPhysicsBody(physViewer, body);
    }

    // Count ACTUAL physics steps (not render frames) so the parity capture lands on the
    // same fixed 1/60 step as the BJS reference. onPhysicsAfterStep fires exactly once per
    // Havok step (after the body→node sync, before render), mirroring BJS onAfterPhysics.
    onPhysicsAfterStep(world, () => {
        simulatedFrames++;
        if (captureAfterFrames !== null && !captureQueued && simulatedFrames >= captureAfterFrames) {
            captureQueued = true;
            window.setTimeout(() => {
                canvas.dataset.captureReady = "true";
                stopEngine(engine);
            }, 0);
        }

        if (!captureQueued) {
            // update animated parents
            parent4a.position.z = Math.sin((simulatedFrames * Math.PI) / 180);
            const rotQ4 = eulerXYZToQuatTuple(0, (simulatedFrames * Math.PI) / 180, 0);
            parent4b.rotationQuaternion.set(rotQ4[0], rotQ4[1], rotQ4[2], rotQ4[3]);

            parent5a.position.y = Math.sin((simulatedFrames * Math.PI) / 180);
        }
    });

    await enableMirroredMeshes(scene);
    await registerScene(scene);
    await startEngine(engine);
    canvas.dataset.initMs = String(performance.now() - __initStart);
    canvas.dataset.ready = "true";
}

main().catch((err) => {
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement | null;
    if (canvas) {
        canvas.dataset.error = err instanceof Error ? err.message : String(err);
    }
    console.error(err);
});
