import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dirname, join } from "node:path";
import { build } from "vite";
import { createLiteCodeSplitting } from "../../../scripts/bundle-scenes-core";
import { BUILD_LIB_DIR, cleanupTempDirs, ensureLibBuilt, isExternalRequest, LIB_ENTRY, makeTempEntry, runRollup } from "./bundler-harness";

beforeAll(ensureLibBuilt, 300_000);
afterAll(cleanupTempDirs);

/** Code reachable from the entry through static imports; with `includeDynamic`, lazily imported chunks too. */
async function initialViteCode(source: string, includeDynamic = false): Promise<string> {
    const entry = makeTempEntry(source);
    const result = await build({
        root: dirname(entry),
        configFile: false,
        publicDir: false,
        logLevel: "silent",
        build: {
            target: "esnext",
            write: false,
            minify: false,
            modulePreload: false,
            rolldownOptions: {
                input: entry,
                external: isExternalRequest,
                output: { format: "es", codeSplitting: createLiteCodeSplitting() },
            },
        },
    });
    if (Array.isArray(result) || !("output" in result)) {
        throw new Error("Expected one in-memory Vite bundle.");
    }
    const initial = result.output.find((chunk) => chunk.type === "chunk" && chunk.isEntry);
    if (!initial || initial.type !== "chunk") {
        throw new Error("Vite did not emit the engine entry chunk.");
    }
    const chunks = new Map(result.output.filter((chunk) => chunk.type === "chunk").map((chunk) => [chunk.fileName, chunk] as const));
    const pending = [initial];
    const visited = new Set<string>();
    let initialCode = "";
    while (pending.length) {
        const chunk = pending.pop()!;
        if (visited.has(chunk.fileName)) {
            continue;
        }
        visited.add(chunk.fileName);
        initialCode += chunk.code;
        for (const imported of includeDynamic ? [...chunk.imports, ...chunk.dynamicImports] : chunk.imports) {
            const dependency = chunks.get(imported);
            if (dependency) {
                pending.push(dependency);
            }
        }
    }
    return initialCode;
}

