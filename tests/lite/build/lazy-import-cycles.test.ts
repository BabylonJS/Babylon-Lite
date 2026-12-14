/**
 * Lazy-import cycle guard for the shipped `build/lib` tree.
 *
 * A module loaded through `import()` must never reach (directly or transitively, through static or lazy
 * imports) the module that lazy-loads it. A static path back makes the lazy chunk look like it keeps its
 * own importer alive. Rolldown (Vite 8) then emits the lazy chunk, plus every chunk that importer lazy-loads, even
 * when the application never reaches that code. The flow-graph block registry did this: an empty
 * scene built with Vite 8 emitted ~150 chunks, 135 of them flow-graph blocks that nothing imported.
 * See https://forum.babylonjs.com/t/lite-something-wrong-with-treeshaking-bundling-with-vite/64889.
 *
 * A lazy path back (two lazy modules loading each other, e.g. the former `scene-rebuild` and
 * `scene-runtime-mesh-build` pair) is reported as a cycle by bundle analyzers and fragments the
 * shared chunks Rolldown emits.
 *
 * Fix a failure by moving what the lazy module needs out of its loader, into a leaf module both can
 * import (e.g. `physics/physics-motion-types.ts`, `scene/scene-runtime-build-hooks.ts`).
 */
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { build, type Rolldown } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { findLazyImportCycles, findOrphanChunks, listJsFiles } from "../../shared/import-graph";
import { BUILD_LIB_DIR, LIB_ENTRY, cleanupTempDirs, ensureLibBuilt, makeTempEntry } from "./bundler-harness";

beforeAll(ensureLibBuilt);
afterAll(cleanupTempDirs);

async function bundle(source: string): Promise<Rolldown.RolldownOutput["output"]> {
    const entry = makeTempEntry(source);
    const result = (await build({
        configFile: false,
        logLevel: "silent",
        root: dirname(entry),
        build: {
            write: false,
            minify: false,
            target: "esnext",
            modulePreload: false,
            rollupOptions: { input: entry },
        },
    })) as Rolldown.RolldownOutput | Rolldown.RolldownOutput[];
    return (Array.isArray(result) ? result[0]! : result).output;
}

describe("@babylonjs/lite lazy-import cycles", () => {
    it("the guard reports lazy and static paths back to a loader, and accepts an acyclic lazy import", () => {
        const dir = mkdtempSync(join(tmpdir(), "lite-cycle-fixture-"));
        try {
            const files: Record<string, string> = {
                "lazy-a.js": 'export const load = () => import("./lazy-b.js");\n',
                "lazy-b.js": 'export const back = () => import("./lazy-a.js");\n',
                "static-loader.js": 'export const load = () => import("./static-target.js");\nexport const shared = 1;\n',
                "static-target.js": 'import { shared } from "./static-loader.js";\nexport const value = shared;\n',
                "acyclic-loader.js": 'export const load = () => import("./acyclic-target.js");\n',
                "acyclic-target.js": "export const value = 1;\n",
                "external-url.js": "export const load = (url) => import(/* webpackIgnore: true */ url);\n",
                "unchecked-url.js": "export const load = (url) => import(url);\n",
            };
            for (const [name, source] of Object.entries(files)) {
                writeFileSync(join(dir, name), source);
            }
            expect(findLazyImportCycles(listJsFiles(dir), dir)).toEqual([
                "lazy-a.js -import()-> lazy-b.js",
                "lazy-b.js -import()-> lazy-a.js",
                "static-loader.js -import()-> static-target.js",
                "unchecked-url.js has an unchecked import(url) (use a string-literal target)",
            ]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("no lazily imported module reaches the module that lazy-loads it", () => {
        // First-party `build/lib` JS, including shared `_chunks` but not bundled vendor runtimes.
        const cycles = findLazyImportCycles(listJsFiles(BUILD_LIB_DIR, ["vendor"]), BUILD_LIB_DIR);
        expect(
            cycles,
            "Each lazily imported module below imports (directly or transitively, statically or lazily) the module " +
                "that lazy-loads it. A static path back makes Rolldown/Vite 8 emit these chunks for apps that never use " +
                "them; a lazy path back is an import cycle. Move what the lazy module needs into a leaf module that both " +
                "can import. An `import()` with a non-literal target cannot be checked; give it a string-literal target.\n" +
                cycles.join("\n")
        ).toEqual([]);
    });

    it("a Vite 8 (Rolldown) build of an empty scene emits only chunks reachable from the entry", async () => {
        const output = await bundle(
            `import { createEngine, createSceneContext, registerScene, startEngine } from ${JSON.stringify(LIB_ENTRY)};\n` +
                `const engine = await createEngine(document.querySelector("canvas"));\n` +
                `const scene = createSceneContext(engine);\n` +
                `await registerScene(scene);\n` +
                `await startEngine(engine);\n`
        );
        const orphans = findOrphanChunks(output);
        const chunkCount = output.filter((o) => o.type === "chunk").length;
        expect(orphans, `Rolldown emitted ${orphans.length} of ${chunkCount} chunks that nothing imports:\n${orphans.join("\n")}`).toEqual([]);
    }, 180_000);

    it("keeps the parented pose context independent of its Havok loader and thin-instance context", async () => {
        const parented = join(BUILD_LIB_DIR, "physics", "havok-parented-bodies.js");
        const output = await bundle(`import { createHavokParentContext } from ${JSON.stringify(parented)};\nconsole.log(createHavokParentContext());\n`);
        const modules = output.flatMap((o) => (o.type === "chunk" ? Object.keys(o.modules) : []));
        expect(modules.some((id) => /[\\/]havok\.js$/.test(id))).toBe(false);
        expect(modules.some((id) => /[\\/]havok-thin-instances\.js$/.test(id))).toBe(false);
    }, 180_000);
});
