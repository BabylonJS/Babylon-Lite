import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;
const ISOTROPIC_PHASE = 1 / (4 * Math.PI);

function cornetteShanks(g: number, cosine: number): number {
    if (g === 0) {
        return ISOTROPIC_PHASE;
    }
    const denominator = 1 + g * g - 2 * g * cosine;
    return (0.1193662073189215 * (1 - g * g) * (1 + cosine * cosine)) / ((2 + g * g) * denominator ** 1.5);
}

test("opposite selected directions use the corrected forward phase, add analytically, and exclude scene lights", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const run = async (redScale: number, blueScale: number, mutate: boolean) => {
            const engine = await lite.createEngine(new OffscreenCanvas(17, 17), { msaaSamples: 1 });
            const device = engine._device;
            const errors: string[] = [];
            device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
            const scene = lite.createSceneContext(engine);
            scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
            const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
            camera.nearPlane = 0.1;
            camera.farPlane = 20;
            scene.camera = camera;
            const legacySun = lite.createDirectionalLight([0, -1, 0], 50);
            legacySun.diffuse = [0, 1, 0];
            const red = lite.createDirectionalLight([0, 0, -1], 2);
            red.diffuse = [1, 0, 0];
            const blue = lite.createDirectionalLight([0, 0, 1], 3);
            blue.diffuse = [0, 0, 1];
            const ignored = lite.createPointLight([0, 0, 2], 100);
            ignored.diffuse = [0, 1, 0];
            for (const light of [legacySun, red, blue, ignored]) {
                lite.addToScene(scene, light);
            }
            const fog = lite.enableVolumetricFog(scene, engine, {
                density: 0.2,
                maxDensity: 0.2,
                albedo: [1, 1, 1],
                ambientRadiance: [0, 0, 0],
                sun: legacySun,
                anisotropy: 0.55,
                tileSize: 17,
                depthSlices: 128,
                maxDistance: 8.1,
                depthMapping: { kind: "linear" },
            });
            const redEntry = { light: red, radianceScale: redScale };
            const blueEntry = { light: blue, radianceScale: blueScale };
            lite.enableVolumetricFogLights(fog, [redEntry, blueEntry]);
            const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            try {
                await lite.registerScene(scene);
                const shader = device.createShaderModule({
                    code: `@group(0)@binding(0)var image:texture_2d<f32>;
@group(0)@binding(1)var<storage,read_write> result:vec4f;
@compute @workgroup_size(1)fn main(){result=textureLoad(image,vec2i(8),0);}`,
                });
                const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
                const bindings = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: fog._task._config.rt._colorTexture!.createView() },
                        { binding: 1, resource: { buffer: output } },
                    ],
                });
                const capture = async (): Promise<number[]> => {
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
                    const pixel = Array.from(new Float32Array(readback.getMappedRange()));
                    readback.unmap();
                    return pixel;
                };
                const initial = await capture();
                let changed: number[] | null = null;
                if (mutate) {
                    redEntry.radianceScale = 0.25;
                    blue.intensity = 1.5;
                    changed = await capture();
                }
                return { initial, changed, scale: fog._radianceScale, errors };
            } finally {
                if (readback.mapState === "mapped") {
                    readback.unmap();
                }
                output.destroy();
                readback.destroy();
                lite.disposeScene(scene);
                lite.disposeEngine(engine);
            }
        };
        return {
            red: await run(1, 0, false),
            blue: await run(0, 1, false),
            both: await run(1, 1, true),
        };
    }, ENTRY);

    for (const run of [result.red, result.blue, result.both]) {
        expect(run.errors).toEqual([]);
        expect(run.scale).toBe(1);
        expect(run.initial.every(Number.isFinite)).toBe(true);
        expect(run.initial[1]).toBe(0);
    }
    const transfer = 1 - Math.exp(-0.2 * 8);
    const red = 2 * cornetteShanks(0.55, 1) * transfer;
    const blue = 3 * cornetteShanks(0.55, -1) * transfer;
    expect(result.red.initial[0]).toBeCloseTo(red, 3);
    expect(result.red.initial[2]).toBe(0);
    expect(result.blue.initial[0]).toBe(0);
    expect(result.blue.initial[2]).toBeCloseTo(blue, 3);
    expect(result.both.initial[0]).toBeCloseTo(result.red.initial[0]!, 4);
    expect(result.both.initial[2]).toBeCloseTo(result.blue.initial[2]!, 4);
    expect(result.both.initial[0]).toBeGreaterThan(result.both.initial[2]!);
    expect(result.both.initial[1]).toBe(0);
    expect(result.both.changed).not.toBeNull();
    expect(result.both.changed![0]).toBeCloseTo(red * 0.25, 3);
    expect(result.both.changed![2]).toBeCloseTo(blue * 0.5, 3);
});

