import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupTempDirs, ensureLibBuilt, LIB_ENTRY, runRollup } from "./bundler-harness";

beforeAll(ensureLibBuilt);
afterAll(cleanupTempDirs);

describe("device recovery is opt-in", () => {
    it.each(["startEngine", "runRenderLoop", "createSurfaceRenderTargetTexture, resizeRenderTarget", "getOrCreateSampler"])(
        "excludes recovery implementation from %s",
        async (names) => {
            const result = await runRollup({
                entrySource: `import { ${names} } from ${JSON.stringify(LIB_ENTRY)};\nconsole.log(${names});\n`,
                format: "es",
                minify: false,
            });

            expect(result.errors).toEqual([]);
            expect(result.significantWarnings).toEqual([]);
            expect(result.code).not.toMatch(
                /adoptRenderLoop|_startLoop|_stopLoop|recoverSamplerDescriptor|_decodeTextureSamplerKey|Device-lost recovery failed|restarting rendering/
            );
        }
    );
});
