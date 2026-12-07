/**
 * Scene 373 — Point Light Shadows (PCF) Parity Test
 *
 * A point light between a ground and two walls; four casters around it throw shadows through every cube face
 * (sphere → left wall, cylinder → back wall, box and block → ground across face seams).
 *
 * Babylon.js has no PCF for point lights: `usePercentageCloserFiltering` falls back to 4-tap Poisson sampling of a
 * distance cube map, while Lite filters each face with the 5×5 PCF kernel of its spot/directional generators. The
 * shadow interiors and every lit pixel match; only the penumbra edges differ, so the per-pixel gate is 98%.
 *
 * Assertions:
 * - No WebGPU validation error (the six face passes render into the same depth array the receivers sample)
 * - Full image MAD ≤ scene-config threshold
 * - ≥98% of pixels within 5 bytes
 */
import { test, expect } from "../parity-fixtures";
import { existsSync } from "node:fs";
import * as path from "path";
import { attachCompareArtifacts, compareImages, getSceneConfig } from "../compare-utils";

const sceneConfig = getSceneConfig(373);
const REFERENCE_DIR = path.resolve(__dirname, "../../../../reference/lite/scene373-point-light-shadows");
const GOLDEN_REF = path.join(REFERENCE_DIR, "babylon-ref-golden.png");

test.skip(!!sceneConfig.skipParity, "Scene 373 skipped via skipParity in scene-config.json");

test("Scene 373 — Point Light Shadows (PCF) matches Babylon.js reference", async ({ page }, testInfo) => {
    // The committed golden is the Babylon.js ground truth; the test never opens the reference page.
    expect(existsSync(GOLDEN_REF), "Capture babylon-ref-scene373.html before enabling parity").toBe(true);

    const gpuErrors: string[] = [];
    page.on("console", (msg) => {
        if (msg.type() === "error") {
            gpuErrors.push(msg.text());
        }
    });
    page.on("pageerror", (err) => gpuErrors.push(err.message));

    await page.goto("/scene373.html");
    await page.waitForFunction(() => document.querySelector("canvas")?.dataset.ready === "true", { timeout: 30_000 });
    await page.waitForTimeout(1000);

    const screenshotPath = path.join(REFERENCE_DIR, "test-actual.png");
    await page.locator("canvas").screenshot({ path: screenshotPath });

    const full = compareImages(screenshotPath, GOLDEN_REF);
    await attachCompareArtifacts(testInfo, screenshotPath, GOLDEN_REF, REFERENCE_DIR);
    console.log(`Full image (${full.totalPixels} px):`);
    console.log(`  MAD: ${full.mad.toFixed(3)}`);
    console.log(`  Exact: ${((100 * full.exactMatch) / full.totalPixels).toFixed(1)}%`);
    console.log(`  ≤5: ${((100 * full.within5) / full.totalPixels).toFixed(1)}%`);

    expect(
        gpuErrors.filter((e) => /destroyed|used in a submit|validation|synchronization scope/i.test(e)),
        "no WebGPU validation errors"
    ).toEqual([]);
    expect(full.mad, `Full image MAD should be ≤ ${sceneConfig.maxMad}`).toBeLessThanOrEqual(sceneConfig.maxMad);
    expect(full.within5 / full.totalPixels, "≥98% within 5 bytes").toBeGreaterThanOrEqual(0.98);
});
