import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;

for (const msaa of [1, 4] as const) {
    for (const radial of [false, true]) {
        test(`transparent fog composes linear radiance at surface depth (${msaa}x, ${radial ? "radial" : "axial"})`, async ({ page }) => {
            test.setTimeout(120_000);
            await page.goto("/");
            const results = await page.evaluate(
                async ({ entry, msaa, radial }) => {
                    const lite = (await import(entry)) as typeof Lite;
                    const runs = [];
                    for (const variant of ["perspective", "orthographic", "temporal"] as const) {
                        const engine = await lite.createEngine(new OffscreenCanvas(33, 33), { msaaSamples: msaa });
                        const device = engine._device;
                        const errors: string[] = [];
                        device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
                        const scene = lite.createSceneContext(engine);
                        const output = device.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                        const readback = device.createBuffer({ size: 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                        try {
                            const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
                            camera.nearPlane = 0.1;
                            camera.farPlane = 20;
                            camera.fov = Math.PI / 3;
                            if (variant === "orthographic") {
                                lite.enableOrthographicCamera(camera, { halfHeight: 2, left: -2, right: 6, bottom: -3, top: 1 });
                            }
                            scene.camera = camera;
                            const makeSurface = (depth: number, color: [number, number, number], alpha: number, blended: boolean) => {
                                const mesh = lite.createBox(engine, 20);
                                mesh.position.set(0, 0, depth + 10);
                                const material = lite.createPbrMaterial({ baseColorFactor: [0, 0, 0, 1], metallicFactor: 0, roughnessFactor: 1, alpha, alphaBlend: blended });
                                lite.setPbrEmissive(material, color);
                                mesh.material = material;
                                lite.addToScene(scene, mesh);
                                return { mesh, material };
                            };
                            const near = makeSurface(4, [0.4, 0.08, 0.04], 0, true);
                            const back = makeSurface(10, [0.08, 0.15, 0.28], 1, false);
                            const far = makeSurface(7, [0.05, 0.3, 0.08], 0, true);
                            const fog = lite.enableVolumetricFog(scene, engine, {
                                density: 0.15,
                                maxDensity: 0.15,
                                albedo: [0.3, 0.8, 1],
                                ambientRadiance: [0.18, 0.06, 0.1],
                                tileSize: 1,
                                depthSlices: 256,
                                maxDistance: 12,
                                depthMapping: { kind: "linear" },
                                rayDistanceSampling: radial,
                                temporalReprojection: variant === "temporal",
                                temporalHistoryWeight: 6 / 7,
                            });
                            lite.enableVolumetricFogTransparency(fog);
                            await lite.registerScene(scene);
                            const shader = device.createShaderModule({
                                label: "transparent-fog-linear-probe",
                                code: `@group(0)@binding(0)var image:${msaa === 1 ? "texture_2d<f32>" : "texture_multisampled_2d<f32>"};
@group(0)@binding(1)var<storage,read_write> result:array<vec4f,2>;
@compute @workgroup_size(1)fn main(@builtin(global_invocation_id)id:vec3u){
let dimensions=textureDimensions(image);
let coord=select(vec2i(dimensions/2u),vec2i(3,5),id.x==1u);
${msaa === 1 ? "result[id.x]=textureLoad(image,coord,0);" : "var color=vec4f(0.0);let count=textureNumSamples(image);for(var sample=0u;sample<count;sample++){color+=textureLoad(image,coord,i32(sample));}result[id.x]=color/f32(count);"}
}`,
                            });
                            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
                            const capture = async (): Promise<number[][]> => {
                                lite.renderFrame(engine, 16);
                                const texture = fog._task._config.rt._colorTexture;
                                if (!texture) {
                                    throw new Error("The linear fog target was not recorded.");
                                }
                                const bindings = device.createBindGroup({
                                    layout: pipeline.getBindGroupLayout(0),
                                    entries: [
                                        { binding: 0, resource: texture.createView() },
                                        { binding: 1, resource: { buffer: output } },
                                    ],
                                });
                                const encoder = device.createCommandEncoder();
                                const pass = encoder.beginComputePass();
                                pass.setPipeline(pipeline);
                                pass.setBindGroup(0, bindings);
                                pass.dispatchWorkgroups(2);
                                pass.end();
                                encoder.copyBufferToBuffer(output, 0, readback, 0, 32);
                                device.queue.submit([encoder.finish()]);
                                await readback.mapAsync(GPUMapMode.READ);
                                const values = new Float32Array(readback.getMappedRange());
                                const pixels = [Array.from(values.subarray(0, 4)), Array.from(values.subarray(4, 8))];
                                readback.unmap();
                                return pixels;
                            };
                            const stages = [];
                            stages.push({ name: "opaque", pixels: await capture(), nearAlpha: 0, farAlpha: 0, fog: true, depth: 10, width: 33, height: 33 });
                            far.material.alpha = 0.35;
                            lite.markMaterialUboDirty(far.material);
                            stages.push({ name: "one layer", pixels: await capture(), nearAlpha: 0, farAlpha: 0.35, fog: true, depth: 10, width: 33, height: 33 });
                            near.material.alpha = 0.6;
                            lite.markMaterialUboDirty(near.material);
                            stages.push({ name: "two layers", pixels: await capture(), nearAlpha: 0.6, farAlpha: 0.35, fog: true, depth: 10, width: 33, height: 33 });
                            fog.enabled = false;
                            stages.push({ name: "disabled", pixels: await capture(), nearAlpha: 0.6, farAlpha: 0.35, fog: false, depth: 10, width: 33, height: 33 });
                            fog.enabled = true;
                            stages.push({ name: "reenabled", pixels: await capture(), nearAlpha: 0.6, farAlpha: 0.35, fog: true, depth: 10, width: 33, height: 33 });
                            lite.setEngineSize(engine, 41, 35);
                            stages.push({ name: "resized", pixels: await capture(), nearAlpha: 0.6, farAlpha: 0.35, fog: true, depth: 10, width: 41, height: 35 });
                            back.mesh.position.z = 12;
                            stages.push({ name: "occluded", pixels: await capture(), nearAlpha: 0.6, farAlpha: 0.35, fog: true, depth: 2, width: 41, height: 35 });
                            back.mesh.position.z = 20;
                            lite.disposeVolumetricFog(fog);
                            stages.push({ name: "disposed", pixels: await capture(), nearAlpha: 0.6, farAlpha: 0.35, fog: false, depth: 10, width: 41, height: 35 });
                            await device.queue.onSubmittedWorkDone();
                            runs.push({ variant, stages, errors });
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
                    return runs;
                },
                { entry: ENTRY, msaa, radial }
            );
            const colors = { back: [0.08, 0.15, 0.28], far: [0.05, 0.3, 0.08], near: [0.4, 0.08, 0.04] };
            const scattering = [0.3 * 0.18, 0.8 * 0.06, 0.1];
            for (const run of results) {
                expect(run.errors, run.variant).toEqual([]);
                for (const stage of run.stages) {
                    for (let probe = 0; probe < stage.pixels.length; probe++) {
                        const x = probe === 0 ? Math.floor(stage.width / 2) : 3;
                        const y = probe === 0 ? Math.floor(stage.height / 2) : 5;
                        const ndcX = ((x + 0.5) / stage.width) * 2 - 1;
                        const ndcY = 1 - ((y + 0.5) / stage.height) * 2;
                        const rayZ =
                            run.variant === "orthographic" ? 1 : 1 / Math.hypot(1, ndcX * (stage.width / stage.height) * Math.tan(Math.PI / 6), ndcY * Math.tan(Math.PI / 6));
                        const transfer = (color: number[], depth: number): number[] => {
                            const length = radial ? depth / rayZ - 0.1 : (depth - 0.1) / rayZ;
                            const transmittance = stage.fog ? Math.exp(-0.15 * length) : 1;
                            return color.map((value, channel) => value * transmittance + scattering[channel]! * (1 - transmittance));
                        };
                        let expected = transfer(colors.back, stage.depth);
                        if (stage.depth > 7) {
                            const far = transfer(colors.far, 7);
                            const near = transfer(colors.near, 4);
                            expected = expected.map((value, channel) => value * (1 - stage.farAlpha) + far[channel]! * stage.farAlpha);
                            expected = expected.map((value, channel) => value * (1 - stage.nearAlpha) + near[channel]! * stage.nearAlpha);
                        }
                        const actual = stage.pixels[probe]!;
                        expect(actual.every(Number.isFinite), `${run.variant}/${stage.name}`).toBe(true);
                        for (let channel = 0; channel < 3; channel++) {
                            expect(Math.abs(actual[channel]! - expected[channel]!), `${run.variant}/${stage.name}/probe${probe}/channel${channel}`).toBeLessThan(0.003);
                        }
                        // Preserve PBR's existing additive HDR alpha channel, not optical transmittance.
                        const expectedAlpha = stage.depth > 7 ? 1 + stage.nearAlpha + stage.farAlpha : 1;
                        expect(Math.abs(actual[3]! - expectedAlpha)).toBeLessThan(0.002);
                    }
                }
            }
        });
    }
}
