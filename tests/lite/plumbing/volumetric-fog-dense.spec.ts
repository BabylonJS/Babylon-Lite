import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;

test("bright physical fog preserves linear results across storage-unit and temporal changes", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    const results = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const runs = [];
        for (const radial of [false, true]) {
            for (const temporal of [false, true]) {
                const engine = await lite.createEngine(new OffscreenCanvas(33, 33), { msaaSamples: 1 });
                const device = engine._device;
                const errors: string[] = [];
                device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
                const scene = lite.createSceneContext(engine);
                scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
                scene.camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
                scene.camera.nearPlane = 0.1;
                scene.camera.farPlane = 100;
                const sun = lite.createDirectionalLight([1, 0, 0], 1000);
                lite.addToScene(scene, sun);
                const fog = lite.enableVolumetricFog(scene, engine, {
                    density: 0.125,
                    maxDensity: 0.125,
                    albedo: [0.9, 0.8, 0.7],
                    ambientRadiance: [10, 20, 30],
                    sun,
                    anisotropy: 0.6,
                    maxDistance: 35.1,
                    tileSize: 33,
                    depthSlices: 256,
                    depthMapping: { kind: "linear" },
                    rayDistanceSampling: radial,
                    temporalReprojection: temporal,
                    temporalHistoryWeight: 6 / 7,
                });
                const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                try {
                    await lite.registerScene(scene);
                    const module = device.createShaderModule({
                        code: `@group(0)@binding(0)var image:texture_2d<f32>;
@group(0)@binding(1)var<storage,read_write> result:vec4f;
@compute @workgroup_size(1)fn main(){result=textureLoad(image,vec2i(16),0);}`,
                    });
                    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
                    const binding = device.createBindGroup({
                        layout: pipeline.getBindGroupLayout(0),
                        entries: [
                            { binding: 0, resource: fog._task._config.rt._colorTexture!.createView() },
                            { binding: 1, resource: { buffer: output } },
                        ],
                    });
                    const capture = async (frames: number): Promise<number[]> => {
                        for (let frame = 0; frame < frames; frame++) {
                            lite.renderFrame(engine, 16);
                        }
                        const encoder = device.createCommandEncoder();
                        const pass = encoder.beginComputePass();
                        pass.setPipeline(pipeline);
                        pass.setBindGroup(0, binding);
                        pass.dispatchWorkgroups(1);
                        pass.end();
                        encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
                        device.queue.submit([encoder.finish()]);
                        await readback.mapAsync(GPUMapMode.READ);
                        const values = Array.from(new Float32Array(readback.getMappedRange()));
                        readback.unmap();
                        return values;
                    };
                    const dim = await capture(8);
                    const initialScale = fog._radianceScale;
                    sun.intensity = 100000;
                    const bright = await capture(64);
                    const brightScale = fog._radianceScale;
                    sun.intensity = 1000;
                    const restored = await capture(1);
                    runs.push({ radial, temporal, dim, bright, restored, initialScale, brightScale, restoredScale: fog._radianceScale, errors });
                } finally {
                    if (readback.mapState === "mapped") {
                        readback.unmap();
                    }
                    output.destroy();
                    readback.destroy();
                    lite.disposeScene(scene);
                    lite.disposeEngine(engine);
                }
            }
        }
        return runs;
    }, ENTRY);
    const phase = (0.1193662073189215 * (1 - 0.6 ** 2)) / ((2 + 0.6 ** 2) * (1 + 0.6 ** 2) ** 1.5);
    for (const run of results) {
        expect(run.errors).toEqual([]);
        expect(run.initialScale).toBe(1);
        expect(run.brightScale).toBeLessThan(1);
        expect(run.restoredScale).toBe(1);
        const travel = 35 * (run.radial ? 1 - Math.sqrt(3) / (2 * 256) : 1);
        for (const [pixels, intensity] of [
            [run.dim, 1000],
            [run.bright, 100000],
            [run.restored, 1000],
        ] as const) {
            expect(pixels.every(Number.isFinite)).toBe(true);
            for (let channel = 0; channel < 3; channel++) {
                const expected = [0.9, 0.8, 0.7][channel]! * (intensity * phase + [10, 20, 30][channel]!) * (1 - Math.exp(-0.125 * travel));
                // Allow one half-float ULP per store, amplified by the history's 1/(1-6/7) gain.
                const roundingBound = ((run.temporal ? 7 : 0) + 4) / 1024;
                expect(Math.abs(pixels[channel]! / expected - 1), `${run.radial}/${run.temporal}/${intensity}/${channel}`).toBeLessThan(roundingBound);
            }
        }
    }
});

