import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { PNG } from "pngjs";
import { resolve } from "node:path";

import type { EngineContext, RenderTarget, SceneContext } from "../../../packages/babylon-lite/src/index.js";
import type * as CoveragePresent from "../../../packages/babylon-lite/src/frame-graph/coverage-aware-image-processing-task.js";

const COMPAT_ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite-compat/src/index.ts").replace(/\\/g, "/")}`;
const LITE_ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;
let script: string;

test.beforeAll(async () => {
    const bundle = await build({
        stdin: {
            contents: 'export * from "./packages/babylon-lite/src/frame-graph/coverage-aware-image-processing-task.js";',
            resolveDir: process.cwd(),
        },
        bundle: true,
        format: "iife",
        globalName: "coveragePresentTest",
        write: false,
    });
    script = bundle.outputFiles[0]!.text;
});

test.beforeEach(async ({ page }) => {
    await page.route(`http://localhost:${process.env.LAB_TEST_PORT ?? 5179}/`, (route) =>
        route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Coverage-aware SSR present test</title>" })
    );
});

test("SSR present preserves depth-covered alpha and composites accumulated source-over coverage once", async ({ page }) => {
    await page.goto(`http://localhost:${process.env.LAB_TEST_PORT ?? 5179}/`);
    await page.addScriptTag({ content: script });
    const pixels = await page.evaluate(async () => {
        const api = (window as unknown as { coveragePresentTest: typeof CoveragePresent }).coveragePresentTest;
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
            throw new Error("WebGPU adapter unavailable for coverage-aware SSR present validation.");
        }
        const device = await adapter.requestDevice();
        const scene = {
            clearColor: { r: 0, g: 0.9, b: 1, a: 1 },
            imageProcessing: { exposure: 1, contrast: 1, toneMappingEnabled: false },
        } as unknown as SceneContext;
        const render = async (colorBytes: number[], depthClear: number): Promise<number[]> => {
            const width = colorBytes.length / 4;
            const color = device.createTexture({
                size: [width, 1],
                format: "rgba8unorm",
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
            });
            const depth = device.createTexture({
                size: [width, 1],
                format: "depth32float",
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
            });
            const output = device.createTexture({
                size: [width, 1],
                format: "rgba8unorm",
                usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
            });
            device.queue.writeTexture({ texture: color }, new Uint8Array(colorBytes), { bytesPerRow: width * 4 }, [width, 1]);
            const source = {
                _descriptor: { format: "rgba8unorm", samples: 1 },
                _colorTexture: color,
                _colorView: color.createView(),
                _width: width,
                _height: 1,
            } as unknown as RenderTarget;
            const coverageDepth = {
                _descriptor: { dFormat: "depth32float", samples: 1 },
                _depthTexture: depth,
                _depthView: depth.createView(),
                _width: width,
                _height: 1,
            } as unknown as RenderTarget;
            const scRT = {
                _descriptor: { format: "rgba8unorm", samples: 1 },
                _colorTexture: output,
                _colorView: output.createView(),
                _width: width,
                _height: 1,
            } as unknown as RenderTarget;
            const engine = { _device: device, format: "rgba8unorm", scRT } as unknown as EngineContext;
            const task = api.createCoverageAwareImageProcessingTask({ source, coverageDepth }, engine, scene);
            task.record();
            const encoder = device.createCommandEncoder();
            encoder
                .beginRenderPass({
                    colorAttachments: [],
                    depthStencilAttachment: { view: depth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: depthClear },
                })
                .end();
            engine._currentEncoder = encoder;
            task.execute!();
            const readback = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            encoder.copyTextureToBuffer({ texture: output }, { buffer: readback, bytesPerRow: 256 }, [width, 1]);
            device.queue.submit([encoder.finish()]);
            await readback.mapAsync(GPUMapMode.READ);
            const result = Array.from(new Uint8Array(readback.getMappedRange()).slice(0, width * 4));
            readback.unmap();
            readback.destroy();
            task.dispose();
            color.destroy();
            depth.destroy();
            output.destroy();
            return result;
        };
        // Two identical half-alpha source-over layers accumulate 0.75 opacity and alpha-weighted RGB.
        const uncovered = await render([0, 0, 0, 0, 96, 15, 5, 192], 0);
        const depthCovered = await render([3, 10, 64, 153], 0.5);
        device.destroy();
        return [...uncovered, ...depthCovered];
    });

    expect(pixels.slice(0, 4)).toEqual([0, 230, 255, 255]);
    expect(pixels.slice(4, 8)).toEqual([140, 117, 100, 255]);
    expect(pixels.slice(8, 12)).toEqual([34, 59, 136, 153]);
});

