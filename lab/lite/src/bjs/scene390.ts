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
import { createExplosionPlayback, EXPLOSION_CAMERA } from "../shared/scene390-explosion.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.querySelector("canvas")!;
    const engine = new WebGPUEngine(canvas, { antialias: true, adaptToDeviceRatio: true });
    await engine.initAsync();
    const scene = new Scene(engine);
    scene.clearColor = new Color4(0, 0, 0, 1);
    const { beta, radius, targetY } = EXPLOSION_CAMERA;
    const camera = new ArcRotateCamera("camera", -Math.PI / 2, beta, radius, new Vector3(0, targetY, 0), scene);
    camera.minZ = 0.1;
    camera.maxZ = 100;

    const { graph, play, frozen } = createExplosionPlayback();
    const set = await NodeParticleSystemSet.Parse(graph).buildAsync(scene);
    const systems = set.systems as ParticleSystem[];
    await scene.whenReadyAsync();
    const cancelReplay = play(
        systems.length,
        (i) => systems[i]!.start(),
        (i) => systems[i]!.animate(true)
    );
    if (cancelReplay) {
        scene.onDisposeObservable.addOnce(cancelReplay);
    }
    if (frozen) {
        for (const system of systems) {
            system.updateSpeed = 0;
        }
        canvas.dataset.animationFrozen = "true";
        canvas.dataset.particles = systems.map((system) => system.getActiveCount()).join(",");
    }
    engine.runRenderLoop(() => scene.render());
    window.addEventListener("resize", () => engine.resize());
    await new Promise<void>((resolve) => scene.onAfterRenderObservable.addOnce(() => resolve()));
    canvas.dataset.initMs = String(performance.now() - initStart);
    canvas.dataset.ready = "true";
}

main().catch((error) => {
    console.error(error);
    document.querySelector("canvas")!.dataset.error = String(error);
});