test("point and spot attenuation match standard and physical analytic samples", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const run = async (kind: "point-standard" | "point-physical" | "spot-inside" | "spot-outside" | "bright") => {
            const engine = await lite.createEngine(new OffscreenCanvas(17, 17), { msaaSamples: 1 });
            const device = engine._device;
            const errors: string[] = [];
            device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
            const scene = lite.createSceneContext(engine);
            scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
            const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
            camera.nearPlane = 0.1;
            camera.farPlane = 10;
            scene.camera = camera;
            const intensity = kind === "bright" ? 1_000_000 : 1;
            const light =
                kind === "spot-inside"
                    ? lite.createSpotLight([0, 0, 0.6], [0.6, 0, 0.8], Math.PI / 2, 0, intensity)
                    : kind === "spot-outside"
                      ? lite.createSpotLight([0, 0, 0.6], [0.8, 0, 0.6], Math.PI / 2, 0, intensity)
                      : lite.createPointLight([0, 0, 0.6], intensity);
            light.diffuse = [1, 0.5, 0.25];
            light.range = kind === "point-physical" || kind === "bright" ? 0.5 : 4;
            lite.addToScene(scene, light);
            const fog = lite.enableVolumetricFog(scene, engine, {
                density: 1,
                maxDensity: 1,
                albedo: [1, 1, 1],
                ambientRadiance: [0, 0, 0],
                anisotropy: 0,
                tileSize: 17,
                depthSlices: 4,
                maxDistance: 4.1,
                depthMapping: { kind: "linear" },
                densitySource: { shader: "fn fogDensityAt(p:vec3f)->f32{return select(0.0,1.0,abs(p.z-2.6)<0.2);}" },
            });
            lite.enableVolumetricFogLights(fog, [{ light, falloff: kind === "point-physical" || kind === "bright" ? "physical" : "standard" }]);
            const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            try {
                await lite.registerScene(scene);
                lite.renderFrame(engine, 16);
                const shader = device.createShaderModule({
                    code: `@group(0)@binding(0)var image:texture_2d<f32>;
@group(0)@binding(1)var<storage,read_write> result:vec4f;
@compute @workgroup_size(1)fn main(){result=textureLoad(image,vec2i(8),0);}`,
                });
                const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
                const bindings = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: fog._task._config.rt._colorTexture!.createView() },
                        { binding: 1, resource: { buffer: output } },
                    ],
                });
                const encoder = device.createCommandEncoder();
                const pass = encoder.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, bindings);
                pass.dispatchWorkgroups(1);
                pass.end();
                encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
                device.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                const pixel = Array.from(new Float32Array(readback.getMappedRange()));
                readback.unmap();
                return { pixel, scale: fog._radianceScale, errors };
            } finally {
                if (readback.mapState === "mapped") {
                    readback.unmap();
                }
                output.destroy();
                readback.destroy();
                lite.disposeScene(scene);
                lite.disposeEngine(engine);
            }
        };
        return {
            standard: await run("point-standard"),
            physical: await run("point-physical"),
            inside: await run("spot-inside"),
            outside: await run("spot-outside"),
            bright: await run("bright"),
        };
    }, ENTRY);

    for (const run of Object.values(result)) {
        expect(run.errors).toEqual([]);
        expect(run.pixel.every(Number.isFinite)).toBe(true);
    }
    const transfer = 1 - Math.exp(-1);
    const standard = 0.5 * ISOTROPIC_PHASE * transfer;
    const physical = 0.25 * ISOTROPIC_PHASE * transfer;
    for (let channel = 0; channel < 3; channel++) {
        const color = [1, 0.5, 0.25][channel]!;
        expect(result.standard.pixel[channel]).toBeCloseTo(standard * color, 3);
        expect(result.inside.pixel[channel]).toBeCloseTo(standard * color, 3);
        expect(result.physical.pixel[channel]).toBeCloseTo(physical * color, 3);
        expect(Math.abs(result.outside.pixel[channel]!)).toBeLessThan(1e-6);
        const brightExpected = physical * 1_000_000 * color;
        expect(Math.abs(result.bright.pixel[channel]! / brightExpected - 1)).toBeLessThan(0.002);
    }
    expect(result.standard.scale).toBe(1);
    expect(result.bright.scale).toBeLessThan(1);
});

