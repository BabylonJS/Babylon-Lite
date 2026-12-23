// Right-handed twin of scene369-ssr-hillvalley.spec.ts: the same checks against the Babylon.js reference with useRightHandedSystem = true.
/**
 * Scene 370 — Screen-Space Reflections (Hill Valley, right-handed) Parity Test
 *
 * Protects the Hi-Z reflection task's right-handed seams end to end (depth pyramid, mirror tracing, sky-cube fallback through
 * prefilterCubeTexture) against Babylon.js's SSRRenderingPipeline with matching mirror settings.
 *
 * Assertions:
 * - Full image MAD ≤ maxMad
 */
import { test, expect } from "../parity-fixtures";
import * as path from "path";
import { attachCompareArtifacts, captureGolden, compareImages, getSceneConfig, waitForCanvasReady } from "../compare-utils";

const sceneConfig = getSceneConfig(370);
const REFERENCE_DIR = path.resolve(__dirname, "../../../../reference/lite/scene370-rh-ssr-hillvalley");
const GOLDEN_REF = path.join(REFERENCE_DIR, "babylon-ref-golden.png");

test.skip(!!sceneConfig.skipParity, "Scene 370 skipped via skipParity in scene-config.json");

test("Scene 370 — Hill Valley screen-space reflections match Babylon.js SSRRenderingPipeline (right-handed)", async ({ page }, testInfo) => {
    test.setTimeout(180_000);

    const browser = page.context().browser()!;
    await captureGolden(browser, { sceneId: 370, timeout: 120_000, settleMs: 5_000 });

    await page.goto("/scene370.html");
    await waitForCanvasReady(page, { timeout: 120_000, label: "Scene 370 Lite" });
    await page.waitForTimeout(500);

    const screenshotPath = path.join(REFERENCE_DIR, "test-actual.png");
    await page.locator("canvas").screenshot({ path: screenshotPath });

    const full = compareImages(screenshotPath, GOLDEN_REF);
    await attachCompareArtifacts(testInfo, screenshotPath, GOLDEN_REF, REFERENCE_DIR);
    console.log(`Full image (${full.totalPixels} px): MAD=${full.mad.toFixed(3)}, within-5=${((100 * full.within5) / full.totalPixels).toFixed(1)}%`);

    expect(full.mad, `Full image MAD should be ≤ ${sceneConfig.maxMad}`).toBeLessThanOrEqual(sceneConfig.maxMad);
});