test("the compat SSR pipeline preserves nonblack clear and alpha-blended PBR coverage when toggled", async ({ page }) => {
    await page.goto(`http://localhost:${process.env.LAB_TEST_PORT ?? 5179}/`);
    await page.evaluate(
        async ({ compatEntry, liteEntry }) => {
            const compat = (await import(compatEntry)) as typeof import("../../../packages/babylon-lite-compat/src/index.js");
            const { setPbrUnlit } = (await import(liteEntry)) as typeof import("../../../packages/babylon-lite/src/index.js");
            const canvas = document.createElement("canvas");
            canvas.id = "compat";
            canvas.width = canvas.height = 64;
            document.body.append(canvas);
            const engine = new compat.WebGPUEngine(canvas, { antialias: false });
            await engine.initAsync();
            const scene = new compat.Scene(engine);
            scene.clearColor = new compat.Color4(0, 0.9, 1, 1);
            scene.imageProcessingConfiguration.contrast = 0.5;
            const camera = new compat.FreeCamera("camera", compat.Vector3.Zero(), scene);
            camera.setTarget(new compat.Vector3(0, 0, 1));
            camera.minZ = 0.1;
            camera.maxZ = 10;
            const transparent = compat.MeshBuilder.CreateBox("transparent", { size: 1 }, scene);
            transparent.position.x = -0.25;
            transparent.position.z = 3;
            const transparentMaterial = new compat.PBRMaterial("transparent", scene);
            transparentMaterial.albedoColor = new compat.Color3(0.25, 0.04, 0.01);
            transparentMaterial.alpha = 0.5;
            setPbrUnlit(transparentMaterial._lite);
            transparent.material = transparentMaterial;
            const opaque = compat.MeshBuilder.CreateBox("opaque", { size: 0.7 }, scene);
            opaque.position.x = 0.55;
            opaque.position.z = 4;
            const opaqueMaterial = new compat.PBRMaterial("opaque", scene);
            opaqueMaterial.albedoColor = new compat.Color3(0.02, 0.2, 0.7);
            setPbrUnlit(opaqueMaterial._lite);
            opaque.material = opaqueMaterial;
            const ssr = new compat.SSRRenderingPipeline("ssr", scene, [camera]);
            let frames = 0;
            let ssrFrames = 0;
            let imageTaskWrapped = false;
            let firstSubmittedTasks: string[] | null = null;
            const executedTasks: string[] = [];
            const queuePrototype = Object.getPrototypeOf(engine._lite._device.queue) as { submit: GPUQueue["submit"] };
            const submit = queuePrototype.submit;
            let trackingFirstFrame = false;
            queuePrototype.submit = function (commandBuffers): undefined {
                if (trackingFirstFrame && firstSubmittedTasks === null) {
                    firstSubmittedTasks = executedTasks.slice();
                    queuePrototype.submit = submit;
                }
                submit.call(this, commandBuffers);
            };
            scene.onAfterRenderObservable.add(() => frames++);
            engine.runRenderLoop(() => {
                if (!trackingFirstFrame) {
                    trackingFirstFrame = true;
                    for (const task of scene._lite._frameGraph._tasks) {
                        if (task.execute) {
                            const execute = task.execute;
                            task.execute = () => {
                                executedTasks.push(task.name);
                                return execute();
                            };
                        } else {
                            for (const pass of task._passes) {
                                const execute = pass._execute;
                                pass._execute = () => {
                                    executedTasks.push(task.name);
                                    return execute();
                                };
                            }
                        }
                    }
                }
                if (!imageTaskWrapped) {
                    const imageTask = scene._lite._frameGraph._tasks.find((task) => task.name === "ssr-image-processing");
                    if (imageTask?.execute) {
                        const execute = imageTask.execute;
                        imageTask.execute = () => {
                            ssrFrames++;
                            return execute();
                        };
                        imageTaskWrapped = true;
                    }
                }
                scene.render();
            });
            while (!ssr.isReady() || frames < 2 || ssrFrames === 0 || firstSubmittedTasks === null) {
                await new Promise((resolve) => requestAnimationFrame(resolve));
            }
            canvas.dataset.ready = "ssr";
            (window as unknown as { firstSubmittedTasks: string[]; originalProducer: string }).firstSubmittedTasks = firstSubmittedTasks;
            (window as unknown as { firstSubmittedTasks: string[]; originalProducer: string }).originalProducer = scene._lite.defaultRenderTask!.name;
            (window as unknown as { disableSsr: () => Promise<number> }).disableSsr = async () => {
                const target = frames + 2;
                const enabledFrames = ssrFrames;
                ssr.isEnabled = false;
                while (frames < target) {
                    await new Promise((resolve) => requestAnimationFrame(resolve));
                }
                await engine._lite._device.queue.onSubmittedWorkDone();
                canvas.dataset.ready = "direct";
                return ssrFrames - enabledFrames;
            };
        },
        { compatEntry: COMPAT_ENTRY, liteEntry: LITE_ENTRY }
    );

    const canvas = page.locator("#compat");
    await expect(canvas).toHaveAttribute("data-ready", "ssr", { timeout: 30_000 });
    const firstFrame = await page.evaluate(() => {
        const state = window as unknown as { firstSubmittedTasks: string[]; originalProducer: string };
        return { tasks: state.firstSubmittedTasks, originalProducer: state.originalProducer };
    });
    expect(firstFrame.tasks).toContain("ssr-geometry");
    expect(firstFrame.tasks).toContain("ssr-image-processing");
    expect(firstFrame.tasks).not.toContain(firstFrame.originalProducer);
    const ssrPng = PNG.sync.read(await canvas.screenshot());
    const disabledSsrFrames = await page.evaluate(() => (window as unknown as { disableSsr: () => Promise<number> }).disableSsr());
    await expect(canvas).toHaveAttribute("data-ready", "direct");
    const directPng = PNG.sync.read(await canvas.screenshot());
    const samples = (png: PNG): number[][] => {
        return [
            [6, 6],
            [26, 32],
            [36, 32],
        ].map(([x, y]) => {
            const offset = (y! * png.width + x!) * 4;
            return Array.from(png.data.slice(offset, offset + 4));
        });
    };
    const direct = samples(directPng);
    const ssr = samples(ssrPng);
    for (let i = 0; i < direct.length; i++) {
        expect(Math.max(...ssr[i]!.map((value, channel) => Math.abs(value - direct[i]![channel]!))), JSON.stringify({ direct, ssr, sample: i })).toBeLessThanOrEqual(20);
    }
    expect(direct[0]).toEqual([0, 230, 255, 255]);
    expect(direct[1]).not.toEqual(direct[0]);
    expect(ssr[1]).not.toEqual(ssr[0]);
    expect(disabledSsrFrames).toBe(0);
});

