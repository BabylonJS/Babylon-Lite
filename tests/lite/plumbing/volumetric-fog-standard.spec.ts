import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;

interface Processing {
    readonly exposure: number;
    readonly contrast: number;
    readonly toneMapping: boolean;
}

/** The shared linear present (image-processing-task.ts) for one channel. */
function present(value: number, { exposure, contrast, toneMapping }: Processing): number {
    let c = value * exposure;
    if (toneMapping) {
        c = 1 - 2 ** (-1.590579 * c);
    }
    c = Math.min(Math.max(Math.max(c, 0) ** (1 / 2.2), 0), 1);
    const high = c * c * (3 - 2 * c);
    c = contrast < 1 ? 0.5 + (c - 0.5) * contrast : c + (high - c) * (contrast - 1);
    return Math.max(c, 0);
}

const WALL = [0.8, 0.45, 0.12] as const;
const PROCESSING: readonly Processing[] = [
    { exposure: 1, contrast: 1, toneMapping: false },
    { exposure: 1.7, contrast: 0.8, toneMapping: true },
    { exposure: 0.6, contrast: 1.4, toneMapping: true },
];

test("linear Standard materials keep their display colour and composite with fog in linear light", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    const runs = await page.evaluate(
        async ({ entry, processing, wall }) => {
            const lite = (await import(entry)) as typeof Lite;
            const results: { wall: number[]; sky: number[]; transmittance: number; errors: string[]; rejected: string }[] = [];
            for (const [index, settings] of processing.entries()) {
                for (const density of [0, 0.05]) {
                    const engine = await lite.createEngine(new OffscreenCanvas(32, 32), { msaaSamples: 1 });
                    const device = engine._device;
                    const errors: string[] = [];
                    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
                    const scene = lite.createSceneContext(engine);
                    scene.clearColor = { r: 0.2, g: 0.3, b: 0.5, a: 1 };
                    scene.imageProcessing.exposure = settings.exposure;
                    scene.imageProcessing.contrast = settings.contrast;
                    scene.imageProcessing.toneMappingEnabled = settings.toneMapping;
                    const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
                    camera.nearPlane = 0.5;
                    camera.farPlane = 60;
                    lite.enableOrthographicCamera(camera, { halfHeight: 4 });
                    scene.camera = camera;
                    // An unlit Standard wall covering the left half, beyond the fog range like the sky.
                    const box = lite.createBox(engine, 8);
                    box.position.set(-4, 0, 40);
                    const material = lite.createStandardMaterial();
                    material.disableLighting = true;
                    material.emissiveColor = [...wall] as [number, number, number];
                    box.material = material;
                    lite.addToScene(scene, box);
                    let rejected = "";
                    if (index === 0 && density === 0) {
                        try {
                            lite.enableVolumetricFog(scene, engine, { density: 0 });
                        } catch (error) {
                            rejected = (error as Error).message;
                        }
                    }
                    lite.enableLinearStandardMaterials(scene);
                    const fog = lite.enableVolumetricFog(scene, engine, {
                        density,
                        maxDensity: 0.05,
                        albedo: [1, 1, 1],
                        ambientRadiance: [0.6, 0.5, 0.4],
                        tileSize: 8,
                        depthSlices: 16,
                        maxDistance: 20,
                        depthMapping: { kind: "linear" },
                    });
                    const output = device.createBuffer({ size: 48, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                    const readback = device.createBuffer({ size: 48, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                    try {
                        await lite.registerScene(scene);
                        lite.renderFrame(engine, 16);
                        const probe = await device.createComputePipelineAsync({
                            layout: "auto",
                            compute: {
                                module: device.createShaderModule({
                                    code: `@group(0)@binding(0)var image:texture_2d<f32>;
@group(0)@binding(1)var volume:texture_3d<f32>;
@group(0)@binding(2)var<storage,read_write> values:array<vec4f,3>;
@compute @workgroup_size(1)fn main(){values[0]=textureLoad(image,vec2i(8,16),0);values[1]=textureLoad(image,vec2i(24,16),0);values[2]=textureLoad(volume,vec3i(1,2,15),0);}`,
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
                                    { binding: 1, resource: fog._gpu!.integrated.view },
                                    { binding: 2, resource: { buffer: output } },
                                ],
                            })
                        );
                        pass.dispatchWorkgroups(1);
                        pass.end();
                        encoder.copyBufferToBuffer(output, 0, readback, 0, 48);
                        device.queue.submit([encoder.finish()]);
                        await readback.mapAsync(GPUMapMode.READ);
                        const values = Array.from(new Float32Array(readback.getMappedRange()));
                        readback.unmap();
                        results.push({ wall: values.slice(0, 4), sky: values.slice(4, 8), transmittance: values[11]!, errors, rejected });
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
            return results;
        },
        { entry: ENTRY, processing: PROCESSING, wall: WALL }
    );
    expect(runs[0]!.rejected).toContain("enableLinearStandardMaterials");
    for (const [index, settings] of PROCESSING.entries()) {
        const clear = runs[index * 2]!;
        const fogged = runs[index * 2 + 1]!;
        expect(clear.errors).toEqual([]);
        expect(fogged.errors).toEqual([]);
        for (let channel = 0; channel < 3; channel++) {
            // Without fog the present reproduces the Standard colour (8-bit display tolerance).
            expect(Math.abs(present(clear.wall[channel]!, settings) - WALL[channel]!), `wall ${index}/${channel}`).toBeLessThan(1.5 / 255);
            // With fog the wall and sky share one transfer: their linear difference is attenuated by T.
            const expected = fogged.transmittance * (clear.wall[channel]! - clear.sky[channel]!);
            expect(Math.abs(fogged.wall[channel]! - fogged.sky[channel]! - expected), `fog ${index}/${channel}`).toBeLessThanOrEqual(Math.abs(expected) * 0.01 + 1e-3);
        }
        expect(fogged.transmittance).toBeGreaterThan(0.2);
        expect(fogged.transmittance).toBeLessThan(0.6);
    }
});
