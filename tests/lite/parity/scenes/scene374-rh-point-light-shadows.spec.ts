/**
 * Scene 374 — Point Light Shadows (PCF, right-handed) Parity Test
 *
 * Right-handed twin of scene 373: the same scene built with the babylon-lite-rh resolve condition against the
 * right-handed Babylon.js reference. Same assertions as scene 373.
 */
import { test, expect } from "../parity-fixtures";
import { existsSync } from "node:fs";
import * as path from "path";
import { attachCompareArtifacts, compareImages, getSceneConfig } from "../compare-utils";

const sceneConfig = getSceneConfig(374);
const REFERENCE_DIR = path.resolve(__dirname, "../../../../reference/lite/scene374-rh-point-light-shadows");
const GOLDEN_REF = path.join(REFERENCE_DIR, "babylon-ref-golden.png");

test.skip(!!sceneConfig.skipParity, "Scene 374 skipped via skipParity in scene-config.json");

test("Scene 374 — Point Light Shadows (PCF, right-handed) matches Babylon.js reference", async ({ page }, testInfo) => {
    // The committed golden is the Babylon.js ground truth; the test never opens the reference page.
    expect(existsSync(GOLDEN_REF), "Capture babylon-ref-scene374.html before enabling parity").toBe(true);

    const gpuErrors: string[] = [];
    page.on("console", (msg) => {
        if (msg.type() === "error") {
            gpuErrors.push(msg.text());
        }
    });
    page.on("pageerror", (err) => gpuErrors.push(err.message));

    await page.goto("/scene374.html");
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