test("hemispheric fog is the isotropic mean and follows its anisotropic first moment", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const run = async (anisotropy: number) => {
            const engine = await lite.createEngine(new OffscreenCanvas(17, 17), { msaaSamples: 1 });
            const device = engine._device;
            const errors: string[] = [];
            device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
            const scene = lite.createSceneContext(engine);
            scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
            const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
            camera.nearPlane = 0.1;
            camera.farPlane = 10;
            camera.fov = Math.PI / 2;
            scene.camera = camera;
            const hemi = lite.createHemisphericLight([0, 0, 1], 1);
            hemi.diffuseColor = [2, 0, 0];
            hemi.groundColor = [0, 0, 2];
            lite.addToScene(scene, hemi);
            const fog = lite.enableVolumetricFog(scene, engine, {
                density: 0.2,
                maxDensity: 0.2,
                albedo: [1, 1, 1],
                ambientRadiance: [0, 0, 0],
                anisotropy,
                tileSize: 1,
                depthSlices: 32,
                maxDistance: 4.1,
                depthMapping: { kind: "linear" },
            });
            lite.enableVolumetricFogLights(fog, [{ light: hemi }]);
            const output = device.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const readback = device.createBuffer({ size: 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            try {
                await lite.registerScene(scene);
                lite.renderFrame(engine, 16);
                const shader = device.createShaderModule({
                    code: `@group(0)@binding(0)var image:texture_2d<f32>;
@group(0)@binding(1)var<storage,read_write> result:array<vec4f,2>;
@compute @workgroup_size(1)fn main(@builtin(global_invocation_id)id:vec3u){
let coord=select(vec2i(8),vec2i(1,8),id.x==1u);
result[id.x]=textureLoad(image,coord,0);
}`,
                });
                const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
                const bindings = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: fog._task._config.rt._colorTexture!.createView() },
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
                return { pixels, errors };
            } finally {
                if (readback.mapState === "mapped") {
                    readback.unmap();
                }
                output.destroy();
                readback.destroy();
                lite.disposeScene(scene);
                lite.disposeEngine(engine);
            }
        };
        return { isotropic: await run(0), anisotropic: await run(0.6) };
    }, ENTRY);

    for (const run of [result.isotropic, result.anisotropic]) {
        expect(run.errors).toEqual([]);
        expect(run.pixels.flat().every(Number.isFinite)).toBe(true);
        for (const pixel of run.pixels) {
            expect(pixel[1]).toBe(0);
        }
    }
    const skyWeight = (pixel: number[]) => pixel[0]! / (pixel[0]! + pixel[2]!);
    for (const pixel of result.isotropic.pixels) {
        expect(skyWeight(pixel)).toBeCloseTo(0.5, 3);
    }
    const moment = (3 * 0.6 * (4 + 0.6 ** 2)) / (5 * (2 + 0.6 ** 2));
    const edgeRayZ = 1 / Math.hypot(1, ((1.5 / 17) * 2 - 1) * Math.tan(Math.PI / 4));
    expect(skyWeight(result.anisotropic.pixels[0]!)).toBeCloseTo(0.5 + 0.5 * moment, 3);
    expect(skyWeight(result.anisotropic.pixels[1]!)).toBeCloseTo(0.5 + 0.5 * moment * edgeRayZ, 3);
});

