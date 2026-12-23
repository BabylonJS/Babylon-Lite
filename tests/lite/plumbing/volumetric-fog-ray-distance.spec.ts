import { resolve } from "path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";
import { viewDepthToVolumeSlice, volumeSliceToViewDepth } from "../../../packages/babylon-lite/src/render/volume/view-volume-grid";
import { rayDistanceQuadraticSamplingWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-ray-distance";

const ROOT = resolve(__dirname, "../../..").replace(/\\/g, "/");
const ENTRY = `/@fs/${ROOT}/packages/babylon-lite/src/index.ts`;

test("ray-distance cells share radial centers and integrate logarithmic transfer at slice centers", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(48, 48), { msaaSamples: 1 });
        const scene = lite.createSceneContext(engine);
        scene.camera = lite.createFreeCamera({ x: 37, y: 12, z: -18 }, { x: 37, y: 12, z: -8 });
        scene.camera.nearPlane = 1;
        scene.camera.farPlane = 20;
        scene.camera.fov = Math.PI / 3;
        let model = 1;
        const fog = lite.enableVolumetricFog(scene, engine, {
            density: 0.2,
            maxDensity: 50,
            albedo: [0.5, 0.6, 0.7],
            ambientRadiance: [0.2, 0.3, 0.4],
            tileSize: 8,
            depthSlices: 16,
            maxDistance: 13,
            rayDistanceSampling: true,
            depthMapping: { kind: "log", offset: 999 },
            densitySource: {
                shader: `@group(0) @binding(2) var<uniform> source:vec4f;
fn fogDensityAt(p:vec3f)->f32{return select(0.2,length(p-source.xyz),source.w>0.0);}`,
                uniformFloatCount: 4,
                writeUniforms(data) {
                    data.set([37, 12, -18, model]);
                },
            },
        });
        const device = engine._device;
        const errors: string[] = [];
        device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        let output: GPUBuffer | null = null;
        let readback: GPUBuffer | null = null;
        try {
            await lite.registerScene(scene);
            const state = fog._gpu!;
            const shader = device.createShaderModule({
                code: `@group(0) @binding(0) var injection:texture_3d<f32>;
@group(0) @binding(1) var integration:texture_3d<f32>;
@group(0) @binding(2) var<storage,read_write> values:array<vec4f>;
@compute @workgroup_size(1) fn main(){
let points=array<vec2i,3>(vec2i(0,0),vec2i(2,2),vec2i(5,5));
for(var i=0u;i<3u;i++){
values[i]=textureLoad(injection,vec3i(points[i],8),0);
values[i+3u]=textureLoad(integration,vec3i(points[i],15),0);
}
}`,
            });
            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
            output = device.createBuffer({ size: 96, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            readback = device.createBuffer({ size: 96, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            const binding = device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: state.injected.view },
                    { binding: 1, resource: state.integrated.view },
                    { binding: 2, resource: { buffer: output } },
                ],
            });
            const observe = async (): Promise<number[]> => {
                const encoder = device.createCommandEncoder();
                engine._currentEncoder = encoder;
                scene._update();
                fog._task.execute!();
                const pass = encoder.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, binding);
                pass.dispatchWorkgroups(1);
                pass.end();
                encoder.copyBufferToBuffer(output!, 0, readback!, 0, 96);
                device.queue.submit([encoder.finish()]);
                await readback!.mapAsync(GPUMapMode.READ);
                const values = Array.from(new Float32Array(readback!.getMappedRange()));
                readback!.unmap();
                return values;
            };
            const radial = await observe();
            model = 0;
            const uniform = await observe();
            lite.enableOrthographicCamera(scene.camera, { left: -7, right: 3, bottom: -2, top: 8 });
            model = 1;
            const orthographic = await observe();
            fog.maxDistance = 9;
            await observe();
            return { radial, uniform, orthographic, grid: state.grid, sameState: fog._gpu === state, errors };
        } finally {
            if (readback?.mapState === "mapped") {
                readback.unmap();
            }
            readback?.destroy();
            output?.destroy();
            lite.disposeScene(scene);
            lite.disposeEngine(engine);
        }
    }, ENTRY);
    const grid = { ...result.grid, farDepth: 13 };
    const center = volumeSliceToViewDepth(grid, 8.5);
    const travel = volumeSliceToViewDepth(grid, 15.5) - 1;
    for (let point = 0; point < 3; point++) {
        expect(result.radial[point * 4 + 3]).toBeCloseTo(center, 2);
        const injected = result.uniform.slice(point * 4, point * 4 + 4);
        const encoded = result.uniform.slice((point + 3) * 4, (point + 4) * 4);
        expect(Math.abs(encoded[3]! - injected[3]! * travel)).toBeLessThan(0.003);
        for (let channel = 0; channel < 3; channel++) {
            expect(Math.abs(encoded[channel]! - injected[channel]! * travel)).toBeLessThan(0.001);
        }
    }
    for (const [index, x, y] of [
        [0, 0, 0],
        [1, 2, 2],
        [2, 5, 5],
    ] as const) {
        const originX = -7 + ((x + 0.5) / 6) * 10;
        const originY = 8 - ((y + 0.5) / 6) * 10;
        expect(Math.abs(result.orthographic[index * 4 + 3]! - Math.hypot(originX, originY, center))).toBeLessThan(0.01);
    }
    expect(result.grid.farDepth).toBe(9);
    expect(result.sameState).toBe(true);
    expect(result.errors).toEqual([]);
});

