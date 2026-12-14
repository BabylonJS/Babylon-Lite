// Scene 381: Physics V2 — Nodes with parent transforms

import HavokPhysics from "@babylonjs/havok";
import {
    addToScene,
    createBox,
    createEngine,
    createFreeCamera,
    createGround,
    createHavokWorld,
    createHemisphericLight,
    createMat4FromQuat,
    createPhysicsAggregate,
    createPhysicsBody,
    createPhysicsShape,
    createPhysicsViewer,
    createSceneContext,
    createSceneNodeFromMatrix,
    createStandardMaterial,
    createTransformNode,
    createTranslationMat4,
    enableHavokParentedPhysics,
    enableMirroredMeshes,
    eulerXYZToQuatTuple,
    multiplyMat4,
    onBeforeRender,
    onPhysicsAfterStep,
    type Mesh,
    type PhysicsBody,
    PhysicsMotionType,
    PhysicsPrestepType,
    PhysicsShapeType,
    registerScene,
    type SceneNode,
    setParent,
    setPhysicsBodyMass,
    setPhysicsBodyMotionType,
    setPhysicsBodyPreStep,
    setPhysicsBodyPrestepType,
    setPhysicsBodyShape,
    setPhysicsShapeMaterial,
    showPhysicsBody,
    startEngine,
    stopEngine,
    vec3,
    type Vec3,
} from "babylon-lite";

