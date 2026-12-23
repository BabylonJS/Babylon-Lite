import { describe, expect, it } from "vitest";
import { build } from "esbuild";
import { resolve } from "path";
import { loadSceneConfig, liteGlAlias, measureSceneBundle, repoRoot } from "../../../scripts/bundle-scenes-gl-core";

/**
 * GL bundle-size ceilings — the WebGL analogue of the WebGPU
 * tests/lite/parity/bundle-size.spec.ts. Each GL scene's standalone, tree-shaken,
 * minified @babylonjs/lite-gl bundle must stay within its `maxRawKB` ceiling in
 * scene-config-webgl.json, so accidental growth (e.g. a new import dragging extra
 * code into a scene) fails the build instead of silently shipping.
 *
 * Reuses the exact esbuild measurement the dashboard "Bundle" tab reports
 * (scripts/bundle-scenes-gl-core.ts). Runs in the `gl-build` vitest project,
 * which CI already executes — no separate browser/build step required.
 */
describe("babylon-lite-gl bundle size ceilings", () => {
    const allScenes = loadSceneConfig();
    const scenes = allScenes.filter((s) => s.maxRawKB != null);

    it("every GL scene declares a maxRawKB ceiling", () => {
        const missing = allScenes.filter((s) => s.maxRawKB == null).map((s) => s.slug);
        expect(missing, `scenes missing a maxRawKB ceiling in scene-config-webgl.json: ${missing.join(", ")}`).toEqual([]);
    });

    it("keeps 3D bindings out of byte-stable 2D-only texture bundles", async () => {
        const bundle = async (name: string) =>
            (
                await build({
                    stdin: { contents: `export { ${name} } from "babylon-lite-gl";`, resolveDir: repoRoot, sourcefile: "texture-entry.ts" },
                    bundle: true,
                    minify: true,
                    treeShaking: true,
                    format: "esm",
                    target: "esnext",
                    platform: "browser",
                    legalComments: "none",
                    alias: liteGlAlias,
                    write: false,
                })
            ).outputFiles[0]!;

        // Pre-3D budgets measured with this same esbuild configuration.
        for (const [name, maxBytes] of [
            ["createRawTexture", 1755],
            ["bindTexture", 317],
            ["setEffectTexture", 419],
        ] as const) {
            const output = await bundle(name);
            expect(output.contents.byteLength, `${name} grew beyond its 2D-only budget`).toBeLessThanOrEqual(maxBytes);
            expect(output.text).not.toMatch(/texImage3D|TEXTURE_3D|_boundTextures3D/);
        }
        expect((await bundle("createTexture3DFromPixels")).text).toContain("texImage3D");
    });

    for (const [sceneId, baselineBytes] of [
        [1, 11801],
        [3, 16843],
        [6, 14850],
    ] as const) {
        it(`keeps 2D-only scene${sceneId} within its byte budget`, async () => {
            const result = await build({
                entryPoints: [resolve(repoRoot, `lab/gl/src/scene${sceneId}.ts`)],
                bundle: true,
                minify: true,
                treeShaking: true,
                format: "esm",
                target: "esnext",
                platform: "browser",
                legalComments: "none",
                alias: liteGlAlias,
                write: false,
            });
            expect(result.outputFiles[0]!.contents.byteLength).toBeLessThanOrEqual(baselineBytes);
        });
    }

    async function bundleDrawEntry(name: string): Promise<string> {
        const result = await build({
            stdin: { contents: `export { ${name} } from "babylon-lite-gl";`, resolveDir: repoRoot, sourcefile: "draw-entry.ts" },
            bundle: true,
            minify: true,
            treeShaking: true,
            format: "esm",
            target: "esnext",
            platform: "browser",
            legalComments: "none",
            alias: liteGlAlias,
            write: false,
        });
        return result.outputFiles[0]!.text;
    }

    it("keeps automatic context recovery but drops listener dispatch without subscribers", async () => {
        const engine = await bundleDrawEntry("createGLEngine, disposeGLEngine");
        expect(engine).toContain("webglcontextlost");
        expect(engine).toContain("webglcontextrestored");
        expect(engine).toContain("preventDefault");
        expect(engine).not.toContain("callback threw");
        const subscribed = await bundleDrawEntry("createGLEngine, onContextLost, onContextRestored");
        expect(subscribed).toContain("callback threw");
    });

    it("keeps fullscreen quad allocations out of viewport-only bundles", async () => {
        const viewport = await bundleDrawEntry("setViewport");
        expect(viewport).toContain(".viewport(");
        expect(viewport).not.toMatch(/Float32Array|Uint16Array|bufferData/);
        const fullscreen = await bundleDrawEntry("drawEffect");
        expect(fullscreen).toContain("Float32Array");
        expect(fullscreen).toContain("Uint16Array");
        expect(fullscreen).toContain("drawElements");
    });

    it("keeps handle deletion and element bindings out of vertex-only creation", async () => {
        const vertex = await bundleDrawEntry("createVertexBuffer");
        expect(vertex).toContain("bufferData");
        expect(vertex).not.toMatch(/deleteBuffer|bindVertexArray|boundElementBuffer/);
        const index = await bundleDrawEntry("createIndexBuffer");
        expect(index).toContain("bindVertexArray");
        expect(index).not.toMatch(/deleteBuffer|boundArrayBuffer/);
    });

    it("tree-shakes indexed and non-indexed drawing independently", async () => {
        const indexed = await bundleDrawEntry("drawIndexed");
        expect(indexed).toContain("drawElements");
        expect(indexed).not.toContain("drawArrays");
        const triangles = await bundleDrawEntry("drawTriangles");
        expect(triangles).toContain("drawArrays");
        expect(triangles).not.toMatch(/drawElements|createBuffer|bindBuffer/);
    });

    it("tree-shakes depth and culling independently", async () => {
        const cull = await bundleDrawEntry("setCullState, clearEngine");
        expect(cull).toContain("cullFace(");
        expect(cull).not.toMatch(/depthMask\(|depthFunc\(/);
        const depth = await bundleDrawEntry("setDepthState, clearEngine");
        expect(depth).toContain("depthMask(");
        expect(depth).toContain("depthFunc(");
        expect(depth).not.toContain("cullFace(");
    });

    it("shared stencil consumers do not retain two-sided stencil code", async () => {
        const output = await bundleDrawEntry("setStencilState");
        expect(output).toContain("stencilOp(");
        expect(output).not.toContain("stencilOpSeparate");
        expect(output).not.toContain("invalid face");
        expect(output).not.toContain("Float64Array(52)");
    });

    it("keeps opt-in readiness scheduling out of manual effect bundles", async () => {
        const bundle = async (exports: string) =>
            (
                await build({
                    stdin: { contents: `export { ${exports} } from "babylon-lite-gl";`, resolveDir: repoRoot, sourcefile: "effect-entry.ts" },
                    bundle: true,
                    minify: true,
                    treeShaking: true,
                    format: "esm",
                    target: "esnext",
                    platform: "browser",
                    legalComments: "none",
                    alias: liteGlAlias,
                    write: false,
                })
            ).outputFiles[0]!.text;
        const polling = "createEffect, isEffectReady, getEffectCompilationError";
        expect(await bundle(polling)).not.toContain("onCompiled callback threw");
        const manual = await bundle(`${polling}, executeWhenCompiled`);
        expect(manual).toContain("onCompiled callback threw");
        expect(manual).not.toMatch(/requestAnimationFrame|cancelAnimationFrame|new Promise|addEventListener/);
        const waiting = await bundle("waitForEffect");
        expect(waiting).toContain("requestAnimationFrame");
        expect(waiting).toContain("cancelAnimationFrame");
        expect(waiting).toContain("new Promise");
    });

    it("fails fast on incomplete framebuffers by default", async () => {
        const bundle = async (exports: string) =>
            (
                await build({
                    stdin: { contents: `export { ${exports} } from "babylon-lite-gl";`, resolveDir: repoRoot, sourcefile: "framebuffer-entry.ts" },
                    bundle: true,
                    minify: true,
                    treeShaking: true,
                    format: "esm",
                    target: "esnext",
                    platform: "browser",
                    legalComments: "none",
                    alias: liteGlAlias,
                    write: false,
                })
            ).outputFiles[0]!.text;
        const defaults = await bundle("createGLEngine, createRenderTarget, generateRenderTargetStencil");
        expect(defaults).toContain("checkFramebufferStatus");
        expect(defaults).toContain("framebuffer incomplete");
    });

    it("shares 2D texture allocation without pulling unused upload paths into single-factory bundles", async () => {
        const bundle = async (name: string) =>
            (
                await build({
                    stdin: { contents: `export { ${name} } from "babylon-lite-gl";`, resolveDir: repoRoot, sourcefile: "source-entry.ts" },
                    bundle: true,
                    minify: true,
                    treeShaking: true,
                    format: "esm",
                    target: "esnext",
                    platform: "browser",
                    legalComments: "none",
                    alias: liteGlAlias,
                    write: false,
                })
            ).outputFiles[0]!.text;
        expect(await bundle("createRawTexture")).not.toMatch(/retainSource|source texture dimensions|naturalWidth|videoWidth|displayWidth/);
        const source = await bundle("createTextureFromSource");
        expect(source).toContain("retainSource");
        expect(source).toContain("source texture dimensions");
        expect(source).not.toMatch(/fetch\(|createImageBitmap\(|_dynSource|samplingMode/);
        const mixed = await bundle("createRawTexture, createDynamicTexture, loadTexture2D, createTextureFromSource");
        expect(mixed.match(/\.createTexture\(\)/g)).toHaveLength(1);
        expect(mixed).not.toContain("_dynParamsHandle");
    });

    it("keeps opt-in HTML-in-Canvas textures out of bundles that do not import them", async () => {
        const bundle = async (exports: string) =>
            (
                await build({
                    stdin: { contents: `export { ${exports} } from "babylon-lite-gl";`, resolveDir: repoRoot, sourcefile: "html-in-canvas-entry.ts" },
                    bundle: true,
                    minify: true,
                    treeShaking: true,
                    format: "esm",
                    target: "esnext",
                    platform: "browser",
                    legalComments: "none",
                    alias: liteGlAlias,
                    write: false,
                })
            ).outputFiles[0]!;
        const htmlInCanvas = /texElementSubImage2D|requestPaint|captureElementImage|getElementImageDefaultSize|GLHtmlInCanvasError/;
        for (const exports of [
            "createHtmlElementTexture, updateHtmlElementTexture",
            "createGLEngine, createRawTexture, createSpriteRenderer, renderSprites, disposeTexture, onContextLost, onContextRestored",
        ]) {
            expect((await bundle(exports)).text, exports).not.toMatch(htmlInCanvas);
        }
        const all = await bundle(
            "isHtmlInCanvasSupported, createHtmlInCanvasTexture, createHtmlInCanvasAtlas, setHtmlInCanvasAtlasElement, removeHtmlInCanvasAtlasElement, requestHtmlInCanvasTextureUpdate, whenHtmlInCanvasTextureReady, disposeHtmlInCanvasTexture"
        );
        expect(all.text).toContain("texElementSubImage2D");
        // Measured with this esbuild configuration, including the engine helpers it imports.
        expect(all.contents.byteLength, "HTML-in-Canvas textures grew beyond their budget").toBeLessThanOrEqual(9700);
    });

    it("keeps depth bias out of bundles that do not import it", async () => {
        const bundle = async (exports: string) =>
            (
                await build({
                    stdin: { contents: `export { ${exports} } from "babylon-lite-gl";`, resolveDir: repoRoot, sourcefile: "depth-bias-entry.ts" },
                    bundle: true,
                    minify: true,
                    treeShaking: true,
                    format: "esm",
                    target: "esnext",
                    platform: "browser",
                    legalComments: "none",
                    alias: liteGlAlias,
                    write: false,
                })
            ).outputFiles[0]!;
        const core = "createGLEngine, createEffect, setEffectMatrix, createMeshVao, drawMesh, setDepthState, setCullState, setBlendState, createRawTexture, runRenderLoop";
        const without = await bundle(core);
        expect(without.text).not.toMatch(/polygonOffset|POLYGON_OFFSET_FILL/);
        const withBias = await bundle(`${core}, setDepthBias`);
        expect(withBias.text).toContain("polygonOffset");
        // Measured with this esbuild configuration: the module's own bytes on top of the core set.
        expect(withBias.contents.byteLength - without.contents.byteLength, "depth bias grew beyond its budget").toBeLessThanOrEqual(800);
    });

    it("keeps anisotropic filtering out of bundles that do not import it", async () => {
        const bundle = async (exports: string) =>
            (
                await build({
                    stdin: { contents: `export { ${exports} } from "babylon-lite-gl";`, resolveDir: repoRoot, sourcefile: "anisotropy-entry.ts" },
                    bundle: true,
                    minify: true,
                    treeShaking: true,
                    format: "esm",
                    target: "esnext",
                    platform: "browser",
                    legalComments: "none",
                    alias: liteGlAlias,
                    write: false,
                })
            ).outputFiles[0]!;
        const textures = "createGLEngine, createRawTexture, updateTextureSamplingPreset, updateTextureWrapMode";
        const without = await bundle(textures);
        expect(without.text).not.toContain("EXT_texture_filter_anisotropic");
        const withAnisotropy = await bundle(`${textures}, setTextureAnisotropy`);
        expect(withAnisotropy.text).toContain("EXT_texture_filter_anisotropic");
        // Measured with this esbuild configuration: the module's own bytes on top of the texture set.
        expect(withAnisotropy.contents.byteLength - without.contents.byteLength, "anisotropic filtering grew beyond its budget").toBeLessThanOrEqual(550);
    });
    for (const scene of scenes) {
        it(`scene${scene.id} (${scene.slug}) ≤ ${scene.maxRawKB} KB raw`, async () => {
            const { rawKB, gzipKB } = await measureSceneBundle(scene.id);
            console.log(`  scene${scene.id} (${scene.slug}): ${rawKB} KB raw (ceiling ${scene.maxRawKB} KB) / ${gzipKB} KB gzip`);
            expect(
                rawKB,
                `scene${scene.id} (${scene.slug}) bundle ${rawKB} KB exceeds ceiling ${scene.maxRawKB} KB ` +
                    `(+${(rawKB - scene.maxRawKB!).toFixed(1)} KB over) — trim imports, or if the growth is intentional raise maxRawKB in scene-config-webgl.json`
            ).toBeLessThanOrEqual(scene.maxRawKB!);
        }, 60_000);
    }
});
