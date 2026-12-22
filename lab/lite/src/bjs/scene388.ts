import { ArcRotateCamera } from "@babylonjs/core/Cameras/arcRotateCamera";
import { WebGPUEngine } from "@babylonjs/core/Engines/webgpuEngine";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { CreateSphere } from "@babylonjs/core/Meshes/Builders/sphereBuilder";
import { NodeParticleSystemSet } from "@babylonjs/core/Particles/Node/nodeParticleSystemSet";
import type { ParticleSystem } from "@babylonjs/core/Particles/particleSystem";
import { Scene } from "@babylonjs/core/scene";
import "@babylonjs/core/Particles/Node/Blocks";
import "@babylonjs/core/Shaders/particles.vertex";
import "@babylonjs/core/Shaders/particles.fragment";
import { SUN_EMITTER, SUN_NPE } from "../shared/scene388-sun-npe.js";
import { createSunPlayback, reportSunError, SUN_RADIUS } from "../shared/scene388-sun.js";

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.querySelector("canvas")!;
    const engine = new WebGPUEngine(canvas, { antialias: true, adaptToDeviceRatio: true });
    await engine.initAsync();
    engine.displayLoadingUI = () => {};
    const scene = new Scene(engine);
    scene.clearColor = new Color4(0, 0, 0, 1);
    const camera = new ArcRotateCamera("camera", -Math.PI / 2, Math.PI / 2, SUN_RADIUS, Vector3.Zero(), scene);
    camera.minZ = 0.1;
    camera.maxZ = 100;

    const { diameter, segments, color } = SUN_EMITTER.options;
    const sphere = CreateSphere("Sun", { diameter, segments }, scene);
    sphere.renderingGroupId = SUN_EMITTER.renderingGroupId;
    const material = new StandardMaterial("Sun", scene);
    material.emissiveColor = new Color3(...color);
    sphere.material = material;

    const set = await NodeParticleSystemSet.Parse(JSON.parse(SUN_NPE)).buildAsync(scene);
    const systems = set.systems as ParticleSystem[];
    const speeds = systems.map((system) => system.updateSpeed);
    const advance = createSunPlayback(
        canvas,
        () => {
            for (const system of systems) {
                system.emitter = sphere;
                system.start();
                system.preWarmStepOffset = 1;
                system.updateSpeed = 0;
            }
        },
        () => {
            for (const [i, system] of systems.entries()) {
                system.updateSpeed = speeds[i]!;
                system.animate(true);
                // Keep the ordinary render-time vertex upload, but do not advance a second time.
                system.updateSpeed = 0;
            }
        }
    );
    await scene.whenReadyAsync();
    engine.runRenderLoop(() => {
        advance();
        scene.render();
    });
    window.addEventListener("resize", () => engine.resize());
    await new Promise<void>((resolve) => scene.onAfterRenderObservable.addOnce(() => resolve()));
    canvas.dataset.particles = systems.map((system) => system.getActiveCount()).join(",");
    canvas.dataset.initMs = String(performance.now() - initStart);
    canvas.dataset.ready = "true";
}

main().catch(reportSunError);
