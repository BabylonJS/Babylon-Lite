import { test, expect } from "../parity/parity-fixtures";

/** Floats per packed fog-volume record (VECTORS_PER_VOLUME vec4s in volumetric-fog-volumes.ts). */
const VOLUME_RECORD_FLOATS = 48;

const entries = process.env.FOG_SCENE371_BUNDLE_CHECK === "1" ? ["scene371", "bundle-scene371"] : ["scene371"];

declare global {
    interface Window {
        scene371Volumes: { data: number[]; shaders: number; errors: string[] };
        scene371VolumeShadow: { device: GPUDevice; injection: GPUTexture };
    }
}

for (const entry of entries) {
    for (const shadow of ["esm", "pcf", "csm"]) {
        test(`${entry} ${shadow} foreground posts shadow all four fog shapes without changing extinction`, async ({ page }) => {
            await page.addInitScript(() => {
                const createTexture = GPUDevice.prototype.createTexture;
                GPUDevice.prototype.createTexture = function (descriptor) {
                    const texture = createTexture.call(this, descriptor);
                    if (descriptor.label === "fog-injection") {
                        window.scene371VolumeShadow = { device: this, injection: texture };
                    }
                    return texture;
                };
            });
            await page.goto(`/lite/${entry}.html?fogVolume=volumes&volumeSize=depth320&temporal=off&msaa=1&cameraInertia=off&telemetry=1&shadow=${shadow}`);
            const canvas = page.locator("canvas");
            await expect(canvas).toHaveAttribute("data-ready", "true");
            const measure = () =>
                page.evaluate(async () => {
                    const { device, injection } = window.scene371VolumeShadow;
                    const pipeline = await device.createComputePipelineAsync({
                        layout: "auto",
                        compute: {
                            module: device.createShaderModule({
                                code: `@group(0)@binding(0)var injected:texture_3d<f32>;
@group(0)@binding(1)var<storage,read_write> output:array<vec4f>;
@compute @workgroup_size(4)fn main(@builtin(global_invocation_id)id:vec3u){
let size=textureDimensions(injected);if(id.x>=size.z){return;}
var sums:array<vec4f,4>;
for(var y=0u;y<size.y;y+=2u){for(var x=0u;x<size.x;x+=2u){
let cell=textureLoad(injected,vec3i(i32(x),i32(y),i32(id.x)),0);
if(cell.a<=0.0){continue;}
var shape=3u;
if(cell.b>cell.r&&cell.b>cell.g){shape=1u;}
else if(cell.g>cell.r&&cell.g>cell.b){shape=2u;}
else if(cell.r>3.0*cell.b){shape=0u;}
sums[shape]+=cell;
}}
for(var shape=0u;shape<4u;shape++){output[id.x*4u+shape]=sums[shape];}
}`,
                            }),
                            entryPoint: "main",
                        },
                    });
                    const bytes = injection.depthOrArrayLayers * 4 * 16;
                    const output = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                    const readback = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                    try {
                        const bindings = device.createBindGroup({
                            layout: pipeline.getBindGroupLayout(0),
                            entries: [
                                { binding: 0, resource: injection.createView() },
                                { binding: 1, resource: { buffer: output } },
                            ],
                        });
                        const encoder = device.createCommandEncoder();
                        const pass = encoder.beginComputePass();
                        pass.setPipeline(pipeline);
                        pass.setBindGroup(0, bindings);
                        pass.dispatchWorkgroups(Math.ceil(injection.depthOrArrayLayers / 4));
                        pass.end();
                        encoder.copyBufferToBuffer(output, 0, readback, 0, bytes);
                        device.queue.submit([encoder.finish()]);
                        await readback.mapAsync(GPUMapMode.READ);
                        const data = new Float32Array(readback.getMappedRange());
                        const sums = [0, 0, 0, 0];
                        let extinction = 0;
                        for (let index = 0; index < data.length; index += 4) {
                            sums[(index / 4) % 4]! += data[index]! + data[index + 1]! + data[index + 2]!;
                            extinction += data[index + 3]!;
                        }
                        return { sums, extinction };
                    } finally {
                        readback.destroy();
                        output.destroy();
                    }
                });
            const shadowed = await measure();
            const frames = Number(await canvas.getAttribute("data-frames"));
            await page.locator("#fogShadowToggle").click();
            await page.waitForFunction((initial) => Number(document.querySelector("canvas")!.dataset.frames) > initial + 2, frames);
            const lit = await measure();
            for (const [index, shape] of ["box", "sphere", "ellipsoid", "torus"].entries()) {
                expect(shadowed.sums[index], `${shape} must retain lit regions`).toBeGreaterThan(0);
                expect(lit.sums[index], `the foreground post must shadow part of the ${shape}: ${JSON.stringify({ shadowed, lit })}`).toBeGreaterThan(shadowed.sums[index]! * 1.03);
            }
            expect(shadowed.extinction).toBeCloseTo(lit.extinction, 3);
            expect(await canvas.getAttribute("data-error")).toBeNull();
        });
    }

    test(`${entry} lazily shows independent volumes and toggles global/camera media without rebuilding`, async ({ page }) => {
        const requests: string[] = [];
        const errors: string[] = [];
        page.on("pageerror", (failure) => errors.push(failure.message));
        page.on("request", (request) => requests.push(request.url()));
        await page.addInitScript(() => {
            const observation = { data: [] as number[], shaders: 0, errors: [] as string[] };
            window.scene371Volumes = observation;
            const createShader = GPUDevice.prototype.createShaderModule;
            GPUDevice.prototype.createShaderModule = function (descriptor) {
                if (descriptor.label === "fog-inject") {
                    observation.shaders++;
                }
                return createShader.call(this, descriptor);
            };
            const writeBuffer = GPUQueue.prototype.writeBuffer;
            GPUQueue.prototype.writeBuffer = function (...args: Parameters<GPUQueue["writeBuffer"]>) {
                const [buffer, , data] = args;
                if (buffer.label === "fog-density-params" && ArrayBuffer.isView(data)) {
                    observation.data = Array.from(new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4));
                }
                writeBuffer.apply(this, args);
            };
            const requestDevice = GPUAdapter.prototype.requestDevice;
            GPUAdapter.prototype.requestDevice = async function (descriptor) {
                const device = await requestDevice.call(this, descriptor);
                device.addEventListener("uncapturederror", (event) => observation.errors.push(event.error.message));
                return device;
            };
        });
        await page.goto(`/lite/${entry}.html?volumeSize=low&msaa=1&animate=off&cameraInertia=off&telemetry=1`);
        const canvas = page.locator("canvas");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        expect(requests.some((url) => url.includes("scene371-fog-volumes"))).toBe(false);
        const node = await canvas.elementHandle();
        const pose = await canvas.getAttribute("data-camera-pose");
        await page.evaluate(() => {
            const select = document.querySelector<HTMLSelectElement>("#fogVolume")!;
            select.value = "volumes";
            select.dispatchEvent(new Event("change"));
            // These controls change while the renderer is still being prepared.
            document.querySelector<HTMLInputElement>("#globalVolumeToggle")!.click();
            document.querySelector<HTMLInputElement>("#cameraVolumeToggle")!.click();
        });
        await expect(canvas).toHaveAttribute("data-fog-volume", "volumes");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(page.locator("#volumeExamples")).toBeVisible();
        await expect(page.locator("#shapeToggle")).toBeHidden();
        expect(await canvas.getAttribute("data-camera-pose")).toBe(pose);
        await expect.poll(() => page.evaluate(() => window.scene371Volumes.data[0])).toBe(6);
        const records = await page.evaluate(() => window.scene371Volumes.data);
        expect([0, 1, 2, 3].map((index) => records[4 + index * VOLUME_RECORD_FLOATS + 15])).toEqual([0, 1, 1, 2]);
        const shaders = await page.evaluate(() => window.scene371Volumes.shaders);
        await page.locator("#cameraVolumeToggle").uncheck();
        await page.locator("#globalVolumeToggle").uncheck();
        await expect.poll(() => page.evaluate(() => window.scene371Volumes.data[0])).toBe(4);
        await page.locator("#globalVolumeToggle").check();
        await expect.poll(() => page.evaluate(() => window.scene371Volumes.data[0])).toBe(5);
        await page.locator("#cameraVolumeToggle").check();
        await expect.poll(() => page.evaluate(() => window.scene371Volumes.data[0])).toBe(6);
        const before = await page.evaluate(() => window.scene371Volumes.data);
        await page.mouse.move(900, 500);
        await page.mouse.down();
        await page.mouse.move(1040, 550);
        await page.mouse.up();
        await expect.poll(() => canvas.getAttribute("data-camera-pose")).not.toBe(pose);
        // The camera-local volume is the sixth packed record; its first three vectors hold the world-to-local matrix.
        const camera = 4 + 5 * VOLUME_RECORD_FLOATS;
        await expect.poll(() => page.evaluate((start) => window.scene371Volumes.data.slice(start, start + 12), camera)).not.toEqual(before.slice(camera, camera + 12));
        const after = await page.evaluate(() => window.scene371Volumes.data);
        expect(after.slice(4, 16)).toEqual(before.slice(4, 16));
        expect(await page.evaluate(() => window.scene371Volumes.shaders)).toBe(shaders);
        await page.locator("#volumeSize").selectOption("standard");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(canvas).toHaveAttribute("data-volume-size", /×80$/);
        expect(await page.evaluate(() => window.scene371Volumes.shaders)).toBe(shaders);
        await page.locator("#fogVolume").selectOption("cube");
        await expect(canvas).toHaveAttribute("data-fog-volume", "cube");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(page.locator("#volumeExamples")).toBeHidden();
        await page.locator("#fogVolume").selectOption("volumes");
        await expect(canvas).toHaveAttribute("data-fog-volume", "volumes");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(page.locator("#globalVolumeToggle")).toBeChecked();
        await expect(page.locator("#cameraVolumeToggle")).toBeChecked();
        await expect.poll(() => page.evaluate(() => window.scene371Volumes.data[0])).toBe(6);
        expect(await node!.evaluate((value) => value === document.querySelector("canvas"))).toBe(true);
        expect(await canvas.getAttribute("data-error")).toBeNull();
        expect(await page.evaluate(() => window.scene371Volumes.errors)).toEqual([]);
        expect(errors).toEqual([]);
    });

    test(`${entry} camera inertia controls orbit, pan and zoom without rebuilding`, async ({ page }) => {
        await page.goto(`/lite/${entry}.html?shadow=pcf&msaa=1&volumeSize=low&seekTime=0&telemetry=1`);
        const canvas = page.locator("canvas"),
            inertia = page.getByRole("checkbox", { name: "Camera inertia" });
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(inertia).toBeChecked();
        const node = await canvas.elementHandle();
        const waitFrames = async (count: number): Promise<void> => {
            await page.evaluate(async (frames) => {
                for (let index = 0; index < frames; index++) {
                    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
                }
            }, count);
        };
        for (const action of ["orbit", "pan", "zoom"] as const) {
            for (const enabled of [true, false]) {
                await inertia.setChecked(enabled);
                await expect(canvas).toHaveAttribute("data-camera-inertia", String(enabled));
                await waitFrames(2);
                const before = await canvas.getAttribute("data-camera-pose");
                await page.mouse.move(900, 500);
                if (action === "zoom") {
                    await page.mouse.wheel(0, 120);
                } else {
                    const button = action === "pan" ? "right" : "left";
                    await page.mouse.down({ button });
                    await page.mouse.move(1060, 540);
                    await page.mouse.up({ button });
                }
                await waitFrames(2);
                const released = await canvas.getAttribute("data-camera-pose");
                expect(released).not.toBe(before);
                await waitFrames(5);
                const later = await canvas.getAttribute("data-camera-pose");
                if (enabled) {
                    expect(later).not.toBe(released);
                    await inertia.uncheck();
                    await waitFrames(2);
                } else {
                    expect(later).toBe(released);
                }
                const stopped = await canvas.getAttribute("data-camera-pose");
                await waitFrames(5);
                expect(await canvas.getAttribute("data-camera-pose")).toBe(stopped);
                await inertia.check();
                await waitFrames(5);
                expect(await canvas.getAttribute("data-camera-pose")).toBe(stopped);
                await inertia.uncheck();
            }
        }
        const pose = await canvas.getAttribute("data-camera-pose");
        await page.locator("#volumeSize").selectOption("standard");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(inertia).not.toBeChecked();
        expect(await canvas.getAttribute("data-camera-pose")).toBe(pose);
        expect(await node!.evaluate((value) => value === document.querySelector("canvas"))).toBe(true);
        expect(new URL(page.url()).searchParams.get("cameraInertia")).toBe("off");
        await page.reload();
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(inertia).not.toBeChecked();
        await expect(canvas).toHaveAttribute("data-camera-inertia", "false");
        expect(await canvas.getAttribute("data-error")).toBeNull();
    });

    test(`${entry} edits history weight live and preserves it across reprojection changes`, async ({ page }) => {
        await page.goto(`/lite/${entry}.html?fogVolume=cloud&shadow=pcf&sampling=radial&msaa=1&volumeSize=low&seekTime=0&telemetry=1`);
        const canvas = page.locator("canvas"),
            weight = page.locator("#historyWeight");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        const node = await canvas.elementHandle();
        const pose = await canvas.getAttribute("data-camera-pose");
        let navigations = 0;
        page.on("request", (request) => {
            if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
                navigations++;
            }
        });
        await canvas.evaluate((value) => {
            value.dataset.historyRebuilds = "0";
            new MutationObserver((records) => {
                for (const record of records) {
                    if (record.attributeName === "data-ready" && value.dataset.ready === "false") {
                        value.dataset.historyRebuilds = String(Number(value.dataset.historyRebuilds) + 1);
                    }
                }
            }).observe(value, { attributes: true, attributeFilter: ["data-ready"] });
        });
        for (const value of ["0", "0.99", "0.9"]) {
            await weight.fill(value);
            await weight.dispatchEvent("change");
            await expect(canvas).toHaveAttribute("data-history-weight", value);
        }
        await weight.fill("1.01");
        await weight.dispatchEvent("change");
        await expect(page.locator("#historyWeightError")).toBeVisible();
        await expect(canvas).toHaveAttribute("data-history-weight", "0.9");
        expect(await canvas.getAttribute("data-error")).toBeNull();
        const rebuilds = Number(await canvas.getAttribute("data-history-rebuilds"));
        expect(rebuilds).toBe(0);
        await weight.fill("0.9");
        await weight.dispatchEvent("change");
        await page.locator("#temporalToggle").click();
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(canvas).toHaveAttribute("data-temporal-enabled", "false");
        await expect(weight).toBeDisabled();
        await expect(weight).toHaveValue("0.9");
        await page.locator("#temporalToggle").click();
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(canvas).toHaveAttribute("data-temporal-enabled", "true");
        await expect(weight).toBeEnabled();
        await expect(canvas).toHaveAttribute("data-history-weight", "0.9");
        expect(await canvas.getAttribute("data-cloud-time")).toBe("0.000");
        expect(await canvas.getAttribute("data-camera-pose")).toBe(pose);
        expect(await node!.evaluate((value) => value === document.querySelector("canvas"))).toBe(true);
        expect(navigations).toBe(0);
    });

    test(`${entry} treats history weight one as the real reprojection-off path`, async ({ page }) => {
        await page.goto(`/lite/${entry}.html?fogVolume=cloud&shadow=pcf&sampling=radial&msaa=1&volumeSize=low&seekTime=0&telemetry=1`);
        const canvas = page.locator("canvas"),
            weight = page.locator("#historyWeight");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        const node = await canvas.elementHandle();
        const pose = await canvas.getAttribute("data-camera-pose");
        await weight.fill("0.9");
        await weight.dispatchEvent("change");
        await weight.fill("1");
        await weight.dispatchEvent("change");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(canvas).toHaveAttribute("data-temporal-enabled", "false");
        await expect(canvas).toHaveAttribute("data-history-weight", "1");
        await expect(weight).toBeEnabled();
        await expect(page.locator("#historyWeightError")).toBeHidden();
        await expect(page.locator("#temporalToggle")).toHaveText("Temporal reprojection: Off (weight 1)");
        expect(new URL(page.url()).searchParams.get("temporal")).toBe("off");
        await page.locator("#temporalToggle").click();
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(canvas).toHaveAttribute("data-temporal-enabled", "true");
        await expect(weight).toHaveValue("0.9");
        await weight.fill("1");
        await weight.dispatchEvent("change");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(canvas).toHaveAttribute("data-temporal-enabled", "false");
        await weight.fill("0.8");
        await weight.dispatchEvent("change");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(canvas).toHaveAttribute("data-temporal-enabled", "true");
        await expect(weight).toHaveValue("0.8");
        expect(await canvas.getAttribute("data-cloud-time")).toBe("0.000");
        expect(await canvas.getAttribute("data-camera-pose")).toBe(pose);
        expect(await node!.evaluate((value) => value === document.querySelector("canvas"))).toBe(true);
    });

    test(`${entry} updates every UI parameter without replacing the document or canvas`, async ({ page }) => {
        test.setTimeout(90_000);
        const errors: string[] = [];
        page.on("pageerror", (failure) => errors.push(failure.message));
        await page.setViewportSize({ width: 480, height: 480 });
        await page.goto(`/lite/${entry}.html?fogVolume=cloud&shadow=pcf&volumeSize=low&msaa=1&animate=off&telemetry=1`);
        const canvas = page.locator("#renderCanvas");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        const body = await page.locator("body").elementHandle();
        const node = await canvas.elementHandle();
        let navigations = 0;
        page.on("request", (request) => {
            if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
                navigations++;
            }
        });
        await page.mouse.move(340, 350);
        await page.mouse.down();
        await page.mouse.move(360, 365, { steps: 3 });
        await page.mouse.up();
        await page.waitForTimeout(1000);
        const pose = await canvas.getAttribute("data-camera-pose");
        await page.locator("#fogToggle").click();
        await expect(canvas).toHaveAttribute("data-fog-enabled", "false");
        await page.locator("#fogShadowToggle").click();
        await expect(canvas).toHaveAttribute("data-fog-shadows-enabled", "false");
        for (const [id, value] of [
            ["fogSampling", "axial"],
            ["volumeSize", "fine"],
            ["fogVolume", "cube"],
            ["shadowMode", "csm"],
            ["shadowMode", "esm"],
            ["shadowMode", "pcf"],
            ["fogSampling", "radial"],
            ["volumeSize", "low"],
        ] as const) {
            await page.locator(`#${id}`).selectOption(value);
            await expect(canvas).toHaveAttribute("data-ready", "true");
            expect(await canvas.getAttribute("data-error")).toBeNull();
            await expect(canvas).toHaveAttribute("data-fog-enabled", "false");
            await expect(canvas).toHaveAttribute("data-fog-shadows-enabled", "false");
        }
        await expect(canvas).toHaveAttribute("data-shadow-mode", "pcf");
        await expect(canvas).toHaveAttribute("data-fog-volume", "cube");
        await expect(canvas).toHaveAttribute("data-fog-sampling", "radial");
        const after = (await canvas.getAttribute("data-camera-pose"))!.split(",").map(Number);
        for (const [index, value] of pose!.split(",").map(Number).entries()) {
            expect(after[index]).toBeCloseTo(value, 3);
        }
        await page.locator("#fogToggle").click();
        await page.locator("#fogVolume").selectOption("cloud");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(page.locator("#shapeToggle")).toHaveText("Resume animation");
        await page.locator("#shapeToggle").click();
        await expect(canvas).toHaveAttribute("data-animating", "true");
        await expect(page.locator("#shapeToggle")).toHaveText("Pause animation");
        await page.locator("#shapeToggle").click();
        await expect(canvas).toHaveAttribute("data-animating", "false");
        await expect(page.locator("#shapeToggle")).toHaveText("Resume animation");
        expect(await node!.evaluate((value) => value === document.querySelector("#renderCanvas"))).toBe(true);
        expect(await body!.evaluate((value) => value === document.body)).toBe(true);
        expect(navigations).toBe(0);
        expect(errors).toEqual([]);
    });
}

