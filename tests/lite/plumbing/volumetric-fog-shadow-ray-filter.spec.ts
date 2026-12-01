import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as FogShadowRay from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-shadow-ray";
import type * as Wgsl from "../../../packages/babylon-lite/src/shader/wgsl";

const ROOT = `/@fs/${resolve(__dirname, "../../..").replace(/\\/g, "/")}/packages/babylon-lite/src`;

test("shadow-ray coverage resolves an interior occluder instead of quantizing to its center sample", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async (root) => {
        const shader = (await import(`${root}/volumetric-fog/volumetric-fog-shadow-ray.ts`)) as typeof FogShadowRay;
        const { wgsl } = (await import(`${root}/shader/wgsl.ts`)) as typeof Wgsl;
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
            throw new Error("Shadow-ray coverage requires WebGPU.");
        }
        const device = await adapter.requestDevice();
        const errors: string[] = [];
        device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        const params = new Float32Array(68);
        params[0] = params[5] = params[10] = params[15] = 1;
        params.set([1, 1, 1, 1], 16);
        params.set([1, 3, 1, 1], 20);
        params.set([1, 1, 10, 0], 44);
        const uniform = device.createBuffer({ size: params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const controls = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(controls, 0, new Float32Array([0, 0.75, 1, 0.1, 0, 0, 0, 0]));
        const injected = device.createTexture({ size: [1, 1, 1], dimension: "3d", format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        const integrated = device.createTexture({
            size: [1, 1, 1],
            dimension: "3d",
            format: "rgba16float",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
        });
        device.queue.writeTexture({ texture: injected }, new Uint16Array([0x3c00, 0x3c00, 0x3c00, 0x3c00]), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 1]);
        const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        const samples: { radial: boolean; ortho: boolean; cameraX: number; pixel: number[] }[] = [];
        try {
            const layout = device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
                    { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
                    { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" } },
                ],
            });
            const rayLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } }] });
            const group = device.createBindGroup({
                layout,
                entries: [
                    { binding: 0, resource: { buffer: uniform } },
                    { binding: 1, resource: injected.createView() },
                    { binding: 2, resource: integrated.createView() },
                ],
            });
            const rayGroup = device.createBindGroup({ layout: rayLayout, entries: [{ binding: 0, resource: { buffer: controls } }] });
            const reader = await device.createComputePipelineAsync({
                layout: "auto",
                compute: {
                    module: device.createShaderModule({
                        code: `@group(0)@binding(0)var image:texture_3d<f32>;
@group(0)@binding(1)var<storage,read_write> output:vec4f;
@compute @workgroup_size(1)fn main(){output=textureLoad(image,vec3i(0),0);}`,
                    }),
                    entryPoint: "main",
                },
            });
            const readerGroup = device.createBindGroup({
                layout: reader.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: integrated.createView() },
                    { binding: 1, resource: { buffer: output } },
                ],
            });
            for (const radial of [false, true]) {
                const pipeline = await device.createComputePipelineAsync({
                    layout: device.createPipelineLayout({ bindGroupLayouts: [layout, rayLayout] }),
                    compute: {
                        module: device.createShaderModule({
                            code: shader.fogShadowRayIntegrationWgsl({ kind: "linear" }, radial, wgsl`fn fogRayVisibility(p:vec3f,z:f32)->f32{return select(0.0,1.0,p.x>=0.0);}`),
                        }),
                        entryPoint: "main",
                    },
                });
                for (const ortho of [false, true]) {
                    params[47] = ortho ? 1 : 0;
                    for (const cameraX of [-10, -0.01, 0.01, 10]) {
                        params[12] = cameraX;
                        device.queue.writeBuffer(uniform, 0, params);
                        const encoder = device.createCommandEncoder();
                        const integration = encoder.beginComputePass();
                        integration.setPipeline(pipeline);
                        integration.setBindGroup(0, group);
                        integration.setBindGroup(1, rayGroup);
                        integration.dispatchWorkgroups(1);
                        integration.end();
                        const read = encoder.beginComputePass();
                        read.setPipeline(reader);
                        read.setBindGroup(0, readerGroup);
                        read.dispatchWorkgroups(1);
                        read.end();
                        encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
                        device.queue.submit([encoder.finish()]);
                        await readback.mapAsync(GPUMapMode.READ);
                        samples.push({ radial, ortho, cameraX, pixel: Array.from(new Float32Array(readback.getMappedRange())) });
                        readback.unmap();
                    }
                }
            }
            return { samples, errors };
        } finally {
            if (readback.mapState === "mapped") {
                readback.unmap();
            }
            for (const resource of [uniform, controls, injected, integrated, output, readback]) {
                resource.destroy();
            }
            device.destroy();
        }
    }, ROOT);
    expect(result.errors).toEqual([]);
    for (const { radial, cameraX, pixel } of result.samples) {
        const unstyled = radial ? 1 : 1 - Math.exp(-2);
        const gain = cameraX === -10 ? 0.1 : cameraX === 10 ? 1 : 0.1 + 0.9 * 0.5 ** 6.25;
        expect(pixel[0]).toBeCloseTo(unstyled * gain, 3);
        expect(pixel[3]).toBeCloseTo(radial ? 1 : Math.exp(-2), 3);
    }
});
