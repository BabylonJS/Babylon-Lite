import { resolve } from "path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";
import type * as Recovery from "../../../packages/babylon-lite/src/engine/recovery-rebuild";
import { volumeSliceToViewDepth, type ViewVolumeDepthMapping } from "../../../packages/babylon-lite/src/render/volume/view-volume-grid";
import { fogCompositeWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-wgsl";

const ROOT = resolve(__dirname, "../../..").replace(/\\/g, "/");
const LITE_ENTRY = `/@fs/${ROOT}/packages/babylon-lite/src/index.ts`;
const RECOVERY_ENTRY = `/@fs/${ROOT}/packages/babylon-lite/src/engine/recovery-rebuild.ts`;

for (const mapping of [{ kind: "linear" }, { kind: "log" }, { kind: "power", exponent: 3 }] as const satisfies readonly ViewVolumeDepthMapping[]) {
    for (const samples of [1, 4] as const) {
        test(`generic ${mapping.kind} fog supports camera, range, resize and device replacement at ${samples}x MSAA`, async ({ page }) => {
            await page.goto("/");
            const grid = {
                targetWidth: 48,
                targetHeight: 48,
                tileSize: 16,
                width: 3,
                height: 3,
                depth: 4,
                nearDepth: 0.1,
                farDepth: 6,
                depthMapping: mapping,
            };
            const result = await page.evaluate(
                async ({ entry, recoveryEntry, mapping, samples, sphereDepth }) => {
                    const lite = (await import(entry)) as typeof Lite;
                    const canvas = new OffscreenCanvas(48, 48);
                    const engine = await lite.createEngine(canvas, { msaaSamples: samples });
                    const originalDevice = engine._device;
                    const gpuErrors: string[] = [];
                    const watch = (device: GPUDevice): void => {
                        device.addEventListener("uncapturederror", (event) => gpuErrors.push(event.error.message));
                    };
                    watch(originalDevice);
                    const scene = lite.createSceneContext(engine);
                    scene.camera = lite.createFreeCamera({ x: 37, y: 12, z: -18 }, { x: 37, y: 12, z: -8 });
                    scene.camera.nearPlane = 0.1;
                    scene.camera.farPlane = 20;
                    const box = lite.createBox(engine, 1);
                    box.position.set(37, 12, -15);
                    box.material = lite.createPbrMaterial({ baseColorFactor: [0.4, 0.2, 0.8, 1] });
                    lite.addToScene(scene, box);
                    const sphere = { x: 37, y: 12, z: -10, radius: 100 };
                    const fog = lite.enableVolumetricFog(scene, engine, {
                        density: 0.2,
                        albedo: [0.5, 0.8, 1],
                        ambientRadiance: [0.3, 0.4, 0.5],
                        tileSize: 16,
                        depthSlices: 4,
                        maxDistance: 10,
                        depthMapping: mapping,
                        densitySource: {
                            shader: `@group(0) @binding(2) var<uniform> sphere:vec4f;
fn fogDensityAt(p:vec3f)->f32{
if(distance(p,sphere.xyz)>sphere.w){return 0.0;}
return fogBaseDensity(p);
}`,
                            uniformFloatCount: 4,
                            writeUniforms(data) {
                                data.set([sphere.x, sphere.y, sphere.z, sphere.radius]);
                            },
                        },
                    });
                    const task = fog._task;
                    const observations: { extinction: number; transmittance: number; range: number; sameTextures: boolean; params: number[] }[] = [];
                    let replacement: GPUDevice | null = null;
                    const observe = async (): Promise<void> => {
                        const state = fog._gpu!;
                        const device = engine._device;
                        const encoder = device.createCommandEncoder();
                        engine._currentEncoder = encoder;
                        scene._update();
                        task.execute!();
                        const shader = device.createShaderModule({
                            code: `@group(0) @binding(0) var injected:texture_3d<f32>;
@group(0) @binding(1) var integrated:texture_3d<f32>;
@group(0) @binding(2) var<storage,read_write> result:array<vec4f>;
@compute @workgroup_size(1) fn main(){
let size=textureDimensions(injected);
let p=vec3i(i32(size.x/2u),i32(size.y/2u),i32(size.z)-1);
result[0]=textureLoad(injected,p,0);
result[1]=textureLoad(integrated,p,0);
}`,
                        });
                        const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
                        const output = device.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                        const readback = device.createBuffer({ size: 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                        try {
                            const group = device.createBindGroup({
                                layout: pipeline.getBindGroupLayout(0),
                                entries: [
                                    { binding: 0, resource: state.injected.view },
                                    { binding: 1, resource: state.integrated.view },
                                    { binding: 2, resource: { buffer: output } },
                                ],
                            });
                            const pass = encoder.beginComputePass();
                            pass.setPipeline(pipeline);
                            pass.setBindGroup(0, group);
                            pass.dispatchWorkgroups(1);
                            pass.end();
                            encoder.copyBufferToBuffer(output, 0, readback, 0, 32);
                            device.queue.submit([encoder.finish()]);
                            await readback.mapAsync(GPUMapMode.READ);
                            const data = new Float32Array(readback.getMappedRange());
                            observations.push({
                                extinction: data[3]!,
                                transmittance: data[7]!,
                                range: state.grid.farDepth,
                                sameTextures: fog._gpu === state,
                                params: Array.from(state.paramsData),
                            });
                        } finally {
                            if (readback.mapState === "mapped") {
                                readback.unmap();
                            }
                            readback.destroy();
                            output.destroy();
                        }
                    };
                    try {
                        await lite.registerScene(scene);
                        const firstState = fog._gpu!;
                        await observe();
                        fog.maxDistance = 6;
                        await observe();
                        const rangeKeptState = fog._gpu === firstState;

                        const ortho = lite.createFreeCamera({ x: 37, y: 12, z: -18 }, { x: 37, y: 12, z: -8 });
                        ortho.nearPlane = 0.1;
                        ortho.farPlane = 20;
                        lite.enableOrthographicCamera(ortho, { left: -7, right: 3, bottom: -2, top: 8 });
                        scene.camera = ortho;
                        await observe();
                        const cameraKeptState = fog._gpu === firstState;
                        sphere.x = 35;
                        sphere.y = 15;
                        sphere.z = -18 + sphereDepth;
                        sphere.radius = 0.05;
                        await observe();
                        sphere.x += 20;
                        await observe();
                        sphere.radius = 100;
                        ortho.nearPlane = 0.5;
                        ortho.farPlane = 4;
                        await observe();

                        lite.setSurfaceSize(engine, 64, 32);
                        const resized = fog._gpu!;
                        await observe();
                        const resizeRebuilt = resized !== firstState && firstState.injected.texture === null && firstState.integrated.texture === null;
                        const resizedGrid = [resized.grid.width, resized.grid.height, resized.grid.depth];

                        const adapter = await navigator.gpu.requestAdapter();
                        if (!adapter) {
                            throw new Error("Generic fog recovery requires a WebGPU adapter.");
                        }
                        replacement = await adapter.requestDevice();
                        watch(replacement);
                        engine._device = replacement;
                        const recovery = (await import(recoveryEntry)) as typeof Recovery;
                        await recovery.rebuildRegisteredScenes(engine);
                        await observe();
                        const recovered = fog._gpu!;
                        const recoveryRebuilt =
                            recovered.device === replacement && fog._preparedInjection?.device === replacement && resized.injected.texture === null && recovered !== resized;
                        lite.disposeVolumetricFog(fog);
                        lite.disposeVolumetricFog(fog);
                        return {
                            observations,
                            rangeKeptState,
                            cameraKeptState,
                            resizeRebuilt,
                            resizedGrid,
                            recoveryRebuilt,
                            disposed: fog._gpu === null && recovered.injected.texture === null && recovered.integrated.texture === null,
                            gpuErrors,
                        };
                    } finally {
                        lite.disposeScene(scene);
                        lite.disposeEngine(engine);
                        originalDevice.destroy();
                        replacement?.destroy();
                    }
                },
                { entry: LITE_ENTRY, recoveryEntry: RECOVERY_ENTRY, mapping, samples, sphereDepth: volumeSliceToViewDepth(grid, 3.5) }
            );
            const observations = result.observations;
            for (const [index, distance] of [
                [0, 9.9],
                [1, 5.9],
                [2, 5.9],
                [5, 3.5],
                [6, 3.5],
                [7, 3.5],
            ] as const) {
                expect(Math.abs(observations[index]!.extinction - 0.2)).toBeLessThan(0.001);
                expect(Math.abs(observations[index]!.transmittance - Math.exp(-0.2 * distance))).toBeLessThan(0.003);
            }
            expect(observations[3]!.extinction).toBeCloseTo(0.2, 3);
            expect(observations[4]!.extinction).toBe(0);
            expect(observations[4]!.transmittance).toBe(1);
            expect(observations[2]!.params[47]).toBe(1);
            expect(observations[2]!.params[48]).toBeCloseTo(0.4, 6);
            expect(observations[2]!.params[49]).toBeCloseTo(-0.6, 6);
            expect(result.rangeKeptState).toBe(true);
            expect(result.cameraKeptState).toBe(true);
            expect(result.resizeRebuilt).toBe(true);
            expect(result.resizedGrid).toEqual([4, 2, 4]);
            expect(result.recoveryRebuilt).toBe(true);
            expect(result.disposed).toBe(true);
            expect(result.gpuErrors).toEqual([]);
        });
    }
}

test("generic composite reconstructs perspective and orthographic depth, including the near identity and finite fog range", async ({ page }) => {
    await page.goto("/");
    for (const mapping of [{ kind: "linear" }, { kind: "log" }, { kind: "power", exponent: 3 }] as const satisfies readonly ViewVolumeDepthMapping[]) {
        const grid = { targetWidth: 1, targetHeight: 1, tileSize: 1, width: 1, height: 1, depth: 4, nearDepth: 0.5, farDepth: 10, depthMapping: mapping };
        const slices = [0, 0.5, 1, 2.5, 4];
        const depths = slices.map((slice) => volumeSliceToViewDepth(grid, slice)).concat(35, 100);
        const results = await page.evaluate(
            async ({ shader, depths }) => {
                const adapter = await navigator.gpu.requestAdapter();
                if (!adapter) {
                    throw new Error("Composite math requires a WebGPU adapter.");
                }
                const device = await adapter.requestDevice();
                const params = device.createBuffer({ size: 272, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
                const integrated = device.createTexture({
                    size: [1, 1, 4],
                    dimension: "3d",
                    format: "rgba16float",
                    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
                });
                const depth = device.createTexture({ size: [1, 1], format: "depth32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
                const output = device.createTexture({ size: [1, 1], format: "rgba32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
                const readback = device.createBuffer({ size: 256, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                try {
                    device.pushErrorScope("validation");
                    device.queue.writeTexture(
                        { texture: integrated },
                        new Uint16Array([0x3c00, 0x3800, 0x3400, 0x3c00, 0x4000, 0x3c00, 0x3800, 0x3a00, 0x4200, 0x3e00, 0x3a00, 0x3800, 0x4400, 0x4000, 0x3c00, 0x3400]),
                        { bytesPerRow: 8, rowsPerImage: 1 },
                        [1, 1, 4]
                    );
                    const module = device.createShaderModule({ code: shader });
                    const pipeline = await device.createRenderPipelineAsync({
                        layout: "auto",
                        vertex: { module, entryPoint: "vs" },
                        fragment: { module, entryPoint: "fs", targets: [{ format: "rgba32float" }] },
                    });
                    const group = device.createBindGroup({
                        layout: pipeline.getBindGroupLayout(0),
                        entries: [
                            { binding: 0, resource: { buffer: params } },
                            { binding: 1, resource: depth.createView() },
                            { binding: 2, resource: integrated.createView() },
                            { binding: 3, resource: device.createSampler({ minFilter: "linear", magFilter: "linear" }) },
                        ],
                    });
                    const values: number[][] = [];
                    const data = new Float32Array(56);
                    data[52] = data[53] = 1;
                    data.set([1, 1, 4, 1], 16);
                    data.set([0.5, 10, 1, 1], 20);
                    data.set([1, 1, 100, 0], 44);
                    for (const orthographic of [false, true]) {
                        data[47] = orthographic ? 1 : 0;
                        for (const viewZ of depths) {
                            const near = 0.5;
                            const far = 100;
                            const deviceDepth = orthographic ? (far - viewZ) / (far - near) : (near * (far - viewZ)) / (viewZ * (far - near));
                            device.queue.writeBuffer(params, 0, data);
                            const encoder = device.createCommandEncoder();
                            const depthPass = encoder.beginRenderPass({
                                colorAttachments: [],
                                depthStencilAttachment: { view: depth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: deviceDepth },
                            });
                            depthPass.end();
                            const pass = encoder.beginRenderPass({
                                colorAttachments: [{ view: output.createView(), loadOp: "clear", storeOp: "store" }],
                            });
                            pass.setPipeline(pipeline);
                            pass.setBindGroup(0, group);
                            pass.draw(3);
                            pass.end();
                            encoder.copyTextureToBuffer({ texture: output }, { buffer: readback, bytesPerRow: 256 }, [1, 1]);
                            device.queue.submit([encoder.finish()]);
                            await readback.mapAsync(GPUMapMode.READ);
                            values.push(Array.from(new Float32Array(readback.getMappedRange(), 0, 4)));
                            readback.unmap();
                        }
                    }
                    const error = await device.popErrorScope();
                    if (error) {
                        throw new Error(error.message);
                    }
                    return values;
                } finally {
                    if (readback.mapState === "mapped") {
                        readback.unmap();
                    }
                    readback.destroy();
                    params.destroy();
                    integrated.destroy();
                    depth.destroy();
                    output.destroy();
                    device.destroy();
                }
            },
            { shader: fogCompositeWgsl(false, mapping), depths }
        );
        for (let projection = 0; projection < 2; projection++) {
            for (let i = 0; i < depths.length; i++) {
                const slice = slices[i] ?? 4;
                const value = results[projection * depths.length + i]!;
                expect(Math.abs(value[0]! - slice)).toBeLessThan(0.001);
                expect(Math.abs(value[1]! - slice / 2)).toBeLessThan(0.001);
                expect(Math.abs(value[2]! - slice / 4)).toBeLessThan(0.001);
                expect(Math.abs(value[3]! - (slice <= 1 ? 1 : 1 - (slice - 1) / 4))).toBeLessThan(0.001);
            }
        }
    }
});
