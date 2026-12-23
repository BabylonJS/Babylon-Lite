import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ROOT = resolve(__dirname, "../../..").replace(/\\/g, "/");
const ENTRY = `/@fs/${ROOT}/packages/babylon-lite/src/index.ts`;

test("transformed ellipsoids and oriented boxes preserve their true boundaries and inward fades", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(48, 48), { msaaSamples: 1 });
        const device = engine._device;
        const errors: string[] = [];
        device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        const scene = lite.createSceneContext(engine);
        const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.nearPlane = 0.1;
        camera.farPlane = 20;
        scene.camera = camera;
        const fog = lite.enableVolumetricFog(scene, engine, { density: 0, maxDensity: 1, ambientRadiance: [1, 1, 1], tileSize: 16, depthSlices: 8, maxDistance: 8 });
        const volume = lite.createFogVolume({ shape: "ellipsoid", size: [2, 4, 2], density: 0.25, albedo: [0.8, 0.4, 0.2], edgeFade: 0.2 });
        volume.position.z = 4;
        volume.rotation.y = Math.PI / 7;
        volume.rotation.z = Math.PI / 5;
        volume.scaling.set(1.5, 0.75, 2);
        volume.parent = lite.createTransformNode("parent", 0.5, 0, 0);
        lite.enableVolumetricFogVolumes(fog, [volume]);
        try {
            await lite.registerScene(scene);
            lite.renderFrame(engine, 16);
            const localPoints = [
                [0, 0, 0],
                [0.9, 1.8, 0],
                [0.9, 0, 0],
                [1.05, 0, 0],
                [0, 0, 1.05],
            ];
            const points = new Float32Array(localPoints.length * 4);
            const matrix = volume.worldMatrix;
            localPoints.forEach(([x, y, z], index) => {
                for (let row = 0; row < 3; row++) points[index * 4 + row] = matrix[row]! * x! + matrix[4 + row]! * y! + matrix[8 + row]! * z! + matrix[12 + row]!;
            });
            const module = device.createShaderModule({
                code: `${fog._densityShader}
@group(0)@binding(0)var<storage,read> points:array<vec4f,5>;
@group(0)@binding(1)var<storage,read_write> output:array<vec4f,5>;
@compute @workgroup_size(1)fn main(@builtin(global_invocation_id)id:vec3u){
let tile=fogVolumes.data[8];let region=fogVolumes.data[9];
let cell=vec3u(vec2u((tile.xy+tile.zw-vec2f(1.0))*0.5),u32((region.y+region.z-1.0)*0.5));
let density=fogVolumeDensityAt(points[id.x].xyz,cell);
output[id.x]=vec4f(fogVolumeTint*density,density);
}`,
            });
            const compilation = await module.getCompilationInfo();
            const issue = compilation.messages.find((message) => message.type === "error");
            if (issue) throw new Error(`Volume shape probe WGSL: ${issue.message}`);
            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
            const input = device.createBuffer({ size: points.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
            const output = device.createBuffer({ size: points.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const readback = device.createBuffer({ size: points.byteLength, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            try {
                device.queue.writeBuffer(input, 0, points);
                const bindings = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: { buffer: input } },
                        { binding: 1, resource: { buffer: output } },
                        { binding: 2, resource: { buffer: fog._gpu!.densityParamsBuffer! } },
                    ],
                });
                const sample = async () => {
                    lite.renderFrame(engine, 16);
                    const encoder = device.createCommandEncoder();
                    const pass = encoder.beginComputePass();
                    pass.setPipeline(pipeline);
                    pass.setBindGroup(0, bindings);
                    pass.dispatchWorkgroups(5);
                    pass.end();
                    encoder.copyBufferToBuffer(output, 0, readback, 0, points.byteLength);
                    device.queue.submit([encoder.finish()]);
                    await readback.mapAsync(GPUMapMode.READ);
                    const values = Array.from(new Float32Array(readback.getMappedRange()));
                    readback.unmap();
                    return values;
                };
                const ellipsoid = await sample();
                volume.shape = "box";
                const box = await sample();
                return { ellipsoid, box, errors };
            } finally {
                input.destroy();
                output.destroy();
                readback.destroy();
            }
        } finally {
            lite.disposeEngine(engine);
        }
    }, ENTRY);
    for (const [values, expected] of [
        [result.ellipsoid, [0.25, 0, 0.125, 0, 0]],
        [result.box, [0.25, 0.125, 0.125, 0, 0]],
    ] as const) {
        expected.forEach((density, index) => {
            expect(values[index * 4 + 3]).toBeCloseTo(density, 4);
            expect(values[index * 4]).toBeCloseTo(density * 0.8, 4);
        });
    }
    expect(result.errors).toEqual([]);
});