test("height atmosphere attenuates opaque and sorted PBR before fog composition and restores on disposal", async ({ page }) => {
    await page.goto("/");
    const results = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const runs = [];
        for (const blended of [false, true]) {
            const engine = await lite.createEngine(new OffscreenCanvas(33, 33), { msaaSamples: 1 });
            const device = engine._device;
            const scene = lite.createSceneContext(engine);
            scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
            scene.camera = lite.createFreeCamera({ x: 0, y: 4.95, z: 0 }, { x: 0, y: 4.95, z: 1 });
            scene.camera.nearPlane = 0.1;
            scene.camera.farPlane = 100;
            const sun = lite.createDirectionalLight([0, -0.8, 0.6], 4);
            lite.addToScene(scene, sun);
            const box = lite.createBox(engine, 20);
            box.position.set(0, 4.95, 14);
            box.material = lite.createPbrMaterial({ baseColorFactor: [0.5, 0.5, 0.5, 1], metallicFactor: 0, roughnessFactor: 1, alphaBlend: blended, alpha: blended ? 0.4 : 1 });
            lite.addToScene(scene, box);
            const fog = lite.enableVolumetricFog(scene, engine, {
                density: 0.125,
                maxDensity: 0.125,
                height: 4,
                heightFalloff: 0.328940332,
                albedo: [0, 0, 0],
                ambientRadiance: [0, 0, 0],
                sun,
                tileSize: 33,
                depthSlices: 256,
                maxDistance: 10,
                depthMapping: { kind: "linear" },
                rayDistanceSampling: true,
                temporalReprojection: true,
            });
            lite.enableVolumetricFogSunAttenuation(fog);
            lite.enableVolumetricFogTransparency(fog);
            const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            try {
                await lite.registerScene(scene);
                const module = device.createShaderModule({
                    code: `@group(0)@binding(0)var image:texture_2d<f32>;
@group(0)@binding(1)var<storage,read_write> result:vec4f;
@compute @workgroup_size(1)fn main(){result=textureLoad(image,vec2i(16),0);}`,
                });
                const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
                const binding = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: fog._task._config.rt._colorTexture!.createView() },
                        { binding: 1, resource: { buffer: output } },
                    ],
                });
                const capture = async (): Promise<number[]> => {
                    lite.renderFrame(engine, 16);
                    const encoder = device.createCommandEncoder();
                    const pass = encoder.beginComputePass();
                    pass.setPipeline(pipeline);
                    pass.setBindGroup(0, binding);
                    pass.dispatchWorkgroups(1);
                    pass.end();
                    encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
                    device.queue.submit([encoder.finish()]);
                    await readback.mapAsync(GPUMapMode.READ);
                    const pixels = Array.from(new Float32Array(readback.getMappedRange()));
                    readback.unmap();
                    return pixels;
                };
                fog.enabled = false;
                const off = await capture();
                fog.enabled = true;
                const on = await capture();
                lite.disposeVolumetricFog(fog);
                const disposed = await capture();
                runs.push({ blended, off, on, disposed });
            } finally {
                output.destroy();
                readback.destroy();
                lite.disposeScene(scene);
                lite.disposeEngine(engine);
            }
        }
        return runs;
    }, ENTRY);
    const density = 0.125 * Math.exp(-0.328940332 * 0.95);
    const atmosphere = Math.exp(-density / (0.328940332 * 0.8));
    const transmission = atmosphere * Math.exp(-density * (4 - 0.1 - (Math.sqrt(3) * 9.9) / (2 * 256)));
    for (const run of results) {
        expect(run.off[0]).toBeGreaterThan(0.01);
        for (let channel = 0; channel < 3; channel++) {
            expect(run.on[channel]! / run.off[channel]!, JSON.stringify(run)).toBeCloseTo(transmission, 2);
            expect(run.disposed[channel]).toBeCloseTo(run.off[channel]!, 4);
        }
    }
});