test("multi-light temporal history matches static ground truth and resets only for unsafe motion", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const createRun = async (temporal: boolean, anisotropy: number) => {
            const engine = await lite.createEngine(new OffscreenCanvas(17, 17), { msaaSamples: 1 });
            const device = engine._device;
            const errors: string[] = [];
            device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
            const scene = lite.createSceneContext(engine);
            scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
            const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
            camera.nearPlane = 0.1;
            camera.farPlane = 10;
            scene.camera = camera;
            const a = lite.createDirectionalLight([0, 0, 1], 2);
            a.diffuse = [1, 0, 0];
            const b = lite.createDirectionalLight([1, 0, 0], 1.5);
            b.diffuse = [0, 0, 1];
            lite.addToScene(scene, a);
            lite.addToScene(scene, b);
            const fog = lite.enableVolumetricFog(scene, engine, {
                density: 0.2,
                maxDensity: 0.2,
                albedo: [1, 1, 1],
                ambientRadiance: [0, 0, 0],
                anisotropy,
                tileSize: 17,
                depthSlices: 32,
                maxDistance: 4.1,
                depthMapping: { kind: "linear" },
                temporalReprojection: temporal,
                temporalHistoryWeight: 0.9,
            });
            lite.enableVolumetricFogLights(fog, [{ light: a }, { light: b }]);
            const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            await lite.registerScene(scene);
            const shader = device.createShaderModule({
                code: `@group(0)@binding(0)var image:texture_2d<f32>;
@group(0)@binding(1)var<storage,read_write> result:vec4f;
@compute @workgroup_size(1)fn main(){result=textureLoad(image,vec2i(8),0);}`,
            });
            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
            const bindings = device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: fog._task._config.rt._colorTexture!.createView() },
                    { binding: 1, resource: { buffer: output } },
                ],
            });
            const capture = async () => {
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
                const pixel = Array.from(new Float32Array(readback.getMappedRange()));
                readback.unmap();
                const state = fog._gpu?.temporal?.state;
                return { pixel, valid: state?.paramsData[26] ?? -1, weight: state?.paramsData[25] ?? -1 };
            };
            return { engine, device, scene, camera, a, fog, output, readback, capture, errors };
        };

        const temporal = await createRun(true, 0.6);
        const observations = await (async () => {
            try {
                for (let frame = 0; frame < 8; frame++) {
                    await temporal.capture();
                }
                temporal.camera.target.x = 0.4;
                const rotated = await temporal.capture();
                temporal.camera.position.x = 0.2;
                temporal.camera.target.x = 0.6;
                const translated = await temporal.capture();
                await temporal.capture();
                temporal.a.direction.set(0.2, 0, 1);
                const lightMoved = await temporal.capture();
                await temporal.capture();
                temporal.fog.density = 0.25;
                const mediumChanged = await temporal.capture();
                return { rotated, translated, lightMoved, mediumChanged };
            } finally {
                if (temporal.readback.mapState === "mapped") {
                    temporal.readback.unmap();
                }
                temporal.output.destroy();
                temporal.readback.destroy();
                lite.disposeScene(temporal.scene);
                lite.disposeEngine(temporal.engine);
            }
        })();

        const staticRun = await createRun(false, 0.6);
        let staticPixel: number[];
        try {
            staticRun.camera.position.x = 0.2;
            staticRun.camera.target.x = 0.6;
            staticRun.a.direction.set(0.2, 0, 1);
            staticRun.fog.density = 0.25;
            staticPixel = (await staticRun.capture()).pixel;
        } finally {
            if (staticRun.readback.mapState === "mapped") {
                staticRun.readback.unmap();
            }
            staticRun.output.destroy();
            staticRun.readback.destroy();
            lite.disposeScene(staticRun.scene);
            lite.disposeEngine(staticRun.engine);
        }

        const isotropic = await createRun(true, 0);
        let isotropicTranslation: Awaited<ReturnType<typeof isotropic.capture>>;
        try {
            for (let frame = 0; frame < 4; frame++) {
                await isotropic.capture();
            }
            isotropic.camera.position.x = 0.2;
            isotropic.camera.target.x = 0.2;
            isotropicTranslation = await isotropic.capture();
        } finally {
            if (isotropic.readback.mapState === "mapped") {
                isotropic.readback.unmap();
            }
            isotropic.output.destroy();
            isotropic.readback.destroy();
            lite.disposeScene(isotropic.scene);
            lite.disposeEngine(isotropic.engine);
        }
        return { observations, staticPixel, isotropicTranslation, errors: [...temporal.errors, ...staticRun.errors, ...isotropic.errors] };
    }, ENTRY);

    expect(result.errors).toEqual([]);
    expect(result.observations.rotated.valid).toBe(1);
    expect(result.observations.rotated.weight).toBeGreaterThan(0);
    for (const name of ["translated", "lightMoved", "mediumChanged"] as const) {
        expect(result.observations[name].valid, name).toBe(0);
        expect(result.observations[name].weight, name).toBe(0);
    }
    expect(result.isotropicTranslation.valid).toBe(1);
    expect(result.isotropicTranslation.weight).toBeGreaterThan(0);
    for (let channel = 0; channel < 3; channel++) {
        expect(result.observations.mediumChanged.pixel[channel]).toBeCloseTo(result.staticPixel[channel]!, 3);
    }
});