for (const variant of ["axial", "radial-temporal", "orthographic"] as const) {
    test(`independent ${variant} media mix before integration, cull all fog passes and restore clean history`, async ({ page }) => {
        await page.goto("/");
        const result = await page.evaluate(
            async ({ entry, variant }) => {
                const lite = (await import(entry)) as typeof Lite;
                const engine = await lite.createEngine(new OffscreenCanvas(48, 48), { msaaSamples: 1 });
                const device = engine._device;
                const errors: string[] = [];
                device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
                const scene = lite.createSceneContext(engine);
                const camera = lite.createFreeCamera({ x: 11, y: 2, z: -7 }, { x: 11, y: 2, z: 1 });
                camera.nearPlane = 0.1;
                camera.farPlane = 20;
                if (variant === "orthographic") lite.enableOrthographicCamera(camera, { halfHeight: 2, left: -2, right: 4, bottom: -1, top: 3 });
                scene.camera = camera;
                const pane = lite.createBox(engine, 1);
                pane.position.set(11, 2, -3);
                pane.material = lite.createPbrMaterial({ baseColorFactor: [1, 1, 1, 1], alpha: 0.5, alphaBlend: true });
                lite.addToScene(scene, pane);
                const fog = lite.enableVolumetricFog(scene, engine, {
                    density: 0,
                    maxDensity: 1,
                    ambientRadiance: [1, 1, 1],
                    anisotropy: 0,
                    tileSize: 16,
                    depthSlices: 8,
                    maxDistance: 8,
                    depthMapping: { kind: "linear" },
                    rayDistanceSampling: variant !== "axial",
                    temporalReprojection: variant !== "axial",
                });
                const red = lite.createFogVolume({ density: 0.2, size: [40, 40, 40], albedo: [1, 0, 0] });
                const blue = lite.createFogVolume({ shape: "ellipsoid", density: 0.3, size: [40, 40, 40], albedo: [0, 0, 1] });
                red.position.set(11, 2, -3);
                blue.position.set(11, 2, -3);
                if (variant === "radial-temporal") {
                    const sun = lite.createDirectionalLight([0, -1, 0], 0);
                    lite.addToScene(scene, sun);
                    lite.enableVolumetricFogLights(fog, [{ light: sun, shadows: false }]);
                }
                lite.enableVolumetricFogVolumes(fog, variant === "orthographic" ? [blue, red] : [red, blue]);
                lite.enableVolumetricFogTransparency(fog);
                let control: GPUBuffer | null = null;
                let transparentEnabled = -1;
                const createBuffer = device.createBuffer.bind(device);
                device.createBuffer = (descriptor) => {
                    const buffer = createBuffer(descriptor);
                    if (descriptor.label === "fog-surface-control") control = buffer;
                    return buffer;
                };
                const writeBuffer = device.queue.writeBuffer.bind(device.queue);
                device.queue.writeBuffer = (...args: Parameters<GPUQueue["writeBuffer"]>) => {
                    if (args[0] === control && ArrayBuffer.isView(args[2])) {
                        transparentEnabled = new Float32Array(args[2].buffer, args[2].byteOffset, 1)[0]!;
                    }
                    writeBuffer(...args);
                };
                let fogPasses = 0;
                const compute = GPUCommandEncoder.prototype.beginComputePass;
                GPUCommandEncoder.prototype.beginComputePass = function (descriptor?: GPUComputePassDescriptor) {
                    if (descriptor?.label?.startsWith("volumetric-fog")) fogPasses++;
                    return compute.call(this, descriptor);
                };
                const render = GPUCommandEncoder.prototype.beginRenderPass;
                GPUCommandEncoder.prototype.beginRenderPass = function (descriptor: GPURenderPassDescriptor) {
                    if (descriptor.label === "volumetric-fog-composite") fogPasses++;
                    return render.call(this, descriptor);
                };
                try {
                    await lite.registerScene(scene);
                    const state = fog._gpu!;
                    const shader = device.createShaderModule({
                        code: `
@group(0)@binding(0)var injected:texture_3d<f32>;
@group(0)@binding(1)var integrated:texture_3d<f32>;
@group(0)@binding(2)var<storage,read_write> output:array<vec4f,2>;
@compute @workgroup_size(1)fn main(){
let size=textureDimensions(injected);
let p=vec3i(i32(size.x/2u),i32(size.y/2u),i32(size.z)-1);
output[0]=textureLoad(injected,p,0);output[1]=textureLoad(integrated,p,0);
}`,
                    });
                    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
                    const output = device.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                    const readback = device.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
                    try {
                        const bindings = device.createBindGroup({
                            layout: pipeline.getBindGroupLayout(0),
                            entries: [
                                { binding: 0, resource: state.injected.view },
                                { binding: 1, resource: state.integrated.view },
                                { binding: 2, resource: { buffer: output } },
                            ],
                        });
                        const sample = async () => {
                            lite.renderFrame(engine, 16);
                            const encoder = device.createCommandEncoder();
                            const pass = encoder.beginComputePass();
                            pass.setPipeline(pipeline);
                            pass.setBindGroup(0, bindings);
                            pass.dispatchWorkgroups(1);
                            pass.end();
                            encoder.copyBufferToBuffer(output, 0, readback, 0, 32);
                            device.queue.submit([encoder.finish()]);
                            await readback.mapAsync(GPUMapMode.READ);
                            const values = Array.from(new Float32Array(readback.getMappedRange()));
                            readback.unmap();
                            return values;
                        };
                        const mixed = await sample();
                        blue.position.x = 1000;
                        const redOnly = await sample();
                        red.position.x = 1000;
                        const before = fogPasses;
                        await sample();
                        const empty = { passes: fogPasses - before, transparentEnabled, enabled: fog.enabled, reset: fog._temporalReset };
                        red.position.x = 11;
                        const restored = await sample();
                        return { mixed, redOnly, restored, empty, transparentEnabled, errors, phaseFree: fog._lighting?.phaseFree ?? false };
                    } finally {
                        output.destroy();
                        readback.destroy();
                    }
                } finally {
                    GPUCommandEncoder.prototype.beginComputePass = compute;
                    GPUCommandEncoder.prototype.beginRenderPass = render;
                    lite.disposeEngine(engine);
                }
            },
            { entry: ENTRY, variant }
        );
        for (const [index, value] of [0.2, 0, 0.3, 0.5].entries()) expect(result.mixed[index]).toBeCloseTo(value, 3);
        for (const [index, value] of [0.2, 0, 0, 0.2].entries()) expect(result.redOnly[index]).toBeCloseTo(value, 3);
        expect(result.empty).toEqual({ passes: 0, transparentEnabled: 0, enabled: true, reset: true });
        expect(result.transparentEnabled).toBe(1);
        expect(result.phaseFree).toBe(false);
        result.restored.forEach((value, i) => expect(value).toBeCloseTo(result.redOnly[i]!, 3));
        expect(result.errors).toEqual([]);
    });
}

