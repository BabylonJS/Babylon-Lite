import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build, normalizePath, type Plugin } from "vite";
import ts from "typescript";

import { demoOwnsBundleFile } from "../../../scripts/demo-bundle-name";
import { createLiteCodeSplitting, litePackageResolverPlugin, resolveLitePackageSpecifier, terserPropertyManglePlugin } from "../../../scripts/bundle-scenes-core";
import { compareLiteErrorFiles, isDeferredLiteErrorFile, liteErrorPlugin } from "../../../scripts/lite-error-plugin";
import { enumerateLibEntries } from "../../../packages/babylon-lite/vite.config";

const tempDirs: string[] = [];

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("bundle tooling correctness", () => {
    it.each([
        ["controller-only", "character-controller", "createPhysicsCharacterController", /\/math\/compose-mat4\.ts$/],
        [
            "ordinary-teleport-only",
            "havok",
            "setPhysicsBodyTransform",
            /\/(?:physics\/havok-(?:thin-[^/]+|floating-origin|native-pose|parented-(?:bodies|teleport)|region-teleport)|mesh\/thin-instance)\.ts$/,
        ],
        [
            "ordinary-action",
            "havok",
            "createHavokWorld, createPhysicsBody, setPhysicsBodyPrestepType",
            /\/physics\/havok-(?:floating-origin|parented-(?:bodies|teleport)|region-teleport)\.ts$/,
        ],
        [
            "floating-origin-only",
            "havok",
            "createHavokWorld, createPhysicsBody, enableHavokFloatingOrigin, setPhysicsBodyTransform",
            /\/physics\/havok-(?:native-pose|region-teleport|parented-(?:bodies|teleport))\.ts$/,
        ],
    ])("tree-shakes unused physics features in %s builds", async (entry, module, exportName, unusedCode) => {
        const root = resolve("packages/babylon-lite");
        const source = normalizePath(join(root, "src", "physics", `${module}.ts`));
        const result = await build({
            root,
            configFile: false,
            logLevel: "silent",
            plugins: [
                {
                    name: "physics-isolation-build",
                    resolveId: (id) => (id === entry ? `\0${entry}` : undefined),
                    load: (id) => (id === `\0${entry}` ? `export { ${exportName} } from ${JSON.stringify(source)}` : undefined),
                },
            ],
            build: { write: false, sourcemap: "hidden", rollupOptions: { input: entry, preserveEntrySignatures: "strict" } },
        });
        const moduleIds: string[] = [];
        for (const bundle of Array.isArray(result) ? result : [result]) {
            if (!("output" in bundle)) {
                throw new Error("Expected a Vite build, not a watcher");
            }
            for (const output of bundle.output) {
                if (output.type === "chunk") {
                    // The minifier can remove opt-in code after Rollup enumerates the input modules.
                    expect(output.map).toBeTruthy();
                    moduleIds.push(...output.map!.sources.map((id) => normalizePath(resolve(root, "dist", dirname(output.fileName), id))));
                }
            }
        }
        expect(moduleIds).toContain(source);
        expect(moduleIds.filter((id) => unusedCode.test(id))).toEqual([]);
        if (entry === "floating-origin-only") {
            expect(moduleIds).toContain(normalizePath(join(root, "src", "physics", "havok-floating-origin.ts")));
        } else if (entry === "ordinary-action") {
            expect(moduleIds).toContain(normalizePath(join(root, "src", "physics", "havok-native-pose.ts")));
        }
    });

    it("loads the thin teleport transaction separately and permits opt-out after a failed load", async () => {
        const root = resolve(`.lite-thin-teleport-${randomUUID()}`);
        tempDirs.push(root);
        mkdirSync(root);
        const source = normalizePath(resolve("packages/babylon-lite/src/physics/havok.ts"));
        const input = join(root, "entry.js");
        writeFileSync(input, `export { enableHavokThinInstancePhysics } from ${JSON.stringify(source)};`);
        const outDir = join(root, "out");
        let omittedFile: string | undefined;
        await build({
            root,
            configFile: false,
            logLevel: "silent",
            plugins: [
                {
                    name: "omit-thin-teleport-chunk",
                    generateBundle(_options, bundle) {
                        const chunks = Object.values(bundle).filter((output) => output.type === "chunk");
                        const thin = chunks.find((chunk) => Object.keys(chunk.modules).some((id) => id.endsWith("/havok-thin-instances.ts")));
                        const teleport = chunks.find((chunk) => Object.keys(chunk.modules).some((id) => id.endsWith("/havok-thin-teleport.ts")));
                        expect(thin?.isDynamicEntry).toBe(true);
                        expect(teleport?.isDynamicEntry).toBe(true);
                        expect(teleport).not.toBe(thin);
                        omittedFile = teleport!.fileName;
                        delete bundle[omittedFile];
                    },
                },
            ],
            build: {
                outDir,
                ssr: input,
                rollupOptions: { input, preserveEntrySignatures: "strict", output: { entryFileNames: "entry.mjs", chunkFileNames: "[name]-[hash].mjs" } },
            },
        });
        const entry = (await import(pathToFileURL(join(outDir, "entry.mjs")).href)) as {
            enableHavokThinInstancePhysics(world: { _hknp: object }, options?: { teleport?: boolean }): Promise<void>;
        };
        await expect(entry.enableHavokThinInstancePhysics({ _hknp: {} }, { teleport: false })).resolves.toBeUndefined();
        const world = { _hknp: {} };
        const first = entry.enableHavokThinInstancePhysics(world);
        const second = entry.enableHavokThinInstancePhysics(world, { teleport: false });
        await Promise.all([expect(first).rejects.toThrow(omittedFile!), expect(second).rejects.toThrow(omittedFile!)]);
        await expect(entry.enableHavokThinInstancePhysics(world, { teleport: false })).resolves.toBeUndefined();
    });

    it("appends opt-in diagnostics without renumbering established core or deferred diagnostics", () => {
        const root = resolve(`.lite-error-order-${randomUUID()}`);
        tempDirs.push(root);
        const plugin = liteErrorPlugin(root);
        const transform = plugin.transform as (source: string, id: string) => { code: string };
        const entries: [string, string][] = [];
        const add = (relative: string, message: string) => {
            const file = join(root, relative);
            const source = `throw new Error(${JSON.stringify(message)});`;
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, source);
            const entry: [string, string] = [file, source];
            entries.push(entry);
            return entry;
        };
        const snapshot = () => {
            (plugin.buildStart as () => void)();
            return {
                rewrites: entries.map(([file, source]) => transform(source, file).code),
                table: transform("", join(root, "error-messages.ts"))
                    .code.split("\n")
                    .filter((line) => /^\/\*\d+\*\//.test(line)),
            };
        };
        add("texture/upload.ts", "core texture");
        add("compute/pipeline.ts", "compute");
        add("frame-graph/depth-pyramid.ts", "established opt-in");
        const before = snapshot();
        add("loader-gltf/neural-shader.ts", "neural");
        const withNeural = snapshot();
        add("texture/read-texture-pixels.ts", "readback");
        const withReadback = snapshot();
        add("physics/havok-native-pose.ts", "native pose");
        const withNativePose = snapshot();
        const thinTeleport = add("physics/havok-thin-teleport.ts", "thin teleport rollback");
        const withThinTeleport = snapshot();
        thinTeleport[1] += '\nthrow new Error("recoverable thin teleport rejection");';
        writeFileSync(...thinTeleport);
        const withRecoverableRejection = snapshot();
        add("physics/havok-thin-teleport-disabled.ts", "thin teleport disabled");
        const withDisabledTeleport = snapshot();
        add("physics/havok-parented-teleport.ts", "floating-origin teleport rollback");
        const withFloatingOriginRollback = snapshot();
        add("physics/havok-thin-creation-error.ts", "thin creation rejection");
        const withThinCreationRejection = snapshot();

        expect(before.table).toHaveLength(3);
        expect(withNeural.table).toEqual([...before.table, '/*3*/ () => "neural",']);
        expect(withNeural.rewrites.slice(0, 3)).toEqual(before.rewrites);
        expect(withReadback.table).toEqual([...withNeural.table, '/*4*/ () => "readback",']);
        expect(withReadback.rewrites.slice(0, 4)).toEqual(withNeural.rewrites);
        expect(withNativePose.table).toEqual([...withReadback.table, '/*5*/ () => "native pose",']);
        expect(withNativePose.rewrites.slice(0, 5)).toEqual(withReadback.rewrites);
        expect(withThinTeleport.table).toEqual([...withNativePose.table, '/*6*/ () => "thin teleport rollback",']);
        expect(withThinTeleport.rewrites.slice(0, 6)).toEqual(withNativePose.rewrites);
        expect(withRecoverableRejection.table).toEqual([...withThinTeleport.table, '/*7*/ () => "recoverable thin teleport rejection",']);
        expect(withRecoverableRejection.rewrites.slice(0, 6)).toEqual(withThinTeleport.rewrites.slice(0, 6));
        expect(withRecoverableRejection.rewrites[6]).toContain(withThinTeleport.rewrites[6]);
        expect(withDisabledTeleport.table).toEqual([...withRecoverableRejection.table, '/*8*/ () => "thin teleport disabled",']);
        expect(withDisabledTeleport.rewrites.slice(0, 7)).toEqual(withRecoverableRejection.rewrites);
        expect(withFloatingOriginRollback.table).toEqual([...withDisabledTeleport.table, '/*9*/ () => "floating-origin teleport rollback",']);
        expect(withFloatingOriginRollback.rewrites.slice(0, -1)).toEqual(withDisabledTeleport.rewrites);
        expect(withThinCreationRejection.table).toEqual([...withFloatingOriginRollback.table, '/*10*/ () => "thin creation rejection",']);
        expect(withThinCreationRejection.rewrites.slice(0, -1)).toEqual(withFloatingOriginRollback.rewrites);
    });

    it("keeps short ESM export names without aliases or binding collisions", async () => {
        const root = mkdtempSync(join(tmpdir(), "lite-mangle-export-bindings-"));
        tempDirs.push(root);
        const outDir = join(root, "out");
        writeFileSync(
            join(root, "entry.js"),
            `
import { amount } from "./value.js";
const x = amount + 1;
const y = amount + 2;
const reservedExport = amount + 3;
function calculate() { const z = 2; return x * 100 + y * z; }
export { x as a, y as b, calculate as c, calculate as alias, reservedExport as if };
`
        );
        writeFileSync(join(root, "value.js"), "export const amount = globalThis.Number('40');");
        await build({
            root,
            configFile: false,
            publicDir: false,
            logLevel: "silent",
            plugins: [terserPropertyManglePlugin()],
            build: {
                outDir,
                minify: false,
                rollupOptions: {
                    input: join(root, "entry.js"),
                    preserveEntrySignatures: "strict",
                    output: { format: "es", entryFileNames: "entry.mjs" },
                },
            },
        });
        const entry = (await import(pathToFileURL(join(outDir, "entry.mjs")).href)) as { a: number; b: number; if: number; c(): number; alias(): number };
        expect([entry.a, entry.b, entry.c(), entry.alias(), entry.if]).toEqual([41, 42, 4184, 4184, 43]);
        const source = ts.createSourceFile("entry.mjs", readFileSync(join(outDir, "entry.mjs"), "utf8"), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
        const exports = source.statements
            .filter(ts.isExportDeclaration)
            .flatMap((statement) => (statement.exportClause && ts.isNamedExports(statement.exportClause) ? statement.exportClause.elements : []));
        for (const name of ["a", "b", "c"]) {
            const exported = exports.find((item) => item.name.text === name);
            expect(exported).toBeDefined();
            expect(exported!.propertyName).toBeUndefined();
        }
    });

    it("appends optional SSAO library entries without reordering established module traversal", () => {
        const keys = Object.keys(enumerateLibEntries());
        expect(keys.filter((key) => key.startsWith("post-process/ssao") && !key.startsWith("post-process/ssao/"))).toEqual(["post-process/ssao"]);
        expect(keys).toContain("post-process/ssao/ssao-temporal");
        expect(keys).toContain("post-process/ssao/ssao-taa");
        const established = ["material/standard/standard-renderable", "material/standard/standard-pipeline", "shader/fragments/skeleton-fragment", "xr/xr-teleport"];
        for (const key of established) expect(keys).toContain(key);
        const lastEstablished = Math.max(...established.map((key) => keys.indexOf(key)));
        const optional = [
            "post-process/glow",
            "material/glow/glow-source",
            "material/glow/glow-material",
            "material/glow/glow-merge",
            "material/glow/glow-node",
            "frame-graph/enable-geometry-velocity",
            "material/geometry-deformation-hooks",
            "material/geometry-deformation-velocity",
            "material/pbr/pbr-binding-decorator",
            "material/pbr/pbr-diffuse-occlusion",
            "material/pbr/pbr-geometry-velocity",
            "material/pbr/pbr-geometry-velocity-hooks",
            "material/plugin/dynamic-pbr-bindings",
            "material/plugin/pbr-plugin-decorator",
            "material/plugin/pbr-plugin-passes",
            "shader/binding-extension",
            "shader/read-only-storage-binding",
            "math/invert-mat4-to-ref",
            "render/draw-binding-lifecycle",
            ...keys.filter((key) => key.startsWith("post-process/ssao")),
        ];
        expect(optional.length).toBeGreaterThan(10);
        for (const key of optional) {
            expect(keys.indexOf(key), `${key} must not change the traversal/import order of ordinary modules`).toBeGreaterThan(lastEstablished);
        }
    });

    it("assigns optional accessibility error codes after core errors", () => {
        const root = join(tmpdir(), "lite-error-order");
        const core = join(root, "scene/scene-core.ts");
        const compute = join(root, "compute/compute-binding.ts");
        const tree = join(root, "accessibility/accessibility-tree.ts");
        const twin = join(root, "accessibility/scene-html-twin.ts");
        const sceneChange = join(root, "scene/scene-change.ts");

        expect(isDeferredLiteErrorFile(root, compute)).toBe(true);
        expect(isDeferredLiteErrorFile(root, tree)).toBe(true);
        expect(isDeferredLiteErrorFile(root, twin)).toBe(true);
        expect(isDeferredLiteErrorFile(root, sceneChange)).toBe(true);
        expect(isDeferredLiteErrorFile(root, core)).toBe(false);
        expect([tree, core, twin, sceneChange, compute].sort((a, b) => compareLiteErrorFiles(root, a, b))).toEqual([core, compute, tree, twin, sceneChange]);
        for (const relative of [
            "frame-graph/enable-geometry-velocity.ts",
            "post-process/ssao.ts",
            "material/geometry-deformation-velocity.ts",
            "material/pbr/pbr-geometry-velocity.ts",
            "material/plugin/dynamic-pbr-bindings.ts",
        ]) {
            const optional = join(root, relative);
            expect(isDeferredLiteErrorFile(root, optional)).toBe(true);
            expect(compareLiteErrorFiles(root, sceneChange, optional)).toBeLessThan(0);
            // A later opt-in feature never renumbers an established one, whatever its path.
            for (const glow of ["material/glow/glow-material.ts", "post-process/glow.ts"]) {
                expect(compareLiteErrorFiles(root, optional, join(root, glow))).toBeLessThan(0);
            }
        }
    });

    it("assigns the TAA integration error codes after existing SSAO and glow codes", () => {
        const root = join(tmpdir(), "lite-error-order");
        for (const relative of ["post-process/taa-geometry.ts", "post-process/ssao/ssao-taa.ts"]) {
            const integration = join(root, relative);
            expect(isDeferredLiteErrorFile(root, integration)).toBe(true);
            for (const established of ["post-process/ssao/ssao-temporal.ts", "material/glow/glow-material.ts", "post-process/glow.ts"]) {
                expect(compareLiteErrorFiles(root, join(root, established), integration)).toBeLessThan(0);
            }
        }
    });

    it("keeps optional physics diagnostics from renumbering existing errors", () => {
        const root = join(tmpdir(), "lite-error-order");
        const text = join(root, "text/font.ts");
        const havok = join(root, "physics/havok.ts");
        const reflection = join(root, "post-process/screen-space-reflection.ts");
        const events = join(root, "physics/havok-events.ts");
        const parented = join(root, "physics/havok-parented-bodies.ts");
        expect([parented, text, events, reflection, havok].sort((a, b) => compareLiteErrorFiles(root, a, b))).toEqual([havok, text, reflection, events, parented]);
    });

    it("keeps neural-only error codes after established deferred tiers", () => {
        const root = join("fixture", "src");
        const existing = join(root, "post-process", "screen-space-reflection.ts");
        for (const relative of ["loader-gltf/neural-texture.ts", "loader-gltf/gltf-ext-neural-texture.ts", "material/pbr/fragments/neural-texture-fragment.ts"]) {
            const neural = join(root, relative);
            expect(isDeferredLiteErrorFile(root, neural)).toBe(true);
            expect(compareLiteErrorFiles(root, existing, neural)).toBeLessThan(0);
        }
    });

    it("keeps direct-submission readback, clear, timestamp and error-capture codes after every established tier", () => {
        const root = join("fixture", "src");
        const established = ["compute/compute-task.ts", "engine/engine.ts", "physics/havok-thin-creation-error.ts", "texture/read-texture-pixels.ts"];
        for (const relative of ["compute/compute-task-readback.ts", "compute/compute-timestamp-task.ts", "compute/storage-buffer-clear-task.ts", "engine/engine-gpu-events.ts"]) {
            const added = join(root, relative);
            expect(isDeferredLiteErrorFile(root, added)).toBe(true);
            for (const existing of established) {
                expect(compareLiteErrorFiles(root, join(root, existing), added)).toBeLessThan(0);
            }
        }
    });

    it("keeps a loaded chunk byte-identical when an unrelated chunk is minified first", async () => {
        const root = mkdtempSync(join(tmpdir(), "lite-mangle-identifiers-"));
        tempDirs.push(root);
        writeFileSync(join(root, "loaded.js"), "const sharedIdentifier=globalThis.value;export function read(){return sharedIdentifier;}");
        writeFileSync(
            join(root, "unloaded.js"),
            "const extraIdentifier=globalThis.extra,sharedIdentifier=globalThis.value;export function other(){return extraIdentifier+sharedIdentifier;}"
        );
        const loadedCode = async (includeUnloaded: boolean): Promise<string> => {
            const input: Record<string, string> = {};
            if (includeUnloaded) {
                input["a-unloaded"] = join(root, "unloaded.js");
            }
            input["z-loaded"] = join(root, "loaded.js");
            const result = await build({
                root,
                configFile: false,
                publicDir: false,
                logLevel: "silent",
                plugins: [
                    {
                        name: "assert-fixture-chunk-order",
                        generateBundle(_options, bundle) {
                            const first = Object.values(bundle).find((chunk) => chunk.type === "chunk");
                            expect(first?.fileName).toBe(includeUnloaded ? "a-unloaded.mjs" : "z-loaded.mjs");
                        },
                    },
                    terserPropertyManglePlugin(),
                ],
                build: {
                    write: false,
                    minify: false,
                    rollupOptions: {
                        input,
                        preserveEntrySignatures: "strict",
                        output: { format: "es", entryFileNames: "[name].mjs" },
                    },
                },
            });
            if (Array.isArray(result) || !("output" in result)) {
                throw new Error("Expected one completed fixture build.");
            }
            const loaded = result.output.find((chunk) => chunk.fileName === "z-loaded.mjs");
            if (!loaded || loaded.type !== "chunk") {
                throw new Error(`The loaded fixture chunk is missing: ${result.output.map((chunk) => chunk.fileName).join(", ")}`);
            }
            return loaded.code;
        };

        expect(await loadedCode(true)).toBe(await loadedCode(false));
    });

    it("shares mangled object properties across independent ESM chunks", async () => {
        const root = mkdtempSync(join(tmpdir(), "lite-mangle-properties-"));
        tempDirs.push(root);
        const outDir = join(root, "out");
        writeFileSync(
            join(root, "entry.js"),
            'export async function run(){const state={_count:40,_extra:2};const feature=await import("./feature.js");return feature.read(state);}'
        );
        writeFileSync(join(root, "feature.js"), "export function read(state){return state._extra*100+state._count;}");

        await build({
            root,
            configFile: false,
            publicDir: false,
            logLevel: "silent",
            plugins: [terserPropertyManglePlugin()],
            build: {
                outDir,
                emptyOutDir: true,
                minify: false,
                rollupOptions: {
                    input: join(root, "entry.js"),
                    preserveEntrySignatures: "strict",
                    output: { format: "es", entryFileNames: "entry.mjs", chunkFileNames: "[name]-[hash].mjs" },
                },
            },
        });

        const entry = (await import(pathToFileURL(join(outDir, "entry.mjs")).href)) as { run(): Promise<number> };
        await expect(entry.run()).resolves.toBe(240);
    });

    it("preserves underscore-prefixed ESM exports referenced through a dynamic-import namespace", async () => {
        const root = mkdtempSync(join(tmpdir(), "lite-mangle-exports-"));
        tempDirs.push(root);
        const outDir = join(root, "out");
        writeFileSync(join(root, "entry.js"), 'export async function run(){const feature=await import("./feature.js");return feature._apply();}');
        writeFileSync(join(root, "feature.js"), "export const _apply=()=>42;");

        await build({
            root,
            configFile: false,
            publicDir: false,
            logLevel: "silent",
            plugins: [terserPropertyManglePlugin()],
            build: {
                outDir,
                emptyOutDir: true,
                minify: "esbuild",
                rollupOptions: {
                    input: join(root, "entry.js"),
                    preserveEntrySignatures: "strict",
                    output: {
                        format: "es",
                        entryFileNames: "entry.mjs",
                        chunkFileNames: "[name]-[hash].mjs",
                    },
                },
            },
        });

        const entry = (await import(`${pathToFileURL(join(outDir, "entry.mjs")).href}?test=${Date.now()}`)) as { run(): Promise<number> };
        await expect(entry.run()).resolves.toBe(42);
    });

    it("assigns prefix-related bundle files to the longest matching demo slug", () => {
        const slugs = ["fluid", "fluid-worker", "racer"];

        expect(demoOwnsBundleFile("fluid-worker-shared-abc123.js", "fluid-worker", slugs)).toBe(true);
        expect(demoOwnsBundleFile("fluid-worker-shared-abc123.js", "fluid", slugs)).toBe(false);
        expect(demoOwnsBundleFile("fluid-old-abc123.js", "fluid", slugs)).toBe(true);
        expect(demoOwnsBundleFile("racer.js", "racer", slugs)).toBe(true);
        expect(demoOwnsBundleFile("racer.js.map", "racer", slugs)).toBe(true);
        expect(demoOwnsBundleFile("unrelated.js", "racer", slugs)).toBe(false);
        expect(demoOwnsBundleFile("fluid.js.map", "fluid", slugs)).toBe(true);
        expect(demoOwnsBundleFile("fluid-worker.js.map", "fluid", slugs)).toBe(false);
        expect(demoOwnsBundleFile("fluid-worker.js.map", "fluid-worker", slugs)).toBe(true);
    });

    it("recognizes support bundle files whose slug is not in the demo config", () => {
        const knownSlugs = ["fluid", "racer", "landing-bg"];

        expect(demoOwnsBundleFile("landing-bg-oldhash.js", "landing-bg", knownSlugs)).toBe(true);
    });

    it("keeps ownership exclusive regardless of which prefix-related demo is being built", () => {
        const knownSlugs = ["landing", "racer", "landing-bg"];

        expect(demoOwnsBundleFile("landing-bg-oldhash.js", "landing-bg", knownSlugs)).toBe(true);
        expect(demoOwnsBundleFile("landing-bg-oldhash.js", "landing", knownSlugs)).toBe(false);
        expect(demoOwnsBundleFile("landing-oldhash.js", "landing", knownSlugs)).toBe(true);
        expect(demoOwnsBundleFile("landing-oldhash.js", "landing-bg", knownSlugs)).toBe(false);
    });

    it("coalesces the initial graph while preserving the text-shaper vendor boundary", async () => {
        const root = mkdtempSync(join(tmpdir(), "lite-rolldown-groups-"));
        tempDirs.push(root);
        mkdirSync(join(root, "text-shaper-runtime"));
        writeFileSync(join(root, "shared.js"), 'export const sharedMarker="shared-marker";');
        writeFileSync(join(root, "initial.js"), 'import {sharedMarker} from "./shared.js"; export const initialMarker="initial-marker-"+sharedMarker;');
        writeFileSync(join(root, "text-shaper-runtime/vendor.js"), 'export const vendorMarker="vendor-marker";');
        writeFileSync(
            join(root, "feature.js"),
            'import {sharedMarker} from "./shared.js"; import {vendorMarker} from "./text-shaper-runtime/vendor.js"; export const lazyMarker="lazy-marker-"+sharedMarker+vendorMarker;'
        );
        writeFileSync(join(root, "entry.js"), 'import {initialMarker} from "./initial.js"; export const initial=initialMarker; export const load=()=>import("./feature.js");');

        const result = (await build({
            root,
            configFile: false,
            publicDir: false,
            logLevel: "silent",
            build: {
                write: false,
                minify: "oxc",
                rolldownOptions: {
                    input: join(root, "entry.js"),
                    preserveEntrySignatures: "allow-extension",
                    output: {
                        format: "es",
                        entryFileNames: "entry.js",
                        chunkFileNames: "[name]-[hash].js",
                        codeSplitting: createLiteCodeSplitting(),
                    },
                },
            },
        })) as unknown as { output: { type: string; fileName: string; code?: string; isEntry?: boolean }[] };

        const chunks = result.output.filter((entry) => entry.type === "chunk");
        const entry = chunks.find((chunk) => chunk.isEntry);
        const textShaper = chunks.find((chunk) => chunk.fileName.startsWith("text-shaper-"));
        expect(chunks).toHaveLength(3);
        expect(entry?.code).toContain("initial-marker-");
        expect(entry?.code).toContain("shared-marker");
        expect(entry?.code).not.toContain("vendor-marker");
        expect(textShaper?.code).toContain("vendor-marker");
    });

    it("resolves root and deep babylon-lite requests to Vite-normalized paths", () => {
        const root = mkdtempSync(join(tmpdir(), "lite-package-resolver-"));
        tempDirs.push(root);
        const sourceDir = join(root, "src");
        const libDir = join(root, "lib");
        const windowsStyleDir = join(root, "windows\\style\\src");
        mkdirSync(join(sourceDir, "shader"), { recursive: true });
        mkdirSync(join(libDir, "shader"), { recursive: true });
        mkdirSync(join(windowsStyleDir, "feature"), { recursive: true });
        writeFileSync(join(sourceDir, "index.ts"), "");
        writeFileSync(join(sourceDir, "shader/wgsl.ts"), "");
        writeFileSync(join(libDir, "index.js"), "");
        writeFileSync(join(libDir, "shader/wgsl.js"), "");
        writeFileSync(join(windowsStyleDir, "index.ts"), "");
        writeFileSync(join(windowsStyleDir, "feature/deep.ts"), "");

        expect(resolveLitePackageSpecifier("babylon-lite", sourceDir)).toBe(normalizePath(join(sourceDir, "index.ts")));
        expect(resolveLitePackageSpecifier("babylon-lite/shader/wgsl.js", sourceDir)).toBe(normalizePath(join(sourceDir, "shader/wgsl.ts")));
        expect(resolveLitePackageSpecifier("babylon-lite/shader/wgsl", libDir)).toBe(normalizePath(join(libDir, "shader/wgsl.js")));
        expect(resolveLitePackageSpecifier("babylon-lite?worker", libDir)).toBe(normalizePath(join(libDir, "index.js")) + "?worker");
        expect(resolveLitePackageSpecifier("babylon-lite", windowsStyleDir)).toBe(normalizePath(join(windowsStyleDir, "index.ts")));
        expect(resolveLitePackageSpecifier("babylon-lite/feature/deep.js", windowsStyleDir)).toBe(normalizePath(join(windowsStyleDir, "feature/deep.ts")));
        expect(resolveLitePackageSpecifier("babylon-lite-other", libDir)).toBeNull();
        expect(resolveLitePackageSpecifier("babylon-lite/../outside.js", libDir)).toBeNull();
        expect(resolveLitePackageSpecifier("babylon-lite/..\\outside.js", libDir)).toBeNull();
        expect(resolveLitePackageSpecifier("babylon-lite//outside.js", libDir)).toBeNull();
        expect(resolveLitePackageSpecifier("babylon-lite/C:\\outside.js", libDir)).toBeNull();
        expect(resolveLitePackageSpecifier("babylon-lite/C:outside.js", libDir)).toBeNull();
    });

    it("uses one module identity for package and relative imports in parent and worker graphs", async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), "lite-package-identity-")));
        tempDirs.push(root);
        const sourceDir = join(root, "src");
        mkdirSync(join(sourceDir, "feature"), { recursive: true });
        writeFileSync(join(sourceDir, "index.ts"), "export const rootValue = 1;");
        writeFileSync(join(sourceDir, "feature/deep.ts"), "export const deepValue = 2;");

        const imports = [
            'import { rootValue as packageRoot } from "babylon-lite";',
            'import { rootValue as relativeRoot } from "./src/index.ts";',
            'import { deepValue as packageDeep } from "babylon-lite/feature/deep.js";',
            'import { deepValue as relativeDeep } from "./src/feature/deep.ts";',
        ];
        writeFileSync(
            join(root, "entry.ts"),
            [
                ...imports,
                'new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });',
                "export const total = packageRoot + relativeRoot + packageDeep + relativeDeep;",
            ].join("\n")
        );
        writeFileSync(join(root, "worker.ts"), [...imports, "self.postMessage(packageRoot + relativeRoot + packageDeep + relativeDeep);"].join("\n"));

        const parentModuleIds = new Set<string>();
        const workerModuleIds = new Set<string>();
        const trackModuleIdentities = (name: string, ids: Set<string>): Plugin => ({
            name,
            transform(_code, id) {
                if (/[/\\](?:index|deep)\.ts$/.test(id)) {
                    ids.add(id);
                }
            },
        });

        await build({
            root,
            configFile: false,
            publicDir: false,
            logLevel: "silent",
            plugins: [litePackageResolverPlugin(sourceDir), trackModuleIdentities("track-parent-source-module-identities", parentModuleIds)],
            worker: {
                format: "es",
                plugins: () => [litePackageResolverPlugin(sourceDir), trackModuleIdentities("track-worker-source-module-identities", workerModuleIds)],
            },
            build: {
                write: false,
                minify: false,
                rollupOptions: {
                    input: join(root, "entry.ts"),
                },
            },
        });

        const expectedIds = [normalizePath(join(sourceDir, "feature/deep.ts")), normalizePath(join(sourceDir, "index.ts"))].sort();
        expect([...parentModuleIds].sort()).toEqual(expectedIds);
        expect([...workerModuleIds].sort()).toEqual(expectedIds);
    });
});