test("disabled compat SSR submits the ordinary first frame while its fallback cube is pending", async ({ page }) => {
    let releaseFallback!: () => void;
    const fallbackHeld = new Promise<void>((resolve) => (releaseFallback = resolve));
    let notifyRequestStarted!: () => void;
    const requestStarted = new Promise<void>((resolve) => (notifyRequestStarted = resolve));
    await page.route("**/held/fallback_*.jpg", async (route) => {
        notifyRequestStarted();
        await fallbackHeld;
        await route.fulfill({
            contentType: "image/png",
            body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X2NDWQAAAABJRU5ErkJggg==", "base64"),
        });
    });
    await page.goto(`http://localhost:${process.env.LAB_TEST_PORT ?? 5179}/`);

    const firstFrame = await page.evaluate(
        async ({ compatEntry }) => {
            const compat = (await import(compatEntry)) as typeof import("../../../packages/babylon-lite-compat/src/index.js");
            const nativeFetch = window.fetch.bind(window);
            let pendingFallbackRequests = 0;
            window.fetch = async (...args): Promise<Response> => {
                const url = String(args[0]);
                if (!url.includes("/held/fallback_")) {
                    return nativeFetch(...args);
                }
                pendingFallbackRequests++;
                try {
                    return await nativeFetch(...args);
                } finally {
                    pendingFallbackRequests--;
                }
            };
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = 32;
            document.body.append(canvas);
            const engine = new compat.WebGPUEngine(canvas, { antialias: false });
            await engine.initAsync();
            const scene = new compat.Scene(engine);
            const camera = new compat.FreeCamera("camera", compat.Vector3.Zero(), scene);
            camera.setTarget(new compat.Vector3(0, 0, 1));
            const box = compat.MeshBuilder.CreateBox("box", { size: 1 }, scene);
            box.position.z = 3;
            const ssr = new compat.SSRRenderingPipeline("ssr", scene, [camera]);
            ssr.environmentTexture = new compat.CubeTexture("/held/fallback");
            ssr.isEnabled = false;

            const executedTasks: string[] = [];
            let firstSubmittedTasks: string[] | null = null;
            let fallbackPendingAtFirstSubmit = false;
            const queuePrototype = Object.getPrototypeOf(engine._lite._device.queue) as { submit: GPUQueue["submit"] };
            const submit = queuePrototype.submit;
            let trackingFirstFrame = false;
            queuePrototype.submit = function (commandBuffers): undefined {
                if (trackingFirstFrame && firstSubmittedTasks === null) {
                    firstSubmittedTasks = executedTasks.slice();
                    fallbackPendingAtFirstSubmit = pendingFallbackRequests > 0;
                    queuePrototype.submit = submit;
                }
                submit.call(this, commandBuffers);
            };
            engine.runRenderLoop(() => {
                if (!trackingFirstFrame) {
                    trackingFirstFrame = true;
                    for (const task of scene._lite._frameGraph._tasks) {
                        if (task.execute) {
                            const execute = task.execute;
                            task.execute = () => {
                                executedTasks.push(task.name);
                                return execute();
                            };
                        } else {
                            for (const pass of task._passes) {
                                const execute = pass._execute;
                                pass._execute = () => {
                                    executedTasks.push(task.name);
                                    return execute();
                                };
                            }
                        }
                    }
                }
                scene.render();
            });
            while (firstSubmittedTasks === null) {
                await new Promise((resolve) => requestAnimationFrame(resolve));
            }
            return { tasks: firstSubmittedTasks as unknown as string[], originalProducer: scene._lite.defaultRenderTask!.name, fallbackPendingAtFirstSubmit };
        },
        { compatEntry: COMPAT_ENTRY }
    );

    await requestStarted;
    expect(firstFrame.fallbackPendingAtFirstSubmit).toBe(true);
    expect(firstFrame.tasks).toContain(firstFrame.originalProducer);
    expect(firstFrame.tasks).not.toContain("ssr-geometry");
    releaseFallback();
});

