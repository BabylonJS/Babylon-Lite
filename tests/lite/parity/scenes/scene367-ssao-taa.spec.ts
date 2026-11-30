import { expect, test } from "../parity-fixtures";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { attachCompareArtifacts, compareImages, getSceneConfig, waitForCanvasReady } from "../compare-utils";

const sceneConfig = getSceneConfig(367);
const referenceDir = path.resolve(__dirname, "../../../../reference/lite/scene367-ssao-taa");
const goldenRef = path.join(referenceDir, "babylon-ref-golden.png");
const viewport = { width: 1280, height: 720 };

test.use({ viewport });

test("Scene 367 - SSAO with TAA compared to the Babylon.js reference", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    expect(existsSync(goldenRef), "Capture the Babylon.js golden before running parity").toBe(true);
    await page.goto("/scene367.html?capture");
    await waitForCanvasReady(page, { timeout: 90_000, label: "Scene 367 Lite" });
    await page.locator("#loader-overlay").waitFor({ state: "detached" });

    const actual = path.join(referenceDir, "test-actual.png");
    await page.locator("#renderCanvas").screenshot({ path: actual, scale: "css" });
    const result = compareImages(actual, goldenRef);
    expect(result.totalPixels, "Compare the full reference canvas, not just the overlapping crop").toBe(viewport.width * viewport.height);
    await attachCompareArtifacts(testInfo, actual, goldenRef, referenceDir);
    expect(result.mad).toBeLessThanOrEqual(sceneConfig.maxMad);
});
