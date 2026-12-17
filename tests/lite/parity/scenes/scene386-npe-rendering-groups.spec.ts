import { test, expect } from "../parity-fixtures";
import { existsSync, readFileSync } from "node:fs";
import * as path from "path";
import { PNG } from "pngjs";
import { attachCompareArtifacts, compareImages, getSceneConfig } from "../compare-utils";

const sceneConfig = getSceneConfig(386);
const REFERENCE_DIR = path.resolve(__dirname, "../../../../reference/lite/scene386-npe-rendering-groups");
const GOLDEN_REF = path.join(REFERENCE_DIR, "babylon-ref-golden.png");

test.skip(!!sceneConfig.skipParity, "Scene 386 skipped via skipParity in scene-config.json");

test("Scene 386 — NPE rendering groups and the draw order between particle systems match the committed Babylon.js golden", async ({ page }, testInfo) => {
    expect(existsSync(GOLDEN_REF), "Capture babylon-ref-scene386.html before enabling parity").toBe(true);
    await page.goto("/scene386.html");
    await page.waitForFunction(() => document.querySelector("canvas")?.dataset.ready === "true", { timeout: 20_000 });
    await page.waitForTimeout(500);

    const screenshotPath = path.join(REFERENCE_DIR, "test-actual.png");
    const screenshot = await page.locator("canvas").screenshot({ path: screenshotPath });

    const full = compareImages(screenshotPath, GOLDEN_REF);
    await attachCompareArtifacts(testInfo, screenshotPath, GOLDEN_REF, REFERENCE_DIR);
    console.log(`Full image MAD=${full.mad.toFixed(3)}`);

    expect(full.mad, `Full image MAD should be ≤ ${sceneConfig.maxMad}`).toBeLessThanOrEqual(sceneConfig.maxMad);

    // The farther group-0 glyph covers the nearer one here. Reversing them changes only 0.0085 full-image
    // MAD but drops this solid interior patch from 64 matching pixels to one.
    const actual = PNG.sync.read(screenshot);
    const golden = PNG.sync.read(readFileSync(GOLDEN_REF));
    expect([actual.width, actual.height]).toEqual([golden.width, golden.height]);
    let matching = 0;
    for (let y = 275; y < 283; y++) {
        for (let x = 665; x < 673; x++) {
            const offset = (y * golden.width + x) * 4;
            if ([0, 1, 2].every((c) => Math.abs(actual.data[offset + c]! - golden.data[offset + c]!) <= 5)) {
                matching++;
            }
        }
    }
    expect(matching, "Most pixels in the group-0 overlap should match Babylon.js list order").toBeGreaterThan(32);
});