test("selected-light fog composes sorted transparency and restores the scene on disposal", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(17, 17), { msaaSamples: 1 });
        const device = engine._device;
        const errors: string[] = [];
        device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        const scene = lite.createSceneContext(engine);
        scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
        const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.nearPlane = 0.1;
        camera.farPlane = 20;
        scene.camera = camera;
        const makeSurface = (depth: number, color: [number, number, number], alpha: number, blended: boolean) => {
            const mesh = lite.createBox(engine, 20);
            mesh.position.set(0, 0, depth + 10);
            const material = lite.createPbrMaterial({ baseColorFactor: [0, 0, 0, 1], metallicFactor: 0, roughnessFactor: 1, alpha, alphaBlend: blended });
            lite.setPbrEmissive(material, color);
            mesh.material = material;
            lite.addToScene(scene, mesh);
            return material;
        };
        const front = makeSurface(4, [0.4, 0.08, 0.04], 0, true);
        makeSurface(8, [0.08, 0.15, 0.28], 1, false);
        const red = lite.createDirectionalLight([0, 0, -1], 2);
        red.diffuse = [1, 0, 0];
        const blue = lite.createDirectionalLight([1, 0, 0], 1.5);
        blue.diffuse = [0, 0, 1];
        lite.addToScene(scene, red);
        lite.addToScene(scene, blue);
        const fog = lite.enableVolumetricFog(scene, engine, {
            density: 0.15,
            maxDensity: 0.15,
            albedo: [0.5, 0.75, 1],
            ambientRadiance: [0, 0, 0],
            anisotropy: 0.4,
            tileSize: 1,
            depthSlices: 128,
            maxDistance: 10,
            depthMapping: { kind: "linear" },
        });
        lite.enableVolumetricFogLights(fog, [{ light: red }, { light: blue }]);
        lite.enableVolumetricFogTransparency(fog);
        const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        try {
            await lite.registerScene(scene);
            let lateError = "";
            try {
                lite.enableVolumetricFogLights(fog, [{ light: red }]);
            } catch (error) {
                lateError = String(error);
            }
            const shader = device.createShaderModule({
                code: `@group(0)@binding(0)var image:texture_2d<f32>;
@group(0)@binding(1)var<storage,read_write> result:vec4f;
@compute @workgroup_size(1)fn main(){result=textureLoad(image,vec2i(8),0);}`,
            });
            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
            const capture = async (): Promise<number[]> => {
                lite.renderFrame(engine, 16);
                const bindings = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: fog._task._config.rt._colorTexture!.createView() },
                        { binding: 1, resource: { buffer: output } },
                    ],
                });
                const encoder = device.createCommandEncoder();
                const pass = encoder.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, bindings);
                pass.dispatchWorkgroups(1);
                pass.end();
                encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
                device.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                const pixel = Array.from(new Float32Array(readback.getMappedRange()));
                readback.unmap();
                return pixel;
            };
            const opaque = await capture();
            front.alpha = 0.5;
            lite.markMaterialUboDirty(front);
            const layered = await capture();
            lite.disposeVolumetricFog(fog);
            const disposed = await capture();
            return { opaque, layered, disposed, lateError, errors };
        } finally {
            if (readback.mapState === "mapped") {
                readback.unmap();
            }
            output.destroy();
            readback.destroy();
            lite.disposeScene(scene);
            lite.disposeEngine(engine);
        }
    }, ENTRY);

    expect(result.errors).toEqual([]);
    expect(result.lateError).toContain("unregistered");
    const back = [0.08, 0.15, 0.28];
    const front = [0.4, 0.08, 0.04];
    const incident = [2 * cornetteShanks(0.4, 1), 0, 1.5 * cornetteShanks(0.4, 0)];
    const transfer = (color: number[], depth: number) => {
        const transmittance = Math.exp(-0.15 * (depth - 0.1));
        return color.map((value, channel) => value * transmittance + [0.5, 0.75, 1][channel]! * incident[channel]! * (1 - transmittance));
    };
    const opaque = transfer(back, 8);
    const foggedFront = transfer(front, 4);
    const layered = opaque.map((value, channel) => value * 0.5 + foggedFront[channel]! * 0.5);
    const disposed = back.map((value, channel) => value * 0.5 + front[channel]! * 0.5);
    for (let channel = 0; channel < 3; channel++) {
        expect(result.opaque[channel]).toBeCloseTo(opaque[channel]!, 3);
        expect(result.layered[channel]).toBeCloseTo(layered[channel]!, 3);
        expect(result.disposed[channel]).toBeCloseTo(disposed[channel]!, 3);
    }
    expect(result.layered[3]).toBeCloseTo(1.5, 3);
    expect(result.disposed[3]).toBeCloseTo(1.5, 3);
});

