import { resolve } from "path";
import { test, expect } from "../parity/parity-fixtures";
import type * as FogShader from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-wgsl";
import type * as FogShadow from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-shadow";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ROOT = resolve(__dirname, "../../..").replace(/\\/g, "/");
const FOG_SHADER_ENTRY = `/@fs/${ROOT}/packages/babylon-lite/src/volumetric-fog/volumetric-fog-wgsl.ts`;
const FOG_SHADOW_ENTRY = `/@fs/${ROOT}/packages/babylon-lite/src/volumetric-fog/volumetric-fog-shadow.ts`;
const LITE_ENTRY = `/@fs/${ROOT}/packages/babylon-lite/src/index.ts`;

test("ESM, PCF and CSM attenuate directional in-scattering at froxel centers", async ({ page }) => {
    await page.goto("/");
    const results = await page.evaluate(
        async ({ fogShaderEntry, fogShadowEntry, liteEntry }) => {
            const fogShader = (await import(fogShaderEntry)) as typeof FogShader;
            const fogShadow = (await import(fogShadowEntry)) as typeof FogShadow;
            const lite = (await import(liteEntry)) as typeof Lite;
            const adapter = await navigator.gpu.requestAdapter();
            if (!adapter) {
                throw new Error("Volumetric fog shadow plumbing requires a WebGPU adapter.");
            }
            const device = await adapter.requestDevice();
            const errors: string[] = [];
            device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
            const values: Record<string, { lit: number[]; occluded: number[]; disabled: number[] }> = {};
            try {
                for (const shadowType of ["esm", "pcf", "csm"] as const) {
                    const layers = shadowType === "csm" ? 4 : 1;
                    const texture = device.createTexture({
                        size: { width: 1, height: 1, depthOrArrayLayers: layers },
                        format: shadowType === "esm" ? "rgba16float" : "depth32float",
                        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
                    });

                    const sampler = device.createSampler(
                        shadowType === "esm" ? { minFilter: "linear", magFilter: "linear" } : { compare: "less", minFilter: "linear", magFilter: "linear" }
                    );
                    const shadowFloats = shadowType === "csm" ? 80 : 24;
                    const shadowData = new Float32Array(shadowFloats);
                    for (let matrix = 0; matrix < (shadowType === "csm" ? 4 : 1); matrix++) {
                        const offset = matrix * 16;
                        shadowData[offset] = shadowData[offset + 5] = shadowData[offset + 15] = 1;
                        shadowData[offset + 10] = 0.25;
                    }
                    if (shadowType === "csm") {
                        shadowData.set([10, 20, 30, 40], 64);
                        shadowData.set([10, 10, 10, 10], 68);
                        shadowData.set([0, 1, 1, 0], 72);
                        shadowData.set([1, 1, 0, 0], 76);
                    } else {
                        shadowData.set([0, 1, 0, 0], 16);
                        shadowData.set([0, 1, shadowType === "esm" ? 40 : 1, 0], 20);
                    }
                    const shadowBuffer = device.createBuffer({ size: shadowData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
                    device.queue.writeBuffer(shadowBuffer, 0, shadowData);
                    const generator = {
                        _shadowType: shadowType,
                        _light: { lightType: "directional" },
                        _depthTexture: texture,
                        _depthSampler: sampler,
                        _shadowUBO: shadowBuffer,
                    } as Parameters<typeof fogShadow.prepareVolumetricFogShadow>[0];
                    lite.setShadowTaskCasterMeshes(generator, []);
                    const prepared = await fogShadow.prepareVolumetricFogShadow(generator);
                    const paramsData = new Float32Array(fogShader.FOG_PARAMS_FLOAT_COUNT);
                    paramsData[52] = paramsData[53] = 1;
                    paramsData[0] = paramsData[5] = paramsData[10] = paramsData[15] = 1;
                    paramsData.set([1, 1, 1, 1], 16);
                    paramsData.set([1, 2, 1, 1], 20);
                    paramsData.set([1, 0, 0, 1], 24);
                    paramsData.set([1, 1, 1, 0], 28);
                    paramsData.set([0, 0, 0, 0], 32);
                    paramsData.set([0, 0, -1, 1], 36);
                    paramsData.set([1, 1, 1, 1], 40);
                    paramsData.set([1, 1, 10, 1], 44);
                    const paramsBuffer = device.createBuffer({ size: paramsData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
                    device.queue.writeBuffer(paramsBuffer, 0, paramsData);
                    const injected = device.createTexture({
                        size: [1, 1, 1],
                        dimension: "3d",
                        format: "rgba16float",
                        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
                    });
                    const result = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                    const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                    try {
                        const layout = device.createBindGroupLayout({
                            entries: [
                                { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
                                {
                                    binding: 1,
                                    visibility: GPUShaderStage.COMPUTE,
                                    storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" },
                                },
                                ...prepared.layoutEntries,
                            ],
                        });
                        const shader = device.createShaderModule({ code: fogShader.fogInjectWgsl(null, { kind: "linear" }, prepared.shader) });
                        const compilation = await shader.getCompilationInfo();
                        const shaderErrors = compilation.messages.filter((message) => message.type === "error");
                        if (shaderErrors.length > 0) {
                            throw new Error(shaderErrors.map((message) => message.message).join("\n"));
                        }
                        const pipeline = await device.createComputePipelineAsync({
                            layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
                            compute: { module: shader, entryPoint: "main" },
                        });
                        const injectionBindings = device.createBindGroup({
                            layout,
                            entries: [{ binding: 0, resource: { buffer: paramsBuffer } }, { binding: 1, resource: injected.createView() }, ...prepared.bindGroupEntries()],
                        });
                        const readShader = device.createShaderModule({
                            code: `@group(0) @binding(0) var volume:texture_3d<f32>;
@group(0) @binding(1) var<storage,read_write> output:array<vec4f>;
@compute @workgroup_size(1) fn main(){output[0]=textureLoad(volume,vec3i(0),0);}`,
                        });
                        const readPipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: readShader, entryPoint: "main" } });
                        const readBindings = device.createBindGroup({
                            layout: readPipeline.getBindGroupLayout(0),
                            entries: [
                                { binding: 0, resource: injected.createView() },
                                { binding: 1, resource: { buffer: result } },
                            ],
                        });
                        const run = async (occluded: boolean, shadowsEnabled = true): Promise<number[]> => {
                            paramsData[43] = shadowsEnabled ? 1 : 0;
                            device.queue.writeBuffer(paramsBuffer, 0, paramsData);
                            const encoder = device.createCommandEncoder();
                            if (shadowType === "esm") {
                                const sample = occluded ? Math.exp(-4) : 0;
                                const clear = encoder.beginRenderPass({
                                    colorAttachments: [{ view: texture.createView(), loadOp: "clear", storeOp: "store", clearValue: { r: sample, g: 0, b: 0, a: 0 } }],
                                });
                                clear.end();
                            } else {
                                for (let layer = 0; layer < layers; layer++) {
                                    const clear = encoder.beginRenderPass({
                                        colorAttachments: [],
                                        depthStencilAttachment: {
                                            view: texture.createView({ dimension: "2d", baseArrayLayer: layer, arrayLayerCount: 1 }),
                                            depthLoadOp: "clear",
                                            depthStoreOp: "store",
                                            depthClearValue: occluded ? 0.1 : 1,
                                        },
                                    });
                                    clear.end();
                                }
                            }
                            const injection = encoder.beginComputePass();
                            injection.setPipeline(pipeline);
                            injection.setBindGroup(0, injectionBindings);
                            injection.dispatchWorkgroups(1, 1, 1);
                            injection.end();
                            const read = encoder.beginComputePass();
                            read.setPipeline(readPipeline);
                            read.setBindGroup(0, readBindings);
                            read.dispatchWorkgroups(1);
                            read.end();
                            encoder.copyBufferToBuffer(result, 0, readback, 0, 16);
                            device.queue.submit([encoder.finish()]);
                            await readback.mapAsync(GPUMapMode.READ);
                            const output = Array.from(new Float32Array(readback.getMappedRange()));
                            readback.unmap();
                            return output;
                        };
                        values[shadowType] = { lit: await run(false), occluded: await run(true), disabled: await run(true, false) };
                    } finally {
                        if (readback.mapState === "mapped") {
                            readback.unmap();
                        }
                        readback.destroy();
                        result.destroy();
                        injected.destroy();
                        paramsBuffer.destroy();
                        shadowBuffer.destroy();
                        texture.destroy();
                    }
                }
                await device.queue.onSubmittedWorkDone();
                return { values, errors };
            } finally {
                device.destroy();
            }
        },
        { fogShaderEntry: FOG_SHADER_ENTRY, fogShadowEntry: FOG_SHADOW_ENTRY, liteEntry: LITE_ENTRY }
    );

    expect(results.errors).toEqual([]);
    for (const shadowType of ["esm", "pcf", "csm"] as const) {
        const { lit, occluded, disabled } = results.values[shadowType]!;
        expect(lit[0]).toBeGreaterThan(0.07);
        expect(occluded[0]).toBeLessThan(0.001);
        expect(disabled[0]).toBeCloseTo(lit[0]!, 3);
        expect(lit[3]).toBeCloseTo(1, 3);
        expect(occluded[3]).toBeCloseTo(1, 3);
        expect(disabled[3]).toBeCloseTo(1, 3);
    }
});

test("fog PCF and CSM preserve bilinear visibility, darkness, bounds and cascade transitions without a tent footprint", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(
        async ({ fogShadowEntry, liteEntry }) => {
            const fogShadow = (await import(fogShadowEntry)) as typeof FogShadow;
            const lite = (await import(liteEntry)) as typeof Lite;
            const adapter = await navigator.gpu.requestAdapter();
            if (!adapter) {
                throw new Error("Lightweight fog shadow sampling requires a WebGPU adapter.");
            }
            const device = await adapter.requestDevice();
            const errors: string[] = [];
            device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
            const values: Record<string, { normal: number[]; dimmed: number[] }> = {};
            try {
                const depthShader = device.createShaderModule({
                    code: `
@vertex fn vs(@builtin(vertex_index) index:u32)->@builtin(position) vec4f{
let positions=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
return vec4f(positions[index],0.5,1);
}
@fragment fn fs(@builtin(position) pixel:vec4f)->@builtin(frag_depth) f32{
return select(0.25,0.75,pixel.x>=2.0);
}`,
                });
                const depthPipeline = await device.createRenderPipelineAsync({
                    layout: "auto",
                    vertex: { module: depthShader, entryPoint: "vs" },
                    fragment: { module: depthShader, entryPoint: "fs", targets: [] },
                    depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
                });
                const points = new Float32Array([
                    -0.75, 0, 0.5, 0.25, -0.25, 0, 0.5, 0.25, 0, 0, 0.5, 0.25, 0.25, 0, 0.5, 0.25, 0.75, 0, 0.5, 0.25, -1.25, 0, 0.5, 0.25, -0.25, 0, 0.5, 1, -0.25, 0, 0.5, 0.475,
                    -0.25, 0, 0.5, 3, -0.25, 0, 1.25, 0.25,
                ]);
                const count = points.length / 4;
                for (const shadowType of ["pcf", "csm"] as const) {
                    const layers = shadowType === "csm" ? 2 : 1;
                    const texture = device.createTexture({
                        size: { width: 4, height: 4, depthOrArrayLayers: layers },
                        format: "depth32float",
                        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
                    });
                    const sampler = device.createSampler({ compare: "less", minFilter: "linear", magFilter: "linear" });
                    const data = new Float32Array(shadowType === "csm" ? 80 : 24);
                    for (let matrix = 0; matrix < (shadowType === "csm" ? 4 : 1); matrix++) {
                        const offset = matrix * 16;
                        data[offset] = data[offset + 5] = data[offset + 10] = data[offset + 15] = 1;
                    }
                    if (shadowType === "csm") {
                        data.set([0.5, 1.5, 2.5, 3.5], 64);
                        data.set([0.5, 1, 1, 1], 68);
                        data.set([0, 4, 0.25, 0.1], 72);
                        data.set([2, 10, 0, 0], 76);
                    } else {
                        data.set([0, 1, 0, 0], 16);
                        data.set([0, 4, 0.25, 0], 20);
                    }
                    const params = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
                    const samples = device.createBuffer({ size: points.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
                    const output = device.createBuffer({ size: count * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                    const readback = device.createBuffer({ size: count * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                    device.queue.writeBuffer(samples, 0, points);
                    try {
                        const generator = {
                            _shadowType: shadowType,
                            _light: { lightType: "directional" },
                            _depthTexture: texture,
                            _depthSampler: sampler,
                            _shadowUBO: params,
                        } as Parameters<typeof fogShadow.prepareVolumetricFogShadow>[0];
                        lite.setShadowTaskCasterMeshes(generator, []);
                        const prepared = await fogShadow.prepareVolumetricFogShadow(generator);
                        const layout = device.createBindGroupLayout({
                            entries: [
                                { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
                                { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
                                ...prepared.layoutEntries,
                            ],
                        });
                        const shader = device.createShaderModule({
                            code: `
${prepared.shader}
@group(0) @binding(0) var<storage,read> samples:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> output:array<f32>;
@compute @workgroup_size(16) fn main(@builtin(global_invocation_id) id:vec3u){
if(id.x>=arrayLength(&samples)){return;}
let point=samples[id.x];
output[id.x]=fogDirectionalVisibility(point.xyz,point.w);
}`,
                        });
                        const pipeline = await device.createComputePipelineAsync({
                            layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
                            compute: { module: shader, entryPoint: "main" },
                        });
                        const bindings = device.createBindGroup({
                            layout,
                            entries: [{ binding: 0, resource: { buffer: samples } }, { binding: 1, resource: { buffer: output } }, ...prepared.bindGroupEntries()],
                        });
                        const mapEncoder = device.createCommandEncoder();
                        for (let layer = 0; layer < layers; layer++) {
                            const pass = mapEncoder.beginRenderPass({
                                colorAttachments: [],
                                depthStencilAttachment: {
                                    view: texture.createView({ dimension: "2d", baseArrayLayer: layer, arrayLayerCount: 1 }),
                                    depthLoadOp: "clear",
                                    depthStoreOp: "store",
                                    depthClearValue: 0.75,
                                },
                            });
                            if (layer === 0) {
                                pass.setPipeline(depthPipeline);
                                pass.draw(3);
                            }
                            pass.end();
                        }
                        device.queue.submit([mapEncoder.finish()]);
                        const sample = async (darkness: number): Promise<number[]> => {
                            data[shadowType === "csm" ? 72 : 20] = darkness;
                            device.queue.writeBuffer(params, 0, data);
                            const encoder = device.createCommandEncoder();
                            const pass = encoder.beginComputePass();
                            pass.setPipeline(pipeline);
                            pass.setBindGroup(0, bindings);
                            pass.dispatchWorkgroups(1);
                            pass.end();
                            encoder.copyBufferToBuffer(output, 0, readback, 0, count * 4);
                            device.queue.submit([encoder.finish()]);
                            await readback.mapAsync(GPUMapMode.READ);
                            const result = Array.from(new Float32Array(readback.getMappedRange()));
                            readback.unmap();
                            return result;
                        };
                        values[shadowType] = { normal: await sample(0), dimmed: await sample(0.25) };
                    } finally {
                        if (readback.mapState === "mapped") {
                            readback.unmap();
                        }
                        readback.destroy();
                        output.destroy();
                        samples.destroy();
                        params.destroy();
                        texture.destroy();
                    }
                }
                await device.queue.onSubmittedWorkDone();
                return { values, errors };
            } finally {
                device.destroy();
            }
        },
        { fogShadowEntry: FOG_SHADOW_ENTRY, liteEntry: LITE_ENTRY }
    );
    expect(result.errors).toEqual([]);
    const expected = {
        pcf: [0, 0, 0.5, 1, 1, 1, 0, 0, 0, 1],
        csm: [0, 0, 0.5, 1, 1, 1, 1, 0.5, 1, 0],
    };
    for (const method of ["pcf", "csm"] as const) {
        expected[method].forEach((visibility, index) => {
            expect(result.values[method]!.normal[index]).toBeCloseTo(visibility, 5);
            expect(result.values[method]!.dimmed[index]).toBeCloseTo(0.25 + 0.75 * visibility, 5);
        });
    }
});

test("shadow-aware scene registration renders the map before fog injection", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(32, 32), { msaaSamples: 1 });
        const errors: string[] = [];
        engine._device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        const scene = lite.createSceneContext(engine);
        scene.camera = lite.createFreeCamera({ x: 0, y: 1, z: -5 }, { x: 0, y: 0, z: 0 });
        scene.camera.nearPlane = 0.1;
        scene.camera.farPlane = 20;
        const box = lite.createBox(engine, 2);
        box.material = lite.createPbrMaterial({ baseColorFactor: [0.5, 0.5, 0.5, 1] });
        lite.addToScene(scene, box);
        const sun = lite.createDirectionalLight([0.3, -1, 0.2], 2);
        sun.shadowGenerator = lite.createPcfDirectionalShadowGenerator(engine, sun, { mapSize: 32, orthoMinZ: 0.1, orthoMaxZ: 20 });
        lite.setShadowTaskCasterMeshes(sun.shadowGenerator, [box]);
        lite.addToScene(scene, sun);
        const fog = lite.enableVolumetricFog(scene, engine, {
            density: 0.2,
            ambientRadiance: [0, 0, 0],
            sun,
            tileSize: 16,
            depthSlices: 4,
            maxDistance: 10,
        });
        try {
            await lite.registerSceneWithShadowSupport(scene);
            const shadowTask = scene._frameGraph._tasks.find((task) => task.name === "shadow");
            if (!shadowTask?.execute) {
                throw new Error("Shadow-aware registration did not install the shadow task.");
            }
            const encoder = engine._device.createCommandEncoder();
            engine._currentEncoder = encoder;
            scene._update();
            const shadowDraws = shadowTask.execute();
            const fogDraws = fog._task.execute!();
            engine._device.queue.submit([encoder.finish()]);
            await engine._device.queue.onSubmittedWorkDone();
            return {
                errors,
                shadowDraws,
                fogDraws,
                prepared: fog._preparedInjection?.shadow?.generator === sun.shadowGenerator,
                gpu: fog._gpu?.device === engine._device,
            };
        } finally {
            lite.disposeScene(scene);
            lite.disposeEngine(engine);
        }
    }, LITE_ENTRY);

    expect(result.errors).toEqual([]);
    expect(result.shadowDraws).toBeGreaterThan(0);
    expect(result.fogDraws).toBe(2);
    expect(result.prepared).toBe(true);
    expect(result.gpu).toBe(true);
});