describe("rendering opt-in boundaries", () => {
    it("keeps bounded fog-volume implementation out of legacy fog and plain volume data", async () => {
        const plain = await initialViteCode(`import { enableVolumetricFog } from ${JSON.stringify(LIB_ENTRY)}; console.log(enableVolumetricFog);`);
        expect(plain).not.toContain("fogVolumeDensityAt");
        expect(plain).not.toContain("projectFogVolume");
        const data = await initialViteCode(`import { createFogVolume } from ${JSON.stringify(LIB_ENTRY)}; console.log(createFogVolume);`);
        expect(data).not.toContain("fogVolumeDensityAt");
        expect(data).not.toContain("fog-selected-lights");
        const integrated = await initialViteCode(`import { enableVolumetricFogVolumes } from ${JSON.stringify(LIB_ENTRY)}; console.log(enableVolumetricFogVolumes);`);
        expect(integrated).toContain("fogVolumeDensityAt");
    });

    it("keeps selected and clustered fog-light code isolated until explicitly imported", async () => {
        const plain = await initialViteCode(`import { enableVolumetricFog } from ${JSON.stringify(LIB_ENTRY)}; console.log(enableVolumetricFog);`);
        expect(plain).not.toContain("fog-selected-lights");
        expect(plain).not.toContain("enableVolumetricFogLights");
        expect(plain).not.toContain("fog-cluster-control");
        const selected = await initialViteCode(`import { enableVolumetricFogLights } from ${JSON.stringify(LIB_ENTRY)}; console.log(enableVolumetricFogLights);`);
        expect(selected).toContain("fog-selected-lights");
        expect(selected).not.toContain("fog-cluster-control");
        const clustered = await initialViteCode(
            `import { enableVolumetricFogClusteredLights } from ${JSON.stringify(LIB_ENTRY)}; console.log(enableVolumetricFogClusteredLights);`
        );
        expect(clustered).toContain("fog-cluster-control");
    });

    it("keeps task-owned fog resources and material binding work out of ordinary PBR", async () => {
        const code = await initialViteCode(`import { buildPbrRenderables } from ${JSON.stringify(join(BUILD_LIB_DIR, "material", "pbr", "pbr-renderable.js"))};
console.log(buildPbrRenderables);`);
        expect(code).not.toContain("volumetric-fog-surface");
        expect(code).not.toContain("fog-surface-control");
        expect(code).not.toContain("_prepareBindGroup");
        expect(code).not.toContain("_resolvePbrTaskExtension");
    });

    it("keeps fog out of every chunk the ordinary PBR path can load lazily", async () => {
        // Material preparation resolves shader modules through dynamic imports; none of them may pull fog code in.
        const source = `import { buildPbrRenderables } from ${JSON.stringify(join(BUILD_LIB_DIR, "material", "pbr", "pbr-renderable.js"))};
console.log(buildPbrRenderables);`;
        const code = await initialViteCode(source, true);
        // The lazy graph must really be traversed: it is larger than the static one.
        expect(code.length).toBeGreaterThan((await initialViteCode(source)).length);
        expect(code).not.toContain("volumetric-fog-surface");
        expect(code).not.toContain("fog-surface-control");
        expect(code).not.toContain("fogVolumeDensityAt");
        expect(code).not.toContain("fog-selected-lights");
    });

    it.each([false, true])("retains the custom post-process adapter only when requested (%s)", async (custom) => {
        const result = await runRollup({
            entrySource: `export { ${custom ? "createCustomPostProcessTask" : "createBlackAndWhitePostProcessTask"} } from ${JSON.stringify(LIB_ENTRY)};`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.significantWarnings).toEqual([]);
        expect(result.code.includes("function createCustomPostProcessTask")).toBe(custom);
    });

    it("emits identical built-in post-process code when the custom adapter is imported but unused", async () => {
        const source = `export { createBlackAndWhitePostProcessTask } from ${JSON.stringify(LIB_ENTRY)};`;
        const baseline = await runRollup({ entrySource: source, format: "es", minify: false });
        const unused = await runRollup({
            entrySource: `import { createCustomPostProcessTask } from ${JSON.stringify(LIB_ENTRY)}; ${source}`,
            format: "es",
            minify: false,
        });
        expect(baseline.errors).toEqual([]);
        expect(unused.errors).toEqual([]);
        expect(unused.code).toBe(baseline.code);
    });

    it.each([false, true])("retains hidden ShaderMaterial policy only with its explicit enabler (%s)", async (enabled) => {
        const code = await initialViteCode(`import { createShaderMaterial${enabled ? ", enableShaderMaterialVisiblePacketUpdates" : ""} } from ${JSON.stringify(LIB_ENTRY)};
console.log(createShaderMaterial${enabled ? ", enableShaderMaterialVisiblePacketUpdates" : ""});`);
        expect(code.includes("function enableShaderMaterialVisiblePacketUpdates")).toBe(enabled);
        expect(code.includes("function isHidden")).toBe(enabled);
    });

    it("emits byte-identical code when the visible-packet enabler is imported but unused", async () => {
        const source = `import { createShaderMaterial } from ${JSON.stringify(LIB_ENTRY)}; console.log(createShaderMaterial);`;
        const baseline = await runRollup({ entrySource: source, format: "es", minify: false });
        const unused = await runRollup({
            entrySource: `import { enableShaderMaterialVisiblePacketUpdates } from ${JSON.stringify(LIB_ENTRY)}; ${source}`,
            format: "es",
            minify: false,
        });
        expect(baseline.errors).toEqual([]);
        expect(unused.errors).toEqual([]);
        expect(unused.code).toBe(baseline.code);
    });

    it.each([false, true])("keeps Node implementations out of storage-only Shader graphs (%s)", async (node) => {
        const code = await initialViteCode(`import { createMeshFromStorageBuffer, createShaderMaterial } from ${JSON.stringify(LIB_ENTRY)};
${
    node
        ? `import { compileNodePipeline } from ${JSON.stringify(join(BUILD_LIB_DIR, "material", "node", "node-pipeline.js"))};
import { buildNodeMeshRenderables } from ${JSON.stringify(join(BUILD_LIB_DIR, "material", "node", "node-renderable.js"))};
console.log(compileNodePipeline, buildNodeMeshRenderables);`
        : ""
}
console.log(createMeshFromStorageBuffer, createShaderMaterial);`);
        expect(code.includes("function compileNodePipeline")).toBe(node);
        expect(code.includes("function groupNodeMeshPackets")).toBe(node);
    });

    it.each([false, true])("keeps retirement out of Vite's initial engine graph unless disposal is requested (%s)", async (dispose) => {
        const initialCode = await initialViteCode(`import { createEngine, startEngine${dispose ? ", disposeEngine" : ""} } from ${JSON.stringify(LIB_ENTRY)};
console.log(createEngine, startEngine${dispose ? ", disposeEngine" : ""});`);
        expect(initialCode.includes("GPU resource retirement failed.")).toBe(dispose);
    });

    it.each([
        ["createEngine, startEngine, createSpriteRenderer, loadSpriteAtlas", false],
        ["acquireTexture", false],
        ["acquireTexture, releaseTexture", true],
    ] as const)("keeps texture release out of acquisition-only Vite graphs: %s", async (imports, retained) => {
        const code = await initialViteCode(`import { ${imports} } from ${JSON.stringify(LIB_ENTRY)}; console.log(${imports});`);
        expect(code.includes("function releaseTexture")).toBe(retained);
    });

    it("keeps pipeline signature keys out of the sprite-only Vite graph", async () => {
        const code = await initialViteCode(`import { createEngine, startEngine, createSpriteRenderer, loadSpriteAtlas } from ${JSON.stringify(LIB_ENTRY)};
console.log(createEngine, startEngine, createSpriteRenderer, loadSpriteAtlas);`);
        expect(code).not.toContain("function targetSignatureKey");
    });

    it.each([
        ["createEngine, startEngine, createSpriteRenderer, loadSpriteAtlas", false],
        ["getOrCreateSampler", true],
    ] as const)("loads comparison/LOD sampler normalization only for the general API: %s", async (imports, retained) => {
        const code = await initialViteCode(`import { ${imports} } from ${JSON.stringify(LIB_ENTRY)}; console.log(${imports});`);
        expect(code.includes("descriptor.compare")).toBe(retained);
        expect(code.includes("descriptor.lodMinClamp")).toBe(retained);
        expect(code.includes("descriptor.lodMaxClamp")).toBe(retained);
    });

    it.each([
        [["material", "standard", "standard-renderable.js"], "buildStandardMeshRenderables", false],
        [["material", "pbr", "pbr-renderable.js"], "buildPbrRenderables", false],
        [["shadow", "material-shadow-bindings.js"], "createMaterialShadowBindings", true],
    ] as const)("keeps shadow binding construction behind its receiver feature: %s", async (module, symbol, retained) => {
        const code = await initialViteCode(`import { ${symbol} } from ${JSON.stringify(join(BUILD_LIB_DIR, ...module))}; console.log(${symbol});`);
        expect(code.includes("function createMaterialShadowBindings")).toBe(retained);
        if (!retained) {
            expect(code).not.toContain("standardShadowVariantKey");
        }
    });

    it.each([
        ['format: "rgba8unorm"', false],
        ["format: globalThis.engine.format", false],
        ['format: "rgba8unorm", dFormat: "depth32float"', false],
        ['dFormat: "depth32float"', false],
        ['dFormat: "depth32float"', true],
        ['format: "rgba8unorm", dFormat: "depth32float"', true],
    ] as const)("retains sampled-depth code only when explicitly requested by %s", async (format, sampleDepth) => {
        const result = await runRollup({
            entrySource: `import { createRenderTargetTexture${sampleDepth ? ", withSampledDepthTexture" : ""} } from ${JSON.stringify(LIB_ENTRY)};
console.log(createRenderTargetTexture(globalThis.engine, {
    ${format}, samples: 1, size: { width: 32, height: 32 },
}${sampleDepth ? ", withSampledDepthTexture" : ""}));`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.significantWarnings).toEqual([]);
        expect(result.code.includes("_sampleType")).toBe(sampleDepth);
    });

    it.each([
        ["createEngine, startEngine", "GPU resource retirement failed.", false],
        ["createEngine, disposeEngine", "GPU resource retirement failed.", true],
        ["createSceneContext, removeFromScene", "transactRenderTask", false],
        ["createRenderTask, removeMeshFromTask", "transactRenderTask", false],
        ["createRenderTask, addMeshToTask", "transactRenderTask", true],
        ["createSceneContext, registerScene", "function retireGpuResourceBatch", false],
        ["createRenderTask, removeMeshFromTask", "function retireGpuResourceBatch", false],
        ["createRenderTask, addMeshToTask", "function retireGpuResourceBatch", true],
        ["createSceneContext, createRenderTask, registerScene", "function releaseBatches", false],
        ["createSceneContext, createShaderMaterial, registerScene", "function releaseBatches", true],
        ["createRenderTask, enableRenderTaskMeshRefresh", "transactRenderTask", true],
        ["createRenderTask, registerScene", "prepareTaskRenderables", false],
        ["createRenderTask, registerScene, enableAsyncShaderPipelineCompilation", "prepareTaskRenderables", true],
        ["createRenderTargetTexture, cloneTexture2D", "_resizeCallbacks", false],
        ["createSurfaceRenderTargetTexture, onRenderTargetTextureResize", "_resizeCallbacks", true],
        ["createRenderTargetTexture, cloneTexture2D", "RenderTargetTexture resize callbacks failed.", false],
        ["createSurfaceRenderTargetTexture, onRenderTargetTextureResize", "RenderTargetTexture resize callbacks failed.", true],
        ["createRenderTarget, createRenderTask", "function createMipMappedRenderTarget", false],
        ["createRenderTarget, createRenderTask", "function createClearTextureTask", false],
        ["createRenderTarget, createRenderTask", "function createGenerateMipMapsTask", false],
        ["createClearTextureTask", "function createClearTextureTask", true],
        ["createClearTextureTask", "function prepareMipmaps", false],
        ["createGenerateMipMapsTask", "function prepareMipmaps", true],
        ["createGenerateMipMapsTask", "function createMipMappedRenderTarget", false],
        ["createGenerateMipMapsTask", "function prepareTentMipmaps", false],
        ["createGenerateMipMapsTask, tentMipmapFilter", "function prepareTentMipmaps", true],
        ["createMipMappedRenderTarget", "function createMipMappedRenderTarget", true],
    ] as const)("keeps only requested capabilities for %s", async (imports, marker, retained) => {
        const result = await runRollup({
            entrySource: `import { ${imports} } from ${JSON.stringify(LIB_ENTRY)};\nconsole.log(${imports});\n`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.significantWarnings).toEqual([]);
        expect(result.code.includes(marker)).toBe(retained);
    });

    it.each([
        ["createRenderTask", false],
        ["createMipMappedRenderTarget", true],
    ] as const)("retains render-target mip allocation only for %s", async (imports, retained) => {
        const result = await runRollup({
            entrySource: `import { ${imports} } from ${JSON.stringify(LIB_ENTRY)};\nconsole.log(${imports});\n`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.significantWarnings).toEqual([]);
        expect(result.code.includes("mipLevelCount")).toBe(retained);
    });

    it.each([
        ["createComputeShader, createComputeDispatch", false],
        ["createComputeImmediateShader, setComputeDispatchImmediates", true],
    ] as const)("keeps compute immediate-data support opt-in: %s", async (imports, retained) => {
        const result = await runRollup({
            entrySource: `import { ${imports} } from ${JSON.stringify(LIB_ENTRY)};\nconsole.log(${imports});\n`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.significantWarnings).toEqual([]);
        expect(result.code.includes("immediate_address_space")).toBe(retained);
    });

    it.each([
        ["createEngine", false],
        ["createEngineWithFeatures", true],
    ] as const)("keeps explicit device-feature validation opt-in: %s", async (imports, retained) => {
        const result = await runRollup({
            entrySource: `import { ${imports} } from ${JSON.stringify(LIB_ENTRY)};\nconsole.log(${imports});\n`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.significantWarnings).toEqual([]);
        expect(result.code.includes("function createEngineWithFeatures")).toBe(retained);
        expect(result.code.includes("_installDeviceFeaturesResolver")).toBe(retained);
    });

    it("keeps device-only bootstrap independent of engine and surface initialization", async () => {
        const result = await runRollup({
            entrySource: `import { createDevice } from ${JSON.stringify(LIB_ENTRY)};\nvoid createDevice();\n`,
            format: "es",
            minify: false,
        });
        expect(result.errors).toEqual([]);
        expect(result.significantWarnings).toEqual([]);
        expect(result.code).toContain("requestAdapter");
        expect(result.code).toContain("requestDevice");
        expect(result.code).not.toContain("getContext");
        expect(result.code).not.toContain("getPreferredCanvasFormat");
        expect(result.code).not.toContain("requestAnimationFrame");
        expect(result.code).not.toContain("GPU resource retirement failed.");
    });
});
