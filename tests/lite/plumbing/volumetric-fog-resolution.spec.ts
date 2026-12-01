import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;

interface Run {
    readonly before: readonly number[];
    readonly after: readonly number[];
    readonly replaced: boolean;
    readonly released: boolean;
    readonly pixels: readonly number[];
    readonly errors: readonly string[];
}

for (const volumes of [false, true]) {
    test(`a froxel resolution changed at run time reallocates the volumes and matches a fresh installation${volumes ? " (fog volumes)" : ""}`, async ({ page }) => {
        test.setTimeout(120_000);
        await page.goto("/");
        const runs = await page.evaluate(
            async ({ entry, volumes }) => {
                const lite = (await import(entry)) as typeof Lite;
                const run = async (initial: readonly [number, number], live: readonly [number, number] | null): Promise<Run> => {
                    const engine = await lite.createEngine(new OffscreenCanvas(64, 32), { msaaSamples: 1 });
                    const device = engine._device;
                    const errors: string[] = [];
                    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
                    const scene = lite.createSceneContext(engine);
                    scene.clearColor = { r: 0.2, g: 0.3, b: 0.5, a: 1 };
                    const camera = lite.createFreeCamera({ x: 0, y: 1, z: 0 }, { x: 0, y: 0.4, z: 1 });
                    camera.nearPlane = 0.5;
                    camera.farPlane = 60;
                    scene.camera = camera;
                    // Height fog (or a box volume culled per tile) varies across the view, so the grid resolution shapes the result.
                    const fog = lite.enableVolumetricFog(scene, engine, {
                        density: volumes ? 0 : 0.08,
                        height: 0,
                        heightFalloff: 0.4,
                        maxDensity: 0.2,
                        albedo: [1, 1, 1],
                        ambientRadiance: [0.6, 0.5, 0.4],
                        tileSize: initial[0],
                        depthSlices: initial[1],
                        maxDistance: 20,
                    });
                    if (volumes) {
                        const box = lite.createFogVolume({ shape: "box", size: [3, 2, 6], density: 0.15, maxDensity: 0.2, edgeFade: 0.2 });
                        box.position.set(0.8, -2, 8);
                        lite.enableVolumetricFogVolumes(fog, [box]);
                    }
                    const dimensions = (): number[] => [fog._gpu!.integrated.width, fog._gpu!.integrated.height, fog._gpu!.integrated.depth];
                    const output = device.createBuffer({ size: 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                    const readback = device.createBuffer({ size: 64, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                    try {
                        await lite.registerScene(scene);
                        lite.renderFrame(engine, 16);
                        const before = dimensions();
                        const previous = fog._gpu!;
                        if (live) {
                            fog.tileSize = live[0];
                            fog.depthSlices = live[1];
                            lite.renderFrame(engine, 32);
                            // The replacement grid is validated under GPU error scopes and published at the start of a later frame.
                            for (let frame = 0; frame < 30 && fog._gpu === previous; frame++) {
                                await device.queue.onSubmittedWorkDone();
                                lite.renderFrame(engine, 48 + frame * 16);
                            }
                        }
                        const probe = await device.createComputePipelineAsync({
                            layout: "auto",
                            compute: {
                                module: device.createShaderModule({
                                    code: `@group(0)@binding(0)var image:texture_2d<f32>;
@group(0)@binding(1)var<storage,read_write> values:array<vec4f,4>;
@compute @workgroup_size(1)fn main(){values[0]=textureLoad(image,vec2i(5,3),0);values[1]=textureLoad(image,vec2i(30,12),0);values[2]=textureLoad(image,vec2i(47,21),0);values[3]=textureLoad(image,vec2i(60,29),0);}`,
                                }),
                                entryPoint: "main",
                            },
                        });
                        const encoder = device.createCommandEncoder();
                        const pass = encoder.beginComputePass();
                        pass.setPipeline(probe);
                        pass.setBindGroup(
                            0,
                            device.createBindGroup({
                                layout: probe.getBindGroupLayout(0),
                                entries: [
                                    { binding: 0, resource: fog._task._config.rt._colorTexture!.createView() },
                                    { binding: 1, resource: { buffer: output } },
                                ],
                            })
                        );
                        pass.dispatchWorkgroups(1);
                        pass.end();
                        encoder.copyBufferToBuffer(output, 0, readback, 0, 64);
                        device.queue.submit([encoder.finish()]);
                        await readback.mapAsync(GPUMapMode.READ);
                        const pixels = Array.from(new Float32Array(readback.getMappedRange()));
                        readback.unmap();
                        return { before, after: dimensions(), replaced: fog._gpu !== previous, released: previous.integrated.texture === null, pixels, errors };
                    } finally {
                        output.destroy();
                        readback.destroy();
                        lite.disposeScene(scene);
                        lite.disposeEngine(engine);
                    }
                };
                return { live: await run([16, 8], [8, 24]), fresh: await run([8, 24], null) };
            },
            { entry: ENTRY, volumes }
        );
        expect(runs.live.before).toEqual([4, 2, 8]);
        expect(runs.live.after).toEqual([8, 4, 24]);
        expect(runs.live.replaced).toBe(true);
        expect(runs.live.released).toBe(true);
        expect(runs.fresh.after).toEqual([8, 4, 24]);
        expect(runs.live.errors).toEqual([]);
        expect(runs.fresh.errors).toEqual([]);
        for (let index = 0; index < runs.fresh.pixels.length; index++) {
            expect(runs.live.pixels[index]).toBeCloseTo(runs.fresh.pixels[index]!, 3);
        }
        // Some probe sees fog, not the clear colour.
        expect(Math.max(...[0, 4, 8, 12].map((index) => Math.abs(runs.fresh.pixels[index]! - 0.2)))).toBeGreaterThan(0.01);
    });
}
