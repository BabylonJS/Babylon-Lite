import { resolve } from "node:path";
import { expect, test } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;

test.beforeEach(async ({ page }) => {
    // Load only the fixtures, not the lab app or its navigation/HMR client.
    await page.route("**/__linear_scene_fixture__", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
    await page.goto("/__linear_scene_fixture__");
});

test("a transmissive PBR scene with a cookie can coexist with fog on an auxiliary surface", async ({ page }) => {
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(32, 32), { msaaSamples: 1 });
        const auxiliary = lite.createSurface(engine, new OffscreenCanvas(32, 32), { msaaSamples: 1 });
        const transmissionScene = lite.createSceneContext(engine);
        const fogScene = lite.createSceneContext(auxiliary);
        const device = engine._device;
        const originalBeginPass = GPUCommandEncoder.prototype.beginRenderPass;
        const presents: string[] = [];

        const addBox = (scene: Lite.SceneContext, depth: number, transmission: boolean): void => {
            const box = lite.createBox(engine, 1);
            box.position.z = depth;
            const material = lite.createPbrMaterial({ metallicFactor: 0, roughnessFactor: 0.3 });
            if (transmission) {
                lite.setPbrTransmission(material, { intensity: 0.8 });
            }
            box.material = material;
            lite.addToScene(scene, box);
        };
        const setCamera = (scene: Lite.SceneContext): void => {
            const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
            camera.nearPlane = 0.1;
            camera.farPlane = 20;
            scene.camera = camera;
        };

        device.pushErrorScope("validation");
        try {
            setCamera(transmissionScene);
            addBox(transmissionScene, 5, false);
            addBox(transmissionScene, 3, true);
            await lite.loadEnvironment(transmissionScene, "/textures/environment.env", { brdfUrl: "/brdf-lut.png", skipSkybox: true, skipGround: true });
            const light = lite.createDirectionalLight([0, 0, 1]);
            lite.addToScene(transmissionScene, light);
            lite.enableLightCookie(transmissionScene, light, {
                texture: lite.createSolidTexture2D(engine, 0.5, 0.5, 0.5),
                position: [0, 0, 1],
                right: [3, 0, 0],
                up: [0, 3, 0],
            });
            await lite.registerScene(transmissionScene); // Registers the refraction extension in this runtime.

            setCamera(fogScene);
            addBox(fogScene, 5, false);
            lite.enableSceneTransmission(fogScene, engine); // Use the fallback present before fog installs its seam.
            const fog = lite.enableVolumetricFog(fogScene, engine, { density: 0.05, maxDistance: 10, depthSlices: 8 });
            await lite.registerScene(fogScene);

            GPUCommandEncoder.prototype.beginRenderPass = function (this: GPUCommandEncoder, descriptor) {
                const attachment = [...descriptor.colorAttachments][0];
                if (attachment?.view === engine.scRT._colorView) {
                    presents.push("primary");
                } else if (attachment?.view === auxiliary.scRT._colorView) {
                    presents.push("auxiliary");
                }
                return originalBeginPass.call(this, descriptor);
            };
            lite.renderFrame(engine, 16);
            await device.queue.onSubmittedWorkDone();
            return {
                presents,
                draws: engine.drawCallCount,
                auxiliaryPresent: fog._task._linearPresent?._target === auxiliary.scRT,
                validation: (await device.popErrorScope())?.message,
            };
        } finally {
            GPUCommandEncoder.prototype.beginRenderPass = originalBeginPass;
            lite.disposeScene(fogScene);
            lite.disposeScene(transmissionScene);
            lite.disposeEngine(engine);
        }
    }, ENTRY);
    expect(result.validation).toBeUndefined();
    expect(result.draws).toBeGreaterThan(0);
    expect(result.auxiliaryPresent).toBe(true);
    expect(result.presents).toEqual(["primary", "auxiliary"]);
});

test("a Standard-only linear scene refreshes tone-mapping mode with a fixed camera", async ({ page }) => {
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(32, 32), { msaaSamples: 1 });
        const scene = lite.createSceneContext(engine);
        const device = engine._device;
        device.pushErrorScope("validation");
        try {
            const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
            camera.nearPlane = 0.1;
            camera.farPlane = 20;
            scene.camera = camera;
            const box = lite.createBox(engine, 1);
            box.position.z = 3;
            const material = lite.createStandardMaterial();
            material.disableLighting = true;
            material.emissiveColor = [0.8, 0.45, 0.12];
            box.material = material;
            lite.addToScene(scene, box);
            lite.enableLinearStandardMaterials(scene);
            const fog = lite.enableVolumetricFog(scene, engine, { density: 0, maxDistance: 10, depthSlices: 8 });
            await lite.registerScene(scene);

            const modes = [];
            for (const toneMappingEnabled of [false, true, false]) {
                await lite.setSceneImageProcessing(scene, { toneMappingEnabled });
                lite.renderFrame(engine, 16);
                modes.push(fog._task._suData[79]);
            }
            await device.queue.onSubmittedWorkDone();
            return { modes, validation: (await device.popErrorScope())?.message };
        } finally {
            lite.disposeScene(scene);
            lite.disposeEngine(engine);
        }
    }, ENTRY);
    expect(result.validation).toBeUndefined();
    expect(result.modes).toEqual([-1, -2, -1]);
});
