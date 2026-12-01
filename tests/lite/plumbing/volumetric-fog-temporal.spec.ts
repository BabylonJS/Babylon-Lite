import { resolve } from "path";
import pngjs from "pngjs";
import type { CDPSession, Page } from "@playwright/test";
import { test, expect } from "../parity/parity-fixtures";
import { fogCompositeWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-wgsl";
import { volumetricFogCubicSamplingWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-temporal";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const { PNG } = pngjs;
const LITE_ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;
const RED_SHADOW = { left: 200, top: 395, right: 310, bottom: 560 };

declare global {
    interface Window {
        _fogTestFrames: { step(count: number): Promise<void> };
    }
}

async function installFrameControl(page: Page): Promise<void> {
    await page.addInitScript(() => {
        const realRaf = window.requestAnimationFrame.bind(window);
        const callbacks = new Map<number, FrameRequestCallback>();
        let nextId = 0;
        let time = 0;
        let device: GPUDevice | undefined;
        const requestAdapter = navigator.gpu.requestAdapter.bind(navigator.gpu);
        navigator.gpu.requestAdapter = async (options) => {
            const adapter = await requestAdapter(options);
            if (adapter) {
                const requestDevice = adapter.requestDevice.bind(adapter);
                adapter.requestDevice = async (descriptor) => {
                    device = await requestDevice(descriptor);
                    return device;
                };
            }
            return adapter;
        };
        window.requestAnimationFrame = (callback) => {
            callbacks.set(++nextId, callback);
            return nextId;
        };
        window.cancelAnimationFrame = (id) => {
            callbacks.delete(id);
        };
        window._fogTestFrames = {
            async step(count) {
                for (let frame = 0; frame < count; frame++) {
                    time += 1000 / 60;
                    const pending = Array.from(callbacks.values());
                    callbacks.clear();
                    for (const callback of pending) {
                        callback(time);
                    }
                    await device?.queue.onSubmittedWorkDone();
                    await new Promise<number>(realRaf);
                }
            },
        };
    });
}

async function captureFrame(cdp: CDPSession): Promise<ReturnType<typeof PNG.sync.read>> {
    const screenshot = (await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true })) as { data: string };
    return PNG.sync.read(Buffer.from(screenshot.data, "base64"));
}

function redShadowRange(frames: readonly ReturnType<typeof PNG.sync.read>[]): { mean: number; maximum: number } {
    let total = 0;
    let maximum = 0;
    let channels = 0;
    for (let y = RED_SHADOW.top; y < RED_SHADOW.bottom; y++) {
        for (let x = RED_SHADOW.left; x < RED_SHADOW.right; x++) {
            const offset = (y * frames[0]!.width + x) * 4;
            for (let channel = 0; channel < 3; channel++) {
                let minimum = 255;
                let largest = 0;
                for (const frame of frames) {
                    const value = frame.data[offset + channel]!;
                    minimum = Math.min(minimum, value);
                    largest = Math.max(largest, value);
                }
                total += largest - minimum;
                maximum = Math.max(maximum, largest - minimum);
                channels++;
            }
        }
    }
    return { mean: total / channels, maximum };
}

/** Converged jitter-cycle flicker budgets in 8-bit display levels. Axial sampling uses Lite's eight antipodal-pair
 *  phases, which cancel within the history; ray-distance (radial, Scene 371's default) keeps HDRP's seven-phase
 *  lighting order, so steep shadow transitions keep a residual one-level oscillation at shadow-volume edges until
 *  static reuse freezes the volume. One representative shadow filter per sampling mode keeps this image test cheap;
 *  scene371-shadows.spec.ts covers every filter. */
const JITTER_CASES = [
    { sampling: "axial", method: "esm", budget: { maximum: 1, mean: 0.08 } },
    { sampling: "radial", method: "pcf", budget: { maximum: 2, mean: 0.1 } },
] as const;

