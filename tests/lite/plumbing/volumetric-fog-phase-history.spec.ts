import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";
import { fogScatteringPhaseWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-wgsl";

const ENTRY = `/@fs/${resolve(__dirname, "../../..").replace(/\\/g, "/")}/packages/babylon-lite/src/index.ts`;

test("the actual GPU fog phase matches normalized Cornette-Shanks and HDRP's isotropic zero branch", async ({ page }) => {
    await page.goto("/");
    const cases: [number, number][] = [
        [0, -1],
        [0, 0.3],
        [0.35, -1],
        [0.35, 0],
        [0.35, 0.5],
        [0.35, 1],
        [-0.6, -0.5],
        [0.6, 0.75],
    ];
    const result = await page.evaluate(
        async ({ entry, phase, cases }) => {
            const lite = (await import(entry)) as typeof Lite;
            const engine = await lite.createEngine(new OffscreenCanvas(8, 8));
            const device = engine._device;
            const output = device.createBuffer({ size: cases.length * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const readback = device.createBuffer({ size: cases.length * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            try {
                const shader = device.createShaderModule({
                    code: `${phase}
@group(0) @binding(0) var<storage,read_write> values:array<f32>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id:vec3u){
let cases=array<vec2f,${cases.length}>(${cases.map(([g, c]) => `vec2f(${g},${c})`).join(",")});
values[id.x]=fogScatteringPhase(cases[id.x].x,cases[id.x].y);}`,
                });
                const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
                const binding = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: output } }] });
                const encoder = device.createCommandEncoder();
                const pass = encoder.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, binding);
                pass.dispatchWorkgroups(cases.length);
                pass.end();
                encoder.copyBufferToBuffer(output, 0, readback, 0, cases.length * 4);
                device.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                return Array.from(new Float32Array(readback.getMappedRange()));
            } finally {
                if (readback.mapState === "mapped") {
                    readback.unmap();
                }
                readback.destroy();
                output.destroy();
                lite.disposeEngine(engine);
            }
        },
        { entry: ENTRY, phase: fogScatteringPhaseWgsl(), cases }
    );
    for (const [index, [g, cosine]] of cases.entries()) {
        const expected = g === 0 ? 1 / (4 * Math.PI) : (3 * (1 - g * g) * (1 + cosine * cosine)) / (8 * Math.PI * (2 + g * g) * (1 + g * g - 2 * g * cosine) ** 1.5);
        expect(result[index]).toBeCloseTo(expected, 5);
    }
});

for (const radial of [false, true]) {
    for (const orthographic of [false, true]) {
        test(`${radial ? "radial" : "axial"} ${orthographic ? "orthographic" : "perspective"} temporal fog applies the current angular phase without camera-motion lag`, async ({
            page,
        }) => {
            await page.goto("/");
            const result = await page.evaluate(
                async ({ entry, radial, orthographic }) => {
                    const lite = (await import(entry)) as typeof Lite;
                    const values: number[][] = [];
                    const valid: boolean[] = [];
                    for (const temporal of [false, true]) {
                        const engine = await lite.createEngine(new OffscreenCanvas(48, 48), { msaaSamples: 1 });
                        const scene = lite.createSceneContext(engine);
                        let output: GPUBuffer | null = null,
                            readback: GPUBuffer | null = null;
                        try {
                            scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
                            const camera = lite.createArcRotateCamera(-Math.PI / 2 + 0.25, Math.PI / 2, 18, { x: 0, y: 0, z: 0 });
                            camera.fov = 0.2;
                            camera.nearPlane = 1;
                            camera.farPlane = 20;
                            if (orthographic) {
                                lite.enableOrthographicCamera(camera, { halfHeight: 1 });
                            }
                            scene.camera = camera;
                            const sun = lite.createDirectionalLight([0, 0, -1], 1);
                            lite.addToScene(scene, sun);
                            const fog = lite.enableVolumetricFog(scene, engine, {
                                density: 0.1,
                                maxDensity: 0.1,
                                albedo: [1, 1, 1],
                                ambientRadiance: [0.03, 0.03, 0.03],
                                sun,
                                anisotropy: 0.6,
                                maxDistance: 13,
                                tileSize: 8,
                                depthSlices: 32,
                                rayDistanceSampling: radial,
                                temporalReprojection: temporal,
                                temporalHistoryWeight: 0.98,
                                depthMapping: { kind: "linear" },
                            });
                            await lite.registerScene(scene);
                            const device = engine._device;
                            const failures: string[] = [];
                            device.addEventListener("uncapturederror", (event) => failures.push(event.error.message));
                            output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                            readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
                            const shader = device.createShaderModule({
                                code: `
@group(0) @binding(0) var image:texture_2d<f32>;
@group(0) @binding(1) var<storage,read_write> value:vec4f;
@compute @workgroup_size(1) fn main(){value=textureLoad(image,vec2i(24,24),0);}`,
                            });
                            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
                            const binding = device.createBindGroup({
                                layout: pipeline.getBindGroupLayout(0),
                                entries: [
                                    { binding: 0, resource: fog._gpu!.colorTexture.createView() },
                                    { binding: 1, resource: { buffer: output } },
                                ],
                            });
                            const render = async (read: boolean): Promise<number[]> => {
                                const encoder = device.createCommandEncoder();
                                engine._currentEncoder = encoder;
                                scene._update();
                                fog._task.execute!();
                                if (read) {
                                    const pass = encoder.beginComputePass();
                                    pass.setPipeline(pipeline);
                                    pass.setBindGroup(0, binding);
                                    pass.dispatchWorkgroups(1);
                                    pass.end();
                                    encoder.copyBufferToBuffer(output!, 0, readback!, 0, 16);
                                }
                                device.queue.submit([encoder.finish()]);
                                await device.queue.onSubmittedWorkDone();
                                if (!read) {
                                    return [];
                                }
                                await readback!.mapAsync(GPUMapMode.READ);
                                const result = Array.from(new Float32Array(readback!.getMappedRange()));
                                readback!.unmap();
                                return result;
                            };
                            for (let frame = 0; frame < 32; frame++) {
                                await render(false);
                            }
                            const before = await render(true);
                            camera.alpha += 0.05;
                            const after = await render(true);
                            values.push([...before, ...after]);
                            valid.push(fog._gpu!.temporal?.state.paramsData[26] === 1);
                            if (failures.length) {
                                throw new Error(failures.join("\n"));
                            }
                        } finally {
                            if (readback?.mapState === "mapped") {
                                readback.unmap();
                            }
                            readback?.destroy();
                            output?.destroy();
                            lite.disposeScene(scene);
                            lite.disposeEngine(engine);
                        }
                    }
                    return { values, valid };
                },
                { entry: ENTRY, radial, orthographic }
            );
            expect(result.valid).toEqual([false, true]);
            const [single, temporal] = result.values;
            for (const index of [0, 1, 2, 4, 5, 6]) {
                expect(Number.isFinite(temporal![index])).toBe(true);
                expect(Math.abs(temporal![index]! - single![index]!)).toBeLessThan(0.004);
            }
            expect(Math.abs(single![4]! - single![0]!)).toBeGreaterThan(0.04);
            expect(Math.abs(temporal![4]! - temporal![0]!)).toBeGreaterThan(0.04);
        });
    }
}
