import * as path from "path";
import { test, expect } from "../parity-fixtures";
import { attachCompareArtifacts, compareImages, getSceneConfig } from "../compare-utils";

const sceneConfig = getSceneConfig(390);
const REFERENCE_DIR = path.resolve(__dirname, "../../../../reference/lite", sceneConfig.slug);
const GOLDEN_REF = path.join(REFERENCE_DIR, "babylon-ref-golden.png");

test.skip(!!sceneConfig.skipParity, "Scene 390 skipped via skipParity in scene-config.json");

test("Scene 390 — NPE Explosion delays the shockwave, fireball and debris after the flash", async ({ page }, testInfo) => {
    await page.goto("/scene390.html?seekTime=0.3");
    const canvas = page.locator("canvas");
    await expect(canvas).toHaveAttribute("data-ready", "true", { timeout: 20_000 });
    await expect(canvas).toHaveAttribute("data-animation-frozen", "true");
    await expect(canvas).toHaveAttribute("data-particles", "33,500,93,10");
    // Both smoke sheets draw a multiply pass and an additive pass.
    await expect(canvas).toHaveAttribute("data-draw-calls", "6");
    await page.locator("#loader-overlay").waitFor({ state: "detached" });

    const screenshotPath = path.join(REFERENCE_DIR, "test-actual.png");
    await canvas.screenshot({ path: screenshotPath });
    const full = compareImages(screenshotPath, GOLDEN_REF);
    await attachCompareArtifacts(testInfo, screenshotPath, GOLDEN_REF, REFERENCE_DIR);
    expect(full.mad, `Full image MAD should be ≤ ${sceneConfig.maxMad}`).toBeLessThanOrEqual(sceneConfig.maxMad);
});
