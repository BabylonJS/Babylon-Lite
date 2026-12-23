import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupTempDirs, ensureLibBuilt, LIB_ENTRY, runRollup } from "./bundler-harness.js";

afterAll(cleanupTempDirs);
beforeAll(ensureLibBuilt);

describe("SSR root export and opt-in tree shaking", () => {
    it("retains no SSR runtime for ordinary PBR and geometry consumers", async () => {
        const result = await runRollup({
            entrySource: `import { createPbrMaterial, createGeometryRendererTask } from ${JSON.stringify(LIB_ENTRY)};
console.log(createPbrMaterial, createGeometryRendererTask);`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.significantWarnings).toEqual([]);
        expect(result.code).not.toContain("ssrCellExit");
        expect(result.code).not.toContain("ssrFragment");
        expect(result.code).not.toContain("createScreenSpaceReflectionTask");
        expect(result.code).not.toContain("prefilterMain");
        expect(result.code).not.toContain("compositeFragment");
        expect(result.code).not.toContain("ssrLinearColor");
    });

    it("keeps the tracing implementation when imported through the root entry", async () => {
        const result = await runRollup({
            entrySource: `import { createScreenSpaceReflectionTask } from ${JSON.stringify(LIB_ENTRY)};
console.log(createScreenSpaceReflectionTask);`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.significantWarnings).toEqual([]);
        expect(result.code).toContain("ssrCellExit");
        expect(result.code).toContain("ssrFragment");
        expect(result.code).toContain("createScreenSpaceReflectionTask");
        expect(result.code).not.toContain("ssFusedGiFilter");
        expect(result.code).not.toContain("ssTangentPlaneClearance");
        // Its inputs are separate opt-in features: the depth pyramid, the source mips and the prefiltered environment; so is
        // half-resolution tracing.
        expect(result.code).not.toContain("depth-pyramid-reduce");
        expect(result.code).not.toContain("prefilterMain");
        expect(result.code).not.toContain("ssrUpsampleFragment");
        expect(result.code).not.toContain("compositeFragment");
    });

    it("keeps the PBR composite and its geometry output only when imported", async () => {
        const result = await runRollup({
            entrySource: `import { createGeometryRendererTask, createScreenSpaceReflectionCompositeTask, createEnvironmentSpecularTextureDescription } from ${JSON.stringify(LIB_ENTRY)};
console.log(createGeometryRendererTask, createScreenSpaceReflectionCompositeTask, createEnvironmentSpecularTextureDescription);`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.significantWarnings).toEqual([]);
        expect(result.code).toContain("compositeFragment");
        expect(result.code).toContain("ssrLinearColor");
        expect(result.code).not.toContain("ssrCellExit");
    });

    it("keeps the reduced-resolution upsample only when imported", async () => {
        const result = await runRollup({
            entrySource: `import { createScreenSpaceReflectionTask, enableScreenSpaceReflectionReducedResolution } from ${JSON.stringify(LIB_ENTRY)};
console.log(createScreenSpaceReflectionTask, enableScreenSpaceReflectionReducedResolution);`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.significantWarnings).toEqual([]);
        expect(result.code).toContain("ssrUpsampleFragment");
        expect(result.code).toContain("ssrFragment");
    });

    it("keeps the cube prefilter only when imported", async () => {
        const result = await runRollup({
            entrySource: `import { prefilterCubeTexture } from ${JSON.stringify(LIB_ENTRY)};
console.log(prefilterCubeTexture);`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.significantWarnings).toEqual([]);
        expect(result.code).toContain("prefilterMain");
        expect(result.code).not.toContain("ssrCellExit");
    });
});