test("pre-start compat SSR preserves a natively registered transmission graph", async ({ page }) => {
    await page.goto(`http://localhost:${process.env.LAB_TEST_PORT ?? 5179}/`);

    const result = await page.evaluate(
        async ({ compatEntry, liteEntry }) => {
            const compat = (await import(compatEntry)) as typeof import("../../../packages/babylon-lite-compat/src/index.js");
            const lite = (await import(liteEntry)) as typeof import("../../../packages/babylon-lite/src/index.js");
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = 32;
            document.body.append(canvas);
            const engine = new compat.WebGPUEngine(canvas, { antialias: false });
            await engine.initAsync();
            const scene = new compat.Scene(engine);
            const device = engine._lite._device;
            const specularCube = device.createTexture({
                size: [1, 1, 6],
                dimension: "2d",
                format: "rgba8unorm",
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
            });
            const brdfLut = device.createTexture({
                size: [1, 1],
                format: "rgba8unorm",
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
            });
            scene._lite._envTextures = {
                specularCube,
                specularCubeView: specularCube.createView({ dimension: "cube" }),
                brdfLut,
                brdfLutView: brdfLut.createView(),
                cubeSampler: device.createSampler(),
                brdfSampler: device.createSampler(),
                irradianceSH: new Float32Array(27),
                sphericalHarmonics: new Float32Array(36),
                lodGenerationScale: 0.8,
            };
            const camera = new compat.FreeCamera("camera", compat.Vector3.Zero(), scene);
            camera.setTarget(new compat.Vector3(0, 0, 1));
            const glass = compat.MeshBuilder.CreateBox("glass", { size: 1 }, scene);
            glass.position.z = 3;
            const material = new compat.PBRMaterial("glass", scene);
            lite.setPbrTransmission(material._lite, { intensity: 1 });
            glass.material = material;
            const pipeline = new compat.SSRRenderingPipeline("ssr", scene, [camera]);
            let startupError = "";
            try {
                await (engine as unknown as { _start(): Promise<void> })._start();
            } catch (reason) {
                startupError = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
            }
            const original = scene._lite.defaultRenderTask!;
            const taskNames = scene._lite._frameGraph._tasks.map((task) => task.name);
            const transmissionInstalled = typeof (original as typeof original & { _executeWithTransmission?: unknown })._executeWithTransmission === "function";
            const originalEnabled = original.executionEnabled !== false;
            const pipelineDeclined = !pipeline.isReady() && scene.postProcessRenderPipelineManager._getPipeline("ssr") === undefined;
            engine.dispose();
            return { taskNames, originalName: original.name, transmissionInstalled, originalEnabled, pipelineDeclined, startupError };
        },
        { compatEntry: COMPAT_ENTRY, liteEntry: LITE_ENTRY }
    );

    expect(result.startupError).toBe("");
    expect(result.transmissionInstalled).toBe(true);
    expect(result.pipelineDeclined).toBe(true);
    expect(result.taskNames).toContain(result.originalName);
    expect(result.taskNames).toContain("transmission-image-processing");
    expect(result.originalEnabled).toBe(true);
});
