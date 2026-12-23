import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { PNG } from "pngjs";

const BASE_URL = `http://localhost:${process.env.LAB_TEST_PORT ?? 5179}`;

async function ready(page: Page): Promise<void> {
    const status = page.locator("#ntStatus");
    await expect(status).toHaveAttribute("data-state", /ready|error/, { timeout: 120_000 });
    await expect(status).toHaveText("Ready");
    const canvas = page.locator("#renderCanvas");
    const { width, height } = (await canvas.boundingBox()) ?? { width: 0, height: 0 };
    const image = PNG.sync.read(await page.screenshot({ clip: { x: width / 2, y: height / 4, width: width / 2, height: height / 2 } }));
    let minimum = 255;
    let maximum = 0;
    for (let i = 0; i < image.data.length; i += 4) {
        minimum = Math.min(minimum, image.data[i]!);
        maximum = Math.max(maximum, image.data[i]!);
    }
    expect(maximum - minimum, "the rendered model must not be a blank or invalid render target").toBeGreaterThan(10);
}

for (const asset of ["aerobatic_plane", "boombox", "fish", "flightHelmet", "haunted_house"]) {
    test(`neural demo loads and switches sampling for ${asset}`, async ({ page }) => {
        test.setTimeout(240_000);
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("console", (message) => {
            if (message.type() === "error") {
                errors.push(message.text());
            }
        });
        await page.goto(`${BASE_URL}/lite/demo-neural-texture.html?asset=${asset}`);
        await ready(page);
        await expect(page.locator("#ntFilter")).toBeDisabled();
        await page.selectOption("#ntMode", "runtime");
        await ready(page);
        await expect(page.locator("#ntFilter")).toBeEnabled();
        await page.selectOption("#ntWeights", "uniform");
        await ready(page);
        await page.selectOption("#ntFilter", "trilinear");
        await ready(page);
        await page.selectOption("#ntMode", "ktx");
        await ready(page);
        await page.selectOption("#ntMode", "original");
        await ready(page);
        expect(errors).toEqual([]);
    });
}

test("resizing after a failed rebuild preserves the error status", async ({ page }) => {
    await page.goto(`${BASE_URL}/lite/demo-neural-texture.html?asset=boombox&mode=runtime`);
    await ready(page);
    await page.route("https://assets.babylonjs.com/meshes/boombox.glb", (route) => route.abort());
    await page.selectOption("#ntMode", "original");
    const status = page.locator("#ntStatus");
    await expect(status).toHaveAttribute("data-state", "error", { timeout: 120_000 });
    const errorText = await status.textContent();

    await page.setViewportSize({ width: 980, height: 700 });
    await page.waitForTimeout(800);

    await expect(status).toHaveAttribute("data-state", "error");
    await expect(status).toHaveText(errorText!);
});

test("configured options do not download the decoder for an original asset", async ({ page }) => {
    const decoderRequests: string[] = [];
    page.on("request", (request) => {
        if (/\/neural-texture-(?:gltf-ext-neural-texture|neural-(?:texture(?:-fragment)?|bake|shader|weights))-[\w-]+\.js$/.test(new URL(request.url()).pathname)) {
            decoderRequests.push(request.url());
        }
    });
    await page.goto(`${BASE_URL}/lite/demo-neural-texture.html?asset=boombox&mode=original`);
    await ready(page);
    expect(decoderRequests).toEqual([]);
    await page.selectOption("#ntMode", "runtime");
    await ready(page);
    expect(decoderRequests.length).toBeGreaterThan(0);
});

test("changes during a pending download do not start a mismatched comparison", async ({ page }) => {
    const loads: string[] = [];
    let unblock!: () => void;
    let markPending!: () => void;
    const pending = new Promise<void>((resolve) => {
        markPending = resolve;
    });
    const gate = new Promise<void>((resolve) => {
        unblock = resolve;
    });
    await page.route("https://assets.babylonjs.com/meshes/**/*.glb", async (route) => {
        const name = new URL(route.request().url()).pathname.split("/").pop()!;
        loads.push(name);
        if (name === "boombox_ktx.glb") {
            markPending();
            await gate;
        }
        await route.continue();
    });
    await page.goto(`${BASE_URL}/lite/demo-neural-texture.html?asset=boombox&mode=ktx&compare=1`);
    await pending;
    try {
        await page.selectOption("#ntAsset", "fish");
    } finally {
        unblock();
    }
    await ready(page);
    expect(loads).toEqual(["boombox_ktx.glb", "fish_ktx.glb", "fish.glb"]);
});

test("neural demo comparison, viewpoints, precision and resize", async ({ page }) => {
    test.setTimeout(240_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
        if (message.type() === "error") {
            errors.push(message.text());
        }
    });
    await page.goto(`${BASE_URL}/lite/demo-neural-texture.html?asset=boombox&mode=runtime&compare=1`);
    await ready(page);
    await expect(page.locator("#ntStats")).toContainText("PSNR");
    await page.selectOption("#ntView", "1");
    await ready(page);
    await page.selectOption("#ntCompareView", "split");
    await page.selectOption("#ntFilter", "nearest");
    await ready(page);
    await page.selectOption("#ntFilter", "stochastic");
    await ready(page);
    if (await page.locator("#ntPrecision option").filter({ hasText: "f16" }).isEnabled()) {
        await page.selectOption("#ntPrecision", "f16");
        await ready(page);
    }
    await page.setViewportSize({ width: 960, height: 640 });
    await expect(page.locator("#renderCanvas")).toHaveJSProperty("width", 960);
    await expect(page.locator("#renderCanvas")).toHaveJSProperty("height", 640);
    await ready(page);
    await page.selectOption("#ntMode", "original");
    await ready(page);
    await expect(page.locator("#ntStats")).toContainText("MAE  0.00");
    await expect(page.locator("#ntStats")).toContainText("PSNR inf");
    await page.uncheck("#ntCompare");
    await ready(page);
    await expect(page.locator("#ntCompareView")).toBeDisabled();
    expect(errors).toEqual([]);
});