test("a selected spotlight reuses its real PCF map during fog integration", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(33, 33), { msaaSamples: 1 });
        const device = engine._device;
        const errors: string[] = [];
        device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        const scene = lite.createSceneContext(engine);
        scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
        const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.nearPlane = 0.1;
        camera.farPlane = 20;
        scene.camera = camera;
        const caster = lite.createBox(engine, 1.5);
        caster.position.set(1, 0, 4);
        caster.material = lite.createPbrMaterial({ baseColorFactor: [0.2, 0.2, 0.2, 1], metallicFactor: 0, roughnessFactor: 1 });
        lite.addToScene(scene, caster);
        const spot = lite.createSpotLight([2, 0, 0], [-2, 0, 8], 1.2, 0, 20);
        spot.diffuse = [1, 0.5, 0.25];
        spot.range = 20;
        spot.shadowGenerator = lite.createPcfSpotlightShadowGenerator(engine, spot, { mapSize: 64, near: 0.1, far: 20 });
        lite.setShadowTaskCasterMeshes(spot.shadowGenerator, [caster]);
        lite.addToScene(scene, spot);
        const fog = lite.enableVolumetricFog(scene, engine, {
            density: 0.15,
            maxDensity: 0.15,
            albedo: [1, 1, 1],
            ambientRadiance: [0, 0, 0],
            anisotropy: 0,
            tileSize: 33,
            depthSlices: 64,
            maxDistance: 10.1,
            depthMapping: { kind: "linear" },
        });
        lite.enableVolumetricFogLights(fog, [{ light: spot, shadows: true }]);
        const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        try {
            await lite.registerSceneWithShadowSupport(scene);
            const shader = device.createShaderModule({
                code: `@group(0)@binding(0)var volume:texture_3d<f32>;
@group(0)@binding(1)var<storage,read_write> result:vec4f;
@compute @workgroup_size(1)fn main(){result=textureLoad(volume,vec3i(0,0,63),0);}`,
            });
            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
            const capture = async (): Promise<number[]> => {
                lite.renderFrame(engine, 16);
                const bindings = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: fog._gpu!.integrated.view },
                        { binding: 1, resource: { buffer: output } },
                    ],
                });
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
            const shadowed = await capture();
            fog.shadowsEnabled = false;
            const unshadowed = await capture();
            return {
                shadowed,
                unshadowed,
                shadowTasks: scene._frameGraph._tasks.filter((task) => task.name === "shadow").length,
                preparedBindings: fog._preparedInjection?.lighting?.layoutEntries.length ?? 0,
                errors,
            };
        } finally {
            if (readback.mapState === "mapped") {
                readback.unmap();
            }
            output.destroy();
            readback.destroy();
            lite.disposeScene(scene);
            lite.disposeEngine(engine);
        }
    }, ENTRY);

    expect(result.errors).toEqual([]);
    expect(result.shadowTasks).toBe(1);
    expect(result.preparedBindings).toBe(4);
    expect(result.shadowed.every(Number.isFinite)).toBe(true);
    expect(result.unshadowed.every(Number.isFinite)).toBe(true);
    for (let channel = 0; channel < 3; channel++) {
        expect(result.unshadowed[channel], `channel ${channel}`).toBeGreaterThan(result.shadowed[channel]! * 1.05);
    }
});

