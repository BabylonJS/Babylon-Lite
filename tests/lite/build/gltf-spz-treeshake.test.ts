import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupTempDirs, ensureLibBuilt, LIB_ENTRY, runRollup } from "./bundler-harness";

beforeAll(ensureLibBuilt, 300_000);
afterAll(cleanupTempDirs);

describe("glTF SPZ opt-in boundary", () => {
    it("removes the enabler, decoding and WASM adapter from an ordinary glTF consumer", async () => {
        const result = await runRollup({
            entrySource: `import { loadGltf } from ${JSON.stringify(LIB_ENTRY)}; console.log(loadGltf);`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.code).not.toContain("glTF SPZ:");
        expect(result.code).not.toContain("@adobe/spz");
        expect(result.code).not.toContain("loadSpzFromBuffer");
        expect(result.code).not.toContain("compression_spz");
    });

    it("retains the enabler when explicitly requested", async () => {
        const result = await runRollup({
            entrySource: `import { loadGltf, enableGltfSpzCompression } from ${JSON.stringify(LIB_ENTRY)}; enableGltfSpzCompression(); console.log(loadGltf);`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.code).toContain("compression_spz");
        expect(result.code).toContain("loadSpzFromBuffer");
    });
});
