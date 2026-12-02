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

test("SSR present matches the disabled clear and composites color-only blended pixels over it", async ({ page }) => {
    await page.goto(`http://localhost:${process.env.LAB_TEST_PORT ?? 5179}/`);
    await page.addScriptTag({ content: script });
    const pixels = await page.evaluate(async () => {
        const api = (window as unknown as { coveragePresentTest: typeof CoveragePresent }).coveragePresentTest;
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
            throw new Error("WebGPU adapter unavailable for coverage-aware SSR present validation.");
        }
        const device = await adapter.requestDevice();
        const width = 3;
        const color = device.createTexture({
            size: [width, 1],
            format: "rgba8unorm",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        const depth = device.createTexture({
            size: [width, 1],
            format: "depth32float",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        const output = device.createTexture({
            size: [width, 1],
            format: "rgba8unorm",
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        });
        device.queue.writeTexture({ texture: color }, new Uint8Array([0, 0, 0, 0, 64, 10, 3, 128, 3, 10, 64, 255]), { bytesPerRow: width * 4 }, [width, 1]);
        device.queue.writeTexture({ texture: depth }, new Float32Array([0, 0, 0.5]), { bytesPerRow: width * 4 }, [width, 1]);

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
        const scene = {
            clearColor: { r: 0, g: 0.9, b: 1, a: 1 },
            imageProcessing: { exposure: 1, contrast: 1, toneMappingEnabled: false },
        } as unknown as SceneContext;
        const task = api.createCoverageAwareImageProcessingTask({ source, coverageDepth }, engine, scene);
        task.record();
        const encoder = device.createCommandEncoder();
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
        device.destroy();
        return result;
    });

    expect(pixels.slice(0, 4)).toEqual([0, 230, 255, 255]);
    expect(pixels.slice(4, 8)).toEqual([68, 144, 144, 255]);
    expect(pixels.slice(8, 12)).toEqual([34, 59, 136, 255]);
});

test("SSR presentation preserves the background behind an alpha-blended PBR draw", async ({ page }) => {
    await page.goto(`http://localhost:${process.env.LAB_TEST_PORT ?? 5179}/`);
    await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof import("../../../packages/babylon-lite/src/index.js");
        const render = async (id: string, coverageAware: boolean): Promise<void> => {
            const canvas = document.createElement("canvas");
            canvas.id = id;
            canvas.width = canvas.height = 32;
            document.body.append(canvas);
            const engine = await lite.createEngine(canvas, { msaaSamples: 1 });
            const scene = lite.createSceneContext(engine, { defaultRenderTask: !coverageAware });
            scene.clearColor = { r: 0, g: 0.9, b: 1, a: 1 };
            const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
            camera.nearPlane = 0.1;
            camera.farPlane = 10;
            scene.camera = camera;
            const box = lite.createBox(engine, 2);
            box.position.z = 3;
            const material = lite.createPbrMaterial({ baseColorFactor: [0.25, 0.04, 0.01, 0.5], alphaBlend: true });
            lite.setPbrUnlit(material);
            box.material = material;
            lite.addToScene(scene, box);
            if (coverageAware) {
                const color = lite.createSurfaceRenderTargetTexture(engine, { format: "rgba16float", samples: 1, size: engine }).rt;
                const geometry = lite.createGeometryRendererTask(
                    {
                        samples: 1,
                        targetTexture: color,
                        targetTextureClearColor: { r: 0, g: 0, b: 0, a: 0 },
                        textureDescriptions: [{ type: lite.GeometryTextureType.VIEW_NORMAL }],
                    },
                    engine,
                    scene
                );
                lite.addTask(scene, geometry);
                lite.addTask(scene, lite.createCoverageAwareImageProcessingTask({ source: color, coverageDepth: geometry.geometryDepthTexture }, engine, scene));
            }
            await lite.registerScene(scene);
            lite.renderFrame(engine, 0);
            await engine._device.queue.onSubmittedWorkDone();
        };
        await render("direct", false);
        await render("coverage", true);
    }, ENTRY);

    const center = async (selector: string): Promise<number[]> => {
        const png = PNG.sync.read(await page.locator(selector).screenshot());
        const offset = (Math.floor(png.height / 2) * png.width + Math.floor(png.width / 2)) * 4;
        return Array.from(png.data.slice(offset, offset + 4));
    };
    const direct = await center("#direct");
    const coverage = await center("#coverage");
    expect(Math.max(...coverage.map((value, index) => Math.abs(value - direct[index]!)))).toBeLessThanOrEqual(20);
});