const PHYSICS_FPS = 60;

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
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);
    scene.fixedDeltaMs = 1000 / PHYSICS_FPS;
    const captureAfterFrames = readCaptureAfterFrames();

    // Camera — FreeCamera at (-2, 8, -16) targeting origin
    scene.camera = createFreeCamera({ x: -2, y: 8, z: -16 }, { x: 0, y: 0, z: 0 });

    // Hemispheric light — intensity 0.7
    const light = createHemisphericLight([0, 1, 0]);
    light.intensity = 0.7;
    addToScene(scene, light);

    // Ground — 20x16
    const ground = createGround(engine, { width: 20, height: 16 });
    ground.material = createStandardMaterial();
    addToScene(scene, ground);

    // Per-frame draw-call readout for the harness.
    onBeforeRender(scene, () => {
        canvas.dataset.drawCalls = String(engine.drawCallCount);
    });

    let simulatedFrames = 0;
    let captureQueued = false;

    // Havok physics — gravity (0, -9.8, 0)
    const hknp = await HavokPhysics({ locateFile: () => "/HavokPhysics.wasm" });
    const world = createHavokWorld(scene, hknp, { x: 0, y: -9.8, z: 0 });
    // Opt in to bodies on parented and raw-matrix nodes.
    await enableHavokParentedPhysics(world);

    // Static ground
    const groundAggregate = createPhysicsAggregate(world, ground, PhysicsShapeType.BOX, {
        mass: 0,
        friction: 0.6,
    });
    const bodies: PhysicsBody[] = [groundAggregate.body];

    const cubeMaterial = createStandardMaterial();
    const addDynamicBox = (box: Mesh): PhysicsBody => {
        box.material = cubeMaterial;
        addToScene(scene, box);
        return createPhysicsAggregate(world, box, PhysicsShapeType.BOX, { mass: 1, friction: 0.5, restitution: 0.1 }).body;
    };
    const createBoxBody = (node: SceneNode, extents: Vec3): PhysicsBody => {
        const body = createPhysicsBody(world, node, PhysicsMotionType.DYNAMIC);
        setPhysicsBodyMass(world, body, 1);
        const shape = createPhysicsShape(world, { type: PhysicsShapeType.BOX, parameters: { extents } });
        setPhysicsShapeMaterial(world, shape, 0.5, 0.1);
        setPhysicsBodyShape(world, body, shape);
        return body;
    };

    // dynamic cube1 without parent
    const cube1 = createBox(engine, 1);
    cube1.position.set(-6, 3, 0);
    bodies.push(addDynamicBox(cube1));

    // dynamic cube2 with offset parent
    const parent2 = createTransformNode("parent2", -4, 3, 0);
    const rotQ = eulerXYZToQuatTuple(0, (20 * Math.PI) / 180, 0);
    parent2.rotationQuaternion.set(rotQ[0], rotQ[1], rotQ[2], rotQ[3]);
    addToScene(scene, parent2);

    const cube2 = createBox(engine, 1);
    attach(cube2, parent2, 0, 0, 2);
    bodies.push(addDynamicBox(cube2));

    // dynamic cube3 with simulated glTF root
    const root = createTransformNode("root");
    root.scaling.x = -1;
    addToScene(scene, root);
    const cube3 = createBox(engine, { height: 3 });
    attach(cube3, root, 2, 3, 0, eulerXYZToQuatTuple((40 * Math.PI) / 180, 0, 0));
    bodies.push(addDynamicBox(cube3));

    // dynamic cube4 with offset parents and pre-step
    const parent4a = createTransformNode("parent4a");
    addToScene(scene, parent4a);
    const parent4b = createTransformNode("parent4b");
    attach(parent4b, parent4a, 2, 3, 0);
    addToScene(scene, parent4b);

    const cube4 = createBox(engine, 1);
    attach(cube4, parent4b, 0.5, 0, 0);
    const body4 = addDynamicBox(cube4);
    setPhysicsBodyPreStep(body4, true);
    bodies.push(body4);

    // animated cube5 with offset parents
    const parent5a = createTransformNode("parent5a");
    addToScene(scene, parent5a);
    const parent5b = createTransformNode("parent5b");
    attach(parent5b, parent5a, 4, 2, 0);
    addToScene(scene, parent5b);
    const cube5 = createBox(engine, 1);
    attach(cube5, parent5b);
    const body5 = addDynamicBox(cube5);
    setPhysicsBodyPreStep(body5, false);
    setPhysicsBodyPrestepType(body5, PhysicsPrestepType.ACTION);
    setPhysicsBodyMotionType(world, body5, PhysicsMotionType.ANIMATED);
    bodies.push(body5);

    // dynamic matrix backed matNode6a with cube6 child
    const mat6aPos = createTranslationMat4(6, 3, 0);
    const rotQ6 = eulerXYZToQuatTuple(0, (20 * Math.PI) / 180, 0);
    const mat6aRot = createMat4FromQuat(rotQ6[0], rotQ6[1], rotQ6[2], rotQ6[3]);
    const mat6a = multiplyMat4(mat6aPos, mat6aRot);
    const matNode6a = createSceneNodeFromMatrix("matNode6a", mat6a);
    const cube6 = createBox(engine, 1);
    attach(cube6, matNode6a);
    cube6.material = cubeMaterial;
    addToScene(scene, cube6);
    bodies.push(createBoxBody(matNode6a, vec3(1, 1, 1)));

    // dynamic cube7 with offset parent with rotation and non-uniform scale
    const rotQ7 = eulerXYZToQuatTuple(0, (55 * Math.PI) / 180, 0);
    const parent7 = createTransformNode("parent7", 8, 3, 0);
    parent7.rotationQuaternion.set(rotQ7[0], rotQ7[1], rotQ7[2], rotQ7[3]);
    parent7.scaling.set(3, 0.5, 0.5);
    addToScene(scene, parent7);

    const cube7 = createBox(engine, 1);
    attach(cube7, parent7, 0.5, 0, -2);
    cube7.material = cubeMaterial;
    addToScene(scene, cube7);
    bodies.push(createBoxBody(cube7, vec3(3, 0.5, 0.5)));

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
            const angle = (simulatedFrames * Math.PI) / 180;
            const offset = Math.sin(angle);
            parent4a.position.z = offset;
            parent4b.rotationQuaternion.set(...eulerXYZToQuatTuple(0, angle, 0));
            parent5a.position.y = offset;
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
