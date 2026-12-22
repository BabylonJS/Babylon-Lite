/**
 * Bundle Size Regression Tests (Live)
 *
 * Loads each bundle-sceneN.html in a real browser via Playwright, intercepts
 * network responses, and measures only the JS bytes actually fetched at
 * runtime, minus (a) local *-nme.ts graph payload modules and (b) the
 * `text-shaper` shaping library (vendor dep that callers using their own
 * layout pay zero for). Dynamic-import chunks that are never loaded
 * (e.g. animation-group for a static model) are correctly excluded.
 *
 * Requires pre-built bundles in lab/public/bundle/.
 * The Playwright webServer config (playwright.config.ts) starts the dev server
 * automatically.
 *
 * Ceilings are set ~5 KB above baseline to catch regressions while allowing
 * natural growth.  Per-scene ceilings live in scene-config.json (maxRawKB).
 * If lab/public/bundle/master-manifest.json is available, bundle-size increases
 * relative to master are emitted as warnings only; ceilings remain the blocker.
 */
import { test, expect } from "./parity-fixtures";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";

import type { SceneConfig } from "./compare-utils";
import { IGNORED_BUNDLE_MODULE_PATTERN, summarizeRuntimeBundle } from "../../../scripts/bundle-size-accounting";

const CONFIG_PATH = resolve(__dirname, "../../../scene-config.json");
const BUNDLE_INFO_DIR = resolve(__dirname, "../../../lab/public/bundle/bundle-info");
const BUNDLE_MANIFEST_PATH = resolve(__dirname, "../../../lab/public/bundle/manifest.json");
const MASTER_MANIFEST_PATH = resolve(__dirname, "../../../lab/public/bundle/master-manifest.json");
const allScenes: SceneConfig[] = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
/** Scenes whose glTF contains a negative-determinant (mirrored) node — see the primitive-state
 *  assertions at the end of the per-scene test. */
const MIRRORED_NODE_IDS = new Set([168, 257, 266, 269]);
/** Scenes whose glTF draws a non-triangle-list topology, keyed to the value they must retain. */
const EXOTIC_TOPOLOGY_SCENES = new Map([[260, "triangle-strip"]]);

const requestedSceneIds = process.env.BUNDLE_SCENES
    ? process.env.BUNDLE_SCENES.split(",")
          .map((scene) => scene.trim().replace(/^scene/, ""))
          .filter(Boolean)
          .map(Number)
          .filter(Number.isFinite)
    : [];
const selectedScenes = requestedSceneIds.length ? new Set(requestedSceneIds) : null;
const SCENES = allScenes.filter((s) => {
    // Scene 114 opts out because WebGPU's optional "primitive-index" feature
    // changes which picking chunks the browser fetches across machines.
    return (!selectedScenes || selectedScenes.has(s.id)) && !s.skipBundleSize && s.maxRawKB != null;
});

interface BundleInfoModule {
    id: string;
}

interface BundleInfoChunk {
    file: string;
    modules: BundleInfoModule[];
}

function getRuntimeModuleIds(sceneKey: string, runtimeFiles: readonly string[]): string[] {
    const info = JSON.parse(readFileSync(resolve(BUNDLE_INFO_DIR, `${sceneKey}.json`), "utf-8")) as { chunks: BundleInfoChunk[] };
    const loaded = new Set(runtimeFiles);
    return info.chunks.filter((chunk) => loaded.has(chunk.file)).flatMap((chunk) => chunk.modules.map((module) => module.id.replace(/\\/g, "/")));
}

interface BundleManifestEntry {
    rawKB?: number;
    ignoredRawKB?: number;
    runtimeChunks?: string[];
}

type BundleManifest = Record<string, BundleManifestEntry>;

function loadBundleManifest(path: string): BundleManifest | null {
    if (!existsSync(path)) {
        return null;
    }

    return JSON.parse(readFileSync(path, "utf-8")) as BundleManifest;
}

function roundedKB(value: number): number {
    return Math.round(value * 10) / 10;
}

