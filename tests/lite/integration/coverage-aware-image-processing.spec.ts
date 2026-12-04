import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { PNG } from "pngjs";
import { resolve } from "node:path";

import type { EngineContext, RenderTarget, SceneContext } from "../../../packages/babylon-lite/src/index.js";
import type * as CoveragePresent from "../../../packages/babylon-lite/src/frame-graph/coverage-aware-image-processing-task.js";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;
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

test("the compat SSR chain preserves clear and blended coverage at the same pixels as direct rendering", async ({ page }) => {
    await page.goto(`http://localhost:${process.env.LAB_TEST_PORT ?? 5179}/`);
    await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof import("../../../packages/babylon-lite/src/index.js");
        const render = async (id: string, ssr: boolean): Promise<void> => {
            const canvas = document.createElement("canvas");
            canvas.id = id;
            canvas.width = canvas.height = 64;
            document.body.append(canvas);
            const engine = await lite.createEngine(canvas, { msaaSamples: 1 });
            const scene = lite.createSceneContext(engine, { defaultRenderTask: !ssr });
            scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
            scene.imageProcessing.contrast = 0.5;
            const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
            camera.nearPlane = 0.1;
            camera.farPlane = 10;
            scene.camera = camera;
            const transparent = lite.createBox(engine, 1);
            transparent.position.x = -0.25;
            transparent.position.z = 3;
            const transparentMaterial = lite.createPbrMaterial({ baseColorFactor: [0.25, 0.04, 0.01, 0.5], alphaBlend: true });
            lite.setPbrUnlit(transparentMaterial);
            transparent.material = transparentMaterial;
            lite.addToScene(scene, transparent);
            const opaque = lite.createBox(engine, 0.7);
            opaque.position.x = 0.55;
            opaque.position.z = 4;
            const opaqueMaterial = lite.createPbrMaterial({ baseColorFactor: [0.02, 0.2, 0.7, 1] });
            lite.setPbrUnlit(opaqueMaterial);
            opaque.material = opaqueMaterial;
            lite.addToScene(scene, opaque);
            if (ssr) {
                const color = lite.createSurfaceRenderTargetTexture(engine, { format: "rgba16float", samples: 1, size: engine }).rt;
                const geometry = lite.createGeometryRendererTask(
                    {
                        samples: 1,
                        targetTexture: color,
                        targetTextureClearColor: { r: 0, g: 0, b: 0, a: 0 },
                        textureDescriptions: [
                            { type: lite.GeometryTextureType.VIEW_NORMAL },
                            { type: lite.GeometryTextureType.REFLECTIVITY },
                            lite.createEnvironmentSpecularTextureDescription(),
                        ],
                    },
                    engine,
                    scene
                );
                if (!geometry.geometryViewNormalTexture || !geometry.geometryReflectivityTexture || !geometry.geometryEnvironmentSpecularTexture) {
                    throw new Error(
                        `Missing geometry outputs: ${JSON.stringify({
                            normal: !!geometry.geometryViewNormalTexture,
                            reflectivity: !!geometry.geometryReflectivityTexture,
                            environment: !!geometry.geometryEnvironmentSpecularTexture,
                        })}`
                    );
                }
                const pyramid = lite.createDepthPyramid(engine, { width: 1, height: 1, reduce: "nearestFarthest" });
                const depth = lite.createDepthPyramidTask(engine, scene, { pyramid, source: () => geometry.geometryDepthTexture });
                const reflections = lite.createScreenSpaceReflectionTask(
                    {
                        sourceTexture: color,
                        depthPyramid: pyramid,
                        normalTexture: geometry.geometryViewNormalTexture,
                        reflectivityTexture: geometry.geometryReflectivityTexture,
                        camera,
                        maxDistance: 1000,
                        maxSteps: 512,
                        thickness: 0.5,
                        edgeFade: 0.05,
                        minReflectance: 0.04,
                        roughnessBlur: 0,
                        environment: null,
                    },
                    engine,
                    scene
                );
                const composite = lite.createScreenSpaceReflectionCompositeTask(
                    {
                        reflections,
                        specularTexture: geometry.geometryEnvironmentSpecularTexture,
                        colorTexture: color,
                        strength: 1,
                    },
                    engine,
                    scene
                );
                lite.addTask(scene, geometry);
                lite.addTask(scene, depth);
                lite.addTask(scene, reflections);
                lite.addTask(scene, composite);
                lite.addTask(scene, lite.createCoverageAwareImageProcessingTask({ source: composite.outputTexture, coverageDepth: geometry.geometryDepthTexture }, engine, scene));
            }
            await lite.registerScene(scene);
            lite.renderFrame(engine, 0);
            await engine._device.queue.onSubmittedWorkDone();
        };
        await render("direct", false);
        await render("ssr", true);
    }, ENTRY);

    const samples = async (selector: string): Promise<number[][]> => {
        const png = PNG.sync.read(await page.locator(selector).screenshot());
        return [
            [6, 6],
            [26, 32],
            [36, 32],
        ].map(([x, y]) => {
            const offset = (y! * png.width + x!) * 4;
            return Array.from(png.data.slice(offset, offset + 4));
        });
    };
    const direct = await samples("#direct");
    const ssr = await samples("#ssr");
    for (let i = 0; i < direct.length; i++) {
        expect(Math.max(...ssr[i]!.map((value, channel) => Math.abs(value - direct[i]![channel]!))), JSON.stringify({ direct, ssr, sample: i })).toBeLessThanOrEqual(20);
    }
    expect(direct[0]).toEqual([0, 0, 0, 255]);
});
