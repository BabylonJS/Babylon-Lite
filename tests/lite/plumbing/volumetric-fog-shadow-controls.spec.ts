import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";
import type * as FogShader from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-wgsl";
import type { ShadowGenerator } from "../../../packages/babylon-lite/src/shadow/shadow-generator";
import type * as FogSampling from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-sampling-wgsl";

const ROOT = `/@fs/${resolve(__dirname, "../../..").replace(/\\/g, "/")}/packages/babylon-lite/src`;

for (const radial of [false, true]) {
    test(`shadowed-ray intensity preserves lit rays and transfer (${radial ? "radial" : "axial"})`, async ({ page }) => {
        await page.goto("/");
        const result = await page.evaluate(
            async ({ root, radial }) => {
                const lite = (await import(`${root}/index.ts`)) as typeof Lite;
                const shaders = (await import(`${root}/volumetric-fog/volumetric-fog-wgsl.ts`)) as typeof FogShader;
                const sampling = (await import(`${root}/volumetric-fog/volumetric-fog-sampling-wgsl.ts`)) as typeof FogSampling;
                const adapter = await navigator.gpu.requestAdapter();
                if (!adapter) {
                    throw new Error("Fog shadow controls require a WebGPU adapter.");
                }
                const device = await adapter.requestDevice();
                const errors: string[] = [];
                device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
                const results: Record<string, Record<string, number[]>> = {};
                try {
                    for (const kind of ["pcf", "csm", "esm"] as const) {
                        const owned: (GPUBuffer | GPUTexture)[] = [];
                        const layers = kind === "csm" ? 4 : 1;
                        const map = device.createTexture({
                            size: [1, 1, layers],
                            format: kind === "esm" ? "rgba16float" : "depth32float",
                            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
                        });
                        owned.push(map);
                        const shadowData = new Float32Array(kind === "csm" ? 80 : 24);
                        for (let layer = 0; layer < (kind === "csm" ? 4 : 1); layer++) {
                            shadowData[layer * 16] = shadowData[layer * 16 + 5] = shadowData[layer * 16 + 15] = 1;
                            shadowData[layer * 16 + 10] = 0.25;
                        }
                        if (kind === "csm") {
                            shadowData.set([10, 20, 30, 40], 64);
                            shadowData.set([10, 10, 10, 10], 68);
                            shadowData.set([0, 1, 1, 0], 72);
                            shadowData.set([1, 1, 0, 0], 76);
                        } else {
                            shadowData.set([0, 1, 0, 0], 16);
                            shadowData.set([0, 1, kind === "esm" ? 40 : 1, 0], 20);
                        }
                        const shadowBuffer = device.createBuffer({ size: shadowData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
                        owned.push(shadowBuffer);
                        const sun = lite.createDirectionalLight([0, 0, -1], 2);
                        const shadow = {
                            _shadowType: kind,
                            _light: sun,
                            _depthTexture: map,
                            _depthSampler: device.createSampler(
                                kind === "esm" ? { minFilter: "linear", magFilter: "linear" } : { compare: "less", minFilter: "linear", magFilter: "linear" }
                            ),
                            _shadowUBO: shadowBuffer,
                            _version: 1,
                        } as unknown as ShadowGenerator;
                        sun.shadowGenerator = shadow;
                        lite.setShadowTaskCasterMeshes(shadow, []);
                        const fog = {
                            _task: { scene: { lights: [sun], _built: false, _frameGraph: { _tasks: [{ name: "shadow" }] } } },
                            sun,
                            sunRadianceScale: 1,
                            density: 1,
                            maxDensity: 1,
                            height: 0,
                            heightFalloff: 0,
                            albedo: [1, 1, 1],
                            ambientRadiance: [0.2, 0.2, 0.2],
                            anisotropy: 0,
                            rayDistanceSampling: radial,
                            depthMapping: { kind: "linear" },
                            temporalReprojection: false,
                            shadowsEnabled: true,
                            _densityUniformFloatCount: 0,
                            _radianceScale: 1,
                        } as unknown as Lite.VolumetricFog;
                        const controls = lite.enableVolumetricFogShadowControls(fog);
                        try {
                            const lighting = await fog._lighting!.prepare(device);
                            fog._lighting!.validateRange(1, null);
                            const params = new Float32Array(shaders.FOG_PARAMS_FLOAT_COUNT);
                            params[0] = params[5] = params[10] = params[15] = 1;
                            params.set([1, 1, 2, 1], 16);
                            // Keep the entire filtered footprint inside the uniform test shadow.
                            params.set([1, 3, 100, 100], 20);
                            params.set([1, 0, 0, 1], 24);
                            params.set([1, 1, 1, 0], 28);
                            params.set([0.2, 0.2, 0.2, 0], 32);
                            params.set([1, 1, 10, 0], 44);
                            params.set([1, 1, 0, 0], 52);
                            const uniform = device.createBuffer({ size: params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
                            owned.push(uniform);
                            device.queue.writeBuffer(uniform, 0, params);
                            const volumes = [0, 1].map(() =>
                                device.createTexture({
                                    size: [1, 1, 2],
                                    dimension: "3d",
                                    format: "rgba16float",
                                    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
                                })
                            );
                            owned.push(...volumes);
                            const injected = volumes[0]!;
                            const integrated = volumes[1]!;
                            const layout = device.createBindGroupLayout({
                                entries: [
                                    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
                                    { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" } },
                                    ...lighting.layoutEntries,
                                ],
                            });
                            const injection = await device.createComputePipelineAsync({
                                layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
                                compute: {
                                    module: device.createShaderModule({
                                        code: shaders.fogInjectWgsl(
                                            null,
                                            { kind: "linear" },
                                            null,
                                            null,
                                            null,
                                            null,
                                            fog._lighting!.phaseFree,
                                            null,
                                            lighting.shader,
                                            undefined,
                                            lighting.functionName
                                        ),
                                    }),
                                    entryPoint: "main",
                                },
                            });
                            const injectionGroup = device.createBindGroup({
                                layout,
                                entries: [{ binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: injected.createView() }, ...lighting.bindGroupEntries()],
                            });
                            const integrationLayout = device.createBindGroupLayout({
                                entries: [
                                    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
                                    { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
                                    { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" } },
                                ],
                            });
                            const integration = lighting.createIntegrationPipeline!(device, integrationLayout);
                            const integrationGroup = device.createBindGroup({
                                layout: integrationLayout,
                                entries: [
                                    { binding: 0, resource: { buffer: uniform } },
                                    { binding: 1, resource: injected.createView() },
                                    { binding: 2, resource: integrated.createView() },
                                ],
                            });
                            const output = device.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                            const readback = device.createBuffer({ size: 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                            owned.push(output, readback);
                            const reader = await device.createComputePipelineAsync({
                                layout: "auto",
                                compute: {
                                    module: device.createShaderModule({
                                        code: `${radial ? sampling.rayDistanceOpticalTransferWgsl() : ""}
@group(0)@binding(0)var a:texture_3d<f32>;
@group(0)@binding(1)var b:texture_3d<f32>;
@group(0)@binding(2)var<storage,read_write> output:array<vec4f>;
@compute @workgroup_size(1)fn main(){output[0]=textureLoad(a,vec3i(0,0,1),0);let value=textureLoad(b,vec3i(0,0,1),0);output[1]=${radial ? "fogDecodeOpticalTransfer(value)" : "value"};}`,
                                    }),
                                    entryPoint: "main",
                                },
                            });
                            const readerGroup = device.createBindGroup({
                                layout: reader.getBindGroupLayout(0),
                                entries: [
                                    { binding: 0, resource: injected.createView() },
                                    { binding: 1, resource: integrated.createView() },
                                    { binding: 2, resource: { buffer: output } },
                                ],
                            });
                            const samples: Record<string, number[]> = {};
                            for (const [name, lit, floor, darkening, hardness, enabled, intensity] of [
                                ["neutralLit", true, 0, 0, 0, true, 1],
                                ["neutralShadow", false, 0, 0, 0, true, 1],
                                ["darkShadow", false, 0, 1, 1, true, 1],
                                ["markedLit", true, 0, 1, 1, true, 1],
                                ["partial", false, 0.4, 0, 0, true, 1],
                                ["partialDark", false, 0.4, 1, 0, true, 1],
                                ["sharpPartial", false, 0.4, 0, 1, true, 1],
                                ["disabled", false, 0, 1, 1, false, 0],
                                ["dimShadow", false, 0, 0, 0.75, true, 0.1],
                                ["dimLit", true, 0, 0, 0.75, true, 0.1],
                                ["mixedNeutral", "mixed", 0, 0, 0.75, true, 1],
                                ["mixedDim", "mixed", 0, 0, 0.75, true, 0.1],
                                ["mixedDark", "mixed", 0, 1, 0, true, 1],
                            ] as const) {
                                if (lit === "mixed" && kind === "esm") {
                                    continue;
                                }

                                controls.shadowDarkening = darkening;
                                controls.shadowHardness = hardness;
                                controls.shadowedRayIntensity = intensity;
                                fog.shadowsEnabled = enabled;
                                fog._lighting!.validate();
                                fog._lighting!.beginFrame(0, 0, 0);
                                shadowData[kind === "csm" ? 72 : 20] = floor;
                                device.queue.writeBuffer(shadowBuffer, 0, shadowData);
                                const encoder = device.createCommandEncoder();
                                for (let layer = 0; layer < layers; layer++) {
                                    const clear = encoder.beginRenderPass(
                                        kind === "esm"
                                            ? {
                                                  colorAttachments: [
                                                      { view: map.createView(), loadOp: "clear", storeOp: "store", clearValue: { r: lit ? 0 : Math.exp(-4), g: 0, b: 0, a: 0 } },
                                                  ],
                                              }
                                            : {
                                                  colorAttachments: [],
                                                  depthStencilAttachment: {
                                                      view: map.createView({ dimension: "2d", baseArrayLayer: layer, arrayLayerCount: 1 }),
                                                      depthLoadOp: "clear",
                                                      depthStoreOp: "store",
                                                      depthClearValue: lit === "mixed" ? 0.5 : lit ? 1 : 0.1,
                                                  },
                                              }
                                    );
                                    clear.end();
                                }
                                for (const [pipeline, group] of [
                                    [injection, injectionGroup],
                                    [integration, integrationGroup],
                                    [reader, readerGroup],
                                ] as const) {
                                    const pass = encoder.beginComputePass();
                                    pass.setPipeline(pipeline);
                                    pass.setBindGroup(0, group);
                                    if (pipeline === integration) {
                                        lighting.bindIntegration!(pass);
                                    }
                                    pass.dispatchWorkgroups(1, 1, pipeline === injection ? 2 : 1);
                                    pass.end();
                                }
                                encoder.copyBufferToBuffer(output, 0, readback, 0, 32);
                                device.queue.submit([encoder.finish()]);
                                await readback.mapAsync(GPUMapMode.READ);
                                samples[name] = Array.from(new Float32Array(readback.getMappedRange()));
                                readback.unmap();
                            }
                            results[kind] = samples;
                        } finally {
                            fog._lighting!.dispose();
                            for (const resource of owned) {
                                resource.destroy();
                            }
                        }
                    }
                    await device.queue.onSubmittedWorkDone();
                    return { results, errors };
                } finally {
                    device.destroy();
                }
            },
            { root: ROOT, radial }
        );
        expect(result.errors).toEqual([]);
        const phase = 1 / (4 * Math.PI);
        const direct = 2 * phase;
        const travel = radial ? 1.5 : 2;
        const transfer = 1 - Math.exp(-travel);
        for (const [kind, samples] of Object.entries(result.results)) {
            // Phase-free injection stores only shadowed direct scattering; phase and ambient follow history.
            expect(samples.neutralLit![0]).toBeCloseTo(2, 3);
            expect(samples.neutralShadow![0]).toBeLessThan(0.0001);
            expect(samples.partial![0]).toBeCloseTo(0.8, 3);
            expect(samples.sharpPartial![0]).toBeCloseTo(4 / 27, 3);
            expect(samples.markedLit).toEqual(samples.neutralLit);
            expect(samples.disabled).toEqual(samples.neutralLit);
            expect(samples.dimLit).toEqual(samples.neutralLit);
            expect(samples.neutralLit![4]).toBeCloseTo((direct + 0.2) * transfer, 3);
            expect(samples.neutralShadow![4]).toBeCloseTo(0.2 * transfer, 3);
            expect(samples.darkShadow![4]).toBeLessThan(0.0001);
            expect(samples.partial![4]).toBeCloseTo((0.8 * phase + 0.2) * transfer, 3);
            expect(samples.partialDark!.slice(0, 4)).toEqual(samples.partial!.slice(0, 4));
            expect(samples.partialDark![4]).toBeCloseTo((0.8 * phase + 0.2 * 0.4) * transfer, 3);
            expect(samples.sharpPartial![4]).toBeCloseTo(((4 / 27) * phase + 0.2) * transfer, 3);
            expect(samples.dimShadow!.slice(0, 4)).toEqual(samples.neutralShadow!.slice(0, 4));
            expect(samples.dimShadow![4]).toBeCloseTo(samples.neutralShadow![4]! * 0.1, 3);
            if (kind !== "esm") {
                const visibleWeight = 1 - Math.exp(-1);
                const fullyLitFraction = visibleWeight / transfer;
                const physical = (0.2 + direct) * visibleWeight + 0.2 * (transfer - visibleWeight);
                expect(samples.mixedNeutral![4]).toBeCloseTo(physical, 3);
                expect(samples.mixedDim![4]).toBeCloseTo(physical * (0.1 + 0.9 * fullyLitFraction ** 6.25), 3);
                expect(samples.mixedDim!.slice(0, 4)).toEqual(samples.mixedNeutral!.slice(0, 4));
                expect(samples.mixedDark![4]).toBeCloseTo((0.2 + direct) * visibleWeight, 3);
            }
            for (const sample of Object.values(samples)) {
                expect(sample[3]).toBe(1);
                expect(sample[7]).toBe(samples.neutralLit![7]);
                expect(sample[7]).toBeCloseTo(Math.exp(-travel), 3);
            }
        }
    });
}
