/**
 * Scene 382 — LWR Physics Parents parity test.
 *
 * Same parented Havok bodies at a 5,000,000-unit offset with floating origin, compared at a fixed physics step against the committed Babylon.js golden.
 */
import { test, expect, acquireReferencePage } from "../parity-fixtures";
import { existsSync } from "node:fs";
import * as path from "path";
import { attachCompareArtifacts, compareImages, getSceneConfig, waitForCanvasReady } from "../compare-utils";

const sceneConfig = getSceneConfig(382);
const REFERENCE_DIR = path.resolve(__dirname, "../../../../reference/lite/scene382-lwr-physics-parents");
const GOLDEN_REF = path.join(REFERENCE_DIR, "babylon-ref-golden.png");
const CAPTURE_FRAME = 100;
const CAPTURE_QUERY = `?captureFrame=${CAPTURE_FRAME}`;

test.skip(!!sceneConfig.skipParity, "Scene 382 skipped via skipParity in scene-config.json");

test("Scene 382 — LWR Physics Parents matches Babylon.js reference", async ({ page }, testInfo) => {
    // The committed golden is the Babylon.js ground truth; the test never opens the reference page.
    expect(existsSync(GOLDEN_REF), "Capture babylon-ref-scene382.html?captureFrame=100 before enabling parity").toBe(true);

    // TEMPORARY golden recapture on CI macOS Chrome: attach the Babylon.js reference capture to the published report. Revert after use.
    {
        const { page: bjsPage, release } = await acquireReferencePage(page.context().browser()!);
        await bjsPage.goto(`/babylon-ref-scene382.html${CAPTURE_QUERY}`);
        await waitForCanvasReady(bjsPage, { timeout: 60_000, label: "Scene 382 BJS reference" });
        await waitForCanvasReady(bjsPage, { timeout: 60_000, label: `Scene 382 BJS reference at frame ${CAPTURE_FRAME}`, flag: "captureReady", pollMs: 100 });
        await bjsPage
            .locator("#loader-overlay")
            .waitFor({ state: "detached", timeout: 10_000 })
            .catch(() => undefined);
        await testInfo.attach("bjs-mac-golden", { body: await bjsPage.locator("canvas").screenshot(), contentType: "image/png" });
        await release();
    }
    await page.goto(`/scene382.html${CAPTURE_QUERY}`);
    await waitForCanvasReady(page, { timeout: 50_000, label: "Scene 382 Lite" });
    await waitForCanvasReady(page, { timeout: 50_000, label: `Scene 382 Lite at frame ${CAPTURE_FRAME}`, flag: "captureReady", pollMs: 100 });

    const screenshotPath = path.join(REFERENCE_DIR, "test-actual.png");
    await page.locator("canvas").screenshot({ path: screenshotPath });

    const full = compareImages(screenshotPath, GOLDEN_REF);
    await attachCompareArtifacts(testInfo, screenshotPath, GOLDEN_REF, REFERENCE_DIR);
    console.log(`Full image at frame ${CAPTURE_FRAME} (${full.totalPixels} px): MAD=${full.mad.toFixed(3)}`);

    expect(full.mad, `Full image MAD should be ≤ ${sceneConfig.maxMad}`).toBeLessThanOrEqual(sceneConfig.maxMad);
});