test("camera-local custom media follow a replaced camera and upload independent source parameters", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(48, 48), { msaaSamples: 1 });
        const scene = lite.createSceneContext(engine);
        const errors: string[] = [];
        engine._device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.nearPlane = 0.1;
        camera.farPlane = 20;
        scene.camera = camera;
        const fog = lite.enableVolumetricFog(scene, engine, { density: 0, maxDensity: 1, ambientRadiance: [1, 1, 1], tileSize: 16, depthSlices: 8, maxDistance: 8 });
        let value = 0.5;
        const shader = "fn customMask(p:vec3f,offset:u32)->f32{return fogVolumeUniform(offset).x;}";
        const attached = lite.createFogVolume({
            shape: "custom",
            space: "camera",
            density: 0.4,
            albedo: [0, 1, 0],
            bounds: { min: [-20, -20, 0], max: [20, 20, 20] },
            densitySource: {
                shader,
                functionName: "customMask",
                uniformFloatCount: 4,
                writeUniforms(data) {
                    data.set([value, 0, 0, 0]);
                },
            },
        });
        const world = lite.createFogVolume({
            shape: "custom",
            density: 0.4,
            albedo: [1, 0, 0],
            bounds: { min: [-20, -20, 0], max: [20, 20, 20] },
            densitySource: {
                shader,
                functionName: "customMask",
                uniformFloatCount: 4,
                writeUniforms(data) {
                    data.set([0.25, 0, 0, 0]);
                },
            },
        });
        lite.enableVolumetricFogVolumes(fog, [attached, world]);
        try {
            await lite.registerScene(scene);
            const device = engine._device;
            const module = device.createShaderModule({
                code: `
@group(0)@binding(0)var image:texture_3d<f32>;
@group(0)@binding(1)var<storage,read_write> output:vec4f;
@compute @workgroup_size(1)fn main(){output=textureLoad(image,vec3i(1,1,7),0);}`,
            });
            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
            const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            try {
                const bindings = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: fog._gpu!.injected.view },
                        { binding: 1, resource: { buffer: output } },
                    ],
                });
                const sample = async () => {
                    lite.renderFrame(engine, 16);
                    const encoder = device.createCommandEncoder();
                    const pass = encoder.beginComputePass();
                    pass.setPipeline(pipeline);
                    pass.setBindGroup(0, bindings);
                    pass.dispatchWorkgroups(1);
                    pass.end();
                    encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
                    device.queue.submit([encoder.finish()]);
                    await readback.mapAsync(GPUMapMode.READ);
                    const result = Array.from(new Float32Array(readback.getMappedRange()));
                    readback.unmap();
                    return result;
                };
                const both = await sample();
                const moved = lite.createFreeCamera({ x: 100, y: 0, z: 0 }, { x: 100, y: 0, z: 1 });
                moved.nearPlane = 0.1;
                moved.farPlane = 20;
                scene.camera = moved;
                const cameraOnly = await sample();
                value = 0.25;
                const changed = await sample();
                return { both, cameraOnly, changed, errors };
            } finally {
                output.destroy();
                readback.destroy();
            }
        } finally {
            lite.disposeEngine(engine);
        }
    }, ENTRY);
    for (const [i, value] of [0.1, 0.2, 0, 0.3].entries()) expect(result.both[i]).toBeCloseTo(value, 3);
    for (const [i, value] of [0, 0.2, 0, 0.2].entries()) expect(result.cameraOnly[i]).toBeCloseTo(value, 3);
    for (const [i, value] of [0, 0.1, 0, 0.1].entries()) expect(result.changed[i]).toBeCloseTo(value, 3);
    expect(result.errors).toEqual([]);
});

