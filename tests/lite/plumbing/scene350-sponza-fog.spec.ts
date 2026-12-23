import { test, expect } from "../parity/parity-fixtures";
import { SPONZA_ARCADE_INPUTS, SPONZA_ARCADE_SKY_URL, SPONZA_GALLERY_CAMERA } from "../../../lab/lite/src/shared/sponza-arcade-preset";
import { SPONZA_COMPRESSED_MODEL } from "../../../lab/lite/src/shared/sponza-fog-inputs";

declare global {
    interface Window {
        sponza350Observation: {
            errors: string[];
            injection: number[][];
            shadowSizes: number[];
            fogPasses: number;
        };
    }
}

const entries = process.env.SPONZA_SCENE_BUNDLE_CHECK === "1" ? ["/lite/scene350.html", "/lite/bundle-scene350.html"] : ["/lite/scene350.html"];

for (const entry of entries) {
    test(`${entry} renders the all-light Arcade fog scene without settings or native-fixture dependencies`, async ({ page }) => {
        test.setTimeout(180_000);
        const errors: string[] = [];
        const forbidden: string[] = [];
        const assets: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("request", (request) => {
            if (request.url() === SPONZA_COMPRESSED_MODEL.url || request.url() === SPONZA_ARCADE_SKY_URL) {
                assets.push(request.url());
            }
        });
        await page.route("**/sponza-fog/**", async (route) => {
            forbidden.push(route.request().url());
            await route.abort();
        });
        await page.addInitScript(() => {
            const observation: Window["sponza350Observation"] = { errors: [], injection: [], shadowSizes: [], fogPasses: 0 };
            window.sponza350Observation = observation;
            const createTexture = GPUDevice.prototype.createTexture;
            GPUDevice.prototype.createTexture = function (this: GPUDevice, descriptor: GPUTextureDescriptor): GPUTexture {
                const texture = createTexture.call(this, descriptor);
                if (descriptor.label === "fog-injection") {
                    observation.injection.push([texture.width, texture.height, texture.depthOrArrayLayers]);
                }
                if (texture.format === "depth32float" && texture.width === texture.height && [1024, 2048].includes(texture.width)) {
                    observation.shadowSizes.push(texture.width);
                }
                return texture;
            };
            const beginRenderPass = GPUCommandEncoder.prototype.beginRenderPass;
            GPUCommandEncoder.prototype.beginRenderPass = function (this: GPUCommandEncoder, descriptor: GPURenderPassDescriptor): GPURenderPassEncoder {
                if (descriptor.label === "volumetric-fog-composite") {
                    observation.fogPasses++;
                }
                return beginRenderPass.call(this, descriptor);
            };
            const requestDevice = GPUAdapter.prototype.requestDevice;
            GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, descriptor?: GPUDeviceDescriptor): Promise<GPUDevice> {
                const device = await requestDevice.call(this, descriptor);
                device.addEventListener("uncapturederror", (event) => observation.errors.push(event.error.message));
                return device;
            };
        });
        await page.goto(`${entry}?seekTime=0`);
        const canvas = page.locator("#renderCanvas");
        await page.waitForFunction(
            () => {
                const node = document.getElementById("renderCanvas")!;
                return node.dataset.ready === "true" || node.dataset.error !== undefined;
            },
            undefined,
            { timeout: 120_000 }
        );
        expect(await canvas.getAttribute("data-error")).toBeNull();
        await expect(canvas).toHaveAttribute("data-ready", "true", { timeout: 120_000 });
        await expect(canvas).toHaveAttribute("data-model-sha256", SPONZA_COMPRESSED_MODEL.sha256);
        await expect(canvas).toHaveAttribute("data-environment-sha256", SPONZA_ARCADE_INPUTS.environment.sha256);
        await expect(canvas).toHaveAttribute("data-mesh-count", "217");
        await expect(canvas).toHaveAttribute("data-material-count", "24");
        await expect(canvas).toHaveAttribute("data-enabled-lights", "directional,point,spot,hemispheric");
        await expect(canvas).toHaveAttribute("data-clustered-light-count", "14");
        await expect(canvas).toHaveAttribute("data-density-volumes", "2");
        await expect(canvas).toHaveAttribute("data-volume-size", "320x180x128");
        await expect(canvas).toHaveAttribute("data-animation-frozen", "true");
        const pose = SPONZA_GALLERY_CAMERA;
        const initialCamera = [pose.alpha, pose.beta, pose.radius, ...pose.target].join(",");
        await expect(canvas).toHaveAttribute("data-camera-pose", initialCamera);
        await expect(page.locator("button, select, input, textarea, details")).toHaveCount(0);
        const observation = await page.evaluate(() => window.sponza350Observation);
        expect(observation.injection).toEqual([[320, 180, 128]]);
        expect(observation.shadowSizes).toEqual(expect.arrayContaining([1024, 2048]));
        expect(observation.fogPasses).toBeGreaterThan(0);
        expect(observation.errors).toEqual([]);
        expect(assets.sort()).toEqual([SPONZA_COMPRESSED_MODEL.url, SPONZA_ARCADE_SKY_URL].sort());
        expect(forbidden).toEqual([]);
        expect(errors).toEqual([]);
        await canvas.focus();
        await page.keyboard.down("d");
        await expect(canvas).not.toHaveAttribute("data-camera-pose", initialCamera);
        await page.keyboard.up("d");
        await page.waitForTimeout(100);
        await expect(canvas).toHaveAttribute("data-floor-fog-time", "0");
        expect(await canvas.getAttribute("data-error")).toBeNull();
        expect(await page.evaluate(() => window.sponza350Observation.errors)).toEqual([]);
    });
}