test("quadratic reconstruction preserves positive optical transfer and its zero-depth limit", async ({ page }) => {
    await page.goto("/");
    const samples = [
        [0.125, 0.125],
        [0.37, 0.62],
        [0.99, 0.01],
        [-0.1, 1.1],
    ] as const;
    const values = await page.evaluate(
        async ({ sampling, samples }) => {
            const adapter = await navigator.gpu.requestAdapter();
            if (!adapter) {
                throw new Error("Ray-distance reconstruction requires a WebGPU adapter.");
            }
            const device = await adapter.requestDevice();
            const texture = device.createTexture({
                size: [4, 4, 1],
                dimension: "3d",
                format: "rgba16float",
                usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
            });
            const output = device.createBuffer({ size: (samples.length * 2 + 2) * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const readback = device.createBuffer({ size: output.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            try {
                const fillModule = device.createShaderModule({
                    label: "quadratic-fixture-fill",
                    code: `@group(0) @binding(0) var filled:texture_storage_3d<rgba16float,write>;
@compute @workgroup_size(4,4) fn main(@builtin(global_invocation_id) id:vec3u){
textureStore(filled,vec3i(id),vec4f(f32(id.x)+1.0,f32(id.y)+2.0,3.0,0.25+f32(id.x+id.y)*0.125));
}`,
                });
                const fillErrors = (await fillModule.getCompilationInfo()).messages.filter((message) => message.type === "error");
                if (fillErrors.length > 0) {
                    throw new Error(fillErrors.map((message) => message.message).join("\n"));
                }
                const fill = await device.createComputePipelineAsync({ layout: "auto", compute: { module: fillModule, entryPoint: "main" } });
                const sampleModule = device.createShaderModule({
                    label: "quadratic-fixture-sample",
                    code: `@group(0) @binding(0) var integrated:texture_3d<f32>;
@group(0) @binding(1) var integratedSampler:sampler;
@group(0) @binding(2) var<storage,read_write> result:array<vec4f>;
${sampling}
@compute @workgroup_size(1) fn main(){
let uv=array<vec2f,${samples.length}>(${samples.map((p) => `vec2f(${p[0]},${p[1]})`).join(",")});
for(var i=0u;i<${samples.length}u;i++){
let value=fogSampleIntegrated(uv[i],0.5);
result[i*2u]=value;
result[i*2u+1u]=fogDecodeOpticalTransfer(value);
}
result[${samples.length * 2}]=fogDecodeOpticalTransfer(fogEncodeOpticalTransfer(vec3f(1.0,2.0,3.0),0.0));
result[${samples.length * 2 + 1}]=fogDecodeOpticalTransfer(fogEncodeOpticalTransfer(vec3f(1.0,2.0,3.0),0.00000001));
}`,
                });
                const sampleErrors = (await sampleModule.getCompilationInfo()).messages.filter((message) => message.type === "error");
                if (sampleErrors.length > 0) {
                    throw new Error(sampleErrors.map((message) => message.message).join("\n"));
                }
                const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: sampleModule, entryPoint: "main" } });
                const sampler = device.createSampler({
                    magFilter: "linear",
                    minFilter: "linear",
                    addressModeU: "clamp-to-edge",
                    addressModeV: "clamp-to-edge",
                    addressModeW: "clamp-to-edge",
                });
                const binding = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: texture.createView() },
                        { binding: 1, resource: sampler },
                        { binding: 2, resource: { buffer: output } },
                    ],
                });
                const encoder = device.createCommandEncoder();
                let pass = encoder.beginComputePass();
                pass.setPipeline(fill);
                pass.setBindGroup(0, device.createBindGroup({ layout: fill.getBindGroupLayout(0), entries: [{ binding: 0, resource: texture.createView() }] }));
                pass.dispatchWorkgroups(1);
                pass.end();
                pass = encoder.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, binding);
                pass.dispatchWorkgroups(1);
                pass.end();
                encoder.copyBufferToBuffer(output, 0, readback, 0, output.size);
                device.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                return Array.from(new Float32Array(readback.getMappedRange()));
            } finally {
                if (readback.mapState === "mapped") {
                    readback.unmap();
                }
                readback.destroy();
                output.destroy();
                texture.destroy();
                device.destroy();
            }
        },
        { sampling: rayDistanceQuadraticSamplingWgsl(), samples }
    );
    for (let sample = 0; sample < samples.length; sample++) {
        const uv = samples[sample]!;
        const axis = (u: number): number[] => {
            const position = u * 4;
            const base = Math.floor(position);
            const f = position - base;
            return [-1, 0, 1].map((offset, index) => Math.min(Math.max(base + offset, 0), 3) * [0.5 * (1 - f) ** 2, 0.5 + f - f * f, 0.5 * f * f][index]!);
        };
        const x = axis(uv[0]).reduce((sum, value) => sum + value, 0);
        const y = axis(uv[1]).reduce((sum, value) => sum + value, 0);
        const expected = [x + 1, y + 2, 3, 0.25 + (x + y) * 0.125];
        const encoded = values.slice(sample * 8, sample * 8 + 4);
        const decoded = values.slice(sample * 8 + 4, sample * 8 + 8);
        for (let channel = 0; channel < 4; channel++) {
            expect(Math.abs(encoded[channel]! - expected[channel]!)).toBeLessThan(0.006);
        }
        const transmittance = Math.exp(-encoded[3]!);
        expect(decoded[3]).toBeCloseTo(transmittance, 6);
        // GPUs round float32 exp() and division differently (software adapters included): allow a few ulps of the value.
        const averageRadiance = (3 * (1 - transmittance)) / encoded[3]!;
        expect(Math.abs(decoded[2]! - averageRadiance)).toBeLessThanOrEqual(4 * 2 ** -23 * Math.max(1, averageRadiance));
    }
    expect(values.slice(samples.length * 8, samples.length * 8 + 4)).toEqual([1, 2, 3, 1]);
    const small = values.slice(samples.length * 8 + 4);
    expect(small[0]).toBeCloseTo(1, 6);
    expect(small[1]).toBeCloseTo(2, 6);
    expect(small[2]).toBeCloseTo(3, 6);
    expect(small[3]).toBeCloseTo(1, 6);
});