const MASTER_MANIFEST = loadBundleManifest(MASTER_MANIFEST_PATH);
const BUNDLE_MANIFEST = loadBundleManifest(BUNDLE_MANIFEST_PATH);

for (const scene of SCENES) {
    test(`${scene.name} bundle ≤ ${scene.maxRawKB} KB raw`, async ({ page }) => {
        test.setTimeout(90_000);
        const jsPayloads: { url: string; file: string; body: Buffer }[] = [];
        const runtimeFiles: string[] = [];

        // Intercept every JS response served from /bundle/
        const onResponse = (resp: import("@playwright/test").Response): void => {
            const url = resp.url();
            if (url.includes("/bundle/") && url.endsWith(".js") && resp.ok()) {
                runtimeFiles.push(url.split("/").pop()!.split("?")[0]!);
            }
        };
        page.on("response", onResponse);

        // Navigate to the bundle page and wait for the scene to finish rendering
        let readyTimedOut = false;
        try {
            await page.goto(`/bundle-scene${scene.id}.html`, { waitUntil: "domcontentloaded" });
            await page.waitForFunction(
                () => {
                    const canvas = document.querySelector("canvas");
                    return canvas?.dataset.bundleReady === "true" || canvas?.dataset.ready === "true";
                },
                undefined,
                { timeout: 20_000 }
            );
        } catch {
            // Some heavy scenes fetch all runtime JS but do not mark the canvas ready in cloud browsers.
            readyTimedOut = true;
        } finally {
            // Always detach the listener — the page is shared across tests under
            // REUSE_BROWSER, so a leaked listener would accumulate. Do NOT close the
            // page; in default mode Playwright tears it down in fixture teardown.
            page.off("response", onResponse);
        }
        if (readyTimedOut) {
            const sceneKey = `scene${scene.id}`;
            const files = BUNDLE_MANIFEST?.[sceneKey]?.runtimeChunks;
            expect(files, `bundle manifest must contain runtime chunks for ${sceneKey}`).toBeTruthy();
            runtimeFiles.length = 0;
            runtimeFiles.push(...files!);
        }
        for (const file of Array.from(new Set(runtimeFiles))) {
            jsPayloads.push({ url: `/bundle/${file}`, file, body: readFileSync(resolve(__dirname, "../../../lab/public/bundle", file)) });
        }

        // Tally raw + gzipped sizes of all JS that was actually loaded (gzip is informational only).
        // Local serialized NME scene data is ignored so ceilings track runtime code.
        const details: string[] = [];
        for (const { url, body } of jsPayloads) {
            const rawKB = body.length / 1024;
            const file = url.split("/").pop()!;
            details.push(`    ${file}: ${rawKB.toFixed(1)} KB raw`);
        }
        const summary = summarizeRuntimeBundle(jsPayloads, BUNDLE_INFO_DIR, `scene${scene.id}`);
        const sceneKey = `scene${scene.id}`;
        const masterEntry = MASTER_MANIFEST?.[sceneKey];
        // The ceiling check uses THIS build's own accounting (fetched runtime bytes minus
        // its own ignored modules — NME data + bundled vendor WASM/shaping runtimes). The
        // master manifest is used only for the advisory "increased vs master" delta below,
        // never to compute the gated rawKB (pinning ignored bytes to a source-built master
        // would mis-count a build/lib measurement's bundled vendor chunks).
        const ignoredRawKB = summary.ignoredRawBytes / 1024;
        const rawKB = summary.rawBytes / 1024;
        const gzipKB = summary.gzipBytes / 1024;

        console.log(`  ${scene.name}: ${rawKB.toFixed(1)} KB raw (limit: ${scene.maxRawKB} KB), ${gzipKB.toFixed(1)} KB gzip (informational)`);
        const masterRawKB = masterEntry?.rawKB;
        const currentRawKB = roundedKB(rawKB);
        if (masterRawKB != null && currentRawKB > masterRawKB) {
            console.warn(
                `  ⚠ ${scene.name}: bundle increased vs master by ${(currentRawKB - masterRawKB).toFixed(1)} KB raw (${currentRawKB.toFixed(1)} KB vs ${masterRawKB.toFixed(1)} KB)`
            );
        }
        if (summary.ignoredRawBytes > 0) {
            console.log(`  Ignored ${ignoredRawKB.toFixed(1)} KB raw from local ${IGNORED_BUNDLE_MODULE_PATTERN} modules:`);
            for (const module of summary.ignoredModules) {
                console.log(`    ${module.id} (${module.chunk}): ${(module.bytes / 1024).toFixed(1)} KB raw`);
            }
        }
        console.log(`  Files loaded (${jsPayloads.length}):`);
        for (const d of details) {
            console.log(d);
        }

        const loadedFiles = jsPayloads.map((p) => p.file);
        const runtimeModules = getRuntimeModuleIds(`scene${scene.id}`, loadedFiles);

        // MeshLoD is fully opt-in and tree-shaken away: no non-MeshLoD scene may fetch
        // any /mesh-lod/ runtime module or the PBR MeshLoD renderable/compose chunks
        // at runtime (REQ-INT-8, T-22). Emitted-but-never-fetched chunks are fine —
        // this gates on runtime fetches only.
        const meshLoDModules = runtimeModules.filter((id) => /\/mesh-lod\//.test(id) || /\/pbr-mesh-lod-/.test(id));
        expect(meshLoDModules, `${scene.name} must not fetch MeshLoD modules at runtime; found: ${meshLoDModules.join(", ")}`).toEqual([]);
        const meshLoDChunks = loadedFiles.filter((f) => /mesh-lod/.test(f));
        expect(meshLoDChunks, `${scene.name} must not fetch MeshLoD chunks at runtime; found: ${meshLoDChunks.join(", ")}`).toEqual([]);

        expect(rawKB, `raw ${rawKB.toFixed(1)} KB exceeds ceiling ${scene.maxRawKB} KB (+${(rawKB - scene.maxRawKB!).toFixed(1)} KB over)`).toBeLessThanOrEqual(scene.maxRawKB!);

        // Pure-2D ceiling: scenes 50/51 must NOT pull any scene/* code, the depth-hosted
        // sprite renderable wrapper, handle modules, or scene-helpers (scene BGL etc.). Tree-shaking
        // currently strips these from the pure-2D path; a future edit that accidentally
        // pulls them in (e.g. a top-level reference to getSceneBindGroupLayout in
        // sprite-pipeline.ts) must trip this guard rather than silently regressing.
        if (scene.slug === "scene50-sprite-grid" || scene.slug === "scene51-sprite-grid") {
            const forbiddenChunks = /scene-core|scene-camera|scene-node|asset-container|scene-helpers|sprite-renderable|sprite-2d-handle|billboard-/;
            const chunkOffenders = jsPayloads.map((p) => p.url.split("/").pop()!).filter((f) => forbiddenChunks.test(f));
            expect(chunkOffenders, `pure-2D ${scene.slug} must not load scene/* chunks; found: ${chunkOffenders.join(", ")}`).toEqual([]);
            const forbiddenModules =
                /\/(scene\/scene-core|scene\/scene-camera|scene\/scene-node|asset-container|render\/scene-helpers|sprite\/sprite-renderable|sprite\/sprite-2d-handle|sprite\/billboard-(sprite|scene|renderable|pipeline|sprite-handle))\.[jt]s$/;
            const moduleOffenders = runtimeModules.filter((id) => forbiddenModules.test(id));
            expect(moduleOffenders, `pure-2D ${scene.slug} must not load scene/* modules; found: ${moduleOffenders.join(", ")}`).toEqual([]);
            if (scene.slug === "scene50-sprite-grid") {
                const optionalBlendOffenders = runtimeModules.filter((id) =>
                    /\/(particle\/(particle-sprite-2d-blend-modes|particle-blend|particle-billboard-renderable|particle-billboard-scene)|sprite\/sprite-custom-shader)\.[jt]s$/.test(
                        id
                    )
                );
                expect(optionalBlendOffenders, `scene50 must not load optional particle Sprite2D blend modules; found: ${optionalBlendOffenders.join(", ")}`).toEqual([]);
                const ySortOffenders = runtimeModules.filter((id) => /\/sprite\/sprite-2d-(?:y-sort(?:-hook)?|handle-y-sort)\.[jt]s$/.test(id));
                expect(ySortOffenders, `scene50 must not load optional Sprite2D Y-sort modules; found: ${ySortOffenders.join(", ")}`).toEqual([]);
            }
        }

        // Scene 52 — HUD on 3D — uses SpriteRenderer for the HUD overlay; the
        // depth-hosted Renderable wrapper (sprite-renderable.js) must NOT be
        // pulled in. If it is, scene52 accidentally used the depth-hosted
        // addToScene path instead of the HUD SpriteRenderer path.
        if (scene.slug === "scene52-hud-on-3d") {
            const offenders = runtimeModules.filter((id) => /\/sprite\/(sprite-renderable|billboard-(sprite|scene|renderable|pipeline))\.[jt]s$/.test(id));
            expect(offenders, `scene52 HUD must not load depth-hosted sprite modules; found: ${offenders.join(", ")}`).toEqual([]);
        }

        // Scene 300 builds an NPE graph but renders it only through the native Sprite2D bridge.
        // Require that bridge and reject the camera-facing billboard / scene registration paths.
        if (scene.slug === "scene300-npe-sprite2d") {
            expect(
                runtimeModules.some((id) => /\/particle\/particle-sprite-2d\.[jt]s$/.test(id)),
                `scene300 MUST include particle-sprite-2d; loaded modules: ${runtimeModules.join(", ")}`
            ).toBe(true);
            expect(
                runtimeModules.some((id) => /\/sprite\/sprite-renderer\.[jt]s$/.test(id)),
                `scene300 MUST include sprite-renderer; loaded modules: ${runtimeModules.join(", ")}`
            ).toBe(true);
            const offenders = runtimeModules.filter((id) =>
                /\/(particle\/(particle-sprite-2d-blend-modes|particle-blend|particle-billboard|particle-billboard-renderable|particle-billboard-scene|particle-scene)|sprite\/(sprite-custom-shader|sprite-renderable|billboard-(sprite|scene|renderable|pipeline)))\.[jt]s$/.test(
                    id
                )
            );
            expect(offenders, `scene300 must not load exact-blend, custom-shader, or 3D sprite paths; found: ${offenders.join(", ")}`).toEqual([]);
        }

        if (scene.slug === "scene301-npe-sprite2d-blend-modes") {
            for (const required of [
                /\/particle\/particle-sprite-2d-blend-modes\.[jt]s$/,
                /\/particle\/particle-blend\.[jt]s$/,
                /\/sprite\/sprite-custom-shader\.[jt]s$/,
                /\/sprite\/sprite-renderer\.[jt]s$/,
            ]) {
                expect(
                    runtimeModules.some((id) => required.test(id)),
                    `scene301 is missing required exact Sprite2D module ${required}; loaded modules: ${runtimeModules.join(", ")}`
                ).toBe(true);
            }
            const offenders = runtimeModules.filter((id) =>
                /\/(particle\/(particle-billboard|particle-billboard-renderable|particle-billboard-scene|particle-scene)|sprite\/(sprite-renderable|billboard-(sprite|scene|renderable|pipeline)))\.[jt]s$/.test(
                    id
                )
            );
            expect(offenders, `scene301 must not load billboard or scene-rendered sprite paths; found: ${offenders.join(", ")}`).toEqual([]);
        }

        if (scene.slug === "scene302-npe-moving-emitter") {
            for (const required of [
                /\/particle\/node\/npe-emitter-provider\.[jt]s$/,
                /\/math\/invert-mat4-to-ref-or-identity\.[jt]s$/,
                /\/particle\/particle-scene\.[jt]s$/,
                /\/particle\/particle-billboard\.[jt]s$/,
                /\/sprite\/billboard-scene\.[jt]s$/,
                /\/sprite\/billboard-renderable\.[jt]s$/,
            ]) {
                expect(
                    runtimeModules.some((id) => required.test(id)),
                    `scene302 is missing required moving-emitter billboard module ${required}; loaded modules: ${runtimeModules.join(", ")}`
                ).toBe(true);
            }
            const offenders = runtimeModules.filter((id) =>
                /\/(math\/invert-mat4|particle\/(particle-(blend|billboard-renderable|billboard-scene|sprite-2d|sprite-2d-blend-modes)|node\/(npe-(blend-modes|graph-plumbing(?:-runtime)?|live-emitter|texture-content)|blocks\/update-(flow-map|noise)-block))|sprite\/(sprite-renderer|sprite-custom-shader|sprite-renderable))\.[jt]s$/.test(
                    id
                )
            );
            expect(offenders, `scene302 must not load graph plumbing, ordinary inversion, flow/noise, exact-blend, or Sprite2D paths; found: ${offenders.join(", ")}`).toEqual([]);
        }

        if (scene.slug === "scene305-npe-teleport") {
            expect(
                runtimeModules.some((id) => /\/particle\/node\/npe-graph-plumbing\.[jt]s$/.test(id)),
                `scene305 is missing the thin graph-plumbing helper; loaded modules: ${runtimeModules.join(", ")}`
            ).toBe(true);
            expect(
                runtimeModules.some((id) => /\/particle\/node\/npe-graph-plumbing-runtime\.[jt]s$/.test(id)),
                `scene305 is missing the heavy graph-plumbing runtime; loaded modules: ${runtimeModules.join(", ")}`
            ).toBe(true);
            expect(
                runtimeModules.some((id) => /\/particle\/node\/blocks\/particle-local-variable-block\.[jt]s$/.test(id)),
                `scene305 is missing the Particle LocalVariable evaluator; loaded modules: ${runtimeModules.join(", ")}`
            ).toBe(true);
            const offenders = runtimeModules.filter((id) =>
                /\/(?:camera\/arc-rotate-controls|particle\/(?:particle-(?:blend|sprite-2d|sprite-2d-blend-modes)|node\/(?:npe-(?:blend-modes|emitter-provider|texture-content)|blocks\/update-(?:flow-map|noise)-block))|sprite\/(?:sprite-renderer|sprite-custom-shader))\.[jt]s$/.test(
                    id
                )
            );
            expect(offenders, `scene305 must not load camera controls, provider, specialized texture, blend, or Sprite2D modules; found: ${offenders.join(", ")}`).toEqual([]);
        }

        if (scene.slug === "scene303-sprite2d-y-sort") {
            for (const required of [/\/sprite\/sprite-2d-y-sort\.[jt]s$/, /\/sprite\/sprite-renderer\.[jt]s$/, /\/sprite\/picking\/pick-sprite-2d\.[jt]s$/]) {
                expect(
                    runtimeModules.some((id) => required.test(id)),
                    `scene303 is missing required Sprite2D Y-sort module ${required}; loaded modules: ${runtimeModules.join(", ")}`
                ).toBe(true);
            }
            const offenders = runtimeModules.filter((id) => /\/sprite\/(?:sprite-renderable|billboard-(?:sprite|scene|renderable|pipeline))\.[jt]s$/.test(id));
            expect(offenders, `scene303 must remain pure SpriteRenderer with no depth-hosted or billboard paths; found: ${offenders.join(", ")}`).toEqual([]);
        }

        // Scene 53 — depth-hosted sprites — MUST load sprite-renderable.js
        // (proves the addToScene sprite admission path is active) and MUST load
        // scene-core (it is a real 3D scene, not pure-2D).
        if (scene.slug === "scene53-depth-hosted-sprites") {
            expect(
                runtimeModules.some((id) => /\/sprite\/sprite-renderable\.[jt]s$/.test(id)),
                `scene53 depth-hosted MUST include sprite-renderable; loaded modules: ${runtimeModules.join(", ")}`
            ).toBe(true);
        }

        if (
            scene.slug === "scene54-facing-billboards" ||
            scene.slug === "scene55-billboard-sorting" ||
            scene.slug === "scene56-axis-locked-billboards" ||
            scene.slug === "scene57-cutout-billboards" ||
            scene.slug === "scene59-billboard-animation"
        ) {
            expect(
                runtimeModules.some((id) => /\/sprite\/billboard-renderable\.[jt]s$/.test(id)),
                `${scene.slug} MUST include billboard-renderable; loaded modules: ${runtimeModules.join(", ")}`
            ).toBe(true);
        }

        // Orthographic projection is an opt-in seam: `camera.ts` holds a module-local projector that
        // only `enableOrthographicCamera` installs, so the branch folds away for every perspective-only
        // scene. Guard both directions — no other scene may pull the module in, and the
        // explicitly orthographic scenes must.
        const ORTHO_SCENE_IDS = new Set([187, 268, 311, 312, 330, 355]);
        if (ORTHO_SCENE_IDS.has(scene.id)) {
            expect(
                runtimeModules.some((id) => /\/camera\/orthographic\.[jt]s$/.test(id)),
                `${scene.slug} MUST include the orthographic camera module; loaded modules: ${runtimeModules.join(", ")}`
            ).toBe(true);
        } else {
            const offenders = runtimeModules.filter((id) => /\/(camera\/orthographic|math\/mat4-ortho-lh-to-ref)\.[jt]s$/.test(id));
            expect(offenders, `perspective-only ${scene.slug} must not load orthographic camera modules; found: ${offenders.join(", ")}`).toEqual([]);
        }

        // Mesh-only / non-sprite 3D scenes must NOT pull in any sprite code.
        // List excludes the sprite-using scenes (50-59, the 92-98 custom-shader scenes, and the
        // 117/118 sprite-picking scenes). 60-series are NME demos with no sprites; 1-40 are core 3D.
        // 262/263/264/276/277/280/281/283/284/302/305/359/372/377/378/379/383/385-390 are NPE billboard scenes; 300/301/303 use Sprite2D.
        // 337/338/380/384 are the right-handed twins of the billboard scenes 54, 94, 379, and 383.
        const SPRITE_USING_IDS = new Set([
            50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 92, 93, 94, 95, 96, 97, 98, 117, 118, 205, 206, 262, 263, 264, 276, 277, 280, 281, 283, 284, 300, 301, 302, 303, 305, 337, 338,
            359, 372, 377, 378, 379, 380, 383, 384, 385, 386, 387, 388, 389, 390,
        ]);
        if (!SPRITE_USING_IDS.has(scene.id)) {
            const offenders = runtimeModules.filter((id) => /\/sprite\/.*\.[jt]s$/.test(id));
            expect(offenders, `non-sprite ${scene.slug} must not load sprite modules; found: ${offenders.join(", ")}`).toEqual([]);
        }

        // A scene containing a mirrored (negative-determinant) glTF node must keep the reversed
        // winding in the bytes it actually fetches, and a scene drawing a non-triangle topology must
        // keep that topology. These are TREE-SHAKING regression guards, and they have to live here
        // rather than in a parity spec: both were once installed by importing a module purely for
        // its side effect, and a bundler drops such an import because nothing reads a binding from
        // it. Source builds therefore looked correct while every BUNDLED build rendered these scenes
        // wrong — scene257's mirrored crate black and inside-out, scene260's triangle strip as a
        // single triangle instead of a quad. A parity spec loads the source page and cannot see it.
        // Both values are WebGPU enum strings, so they survive minification verbatim.
        if (MIRRORED_NODE_IDS.has(scene.id)) {
            const hasReversedWinding = jsPayloads.some(({ body }) => body.includes('"cw"'));
            expect(hasReversedWinding, `${scene.slug} contains a mirrored glTF node, so its fetched bundle MUST retain the reversed winding ("cw"); it was tree-shaken away`).toBe(
                true
            );
        }
        const topology = EXOTIC_TOPOLOGY_SCENES.get(scene.id);
        if (topology) {
            const hasTopology = jsPayloads.some(({ body }) => body.includes(`"${topology}"`));
            expect(
                hasTopology,
                `${scene.slug} draws a ${topology}, so its fetched bundle MUST retain that topology; it was tree-shaken away and the mesh renders as a triangle list`
            ).toBe(true);
        }
    });
}