for (const { sampling, method, budget } of JITTER_CASES) {
    test(`${method} red-cube shadow fog remains stable across every ${sampling} jitter phase`, async ({ page }) => {
        // The full Scene 371 page and its 128 shadowed frames are slow on software WebGPU (SwiftShader in CI).
        test.setTimeout(180_000);
        await page.setViewportSize({ width: 1280, height: 720 });
        await installFrameControl(page);
        await page.goto(`/lite/scene371.html?seekTime=0&shadowProbe=1&shadow=${method}&sampling=${sampling}&volumeSize=standard`);
        await expect
            .poll(
                async () => {
                    await page.evaluate(() => window._fogTestFrames.step(1));
                    return page.locator("canvas").getAttribute("data-ready");
                },
                { timeout: 60_000 }
            )
            .toBe("true");
        expect(await page.locator("canvas").getAttribute("data-error")).toBeNull();
        await page.evaluate(() => window._fogTestFrames.step(128));
        const cdp = await page.context().newCDPSession(page);
        try {
            const frames: ReturnType<typeof PNG.sync.read>[] = [];
            for (let phase = 0; phase < 16; phase++) {
                await page.evaluate(() => window._fogTestFrames.step(1));
                frames.push(await captureFrame(cdp));
            }
            const range = redShadowRange(frames);
            expect(range.maximum, "localized shadow-fog flicker exceeds its display-level budget").toBeLessThanOrEqual(budget.maximum);
            expect(range.mean, "shadow fog still oscillates over the jitter cycle").toBeLessThan(budget.mean);

            await page.locator("#fogShadowToggle").evaluate((button: HTMLButtonElement) => button.click());
            await page.evaluate(() => window._fogTestFrames.step(128));
            const unshadowed = await captureFrame(cdp);
            expect(redShadowRange([frames.at(-1)!, unshadowed]).mean, "the measured region must contain volumetric shadowing").toBeGreaterThan(5);
        } finally {
            await cdp.detach();
        }
    });
}

test("temporal injection keeps slice depth fixed and warms history with a running mean", async ({ page }) => {
    await page.goto("/");
    const observations = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(32, 32), { msaaSamples: 1 });
        const scene = lite.createSceneContext(engine);
        scene.camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        scene.camera.nearPlane = 1;
        scene.camera.farPlane = 20;
        const fog = lite.enableVolumetricFog(scene, engine, {
            density: 1,
            tileSize: 8,
            depthSlices: 8,
            maxDistance: 9,
            depthMapping: { kind: "linear" },
            temporalReprojection: true,
            temporalHistoryWeight: 0.9,
            densitySource: { shader: "fn fogDensityAt(p:vec3f)->f32{return select(0.0,1.0,p.z>5.49);}" },
        });
        const device = engine._device;
        let output: GPUBuffer | null = null;
        let readback: GPUBuffer | null = null;
        try {
            await lite.registerScene(scene);
            const state = fog._gpu!;
            const temporal = state.temporal!.state;
            const module = device.createShaderModule({
                code: `@group(0) @binding(0) var injection:texture_3d<f32>;
@group(0) @binding(1) var<storage,read_write> values:array<f32>;
@compute @workgroup_size(1) fn main(){values[0]=textureLoad(injection,vec3i(1,1,4),0).a;}`,
            });
            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
            output = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            readback = device.createBuffer({ size: 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            const binding = device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: state.injected.view },
                    { binding: 1, resource: { buffer: output } },
                ],
            });
            const observations: { extinction: number; weight: number; valid: number; readIndex: number }[] = [];
            for (let frame = 0; frame < 16; frame++) {
                const encoder = device.createCommandEncoder();
                engine._currentEncoder = encoder;
                scene._update();
                fog._task.execute!();
                const pass = encoder.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, binding);
                pass.dispatchWorkgroups(1);
                pass.end();
                encoder.copyBufferToBuffer(output, 0, readback, 0, 4);
                device.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                observations.push({
                    extinction: new Float32Array(readback.getMappedRange())[0]!,
                    weight: temporal.paramsData[25]!,
                    valid: temporal.paramsData[26]!,
                    readIndex: temporal.readIndex,
                });
                readback.unmap();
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
    }, LITE_ENTRY);
    for (let frame = 0; frame < observations.length; frame++) {
        const observation = observations[frame]!;
        expect(observation.extinction, `slice depth moved during jitter phase ${frame}`).toBe(1);
        expect(observation.weight).toBeCloseTo(Math.min(0.9, frame / (frame + 1)), 6);
        expect(observation.valid).toBe(frame === 0 ? 0 : 1);
        expect(observation.readIndex).toBe(frame % 2 === 0 ? 1 : 0);
    }
});