test("density masks, distance fades and blend modes combine volumes in selection order", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(48, 48), { msaaSamples: 1 });
        const scene = lite.createSceneContext(engine);
        const errors: string[] = [];
        engine._device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.nearPlane = 0.1;
        camera.farPlane = 20;
        scene.camera = camera;
        const fog = lite.enableVolumetricFog(scene, engine, { density: 0, maxDensity: 1, ambientRadiance: [1, 1, 1], tileSize: 16, depthSlices: 8, maxDistance: 8 });
        // Two distinct constant masks exercise both texture slots.
        const half = lite.createFogVolumeDensityTexture(engine, { width: 2, height: 2, depth: 2, data: new Uint8Array(8).fill(128) });
        const full = lite.createFogVolumeDensityTexture(engine, { width: 2, height: 2, depth: 2, data: new Uint8Array(8).fill(255) });
        const base = lite.createFogVolume({ density: 0.4, size: [100, 100, 100], albedo: [1, 0, 0], densityMask: { texture: half, tiling: [3, 1, 2] } });
        const layer = lite.createFogVolume({ density: 0.5, size: [100, 100, 100], albedo: [0, 1, 1], blendMode: "multiply", densityMask: { texture: full } });
        lite.enableVolumetricFogVolumes(fog, [base, layer]);
        try {
            await lite.registerScene(scene);
            const device = engine._device;
            const module = device.createShaderModule({
                code: `@group(0)@binding(0)var image:texture_3d<f32>;
@group(0)@binding(1)var<storage,read_write> output:vec4f;
@compute @workgroup_size(1)fn main(){output=textureLoad(image,vec3i(1,1,7),0);}`,
            });
            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
            const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            try {
                const bindings = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: fog._gpu!.injected.view },
                        { binding: 1, resource: { buffer: output } },
                    ],
                });
                const sample = async () => {
                    lite.renderFrame(engine, 16);
                    const encoder = device.createCommandEncoder();
                    const pass = encoder.beginComputePass();
                    pass.setPipeline(pipeline);
                    pass.setBindGroup(0, bindings);
                    pass.dispatchWorkgroups(1);
                    pass.end();
                    encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
                    device.queue.submit([encoder.finish()]);
                    await readback.mapAsync(GPUMapMode.READ);
                    const value = Array.from(new Float32Array(readback.getMappedRange()));
                    readback.unmap();
                    return value;
                };
                const samples: Record<string, number[]> = {};
                samples.multiply = await sample();
                layer.blendMode = "overwrite";
                samples.overwrite = await sample();
                layer.blendMode = "min";
                samples.min = await sample();
                layer.blendMode = "max";
                samples.max = await sample();
                base.densityMask!.offset = [0.25, 0.5, 0.75];
                samples.scrolled = await sample();
                layer.blendMode = "multiply";
                layer.density = 0;
                samples.cleared = await sample();
                layer.distanceFade = [0, 1];
                samples.layerFaded = await sample();
                base.distanceFade = [100, 200];
                samples.near = await sample();
                base.distanceFade = [0, 1];
                samples.allFaded = await sample();
                return { samples, errors };
            } finally {
                output.destroy();
                readback.destroy();
            }
        } finally {
            lite.disposeEngine(engine);
            lite.releaseTexture(half);
            lite.releaseTexture(full);
        }
    }, ENTRY);
    const masked = 0.4 * (128 / 255);
    const expectSample = (name: string, rgba: readonly number[]) => {
        for (const [i, value] of rgba.entries()) expect(result.samples[name]![i], `${name}[${i}]`).toBeCloseTo(value, 3);
    };
    // Multiply scales the earlier extinction and albedo; overwrite replaces them; min/max keep the smaller/larger medium.
    expectSample("multiply", [0, 0, 0, masked * 0.5]);
    expectSample("overwrite", [0, 0.5, 0.5, 0.5]);
    expectSample("min", [0, 0, 0, masked]);
    expectSample("max", [1 * 0.5, 1 * 0.5, 1 * 0.5, 0.5]);
    expectSample("scrolled", [1 * 0.5, 1 * 0.5, 1 * 0.5, 0.5]);
    // A zero-density multiply layer is still active: it clears the fog it covers.
    expectSample("cleared", [0, 0, 0, 0]);
    expectSample("layerFaded", [masked, 0, 0, masked]);
    expectSample("near", [masked, 0, 0, masked]);
    expectSample("allFaded", [0, 0, 0, 0]);
    expect(result.errors).toEqual([]);
});