test("simultaneous CSM and spotlight PCF sources keep unique fog shader bindings", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(33, 33), { msaaSamples: 1 });
        const device = engine._device;
        const errors: string[] = [];
        device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        const scene = lite.createSceneContext(engine);
        scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
        const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.nearPlane = 0.1;
        camera.farPlane = 20;
        scene.camera = camera;
        const directionalCaster = lite.createBox(engine, 1.5);
        directionalCaster.position.set(-0.8, 0, 4);
        directionalCaster.material = lite.createPbrMaterial({ baseColorFactor: [0.2, 0.2, 0.2, 1], metallicFactor: 0, roughnessFactor: 1 });
        lite.addToScene(scene, directionalCaster);
        const spotCaster = lite.createBox(engine, 1.5);
        spotCaster.position.set(1, 0, 4);
        spotCaster.material = lite.createPbrMaterial({ baseColorFactor: [0.2, 0.2, 0.2, 1], metallicFactor: 0, roughnessFactor: 1 });
        lite.addToScene(scene, spotCaster);

        const directional = lite.createDirectionalLight([0.2, 0, 1], 20);
        directional.diffuse = [1, 0, 0];
        directional.shadowGenerator = lite.createCsmDirectionalShadowGenerator(engine, directional, {
            mapSize: 64,
            numCascades: 2,
            shadowMaxZ: 10,
            cascadeBlendPercentage: 0,
        });
        lite.setShadowTaskCasterMeshes(directional.shadowGenerator, [directionalCaster, spotCaster]);
        lite.addToScene(scene, directional);

        const spot = lite.createSpotLight([2, 0, 0], [-2, 0, 8], 1.2, 0, 20);
        spot.diffuse = [0, 0, 1];
        spot.range = 20;
        spot.shadowGenerator = lite.createPcfSpotlightShadowGenerator(engine, spot, { mapSize: 64, near: 0.1, far: 20 });
        lite.setShadowTaskCasterMeshes(spot.shadowGenerator, [directionalCaster, spotCaster]);
        lite.addToScene(scene, spot);

        const fog = lite.enableVolumetricFog(scene, engine, {
            density: 0.15,
            maxDensity: 0.15,
            albedo: [1, 1, 1],
            ambientRadiance: [0, 0, 0],
            anisotropy: 0,
            tileSize: 33,
            depthSlices: 64,
            maxDistance: 10.1,
            depthMapping: { kind: "linear" },
        });
        lite.enableVolumetricFogLights(fog, [
            { light: directional, shadows: true },
            { light: spot, shadows: true },
        ]);
        const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        try {
            await lite.registerSceneWithShadowSupport(scene);
            const prepared = fog._preparedInjection?.lighting;
            const shaderSource = prepared?.shader ?? "";
            const bindings = prepared?.layoutEntries.map((entry) => entry.binding) ?? [];
            const shader = device.createShaderModule({
                code: `@group(0)@binding(0)var volume:texture_3d<f32>;
@group(0)@binding(1)var<storage,read_write> result:vec4f;
@compute @workgroup_size(1)fn main(){result=textureLoad(volume,vec3i(0,0,63),0);}`,
            });
            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
            const capture = async (): Promise<number[]> => {
                lite.renderFrame(engine, 16);
                const probeBindings = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: fog._gpu!.integrated.view },
                        { binding: 1, resource: { buffer: output } },
                    ],
                });
                const encoder = device.createCommandEncoder();
                const pass = encoder.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, probeBindings);
                pass.dispatchWorkgroups(1);
                pass.end();
                encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
                device.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                const value = Array.from(new Float32Array(readback.getMappedRange()));
                readback.unmap();
                return value;
            };
            const shadowed = await capture();
            fog.shadowsEnabled = false;
            const unshadowed = await capture();
            return {
                shadowed,
                unshadowed,
                bindings,
                uniqueBindings: new Set(bindings).size,
                firstVisibility: shaderSource.includes("fogLightVisibility0"),
                secondVisibility: shaderSource.includes("fogLightVisibility1"),
                csmArray: shaderSource.includes("texture_depth_2d_array"),
                spotDepth: shaderSource.includes("texture_depth_2d"),
                shadowTasks: scene._frameGraph._tasks.filter((task) => task.name === "shadow").length,
                errors,
            };
        } finally {
            if (readback.mapState === "mapped") {
                readback.unmap();
            }
            output.destroy();
            readback.destroy();
            lite.disposeScene(scene);
            lite.disposeEngine(engine);
        }
    }, ENTRY);

    expect(result.errors).toEqual([]);
    expect(result.shadowTasks).toBe(1);
    expect(result.bindings).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(result.uniqueBindings).toBe(result.bindings.length);
    expect(result.firstVisibility).toBe(true);
    expect(result.secondVisibility).toBe(true);
    expect(result.csmArray).toBe(true);
    expect(result.spotDepth).toBe(true);
    expect(result.shadowed.every(Number.isFinite)).toBe(true);
    expect(result.unshadowed.every(Number.isFinite)).toBe(true);
    expect(result.unshadowed[0]).toBeGreaterThan(result.shadowed[0]! * 1.05);
    expect(result.unshadowed[2]).toBeGreaterThan(result.shadowed[2]! * 1.05);
});