test("rapid Scene 371 settings apply only the final selection and retain the canvas", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 320 });
    await page.goto("/lite/scene371.html?fogVolume=cube&shadow=pcf&volumeSize=low&msaa=1&seekTime=0");
    const canvas = page.locator("canvas");
    await expect(canvas).toHaveAttribute("data-ready", "true");
    let navigations = 0;
    page.on("request", (request) => {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
            navigations++;
        }
    });
    await page.evaluate(() => {
        for (const [id, values] of [
            ["fogSampling", ["axial", "radial", "axial"]],
            ["fogVolume", ["cloud", "cube"]],
            ["volumeSize", ["fine", "low", "standard"]],
        ] as const) {
            const select = document.getElementById(id) as HTMLSelectElement;
            for (const value of values) {
                select.value = value;
                select.dispatchEvent(new Event("change"));
            }
        }
    });
    await expect(canvas).toHaveAttribute("data-ready", "true");
    await expect(canvas).toHaveAttribute("data-fog-sampling", "axial");
    await expect(canvas).toHaveAttribute("data-fog-volume", "cube");
    // The final selection differs from both the initial state and the first queued change.
    await expect(canvas).toHaveAttribute("data-volume-size", "40×40×80");
    expect(await canvas.getAttribute("data-error")).toBeNull();
    expect(navigations).toBe(0);
});
