import { existsSync } from "node:fs";
import * as path from "node:path";
import { attachCompareArtifacts, compareImages, getSceneConfig } from "../compare-utils";
import { expect, test } from "../parity-fixtures";

const config = getSceneConfig(361);
const referenceDir = path.resolve(__dirname, "../../../../reference/lite/scene361-transparent-shadow-casters");
const golden = path.join(referenceDir, "babylon-ref-golden.png");

test.skip(!!config.skipParity, "Scene 361 skipped via skipParity in scene-config.json");

test("Scene 361 — transparent PCF and ESM shadows match the frozen Babylon.js reference", async ({ page }, testInfo) => {
    expect(existsSync(golden), "Capture babylon-ref-scene361.html at its default frozen pose before enabling parity").toBe(true);
    await page.goto("/scene361.html");
    const canvas = page.locator("#renderCanvas");
    await expect(canvas).toHaveAttribute("data-ready", "true", { timeout: 30_000 });
    await expect(canvas).toHaveAttribute("data-animation-frozen", "true");
    const actual = path.join(referenceDir, "test-actual.png");
    await canvas.screenshot({ path: actual });
    const { mad } = compareImages(actual, golden);
    await attachCompareArtifacts(testInfo, actual, golden, referenceDir);
    expect(mad).toBeLessThanOrEqual(config.maxMad);
});
