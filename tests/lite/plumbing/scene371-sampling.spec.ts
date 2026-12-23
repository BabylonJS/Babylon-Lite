import { test, expect } from "../parity/parity-fixtures";

const pages = process.env.FOG_SCENE371_BUNDLE_CHECK === "1" ? ["scene371", "bundle-scene371"] : ["scene371"];

for (const entry of pages) {
    test(`${entry} defaults to low resolution without enabling frame telemetry`, async ({ page }) => {
        await page.goto(`/lite/${entry}.html?fogVolume=cube&shadow=pcf&msaa=1&seekTime=0`);
        const canvas = page.locator("canvas");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(page.locator("#volumeSize")).toHaveValue("low");
        await expect(canvas).toHaveAttribute("data-volume-size", /×64$/);
        expect(await canvas.getAttribute("data-frames")).toBeNull();
        expect(await canvas.getAttribute("data-error")).toBeNull();
    });

    test(`${entry} caps the explicit 320-slice inspection preset when the viewport grows`, async ({ page }) => {
        await page.setViewportSize({ width: 320, height: 320 });
        await page.goto(`/lite/${entry}.html?fogVolume=cube&noShadows=1&msaa=1&seekTime=0&volumeSize=depth320`);
        const canvas = page.locator("canvas");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(canvas).toHaveAttribute("data-volume-size", "40×40×320");
        await page.setViewportSize({ width: 2048, height: 1200 });
        await expect(canvas).toHaveAttribute("data-volume-size", "64×38×320");
        await expect(page.locator("#volumeSize")).toHaveValue("depth320");
        expect(await canvas.getAttribute("data-error")).toBeNull();
    });

    test(`${entry} recovers from a thrown first frame and keeps committed UI and URL`, async ({ page }) => {
        await page.addInitScript(() => {
            const begin = GPUCommandEncoder.prototype.beginComputePass;
            GPUCommandEncoder.prototype.beginComputePass = function (descriptor) {
                const canvas = document.querySelector("canvas");
                if (descriptor?.label === "volumetric-fog-inject" && canvas?.dataset.failFirstFrame === "true") {
                    delete canvas.dataset.failFirstFrame;
                    throw new Error("Injected replacement first-frame failure");
                }
                return begin.call(this, descriptor);
            };
        });
        await page.setViewportSize({ width: 320, height: 320 });
        await page.goto(`/lite/${entry}.html?fogVolume=cube&noShadows=1&msaa=1&seekTime=0&telemetry=1`);
        const canvas = page.locator("canvas");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        const committedUrl = page.url();
        await page.evaluate(() => {
            document.querySelector("canvas")!.dataset.failFirstFrame = "true";
            const volume = document.querySelector<HTMLSelectElement>("#fogVolume")!;
            volume.value = "volumes";
            volume.dispatchEvent(new Event("change"));
        });
        await expect(canvas).toHaveAttribute("data-error", "Injected replacement first-frame failure");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(canvas).toHaveAttribute("data-fog-volume", "cube");
        await expect(page.locator("#fogVolume")).toHaveValue("cube");
        await expect(page).toHaveURL(committedUrl);
        await page.locator("#fogVolume").selectOption("volumes");
        await expect(canvas).toHaveAttribute("data-ready", "true");
        await expect(canvas).toHaveAttribute("data-fog-volume", "volumes");
        expect(await canvas.getAttribute("data-error")).toBeNull();
    });

    for (const volume of ["cloud", "cube"]) {
        for (const shadow of ["esm", "pcf", "csm"]) {
            test(`${entry} defaults to radial ${volume} fog with ${shadow} and coherent temporal sampling`, async ({ page }) => {
                const failures: string[] = [];
                const samplerRequests: string[] = [];
                page.on("pageerror", (failure) => failures.push(failure.message));
                page.on("request", (request) => {
                    if (request.url().includes("volumetric-fog-ray-distance-temporal")) {
                        samplerRequests.push(request.url());
                    }
                });
                await page.setViewportSize({ width: 320, height: 320 });
                await page.goto(`/lite/${entry}.html?seekTime=0&fogVolume=${volume}&shadow=${shadow}&volumeSize=low&msaa=1&telemetry=1`);
                await page.waitForFunction(() => {
                    const data = document.querySelector("canvas")?.dataset;
                    return data?.ready === "true" || !!data?.error;
                });
                const canvas = page.locator("canvas");
                expect(await canvas.getAttribute("data-error")).toBeNull();
                await expect(canvas).toHaveAttribute("data-fog-sampling", "radial");
                await expect(canvas).toHaveAttribute("data-fog-volume", volume);
                await expect(page.locator("#fogSampling")).toHaveValue("radial");
                await page.waitForFunction(() => Number(document.querySelector("canvas")?.dataset.frames) >= 32);
                await page.locator("#fogShadowToggle").click();
                await expect(canvas).toHaveAttribute("data-fog-shadows-enabled", "false");
                const frame = Number(await canvas.getAttribute("data-frames"));
                await page.waitForFunction((previous) => Number(document.querySelector("canvas")?.dataset.frames) >= previous + 4, frame);
                expect(await canvas.getAttribute("data-error")).toBeNull();
                expect(samplerRequests).not.toHaveLength(0);
                expect(failures).toEqual([]);
            });
        }
    }

    test(`${entry} defaults to radial fog and preserves settings through the explicit axial fallback`, async ({ page }) => {
        await page.setViewportSize({ width: 320, height: 320 });
        await page.goto(`/lite/${entry}.html?seekTime=2&fogVolume=cube&shadow=pcf&volumeSize=low&msaa=1`);
        await expect(page.locator("canvas")).toHaveAttribute("data-ready", "true");
        await expect(page.locator("canvas")).toHaveAttribute("data-fog-sampling", "radial");
        await expect(page.locator("#fogSampling")).toHaveValue("radial");
        const before = new URL(page.url()).searchParams;
        await page.locator("#fogSampling").selectOption("axial");
        await expect(page).toHaveURL(/sampling=axial/);
        await expect(page.locator("canvas")).toHaveAttribute("data-ready", "true");
        await expect(page.locator("canvas")).toHaveAttribute("data-fog-sampling", "axial");
        await expect(page.locator("#fogSampling")).toHaveValue("axial");
        for (const [key, value] of before) {
            expect(new URL(page.url()).searchParams.get(key)).toBe(value);
        }
        await page.locator("#fogSampling").selectOption("radial");
        await expect(page).toHaveURL(/sampling=radial/);
        await expect(page.locator("canvas")).toHaveAttribute("data-ready", "true");
        await expect(page.locator("canvas")).toHaveAttribute("data-fog-sampling", "radial");
        for (const [key, value] of before) {
            expect(new URL(page.url()).searchParams.get(key)).toBe(value);
        }
        expect(await page.locator("canvas").getAttribute("data-error")).toBeNull();
    });

    test(`${entry} baseline does not install fog or expose its sampling control`, async ({ page }) => {
        const fogRequests: string[] = [];
        page.on("request", (request) => {
            if (request.url().includes("volumetric-fog-ray-distance")) {
                fogRequests.push(request.url());
            }
        });
        await page.goto(`/lite/${entry}.html?baseline=1&noShadows=1`);
        await expect(page.locator("canvas")).toHaveAttribute("data-ready", "true");
        await expect(page.locator("canvas")).toHaveAttribute("data-fog-enabled", "false");
        await expect(page.locator("#samplingControl")).toHaveCount(0);
        expect(await page.locator("canvas").getAttribute("data-error")).toBeNull();
        expect(fogRequests).toEqual([]);
    });
}
