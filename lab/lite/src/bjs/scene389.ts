import { ArcRotateCamera } from "@babylonjs/core/Cameras/arcRotateCamera";
import { WebGPUEngine } from "@babylonjs/core/Engines/webgpuEngine";
import { Color4 } from "@babylonjs/core/Maths/math.color";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { NodeParticleSystemSet } from "@babylonjs/core/Particles/Node/nodeParticleSystemSet";
import type { ParticleSystem } from "@babylonjs/core/Particles/particleSystem";
import { Scene } from "@babylonjs/core/scene";
import "@babylonjs/core/Particles/Node/Blocks";
import "@babylonjs/core/Shaders/particles.vertex";
import "@babylonjs/core/Shaders/particles.fragment";
import { createScene389NpeJson } from "../shared/scene389-system-triggers-npe.js";
import { simulateScene389 } from "../shared/scene389-simulation.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = new WebGPUEngine(canvas, { antialias: true, adaptToDeviceRatio: true });
    await engine.initAsync();
    const scene = new Scene(engine);
    scene.clearColor = new Color4(0, 0, 0, 1);
    const camera = new ArcRotateCamera("camera", -Math.PI / 2, Math.PI / 2, 5, new Vector3(0, -0.15, 0), scene);
    camera.minZ = 0.1;
    camera.maxZ = 100;

    const graph = NodeParticleSystemSet.Parse(createScene389NpeJson());
    const emitter = Vector3.Zero();
    graph.systemBlocks.find((block) => block.name === "Trail")!.emitter = emitter;
    const set = await graph.buildAsync(scene);
    simulateScene389(
        (x, y) => emitter.set(x, y, 0),
        () => {
            for (const system of set.systems) {
                system.start();
            }
        },
        () => {
            for (const system of scene.particleSystems as ParticleSystem[]) {
                system.animate(true);
            }
        }
    );
    for (const system of scene.particleSystems) {
        system.updateSpeed = 0;
    }
    await scene.whenReadyAsync();
    engine.runRenderLoop(() => scene.render());
    await new Promise<void>((resolve) => scene.onAfterRenderObservable.addOnce(() => resolve()));
    canvas.dataset.bursts = String(scene.particleSystems.length - set.systems.length);
    canvas.dataset.particles = scene.particleSystems.map((system) => system.getActiveCount()).join(",");
    canvas.dataset.initMs = String(performance.now() - initStart);
    canvas.dataset.animationFrozen = "true";
    canvas.dataset.ready = "true";
}

main().catch((error) => {
    console.error(error);
    document.querySelector("canvas")!.dataset.error = String(error);
});
