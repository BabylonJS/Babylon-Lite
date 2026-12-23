import * as path from "path";
import { test, expect } from "../parity-fixtures";
import { attachCompareArtifacts, compareImages, getSceneConfig } from "../compare-utils";

const sceneConfig = getSceneConfig(389);
const REFERENCE_DIR = path.resolve(__dirname, "../../../../reference/lite", sceneConfig.slug);
const GOLDEN_REF = path.join(REFERENCE_DIR, "babylon-ref-golden.png");

test.skip(!!sceneConfig.skipParity, "Scene 389 skipped via skipParity in scene-config.json");

test("Scene 389 — NPE onStart and onEnd bursts stay at the emitter's start and stop positions", async ({ page }, testInfo) => {
    await page.goto("/scene389.html?seekTime=1");
    const canvas = page.locator("canvas");
    await expect(canvas).toHaveAttribute("data-ready", "true", { timeout: 20_000 });
    await expect(canvas).toHaveAttribute("data-animation-frozen", "true");
    await expect(canvas).toHaveAttribute("data-bursts", "2");
    // Trail, two inactive templates, then the start and end clones in firing order.
    await expect(canvas).toHaveAttribute("data-particles", "80,0,0,160,120");
    await page.locator("#loader-overlay").waitFor({ state: "detached" });

    const screenshotPath = path.join(REFERENCE_DIR, "test-actual.png");
    await canvas.screenshot({ path: screenshotPath });
    const full = compareImages(screenshotPath, GOLDEN_REF);
    await attachCompareArtifacts(testInfo, screenshotPath, GOLDEN_REF, REFERENCE_DIR);
    expect(full.mad, `Full image MAD should be ≤ ${sceneConfig.maxMad}`).toBeLessThanOrEqual(sceneConfig.maxMad);
});