test("temporal history rejects camera replacement and shadow toggles without resetting continuous motion", async ({ page }) => {
    await page.goto("/");
    const observations = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(32, 32), { msaaSamples: 1 });
        const scene = lite.createSceneContext(engine);
        let camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.nearPlane = 1;
        camera.farPlane = 20;
        scene.camera = camera;
        const fog = lite.enableVolumetricFog(scene, engine, { density: 0.2, tileSize: 8, depthSlices: 8, maxDistance: 9, temporalReprojection: true });
        try {
            await lite.registerScene(scene);
            const step = async (): Promise<{ valid: number; weight: number; phase: number }> => {
                const encoder = engine._device.createCommandEncoder();
                engine._currentEncoder = encoder;
                scene._update();
                fog._task.execute!();
                engine._device.queue.submit([encoder.finish()]);
                await engine._device.queue.onSubmittedWorkDone();
                const state = fog._gpu!.temporal!.state;
                return { valid: state.paramsData[26]!, weight: state.paramsData[25]!, phase: fog._gpu!.paramsData[35]! };
            };
            for (let frame = 0; frame < 8; frame++) {
                await step();
            }
            camera.position.x = 0.1;
            camera.target.x = 0.1;
            const moving = await step();
            camera = lite.createFreeCamera({ x: 0.1, y: 0, z: 0 }, { x: 0.1, y: 0, z: 1 });
            camera.nearPlane = 1;
            camera.farPlane = 20;
            scene.camera = camera;
            const cut = await step();
            const afterCut = await step();
            fog.shadowsEnabled = false;
            const shadowsOff = await step();
            const afterOff = await step();
            fog.shadowsEnabled = true;
            const shadowsOn = await step();
            return { moving, cut, afterCut, shadowsOff, afterOff, shadowsOn };
        } finally {
            lite.disposeScene(scene);
            lite.disposeEngine(engine);
        }
    }, LITE_ENTRY);
    expect(observations.moving.valid).toBe(1);
    expect(observations.moving.weight).toBeGreaterThan(0);
    for (const reset of [observations.cut, observations.shadowsOff, observations.shadowsOn]) {
        expect(reset).toEqual({ valid: 0, weight: 0, phase: 0 });
    }
    for (const next of [observations.afterCut, observations.afterOff]) {
        expect(next.valid).toBe(1);
        expect(next.weight).toBeCloseTo(0.5, 6);
        expect(next.phase).toBe(1);
    }
});

