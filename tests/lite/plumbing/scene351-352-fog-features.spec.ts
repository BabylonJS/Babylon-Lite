import { test, expect } from "../parity/parity-fixtures";

declare global {
    interface Window {
        fogSceneObservation: {
            errors: string[];
            injection: number[][];
            selfShadow: number[][];
            shaderCode: string[];
            fogPasses: number;
            selfShadowPasses: number;
        };
    }
}

interface FogFeatureScene {
    readonly id: number;
    readonly title: string;
    /** WGSL functions that prove each opt-in feature was compiled into the fog shaders (unminified dev pages). */
    readonly shaderFunctions: readonly string[];
    readonly attributes: Readonly<Record<string, string>>;
}

const SCENES: readonly FogFeatureScene[] = [
    {
        id: 351,
        title: "atmosphere features: density source, colour field, surface self-shadowing, environment ambient, far field and emission",
        shaderFunctions: ["fn bankNoise", "fn fogColorAt", "fn fogEnvironmentAmbient", "fn fogFarTransfer", "fn fogEmissionAt"],
        attributes: {
            "data-fog-features": "density-source,color-field,self-shadow-surfaces,environment-ambient,far-field,emission",
            "data-max-distance": "60",
            "data-mesh-count": "39",
        },
    },
    {
        id: 352,
        title: "fog volumes with a noise mask, blend modes, distance fade, self-shadowing and Standard materials",
        shaderFunctions: ["fn fogVolumeDensityAt"],
        attributes: {
            "data-fog-volumes": "haze:global:additive,cloud:box:additive,tunnel:ellipsoid:multiply,ember:ellipsoid:additive",
            "data-mesh-count": "15",
        },
    },
];

const entries = process.env.FOG_SCENE_BUNDLE_CHECK === "1" ? ["scene", "bundle-scene"] : ["scene"];

for (const scene of SCENES) {
    for (const prefix of entries) {
        const entry = `/lite/${prefix}${scene.id}.html`;
        test(`${entry} renders the ${scene.title}`, async ({ page }) => {
            test.setTimeout(120_000);
            const errors: string[] = [];
            page.on("pageerror", (error) => errors.push(error.message));
            await page.addInitScript(() => {
                const observation: Window["fogSceneObservation"] = { errors: [], injection: [], selfShadow: [], shaderCode: [], fogPasses: 0, selfShadowPasses: 0 };
                window.fogSceneObservation = observation;
                const createTexture = GPUDevice.prototype.createTexture;
                GPUDevice.prototype.createTexture = function (this: GPUDevice, descriptor: GPUTextureDescriptor): GPUTexture {
                    const texture = createTexture.call(this, descriptor);
                    if (descriptor.label === "fog-injection") {
                        observation.injection.push([texture.width, texture.height, texture.depthOrArrayLayers]);
                    }
                    if (descriptor.label === "fog-self-shadow") {
                        observation.selfShadow.push([texture.width, texture.height, texture.depthOrArrayLayers]);
                    }
                    return texture;
                };
                const createShaderModule = GPUDevice.prototype.createShaderModule;
                GPUDevice.prototype.createShaderModule = function (this: GPUDevice, descriptor: GPUShaderModuleDescriptor): GPUShaderModule {
                    if (descriptor.code.includes("fog")) {
                        observation.shaderCode.push(descriptor.code);
                    }
                    return createShaderModule.call(this, descriptor);
                };
                const beginRenderPass = GPUCommandEncoder.prototype.beginRenderPass;
                GPUCommandEncoder.prototype.beginRenderPass = function (this: GPUCommandEncoder, descriptor: GPURenderPassDescriptor): GPURenderPassEncoder {
                    if (descriptor.label === "volumetric-fog-composite") {
                        observation.fogPasses++;
                    }
                    return beginRenderPass.call(this, descriptor);
                };
                const beginComputePass = GPUCommandEncoder.prototype.beginComputePass;
                GPUCommandEncoder.prototype.beginComputePass = function (this: GPUCommandEncoder, descriptor?: GPUComputePassDescriptor): GPUComputePassEncoder {
                    if (descriptor?.label === "volumetric-fog-self-shadow") {
                        observation.selfShadowPasses++;
                    }
                    return beginComputePass.call(this, descriptor);
                };
                const requestDevice = GPUAdapter.prototype.requestDevice;
                GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, descriptor?: GPUDeviceDescriptor): Promise<GPUDevice> {
                    const device = await requestDevice.call(this, descriptor);
                    device.addEventListener("uncapturederror", (event) => observation.errors.push(event.error.message));
                    return device;
                };
            });
            await page.goto(entry);
            const canvas = page.locator("#renderCanvas");
            await page.waitForFunction(
                () => {
                    const node = document.getElementById("renderCanvas")!;
                    return node.dataset.ready === "true" || node.dataset.error !== undefined;
                },
                undefined,
                { timeout: 90_000 }
            );
            expect(await canvas.getAttribute("data-error")).toBeNull();
            await expect(canvas).toHaveAttribute("data-volume-size", "160x90x128");
            for (const [name, value] of Object.entries(scene.attributes)) {
                await expect(canvas).toHaveAttribute(name, value);
            }
            await expect(page.locator("button, select, input, textarea, details")).toHaveCount(0);
            // Keep rendering a few frames so every per-frame pass has run at least once.
            await page.waitForTimeout(500);
            const observation = await page.evaluate(() => window.fogSceneObservation);
            expect(observation.injection).toEqual([[160, 90, 128]]);
            expect(observation.selfShadow).toEqual([[64, 64, 64]]);
            expect(observation.selfShadowPasses).toBeGreaterThan(0);
            expect(observation.fogPasses).toBeGreaterThan(0);
            const shaders = observation.shaderCode.join("\n");
            for (const name of prefix === "scene" ? scene.shaderFunctions : []) {
                expect(shaders, name).toContain(name);
            }
            expect(observation.errors).toEqual([]);
            expect(errors).toEqual([]);
        });
    }
}
