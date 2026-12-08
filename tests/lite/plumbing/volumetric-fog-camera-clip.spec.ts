import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ENTRY = `/@fs/${resolve(__dirname, "../../..").replace(/\\/g, "/")}/packages/babylon-lite/src/index.ts`;

for (const temporal of [false, true]) {
    for (const orthographic of [false, true]) {
        test(`radial ${orthographic ? "orthographic" : "perspective"} ${temporal ? "temporal" : "single-frame"} fog respects the camera far plane, not a same-radius sphere`, async ({
            page,
        }) => {
            await page.goto("/");
            const result = await page.evaluate(
                async ({ entry, temporal, orthographic }) => {
                    const lite = (await import(entry)) as typeof Lite;
                    const engine = await lite.createEngine(new OffscreenCanvas(256, 144), { msaaSamples: 1 });
                    const scene = lite.createSceneContext(engine);
                    scene.clearColor = { r: 1, g: 1, b: 1, a: 1 };
                    scene.imageProcessing.toneMappingEnabled = false;
                    const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
                    camera.fov = 0.8;
                    camera.nearPlane = 0.1;
                    camera.farPlane = 60;
                    if (orthographic) {
                        lite.enableOrthographicCamera(camera, { halfHeight: 24 });
                    }
                    scene.camera = camera;
                    let centerZ = 55;
                    let centerX = 30;
                    const fog = lite.enableVolumetricFog(scene, engine, {
                        density: 0.2,
                        maxDensity: 0.2,
                        albedo: [0, 0, 0],
                        ambientRadiance: [0, 0, 0],
                        maxDistance: 100,
                        tileSize: 2,
                        depthSlices: 256,
                        rayDistanceSampling: true,
                        temporalReprojection: temporal,
                        densitySource: {
                            uniformFloatCount: 4,
                            shader: `@group(0) @binding(2) var<uniform> box:vec4f;
fn fogDensityAt(p:vec3f)->f32{return select(0.0,fogBaseExtinction(),all(abs(p-box.xyz)<=vec3f(box.w)));}`,
                            writeUniforms(data) {
                                data.set([centerX, 0, centerZ, 1]);
                            },
                        },
                    });
                    const device = engine._device;
                    let output: GPUBuffer | null = null,
                        readback: GPUBuffer | null = null;
                    device.pushErrorScope("validation");
                    try {
                        await lite.registerScene(scene);
                        const state = fog._gpu!;
                        const module = device.createShaderModule({
                            code: `@group(0) @binding(0) var color:texture_2d<f32>;
@group(0) @binding(1) var<storage,read_write> values:array<f32>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){
let size=textureDimensions(color);if(any(id.xy>=size)){return;}
values[id.y*size.x+id.x]=textureLoad(color,vec2i(id.xy),0).r;
}`,
                        });
                        const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
                        output = device.createBuffer({ size: 256 * 144 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                        readback = device.createBuffer({ size: output.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
                        const binding = device.createBindGroup({
                            layout: pipeline.getBindGroupLayout(0),
                            entries: [
                                { binding: 0, resource: state.colorTexture.createView() },
                                { binding: 1, resource: { buffer: output } },
                            ],
                        });
                        const sample = async (): Promise<{ minimum: number; farDepth: number }> => {
                            const encoder = device.createCommandEncoder();
                            engine._currentEncoder = encoder;
                            scene._update();
                            fog._task.execute!();
                            const pass = encoder.beginComputePass();
                            pass.setPipeline(pipeline);
                            pass.setBindGroup(0, binding);
                            pass.dispatchWorkgroups(32, 18);
                            pass.end();
                            encoder.copyBufferToBuffer(output!, 0, readback!, 0, output!.size);
                            device.queue.submit([encoder.finish()]);
                            await readback!.mapAsync(GPUMapMode.READ);
                            const values = new Float32Array(readback!.getMappedRange());
                            let minimum = 1;
                            for (const value of values) {
                                if (!Number.isFinite(value) || value < 0) {
                                    throw new Error("Camera clipping produced invalid fog output.");
                                }
                                minimum = Math.min(minimum, value);
                            }
                            readback!.unmap();
                            return { minimum, farDepth: state.grid.farDepth };
                        };
                        const inside = await sample();
                        await sample();
                        centerZ = 65;
                        const outside = await sample();
                        centerX = 0;
                        const behindCenter = await sample();
                        centerX = 30;
                        centerZ = 55;
                        camera.farPlane = 50;
                        const shorterCamera = await sample();
                        camera.farPlane = 60;
                        const restored = await sample();
                        fog.maxDistance = 35;
                        const limited = await sample();
                        fog.maxDistance = 100;
                        camera.fov = 0.5;
                        const changedFov = await sample();
                        const issue = await device.popErrorScope();
                        if (issue) {
                            throw issue;
                        }
                        return { inside, outside, behindCenter, shorterCamera, restored, limited, changedFov, sameState: fog._gpu === state };
                    } finally {
                        if (readback?.mapState === "mapped") {
                            readback.unmap();
                        }
                        readback?.destroy();
                        output?.destroy();
                        lite.disposeScene(scene);
                        lite.disposeEngine(engine);
                    }
                },
                { entry: ENTRY, temporal, orthographic }
            );
            expect(result.inside.minimum).toBeLessThan(0.8);
            expect(result.restored.minimum).toBeLessThan(0.8);
            for (const empty of [result.outside, result.behindCenter, result.shorterCamera, result.limited]) {
                expect(empty.minimum).toBe(1);
            }
            expect(result.limited.farDepth).toBe(35);
            expect(result.sameState).toBe(true);
            if (orthographic) {
                expect(result.inside.farDepth).toBe(60);
                expect(result.changedFov.farDepth).toBe(60);
            } else {
                expect(result.inside.farDepth).toBeCloseTo(60 * Math.hypot(1, Math.tan(0.4) * (256 / 144), Math.tan(0.4)), 4);
                expect(result.changedFov.farDepth).toBeCloseTo(60 * Math.hypot(1, Math.tan(0.25) * (256 / 144), Math.tan(0.25)), 4);
            }
        });
    }
}
