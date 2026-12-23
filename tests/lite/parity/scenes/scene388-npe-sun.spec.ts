import * as path from "path";
import { test, expect } from "../parity-fixtures";
import { attachCompareArtifacts, compareImages, getSceneConfig } from "../compare-utils";

const sceneConfig = getSceneConfig(388);
const REFERENCE_DIR = path.resolve(__dirname, "../../../../reference/lite", sceneConfig.slug);
const GOLDEN_REF = path.join(REFERENCE_DIR, "babylon-ref-golden.png");

test.skip(!!sceneConfig.skipParity, "Scene 388 skipped via skipParity in scene-config.json");

test("Scene 388 — NPE Sun layers flares and glare behind the opaque emitter and surface particles", async ({ page }, testInfo) => {
    await page.goto("/scene388.html?seekTime=10");
    const canvas = page.locator("canvas");
    await expect(canvas).toHaveAttribute("data-ready", "true", { timeout: 20_000 });
    await expect(canvas).toHaveAttribute("data-animation-frozen", "true");
    await expect(canvas).toHaveAttribute("data-sun-frame", "600");
    await expect(canvas).toHaveAttribute("data-particles", "1600,11,600");
    await expect(canvas).toHaveAttribute("data-draw-calls", "4");
    await page.locator("#loader-overlay").waitFor({ state: "detached" });

    const screenshotPath = path.join(REFERENCE_DIR, "test-actual.png");
    await canvas.screenshot({ path: screenshotPath });
    const full = compareImages(screenshotPath, GOLDEN_REF);
    await attachCompareArtifacts(testInfo, screenshotPath, GOLDEN_REF, REFERENCE_DIR);
    expect(full.mad, `Full image MAD should be ≤ ${sceneConfig.maxMad}`).toBeLessThanOrEqual(sceneConfig.maxMad);
});
