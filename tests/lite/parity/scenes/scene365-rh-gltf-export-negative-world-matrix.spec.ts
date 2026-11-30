// Right-handed twin of scene364; Babylon.js uses the same reference image for both variants.
import { test } from "../parity-fixtures";
import { getSceneConfig } from "../compare-utils";
import { assertExportParity } from "../export-gltf-parity";

test.skip(!!getSceneConfig(365).skipParity, "Scene 365 skipped via skipParity in scene-config.json");
test("Scene 365 - GLTF Serializer with Negative World Matrix (right handed, twice) matches Babylon.js", async ({ page }, testInfo) => {
    await assertExportParity(page, testInfo, 365, "?iterations=2");
});
