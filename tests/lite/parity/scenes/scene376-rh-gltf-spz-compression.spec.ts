import { test, expect } from "../parity-fixtures";
import type { ConsoleMessage, Route } from "@playwright/test";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { attachCompareArtifacts, compareImages, getSceneConfig } from "../compare-utils";
import { withSpzAntialiasing } from "../../fixtures/gltf-spz-asset";

const config = getSceneConfig(376);
const REFERENCE_DIR = path.resolve(__dirname, "../../../../reference/lite/scene376-rh-gltf-spz-compression");
const ASSET_ROUTE = "**/hornedlizard.glb";

async function serveAntialiasedAsset(route: Route): Promise<void> {
    const response = await route.fetch();
    await route.fulfill({ response, body: withSpzAntialiasing(await response.body()) });
}

for (const antialiased of [false, true]) {
    for (const bundled of [false, true]) {
        test(`Scene 376 — RH SPZ glTF matches Babylon.js (${antialiased ? "compensated" : "default"}, ${bundled ? "bundle" : "dev"})`, async ({ page }, testInfo) => {
            test.setTimeout(180000);
            const directory = antialiased ? path.join(REFERENCE_DIR, "antialiased") : REFERENCE_DIR;
            const GOLDEN = path.join(directory, "babylon-ref-golden.png");
            expect(existsSync(GOLDEN), "Capture the initial Babylon.js golden before running parity").toBe(true);
            const errors: string[] = [];
            const onError = (error: Error): void => {
                errors.push(error.message);
            };
            const onConsole = (message: ConsoleMessage): void => {
                if (message.type() === "error") {
                    errors.push(message.text());
                }
            };
            page.on("pageerror", onError);
            page.on("console", onConsole);
            try {
                if (antialiased) {
                    await page.route(ASSET_ROUTE, serveAntialiasedAsset);
                }
                await page.goto(bundled ? "/bundle-scene376.html" : "/scene376.html");
                await page.waitForFunction(() => document.querySelector("canvas")?.dataset.ready === "true", undefined, { timeout: 150000 });
                await expect(page.locator("canvas")).toHaveAttribute("data-splat-count", "786233");
                await expect(page.locator("canvas")).toHaveAttribute("data-sh-degree", "3");
                await page.waitForTimeout(800);
                const actual = path.join(directory, bundled ? "bundle-actual.png" : "test-actual.png");
                await page.locator("canvas").screenshot({ path: actual });
                const comparison = compareImages(actual, GOLDEN);
                await attachCompareArtifacts(testInfo, actual, GOLDEN, directory);
                expect(errors).toEqual([]);
                expect(comparison.mad, `MAD ${comparison.mad.toFixed(4)}`).toBeLessThanOrEqual(config.maxMad);
            } finally {
                page.off("pageerror", onError);
                page.off("console", onConsole);
                if (antialiased) {
                    // Cloud parity reuses the page, including its routes, across tests.
                    await page.unroute(ASSET_ROUTE, serveAntialiasedAsset);
                }
            }
        });
    }
}