for (const radial of [false, true]) {
    test(`${radial ? "radial" : "axial"} temporal history handles contrast outside its current neighborhood and empty density`, async ({ page }) => {
        await page.goto("/");
        const result = await page.evaluate(
            async ({ entry, radial }) => {
                const lite = (await import(entry)) as typeof Lite;
                const engine = await lite.createEngine(new OffscreenCanvas(32, 32), { msaaSamples: 1 });
                const scene = lite.createSceneContext(engine);
                const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
                camera.nearPlane = 1;
                camera.farPlane = 20;
                scene.camera = camera;
                const fog = lite.enableVolumetricFog(scene, engine, {
                    density: 0.25,
                    ambientRadiance: [1, 1, 1],
                    tileSize: 4,
                    depthSlices: 8,
                    maxDistance: 9,
                    depthMapping: { kind: "linear" },
                    rayDistanceSampling: radial,
                    temporalReprojection: true,
                    temporalHistoryWeight: 6 / 7,
                });
                const device = engine._device;
                let output: GPUBuffer | null = null,
                    readback: GPUBuffer | null = null;
                device.pushErrorScope("validation");
                try {
                    await lite.registerScene(scene);
                    for (let frame = 0; frame < 8; frame++) {
                        const encoder = device.createCommandEncoder();
                        engine._currentEncoder = encoder;
                        scene._update();
                        fog._task.execute!();
                        device.queue.submit([encoder.finish()]);
                        await device.queue.onSubmittedWorkDone();
                    }
                    const gpu = fog._gpu!,
                        { prepared, state } = gpu.temporal!;
                    const currentTexture = gpu.injected.texture;
                    if (!currentTexture) {
                        throw new Error("The controlled current injection texture was disposed.");
                    }
                    const current = new Uint16Array(8 * 8 * 8 * 4),
                        history = new Uint16Array(current.length);
                    for (let z = 0; z < 8; z++) {
                        for (let y = 0; y < 8; y++) {
                            for (let x = 0; x < 8; x++) {
                                const index = ((z * 8 + y) * 8 + x) * 4;
                                current.fill(0x3400, index, index + 3);
                                history.fill(0x3b00, index, index + 3);
                                current[index + 3] = history[index + 3] = 0x3400;
                            }
                        }
                    }
                    const changed = ((4 * 8 + 3) * 8 + 2) * 4,
                        stable = ((4 * 8 + 3) * 8 + 5) * 4;
                    current.fill(0x3400, changed, changed + 3);
                    current.fill(0x3800, stable, stable + 3);
                    history.fill(0x3820, stable, stable + 3);
                    const module = device.createShaderModule({
                        code: `@group(0) @binding(0) var resolved:texture_3d<f32>;
@group(0) @binding(1) var<storage,read_write> values:array<vec4f>;
@compute @workgroup_size(1) fn main(){values[0]=textureLoad(resolved,vec3i(2,3,4),0);values[1]=textureLoad(resolved,vec3i(5,3,4),0);}`,
                    });
                    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
                    output = device.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                    readback = device.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
                    const observations: { reactive: number; valid: number; weight: number; phase: number; changed: number; stable: number }[] = [];
                    const firstPhase = state.frameIndex % state.phaseCount;
                    const empty = new Uint16Array(current.length);
                    for (let frame = 0; frame < state.phaseCount; frame++) {
                        const historyTexture = state.histories[state.readIndex].texture;
                        if (!historyTexture) {
                            throw new Error("The controlled previous injection texture was disposed.");
                        }
                        device.queue.writeTexture({ texture: currentTexture }, frame === 3 ? empty : current, { bytesPerRow: 64, rowsPerImage: 8 }, [8, 8, 8]);
                        device.queue.writeTexture({ texture: historyTexture }, frame === 2 ? empty : history, { bytesPerRow: 64, rowsPerImage: 8 }, [8, 8, 8]);
                        const phase = prepared.beginFrame(state, { camera, grid: gpu.grid, historyWeight: 6 / 7, reset: false });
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
                        encoder.copyBufferToBuffer(output, 0, readback, 0, 32);
                        device.queue.submit([encoder.finish()]);
                        await readback.mapAsync(GPUMapMode.READ);
                        const values = new Float32Array(readback.getMappedRange());
                        observations.push({
                            reactive: state.paramsData[24]!,
                            valid: state.paramsData[26]!,
                            weight: state.paramsData[25]!,
                            phase,
                            changed: values[0]!,
                            stable: values[4]!,
                        });
                        readback.unmap();
                    }
                    const validation = await device.popErrorScope();
                    if (validation) {
                        throw validation;
                    }
                    return { firstPhase, phaseCount: state.phaseCount, observations };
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
            { entry: LITE_ENTRY, radial }
        );
        expect(result.phaseCount).toBe(radial ? 7 : 8);
        for (let index = 0; index < result.observations.length; index++) {
            const frame = result.observations[index]!;
            expect(frame.reactive).toBe(0);
            expect(frame.valid).toBe(1);
            expect(frame.weight).toBeCloseTo(6 / 7, 6);
            expect(frame.phase).toBe((result.firstPhase + index) % result.phaseCount);
            if (index === 3) {
                expect(frame.changed).toBe(0);
                expect(frame.stable).toBe(0);
            } else if (index === 2) {
                expect(frame.changed).toBe(0.25);
                expect(frame.stable).toBeCloseTo(radial ? 0.5 : 0.5 + ((0.25 - 0.5) * 6) / 7, 3);
            } else if (!radial) {
                expect(frame.changed).toBe(0.25);
                expect(frame.stable).toBe(0.5);
            } else {
                expect(frame.changed).toBeCloseTo(0.25 + ((0.875 - 0.25) * 6) / 7, 3);
                expect(frame.stable).toBeGreaterThan(0.51);
                expect(frame.stable).toBeLessThan(0.515625);
            }
        }
    });
}

test("cubic fog reconstruction matches its positive spline kernel without shadow-grid seams", async ({ page }) => {
    await page.goto("/");
    const shader = fogCompositeWgsl(false, { kind: "linear" }, volumetricFogCubicSamplingWgsl());
    const values = await page.evaluate(async (shader) => {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
            throw new Error("Fog reconstruction tests require a WebGPU adapter.");
        }
        const device = await adapter.requestDevice();
        const integrated = device.createTexture({
            size: [8, 2, 2],
            dimension: "3d",
            format: "rgba16float",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        const depth = device.createTexture({ size: [256, 64], format: "depth32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
        const target = device.createTexture({ size: [256, 64], format: "rgba32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
        const params = device.createBuffer({ size: 272, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const readback = device.createBuffer({ size: 256 * 64 * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        try {
            const parameters = new Float32Array(56);
            parameters[52] = parameters[53] = 1;
            parameters.set([8, 2, 2, 32], 16);
            parameters.set([1, 10, 1, 1], 20);
            parameters.set([256, 64, 20, 0], 44);
            device.queue.writeBuffer(params, 0, parameters);
            const texels = new Uint16Array(8 * 2 * 2 * 4);
            for (let texel = 0; texel < 32; texel++) {
                texels[texel * 4] = texel % 8 >= 4 ? 0x3c00 : 0;
                texels[texel * 4 + 1] = 0x3400;
                texels[texel * 4 + 2] = 0x3800;
                texels[texel * 4 + 3] = 0x3c00;
            }
            device.queue.writeTexture({ texture: integrated }, texels, { bytesPerRow: 64, rowsPerImage: 2 }, [8, 2, 2]);
            const module = device.createShaderModule({ code: shader });
            const pipeline = await device.createRenderPipelineAsync({
                layout: "auto",
                vertex: { module, entryPoint: "vs" },
                fragment: { module, entryPoint: "fs", targets: [{ format: "rgba32float" }] },
            });
            const bindings = device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: params } },
                    { binding: 1, resource: depth.createView() },
                    { binding: 2, resource: integrated.createView() },
                    { binding: 3, resource: device.createSampler({ minFilter: "linear", magFilter: "linear" }) },
                ],
            });
            const encoder = device.createCommandEncoder();
            const clear = encoder.beginRenderPass({
                colorAttachments: [],
                depthStencilAttachment: { view: depth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 0 },
            });
            clear.end();
            const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: "clear", storeOp: "store" }] });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindings);
            pass.draw(3);
            pass.end();
            encoder.copyTextureToBuffer({ texture: target }, { buffer: readback, bytesPerRow: 256 * 16 }, [256, 64]);
            device.queue.submit([encoder.finish()]);
            await readback.mapAsync(GPUMapMode.READ);
            return Array.from(new Float32Array(readback.getMappedRange()));
        } finally {
            if (readback.mapState === "mapped") {
                readback.unmap();
            }
            readback.destroy();
            params.destroy();
            integrated.destroy();
            depth.destroy();
            target.destroy();
            device.destroy();
        }
    }, shader);
    let largestKernelError = 0;
    let largestConstantError = 0;
    let smallestValue = Infinity;
    let largestValue = -Infinity;
    for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 256; x++) {
            const coordinate = (x + 0.5) / 32 - 0.5;
            const base = Math.floor(coordinate);
            const f = coordinate - base;
            const weights = [(1 - f) ** 3 / 6, (3 * f ** 3 - 6 * f ** 2 + 4) / 6, (-3 * f ** 3 + 3 * f ** 2 + 3 * f + 1) / 6, f ** 3 / 6];
            let expected = 0;
            for (let tap = 0; tap < 4; tap++) {
                if (Math.min(7, Math.max(0, base + tap - 1)) >= 4) {
                    expected += weights[tap]!;
                }
            }
            const offset = (y * 256 + x) * 4;
            largestKernelError = Math.max(largestKernelError, Math.abs(values[offset]! - expected));
            smallestValue = Math.min(smallestValue, values[offset]!);
            largestValue = Math.max(largestValue, values[offset]!);
            largestConstantError = Math.max(largestConstantError, Math.abs(values[offset + 1]! - 0.25), Math.abs(values[offset + 2]! - 0.5), Math.abs(values[offset + 3]! - 1));
        }
        // Hardware bilinear filtering quantizes sub-texel weights; the four-tap spline keeps that precision.
        expect(largestKernelError).toBeLessThanOrEqual(1 / 256);
        expect(smallestValue).toBeGreaterThanOrEqual(0);
        expect(largestValue).toBeLessThanOrEqual(1);
        expect(largestConstantError, "filtering must preserve constant radiance and unit transmittance").toBeLessThan(0.000005);
    }
    let largestKink = 0;
    for (let x = 1; x < 255; x++) {
        largestKink = Math.max(largestKink, Math.abs(values[(x - 1) * 4]! - 2 * values[x * 4]! + values[(x + 1) * 4]!));
    }
    expect(largestKink, "cubic reconstruction must remove the piecewise-linear shadow-grid corner").toBeLessThan((1 / 32) * 0.2);
});