test("sole selected directional supports sun attenuation through sorted transparency", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(33, 33), { msaaSamples: 1 });
        const device = engine._device;
        const errors: string[] = [];
        device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        const scene = lite.createSceneContext(engine);
        scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
        scene.camera = lite.createFreeCamera({ x: 0, y: 4.95, z: 0 }, { x: 0, y: 4.95, z: 1 });
        scene.camera.nearPlane = 0.1;
        scene.camera.farPlane = 100;
        const sun = lite.createDirectionalLight([0, -0.8, 0.6], 4);
        lite.addToScene(scene, sun);
        const box = lite.createBox(engine, 20);
        box.position.set(0, 4.95, 14);
        box.material = lite.createPbrMaterial({
            baseColorFactor: [0.5, 0.5, 0.5, 1],
            metallicFactor: 0,
            roughnessFactor: 1,
            alphaBlend: true,
            alpha: 0.4,
        });
        lite.addToScene(scene, box);
        const fog = lite.enableVolumetricFog(scene, engine, {
            density: 0.125,
            maxDensity: 0.125,
            height: 4,
            heightFalloff: 0.328940332,
            albedo: [0, 0, 0],
            ambientRadiance: [0, 0, 0],
            sun,
            tileSize: 33,
            depthSlices: 256,
            maxDistance: 10,
            depthMapping: { kind: "linear" },
            rayDistanceSampling: true,
            temporalReprojection: true,
        });
        lite.enableVolumetricFogLights(fog, [{ light: sun }]);
        lite.enableVolumetricFogSunAttenuation(fog);
        lite.enableVolumetricFogTransparency(fog);
        const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        try {
            await lite.registerScene(scene);
            const shader = device.createShaderModule({
                code: `@group(0)@binding(0)var image:texture_2d<f32>;
@group(0)@binding(1)var<storage,read_write> result:vec4f;
@compute @workgroup_size(1)fn main(){result=textureLoad(image,vec2i(16),0);}`,
            });
            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
            const bindings = device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: fog._task._config.rt._colorTexture!.createView() },
                    { binding: 1, resource: { buffer: output } },
                ],
            });
            const capture = async (): Promise<number[]> => {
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
                const pixel = Array.from(new Float32Array(readback.getMappedRange()));
                readback.unmap();
                return pixel;
            };
            fog.enabled = false;
            const off = await capture();
            fog.enabled = true;
            const on = await capture();
            lite.disposeVolumetricFog(fog);
            const disposed = await capture();
            return { off, on, disposed, aliasesSun: fog.sun === sun, errors };
        } finally {
            if (readback.mapState === "mapped") {
                readback.unmap();
            }
            output.destroy();
            readback.destroy();
            lite.disposeScene(scene);
            lite.disposeEngine(engine);
        }
    }, ENTRY);

    expect(result.errors).toEqual([]);
    expect(result.aliasesSun).toBe(true);
    expect(result.off.every(Number.isFinite)).toBe(true);
    expect(result.on.every(Number.isFinite)).toBe(true);
    const density = 0.125 * Math.exp(-0.328940332 * 0.95);
    const atmosphere = Math.exp(-density / (0.328940332 * 0.8));
    const transmission = atmosphere * Math.exp(-density * (4 - 0.1 - (Math.sqrt(3) * 9.9) / (2 * 256)));
    for (let channel = 0; channel < 3; channel++) {
        expect(result.off[channel]).toBeGreaterThan(0.01);
        expect(result.on[channel]! / result.off[channel]!).toBeCloseTo(transmission, 2);
        expect(result.disposed[channel]).toBeCloseTo(result.off[channel]!, 4);
    }
});