test("radial temporal reprojection uses the previous translated camera origin", async ({ page }) => {
    await page.goto("/");
    const grid = { targetWidth: 48, targetHeight: 48, tileSize: 8, width: 6, height: 6, depth: 16, nearDepth: 1, farDepth: 13, depthMapping: { kind: "linear" } as const };
    const distance = volumeSliceToViewDepth(grid, 8.5);
    const direction = [-1 / 6 / Math.sqrt(3), 1 / 6 / Math.sqrt(3), 1];
    const scale = distance / Math.hypot(...direction);
    const world = [37.1 + direction[0]! * scale, 12 + direction[1]! * scale, -18 + scale];
    const previous = [world[0]! - 37, world[1]! - 12, world[2]! + 18];
    const uv = [0.5 + (previous[0]! / previous[2]!) * Math.sqrt(3) * 0.5, 0.5 - (previous[1]! / previous[2]!) * Math.sqrt(3) * 0.5];
    const slice = viewDepthToVolumeSlice(grid, Math.hypot(...previous)) / 16;
    const result = await page.evaluate(
        async ({ entry, uv, slice }) => {
            const lite = (await import(entry)) as typeof Lite;
            const engine = await lite.createEngine(new OffscreenCanvas(48, 48), { msaaSamples: 1 });
            const scene = lite.createSceneContext(engine);
            const camera = lite.createFreeCamera({ x: 37, y: 12, z: -18 }, { x: 37, y: 12, z: -8 });
            scene.camera = camera;
            camera.nearPlane = 1;
            camera.farPlane = 20;
            camera.fov = Math.PI / 3;
            let offset = 0;
            const fog = lite.enableVolumetricFog(scene, engine, {
                density: 1,
                maxDensity: 5,
                albedo: [0, 0, 0],
                ambientRadiance: [0, 0, 0],
                tileSize: 8,
                depthSlices: 16,
                maxDistance: 13,
                depthMapping: { kind: "linear" },
                rayDistanceSampling: true,
                temporalReprojection: true,
                temporalHistoryWeight: 0.9,
                densitySource: {
                    uniformFloatCount: 4,
                    shader: `@group(0) @binding(2) var<uniform> value:vec4f;
fn fogDensityAt(p:vec3f)->f32{return 0.8+0.015*p.x+0.015*p.z+value.w;}`,
                    writeUniforms(data) {
                        data.set([0, 0, 0, offset]);
                    },
                },
            });
            const device = engine._device;
            let output: GPUBuffer | null = null;
            let readback: GPUBuffer | null = null;
            try {
                await lite.registerScene(scene);
                const state = fog._gpu!;
                const temporal = state.temporal!.state;
                const first = device.createCommandEncoder();
                engine._currentEncoder = first;
                scene._update();
                fog._task.execute!();
                device.queue.submit([first.finish()]);
                await device.queue.onSubmittedWorkDone();
                const fillModule = device.createShaderModule({
                    code: `@group(0) @binding(0) var history:texture_storage_3d<rgba16float,write>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id:vec3u){
let density=0.25+f32(id.z)*0.015625;
let incident=0.25+f32(id.x)*0.5+f32(id.z)*0.25;
textureStore(history,vec3i(id),vec4f(vec3f(incident*density),density));
}`,
                });
                const fill = await device.createComputePipelineAsync({ layout: "auto", compute: { module: fillModule, entryPoint: "main" } });
                const fillEncoder = device.createCommandEncoder();
                const fillPass = fillEncoder.beginComputePass();
                fillPass.setPipeline(fill);
                fillPass.setBindGroup(0, device.createBindGroup({ layout: fill.getBindGroupLayout(0), entries: [{ binding: 0, resource: temporal.histories[1].view }] }));
                fillPass.dispatchWorkgroups(6, 6, 16);
                fillPass.end();
                device.queue.submit([fillEncoder.finish()]);
                await device.queue.onSubmittedWorkDone();
                offset = 0.02;
                camera.position.x += 0.1;
                camera.target.x += 0.1;
                const shader = device.createShaderModule({
                    code: `@group(0) @binding(0) var current:texture_3d<f32>;
@group(0) @binding(1) var history:texture_3d<f32>;
@group(0) @binding(2) var resolved:texture_3d<f32>;
@group(0) @binding(3) var historySampler:sampler;
@group(0) @binding(4) var<storage,read_write> result:array<vec4f>;
@compute @workgroup_size(1) fn main(){
let id=vec3i(2,2,8);
let value=textureLoad(current,id,0);
let previous=textureSampleLevel(history,historySampler,vec3f(${uv[0]},${uv[1]},${slice}),0.0);
result[0]=value;
result[1]=textureLoad(resolved,id,0);
result[2]=vec4f(mix(value.rgb,previous.rgb*(value.a/previous.a),0.5),value.a);
}`,
                });
                const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
                output = device.createBuffer({ size: 48, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                readback = device.createBuffer({ size: 48, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                const binding = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: state.injected.view },
                        { binding: 1, resource: temporal.histories[1].view },
                        { binding: 2, resource: temporal.histories[0].view },
                        { binding: 3, resource: temporal.histories[1].sampler },
                        { binding: 4, resource: { buffer: output } },
                    ],
                });
                const encoder = device.createCommandEncoder();
                engine._currentEncoder = encoder;
                scene._update();
                fog._task.execute!();
                const pass = encoder.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, binding);
                pass.dispatchWorkgroups(1);
                pass.end();
                encoder.copyBufferToBuffer(output, 0, readback, 0, 48);
                device.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                return { values: Array.from(new Float32Array(readback.getMappedRange())), origin: Array.from(temporal.paramsData.slice(28)), weight: temporal.paramsData[25] };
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
        { entry: ENTRY, uv, slice }
    );
    expect(result.origin).toEqual([37, 12, -18, 0]);
    expect(result.weight).toBe(0.5);
    expect(result.values[7]).toBe(result.values[3]);
    for (let channel = 0; channel < 3; channel++) {
        expect(Math.abs(result.values[4 + channel]! - result.values[8 + channel]!)).toBeLessThan(0.002);
        expect(result.values[4 + channel]).toBeGreaterThan(1);
    }
});

for (const orthographic of [false, true]) {
    test(`radial ${orthographic ? "orthographic" : "perspective"} history preserves current density while smoothing lighting`, async ({ page }) => {
        await page.goto("/");
        const result = await page.evaluate(
            async ({ entry, orthographic }) => {
                const lite = (await import(entry)) as typeof Lite;
                const engine = await lite.createEngine(new OffscreenCanvas(32, 32), { msaaSamples: 1 });
                const scene = lite.createSceneContext(engine);
                const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
                camera.nearPlane = 1;
                camera.farPlane = 20;
                if (orthographic) {
                    lite.enableOrthographicCamera(camera, { halfHeight: 2 });
                }
                scene.camera = camera;
                const fog = lite.enableVolumetricFog(scene, engine, {
                    density: 0.25,
                    tileSize: 4,
                    depthSlices: 8,
                    maxDistance: 9,
                    depthMapping: { kind: "linear" },
                    rayDistanceSampling: true,
                    temporalReprojection: true,
                    temporalHistoryWeight: 0.98,
                });
                const device = engine._device;
                let output: GPUBuffer | null = null,
                    readback: GPUBuffer | null = null;
                device.pushErrorScope("validation");
                try {
                    await lite.registerScene(scene);
                    for (let frame = 0; frame < 64; frame++) {
                        const encoder = device.createCommandEncoder();
                        engine._currentEncoder = encoder;
                        scene._update();
                        fog._task.execute!();
                        device.queue.submit([encoder.finish()]);
                        await device.queue.onSubmittedWorkDone();
                    }
                    const gpu = fog._gpu!,
                        { prepared, state } = gpu.temporal!;
                    const cases = [
                        { current: [0x3400, 0x3600, 0x3800, 0x3000], history: [0x3c00, 0x3e00, 0x4000, 0x3800] },
                        { current: [0x3400, 0x3600, 0x3800, 0x3000], history: [0x3400, 0x3800, 0x3c00, 0x3800] },
                        { current: [0x3e00, 0x4080, 0x4200, 0x3a00], history: [0x3c00, 0x3e00, 0x4000, 0x3800] },
                        { current: [0, 0, 0, 0], history: [0x3c00, 0x3e00, 0x4000, 0x3800] },
                        { current: [0x3400, 0x3600, 0x3800, 0x3000], history: [0, 0, 0, 0] },
                        { current: [0x3c00, 0x3c00, 0x3c00, 0x3c00], history: [0x7bff, 0x7bff, 0x7bff, 0x0400] },
                    ];
                    const module = device.createShaderModule({
                        code: `@group(0) @binding(0) var resolved:texture_3d<f32>;
@group(0) @binding(1) var<storage,read_write> value:vec4f;
@compute @workgroup_size(1) fn main(){value=textureLoad(resolved,vec3i(3,3,4),0);}`,
                    });
                    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
                    output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                    readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
                    const observations: { value: number[]; weight: number; valid: number }[] = [];
                    for (const sample of cases) {
                        const current = new Uint16Array(8 * 8 * 8 * 4),
                            history = new Uint16Array(current.length);
                        for (let index = 0; index < current.length; index += 4) {
                            current.set(sample.current, index);
                            history.set(sample.history, index);
                        }
                        const currentTexture = gpu.injected.texture,
                            historyTexture = state.histories[state.readIndex].texture;
                        if (!currentTexture || !historyTexture) {
                            throw new Error("The radial density-history fixture lost a required texture.");
                        }
                        device.queue.writeTexture({ texture: currentTexture }, current, { bytesPerRow: 64, rowsPerImage: 8 }, [8, 8, 8]);
                        device.queue.writeTexture({ texture: historyTexture }, history, { bytesPerRow: 64, rowsPerImage: 8 }, [8, 8, 8]);
                        prepared.beginFrame(state, { camera, grid: gpu.grid, historyWeight: 0.98, reset: false });
                        const encoder = device.createCommandEncoder();
                        prepared.execute(state, encoder, gpu.grid);
                        const binding = device.createBindGroup({
                            layout: pipeline.getBindGroupLayout(0),
                            entries: [
                                { binding: 0, resource: state.histories[state.readIndex].view },
                                { binding: 1, resource: { buffer: output } },
                            ],
                        });
                        const pass = encoder.beginComputePass();
                        pass.setPipeline(pipeline);
                        pass.setBindGroup(0, binding);
                        pass.dispatchWorkgroups(1);
                        pass.end();
                        encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
                        device.queue.submit([encoder.finish()]);
                        await readback.mapAsync(GPUMapMode.READ);
                        observations.push({
                            value: Array.from(new Float32Array(readback.getMappedRange())),
                            weight: state.paramsData[25]!,
                            valid: state.paramsData[26]!,
                        });
                        readback.unmap();
                    }
                    const validation = await device.popErrorScope();
                    if (validation) {
                        throw validation;
                    }
                    return observations;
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
            { entry: ENTRY, orthographic }
        );
        const expected = [
            [0.25, 0.375, 0.5, 0.125],
            [0.06625, 0.13, 0.255, 0.125],
            [1.5, 2.25, 3, 0.75],
            [0, 0, 0, 0],
            [0.25, 0.375, 0.5, 0.125],
            [1 + 0.98 * 65503, 1 + 0.98 * 65503, 1 + 0.98 * 65503, 1],
        ];
        for (const [index, frame] of result.entries()) {
            expect(frame.valid).toBe(1);
            expect(frame.weight).toBeCloseTo(0.98, 6);
            expect(frame.value[3]).toBe(expected[index]![3]);
            for (let channel = 0; channel < 3; channel++) {
                expect(Number.isFinite(frame.value[channel])).toBe(true);
                expect(Math.abs(frame.value[channel]! - expected[index]![channel]!)).toBeLessThan(index === 5 ? 32 : 0.001);
            }
        }
    });
}
