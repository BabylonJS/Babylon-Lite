import { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import { WebGPUEngine } from "@babylonjs/core/Engines/webgpuEngine";
import { PointLight } from "@babylonjs/core/Lights/pointLight";
import { ShadowGenerator } from "@babylonjs/core/Lights/Shadows/shadowGenerator";
import "@babylonjs/core/Lights/Shadows/shadowGeneratorSceneComponent";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import { MeshBuilder } from "@babylonjs/core/Meshes/meshBuilder";
import { Scene } from "@babylonjs/core/scene";

(async function () {
    const __initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = new WebGPUEngine(canvas, { antialias: true, adaptToDeviceRatio: true });
    await engine.initAsync();

    const scene = new Scene(engine);
    scene.clearColor = new Color4(0.2, 0.2, 0.3, 1.0);

    const camera = new FreeCamera("Camera", new Vector3(7, 10, -13), scene);
    camera.setTarget(new Vector3(-1, 1.5, 2));
    camera.attachControl(canvas, true);

    const addReceiver = (mesh: Mesh, color: Color3): void => {
        const material = new StandardMaterial(`${mesh.name}-mat`, scene);
        material.diffuseColor = color;
        material.specularColor = new Color3(0, 0, 0);
        material.emissiveColor = new Color3(0.12, 0.12, 0.12);
        mesh.material = material;
        mesh.receiveShadows = true;
    };
    const addCaster = (mesh: Mesh, color: Color3, position: Vector3): Mesh => {
        mesh.position = position;
        const material = new StandardMaterial(`${mesh.name}-mat`, scene);
        material.diffuseColor = color;
        material.specularColor = new Color3(0.2, 0.2, 0.2);
        mesh.material = material;
        return mesh;
    };

    addReceiver(MeshBuilder.CreateGround("ground", { width: 20, height: 20 }, scene), new Color3(0.75, 0.72, 0.66));
    const backWall = MeshBuilder.CreateBox("backWall", { width: 20, height: 8, depth: 0.5 }, scene);
    backWall.position = new Vector3(0, 4, 8);
    addReceiver(backWall, new Color3(0.62, 0.68, 0.74));
    const leftWall = MeshBuilder.CreateBox("leftWall", { width: 0.5, height: 8, depth: 20 }, scene);
    leftWall.position = new Vector3(-8, 4, 0);
    addReceiver(leftWall, new Color3(0.7, 0.66, 0.74));

    const casters = [
        addCaster(MeshBuilder.CreateBox("box", { size: 1.5 }, scene), new Color3(0.9, 0.25, 0.2), new Vector3(3, 0.75, 1)),
        addCaster(MeshBuilder.CreateSphere("sphere", { diameter: 1.5, segments: 32 }, scene), new Color3(0.25, 0.55, 0.9), new Vector3(-3.5, 2.5, 0.5)),
        addCaster(MeshBuilder.CreateCylinder("cylinder", { height: 3, diameter: 0.8, tessellation: 24 }, scene), new Color3(0.3, 0.8, 0.35), new Vector3(0.5, 1.5, 4)),
        addCaster(MeshBuilder.CreateBox("block", { width: 1, height: 1, depth: 2.5 }, scene), new Color3(0.9, 0.75, 0.2), new Vector3(-1.5, 0.5, -2.5)),
    ];

    const light = new PointLight("light", new Vector3(0, 3, 0), scene);
    light.intensity = 0.9;
    light.shadowMinZ = 0.5;
    light.shadowMaxZ = 40;

    // Babylon.js has no PCF for point lights: on a cube shadow map this falls back to Poisson sampling.
    const shadowGenerator = new ShadowGenerator(512, light);
    shadowGenerator.usePercentageCloserFiltering = true;
    for (const caster of casters) {
        shadowGenerator.getShadowMap()!.renderList!.push(caster);
    }

    const eng = engine as any;
    scene.onBeforeRenderObservable.add(() => {
        if (eng._drawCalls) {
            eng._drawCalls.fetchNewFrame();
        }
    });
    scene.onAfterRenderObservable.add(() => {
        canvas.dataset.drawCalls = String(eng._drawCalls ? eng._drawCalls.current : 0);
    });
    await scene.whenReadyAsync();
    engine.runRenderLoop(() => scene.render());
    window.addEventListener("resize", () => engine.resize());
    await new Promise<void>((resolve) => scene.onAfterRenderObservable.addOnce(() => resolve()));
    canvas.dataset.initMs = String(performance.now() - __initStart);
    canvas.dataset.ready = "true";
})().catch(console.error);
