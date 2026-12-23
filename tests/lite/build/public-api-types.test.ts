import { spawnSync } from "child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { createRequire } from "module";
import { tmpdir } from "os";
import { resolve } from "path";
import { pathToFileURL } from "url";
import { beforeAll, describe, expect, it } from "vitest";
import { build as buildVite } from "vite";
import { parseFeatureComparison } from "../../../scripts/gen-feature-comparison.js";
import { checkLiteDocs } from "./lite-docs.js";

const ROOT = resolve(__dirname, "../../..");
const PACKAGE_DIR = resolve(ROOT, "packages/babylon-lite");
const BUILD_DIR = resolve(PACKAGE_DIR, "build");
const DTS_PATH = resolve(BUILD_DIR, "index.d.ts");
const SOURCE_PACKAGE_JSON_PATH = resolve(PACKAGE_DIR, "package.json");
const PACKAGE_JSON_PATH = resolve(BUILD_DIR, "package.json");

// Invoke binaries directly via their JS entry points and the current node
// executable, so the test does not depend on PATH (which may not contain
// pnpm/npx when launched from the VS Code Vitest extension).
const NODE = process.execPath;
const VITE_JS = resolve(PACKAGE_DIR, "node_modules/vite/bin/vite.js");
const TSC_JS = resolve(ROOT, "node_modules/typescript/bin/tsc");

// Build babylon-lite once for all build/* assertions in this file. The package
// build is two Vite passes: `--mode dist` emits the prebundled CDN tree and the
// shared rolled-up `index.d.ts`; `--mode lib` emits the module-granular tree and the
// publish-ready `package.json`. Both are required for the assertions below.
beforeAll(() => {
    rmSync(BUILD_DIR, { recursive: true, force: true });
    for (const mode of ["dist", "lib"]) {
        const build = spawnSync(NODE, [VITE_JS, "build", "--mode", mode], {
            cwd: PACKAGE_DIR,
            encoding: "utf-8",
        });
        if (build.status !== 0) {
            throw new Error(`babylon-lite build (--mode ${mode}) failed:\n${build.stdout ?? ""}${build.stderr ?? ""}`);
        }
    }
}, 300_000);

it("keeps Lite documentation examples and feature availability aligned with the built package", () => {
    const { snippets, diagnostics, featureMismatches } = checkLiteDocs(ROOT, DTS_PATH);
    expect(snippets).toBeGreaterThan(0);
    expect(diagnostics).toBe("");
    expect(featureMismatches).toEqual([]);
    expect(readFileSync(DTS_PATH, "utf8")).not.toMatch(/\bfrom ["']babylon-lite["']/);
});

describe("keeps Lite documentation checks reliable", () => {
    it("checks column-one fences and rejects workspace-only imports, without checking quoted or list examples", () => {
        const dir = mkdtempSync(resolve(tmpdir(), "lite-docs-"));
        try {
            const docPath = resolve(dir, "sample.md");
            writeFileSync(
                docPath,
                [
                    "> ```ts",
                    "> this is not standalone TypeScript",
                    "> ```",
                    "",
                    "- List item",
                    "",
                    "  ```ts",
                    "  this is also not standalone TypeScript",
                    "  ```",
                    "",
                    "```ts",
                    'import { enableStandardVertexColors } from "babylon-lite";',
                    "```",
                    "",
                    "```ts",
                    'import { createNullEngine } from "@babylonjs/lite";',
                    'import HavokPhysics from "@babylonjs/havok";',
                    "```",
                    "",
                    "  ```ts",
                    "  this indented example must not be compiled",
                    "```",
                    "",
                    "```ts",
                    'const count: number = "wrong type";',
                    "```",
                    "",
                    "- Note:",
                    "",
                    "  ```ts",
                    "  this list example must not be compiled",
                    "    ```",
                    "",
                    "```ts",
                    'const total: number = "wrong type";',
                    "```",
                ].join("\n")
            );
            const { snippets, diagnostics } = checkLiteDocs(ROOT, DTS_PATH, dir);
            expect(snippets).toBe(3);
            expect(diagnostics.split("\n")).toEqual([
                `${docPath}:12: use @babylonjs/lite instead of the workspace-only import "babylon-lite".`,
                `${docPath}:25:7: TS2322: Type 'string' is not assignable to type 'number'.`,
                `${docPath}:35:7: TS2322: Type 'string' is not assignable to type 'number'.`,
            ]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("reads alternate HTML attribute quoting and reports malformed feature annotations by name", () => {
        const comparison = (attrs: string) => `<tbody>
<tr class="feat-cat"><td>Lighting</td></tr>
<tr ${attrs}><td>Area Lights</td><td>—</td><td>✅</td><td></td></tr>
</tbody>`;
        expect(parseFeatureComparison(comparison(`DATA-LITE-EXPORTS = 'createRectAreaLight enableRectAreaLights'`))[0]?.rows[0]?.liteExports).toEqual([
            "createRectAreaLight",
            "enableRectAreaLights",
        ]);
        for (const attrs of ["data-lite-exports", `data-lite-exports=' '`, `data-lite-exports="createRectAreaLight`]) {
            expect(() => parseFeatureComparison(comparison(attrs))).toThrow('Invalid data-lite-exports on feature "Area Lights"');
        }
    });
});

describe("build/index.d.ts", () => {
    it("exposes the thin-instance direct-draw enabler through the root without its private policy", () => {
        const probePath = resolve(BUILD_DIR, "thin-instance-direct-draws.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import { enableThinInstanceDirectDraws, type Mesh } from "./index.js";
declare const mesh: Mesh;
const result: void = enableThinInstanceDirectDraws(mesh);
// @ts-expect-error Direct draws require a mesh.
enableThinInstanceDirectDraws();
// @ts-expect-error There is no runtime disable option.
enableThinInstanceDirectDraws(mesh, false);
if (mesh.thinInstances) {
    // @ts-expect-error The installed draw policy is internal.
    mesh.thinInstances._drawCountPolicy;
}
void result;
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("compiles the getting-started environment example and optional BRDF overrides", () => {
        const guide = readFileSync(resolve(ROOT, "docs/lite/01-getting-started.md"), "utf8");
        const section = guide.split("## 4. Loading a model and an environment")[1]!;
        const snippet = section.match(/```typescript\n([\s\S]*?)```/)![1]!;
        const probePath = resolve(BUILD_DIR, "environment-default.probe.ts");
        try {
            writeFileSync(
                probePath,
                snippet.replace('"@babylonjs/lite"', '"./index.js"') +
                    `
import { loadDdsEnvironment, loadProceduralSkyEnvironment } from "./index.js";
await loadEnvironment(scene, "studio.env");
await loadEnvironment(scene, "studio.env", { brdfUrl: "/custom.png" });
await loadDdsEnvironment(scene, "studio.dds");
await loadDdsEnvironment(scene, "studio.dds", { brdfUrl: "/custom.png" });
const sky = { sunDirection: [0, 1, 0] as const, luminance: 1, turbidity: 10, rayleigh: 2, mieCoefficient: 0.005, mieDirectionalG: 0.8 };
await loadProceduralSkyEnvironment(scene, sky);
await loadProceduralSkyEnvironment(scene, { ...sky, brdfUrl: "/custom.png" });
const invalidSky = { ...sky, brdfUrl: 123 };
// @ts-expect-error A supplied BRDF URL must be a string, including on variables.
await loadProceduralSkyEnvironment(scene, invalidSky);
const readBrdfUrl = (options: Parameters<typeof loadProceduralSkyEnvironment>[1]): string => options.brdfUrl;
readBrdfUrl({ ...sky, brdfUrl: "/custom.png" });
// @ts-expect-error Atmospheric parameters are still required.
await loadProceduralSkyEnvironment(scene, {});
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("ships the exact default LUT lazily through downstream Vite builds without retaining it in unrelated consumers", async () => {
        const png = readFileSync(resolve(PACKAGE_DIR, "assets/brdf-lut.png")).toString("base64");
        const dataUrl = `data:image/png;base64,${png}`;
        expect(readFileSync(resolve(BUILD_DIR, "dist/index.js"), "utf8")).toContain(dataUrl);
        const helperUrl = pathToFileURL(resolve(BUILD_DIR, "lib/loader-env/default-brdf.js")).href;
        const resolved = spawnSync(
            NODE,
            [
                "--input-type=module",
                "-e",
                `import { loadDefaultBrdfBlob } from ${JSON.stringify(helperUrl)}; const blob = await loadDefaultBrdfBlob(); process.stdout.write(blob.type + "," + Buffer.from(await blob.arrayBuffer()).toString("base64"));`,
            ],
            { encoding: "utf8" }
        );
        expect(resolved.status, resolved.stderr).toBe(0);
        expect(resolved.stdout).toBe(`image/png,${png}`);

        const probePath = resolve(BUILD_DIR, "brdf-bundle.probe.js");
        try {
            for (const usesEnvironment of [false, true]) {
                writeFileSync(
                    probePath,
                    usesEnvironment
                        ? 'export { loadEnvironment } from "@babylonjs/lite";'
                        : 'import { createPbrMaterial } from "@babylonjs/lite"; console.log(createPbrMaterial());'
                );
                const result = await buildVite({
                    configFile: false,
                    root: BUILD_DIR,
                    logLevel: "silent",
                    build: {
                        write: false,
                        target: "esnext",
                        minify: false,
                        rollupOptions: { input: probePath, preserveEntrySignatures: "strict", output: { format: "es" } },
                    },
                });
                if (Array.isArray(result) || !("output" in result)) {
                    throw new Error("Expected one downstream Vite output");
                }
                const chunks = result.output.filter((item) => item.type === "chunk");
                expect(chunks.some((chunk) => chunk.code.includes(dataUrl))).toBe(usesEnvironment);
                for (const entry of chunks.filter((chunk) => chunk.isEntry)) {
                    expect(entry.code).not.toContain(dataUrl);
                }
                if (usesEnvironment) {
                    const payload = chunks.find((chunk) => chunk.code.includes(dataUrl))!;
                    const eager = new Set<string>();
                    const pending = chunks.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName);
                    for (let fileName = pending.pop(); fileName !== undefined; fileName = pending.pop()) {
                        if (!eager.has(fileName)) {
                            eager.add(fileName);
                            pending.push(...(chunks.find((chunk) => chunk.fileName === fileName)?.imports ?? []));
                        }
                    }
                    // The payload must sit in the first lazy chunk, loaded directly from eager code rather than behind a second dynamic edge.
                    expect(chunks.some((chunk) => eager.has(chunk.fileName) && chunk.dynamicImports.includes(payload.fileName))).toBe(true);
                    expect(payload.code).toContain("loadDefaultBrdfBlob");
                }
            }
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes reusable volumetric fog through the root without GPU handles or attached methods", () => {
        const probePath = resolve(BUILD_DIR, "volumetric-fog.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    enableVolumetricFog, disposeVolumetricFog, createFogVolume, enableVolumetricFogVolumes,
    type EngineContext, type SceneContext, type VolumetricFogDepthMapping, type VolumetricFogDensitySource,
} from "./index.js";
declare const engine: EngineContext;
declare const scene: SceneContext;
const depthMapping: VolumetricFogDepthMapping = { kind: "log" };
const source: VolumetricFogDensitySource = {
    shader: "fn fogDensityAt(p:vec3f)->f32{return fogBaseDensity(p);}",
};
const fog = enableVolumetricFog(scene, engine, { density: 0.01, depthMapping, densitySource: source });
fog.maxDistance = 500;
fog.enabled = false;
fog.tileSize satisfies number;
fog.depthSlices satisfies number;
// @ts-expect-error Shader mapping is fixed at installation.
fog.depthMapping = { kind: "linear" };
// @ts-expect-error GPU resources are not public.
fog._gpu;
// @ts-expect-error State has no attached behavior.
fog.dispose();
disposeVolumetricFog(fog);
const volume = createFogVolume({ shape: "ellipsoid", size: [4, 3, 4], density: 0.2, space: "camera" });
volume.position.set(0, 0, 4);
volume.enabled = false;
declare const volumeScene: SceneContext;
const volumeFog = enableVolumetricFog(volumeScene, engine, { density: 0, maxDensity: 1 });
enableVolumetricFogVolumes(volumeFog, [volume]);
// @ts-expect-error GPU integration resources remain internal.
volumeFog._task;
// @ts-expect-error Coordinate spaces are explicit.
volume.space = "view";
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("keeps the PCF receiver algorithm out of public light layout types", () => {
        expect(readFileSync(DTS_PATH, "utf8")).not.toMatch(/\balgorithm\??:\s*ShadowAlgorithm/);
    });

    it("exposes typed animation curve snapshots and editing from the root", () => {
        const probePath = resolve(BUILD_DIR, "animation-curve.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import { getAnimationGroupTracks, setAnimationTrackKeys, type AnimationGroup, type AnimationCurveTrack, type AnimationCurveKey } from "./index.js";
declare const group: AnimationGroup;
const tracks: readonly AnimationCurveTrack[] = getAnimationGroupTracks(group);
const interpolation: string = tracks[0]!.interpolation;
const key: AnimationCurveKey = { time: 0, value: [1], inTangent: [0], outTangent: [0] };
setAnimationTrackKeys(group, 0, [key]);
// @ts-expect-error Snapshots are readonly.
tracks[0]!.keys[0]!.value[0] = 4;
// @ts-expect-error Time is required.
setAnimationTrackKeys(group, 0, [{ value: [1] }]);
// @ts-expect-error Internal mixer state is not public.
group._propertyMixer;
// @ts-expect-error Interpolation strings intentionally remain open for future modes.
const closed: "linear" | "step" | "cubicSpline" = tracks[0]!.interpolation;
void [interpolation, closed];
`
            );
            const result = spawnSync(
                NODE,
                [TSC_JS, "--ignoreConfig", "--noEmit", "--strict", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler", "--skipLibCheck", probePath],
                { cwd: BUILD_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes texture readback through root APIs without native handles", () => {
        const probePath = resolve(BUILD_DIR, "texture-readback.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    readTexturePixelsRGBA8, getTextureReadbackInfo,
    type EngineContext, type Texture2D, type Texture2DArray, type Texture3D, type CubeTexture,
    type TextureReadbackInfo, type TextureReadbackOptions, type TextureReadbackResult,
} from "./index.js";
declare const engine: EngineContext;
declare const texture: Texture2D;
declare const array: Texture2DArray;
declare const volume: Texture3D;
declare const cube: CubeTexture;
declare const native: GPUTexture;
const options: TextureReadbackOptions = { mipLevel: 1, flipY: true };
const info: TextureReadbackInfo = getTextureReadbackInfo(cube);
const pixels: Promise<TextureReadbackResult> = readTexturePixelsRGBA8(engine, texture, options);
readTexturePixelsRGBA8(engine, array, { layer: 1 });
readTexturePixelsRGBA8(engine, volume, { slice: 1 });
readTexturePixelsRGBA8(engine, cube, { face: 5 });
// @ts-expect-error Native handles cannot stand in for public wrappers.
readTexturePixelsRGBA8(engine, native);
// @ts-expect-error Cubes remain opaque.
cube._texture;
// @ts-expect-error Engine device stays internal.
engine._device;
// @ts-expect-error Internal staging copy is not public.
import { readTexturePixels } from "./index.js";
// @ts-expect-error Results do not expose GPU textures.
info.texture;
void [pixels, info];
`
            );
            const result = spawnSync(
                NODE,
                [TSC_JS, "--ignoreConfig", "--noEmit", "--strict", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler", "--skipLibCheck", probePath],
                { cwd: BUILD_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes device preparation and typed engine ownership without native handles", () => {
        const probePath = resolve(BUILD_DIR, "device-context.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    createDevice, disposeDevice, createEngine, createEngineWithFeatures,
    type DeviceContext, type DeviceOptions, type EngineContext, type EngineDeviceOptions,
} from "./index.js";
declare const canvas: HTMLCanvasElement;
declare const device: DeviceContext;
declare const engine: EngineContext;
declare const nativeDevice: GPUDevice;
const options: DeviceOptions = { requiredLimits: { maxBufferSize: 4096 } };
const prepared: Promise<DeviceContext> = createDevice(options);
const attached: Promise<EngineContext> = createEngine(canvas, { device, msaaSamples: 1 });
const engineOptions: EngineDeviceOptions = { device, useHighPrecisionMatrix: true };
const conflictingFeatures = { device, requiredFeatures: ["shader-f16"] as GPUFeatureName[] };
createEngine(canvas, engineOptions);
createEngine(canvas);
createEngine(canvas, { requiredLimits: { maxBufferSize: 4096 } });
createEngineWithFeatures(canvas, { requiredFeatures: ["shader-f16"] });
const sameDevice: DeviceContext = engine.device;
disposeDevice(device);
// @ts-expect-error Native handles remain internal.
device._device;
// @ts-expect-error Engine ownership state remains internal.
device._claimed;
// @ts-expect-error Device identity is readonly.
engine.device = device;
// @ts-expect-error Explicit features use createEngineWithFeatures, not createDevice.
createDevice({ requiredFeatures: ["shader-f16"] });
// @ts-expect-error Power preference is not configurable.
createDevice({ powerPreference: "low-power" });
// @ts-expect-error Configure limits before device creation, not when attaching an engine.
createEngine(canvas, { device, requiredLimits: { maxBufferSize: 4096 } });
// @ts-expect-error Configure features before device creation.
createEngine(canvas, { device, requiredFeatures: ["shader-f16"] });
// @ts-expect-error Non-literal options cannot silently ignore requested features either.
createEngine(canvas, conflictingFeatures);
// @ts-expect-error Legacy explicit-feature factory creates its own device.
createEngineWithFeatures(canvas, { device, requiredFeatures: ["shader-f16"] });
// @ts-expect-error Native handles and structural lookalikes are not Lite device contexts.
createEngine(canvas, { device: nativeDevice });
void [prepared, attached, sameDevice];
`
            );
            const result = spawnSync(
                NODE,
                [TSC_JS, "--ignoreConfig", "--noEmit", "--strict", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler", "--skipLibCheck", probePath],
                { cwd: BUILD_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes typed parallax setters only through the root API", () => {
        const probePath = resolve(BUILD_DIR, "parallax-occlusion-api.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    createPbrMaterial, createStandardMaterial, setPbrParallaxOcclusion,
    setStandardParallaxOcclusion, type ParallaxOcclusionProps, type Texture2D,
} from "./index.js";
declare const heightTexture: Texture2D;
const props: ParallaxOcclusionProps = {
    heightTexture, heightScale: 0.04, heightCenter: 0.5,
    heightChannel: "a", minSteps: 8, maxSteps: 32, refinementSteps: 8,
};
const pbr = createPbrMaterial();
const standard = createStandardMaterial();
setPbrParallaxOcclusion(pbr, props);
setStandardParallaxOcclusion(standard, props);
setPbrParallaxOcclusion(pbr, null);
setStandardParallaxOcclusion(standard, null);
// @ts-expect-error Height channels are explicitly typed.
setPbrParallaxOcclusion(pbr, { heightTexture, heightChannel: "rgb" });
// @ts-expect-error Backing state must not bypass extension registration.
pbr._parallaxOcclusion;
// @ts-expect-error Backing state must not bypass extension registration.
standard._parallaxOcclusion;
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes both AO task families and keeps XeGTAO reconstruction controls distinct", () => {
        const probePath = resolve(BUILD_DIR, "ssao-reconstruction.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    createSsaoTask, resetSsaoTemporal, enableSsaoHalfResolution, enablePbrSsao,
    createScreenSpaceAmbientOcclusionPostProcessTask, type ScreenSpaceAmbientOcclusionPostProcessTask,
    type EngineContext, type SceneContext, type Camera, type RenderTarget, type SsaoTemporalSettings,
} from "./index.js";
// @ts-expect-error The reconstruction initializer is internal.
import { initializeSsaoTemporal } from "./index.js";
// @ts-expect-error Half estimation and reconstruction have one public enabler.
import { enableSsaoHalfPipeline } from "./index.js";
declare const engine: EngineContext;
declare const scene: SceneContext;
declare const camera: Camera;
declare const depth: RenderTarget;
declare const velocity: RenderTarget;
declare const source: RenderTarget;
const postProcess: ScreenSpaceAmbientOcclusionPostProcessTask = createScreenSpaceAmbientOcclusionPostProcessTask({
    sourceTexture: source, depthTexture: depth, camera, composition: "none",
}, engine, scene);
const postProcessOutput: RenderTarget = postProcess.occlusionTexture;
void postProcessOutput;
// @ts-expect-error XeGTAO enablers do not accept the separate screen-space post-process task.
enableSsaoHalfResolution(postProcess);
const ao = createSsaoTask({ depthTexture: depth, camera }, engine, scene);
const settings: SsaoTemporalSettings = ao.temporal;
settings.enabled = false;
settings.historySamples = 8;
resetSsaoTemporal(settings);
const half = enableSsaoHalfResolution(ao);
half.enabled = false;
const active: boolean = half.active;
// @ts-expect-error The effective mode is readonly.
half.active = active;
void enablePbrSsao(scene, ao);
createSsaoTask({ depthTexture: depth, camera, temporal: false }, engine);
createSsaoTask({ depthTexture: depth, camera, temporal: true }, engine);
createSsaoTask({
    depthTexture: depth, camera,
    temporal: { enabled: false, velocityTexture: velocity, velocityHasPreviousDepth: true, historySamples: 16 },
}, engine);
// @ts-expect-error The settings reference itself is readonly.
ao.temporal = settings;
// @ts-expect-error Reconstruction configuration has a typed boolean state.
createSsaoTask({ depthTexture: depth, camera, temporal: { enabled: "yes" } }, engine);
// @ts-expect-error GPU preparation hooks are internal.
settings._prepareGpu;
`
            );
            const result = spawnSync(
                NODE,
                [TSC_JS, "--ignoreConfig", "--noEmit", "--strict", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler", "--skipLibCheck", probePath],
                { cwd: BUILD_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes mesh opacity only on Mesh and keeps feature storage internal", () => {
        const probePath = resolve(BUILD_DIR, "mesh-opacity.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import { setMeshOpacity, getMeshOpacity, type Mesh, type MeshLoDInstance } from "./index.js";
declare const mesh: Mesh;
declare const lod: MeshLoDInstance;
const set: (mesh: Mesh, opacity: number) => void = setMeshOpacity;
const get: (mesh: Mesh) => number = getMeshOpacity;
const result: void = setMeshOpacity(mesh, 0.5);
const value: number = getMeshOpacity(mesh);
// @ts-expect-error MeshLoD participants are not Lite Mesh targets.
setMeshOpacity(lod, 0.5);
// @ts-expect-error Reset to 1 does not make MeshLoD a supported target.
setMeshOpacity(lod, 1);
// @ts-expect-error The getter also rejects MeshLoD participants.
getMeshOpacity(lod);
// @ts-expect-error The public value contract is numeric.
setMeshOpacity(mesh, "0.5");
// @ts-expect-error Feature-local storage is not public mesh state.
mesh._opacity;
// @ts-expect-error The colour/geometry skip flag is internal.
mesh._skipColorDraw;
void [set, get, result, value];
`
            );
            const result = spawnSync(
                NODE,
                [TSC_JS, "--ignoreConfig", "--noEmit", "--strict", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler", "--skipLibCheck", probePath],
                { cwd: BUILD_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes physics setup, discovery and allocation-free inspection without internal state", () => {
        const probePath = resolve(BUILD_DIR, "p10a-physics.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    enableHavokThinInstancePhysics, enableHavokThinInstancePhysicsSync, type HavokThinInstancePhysicsOptions,
    getPhysicsWorlds, getPhysicsBodies, getPhysicsConstraints, getPhysicsBodyWorld,
    getPhysicsBodyPrestepType, getPhysicsBodyShape, getPhysicsBodyMassPropertiesToRef,
    getPhysicsBodyLinearDamping, setPhysicsBodyLinearDamping,
    getPhysicsBodyAngularDamping, setPhysicsBodyAngularDamping,
    getPhysicsBodyGravityFactor, setPhysicsBodyGravityFactor,
    getPhysicsBodyLinearVelocityToRef, getPhysicsBodyAngularVelocityToRef,
    getPhysicsShapeType, getPhysicsShapeParameters, getPhysicsShapeMaterialToRef,
    getPhysicsShapeFilterMembershipMask, getPhysicsShapeFilterCollideMask,
    getPhysicsShapeDensity, getPhysicsShapeChildCount,
    isPhysicsConstraintEnabled, setPhysicsConstraintEnabled,
    getPhysicsConstraintDebug, hidePhysicsConstraint,
    type SceneContext, type PhysicsWorld, type PhysicsBody, type PhysicsConstraint,
    type PhysicsShape, type PhysicsShapeMaterial, type PhysicsMassProperties,
    type PhysicsShapeParameters, type PhysicsShapeType, type PhysicsPrestepType,
    type PhysicsConstraintDebug, type PhysicsViewer, type Vec3,
} from "./index.js";
declare const scene: SceneContext;
declare const world: PhysicsWorld;
declare const body: PhysicsBody;
declare const shape: PhysicsShape;
declare const constraint: PhysicsConstraint;
declare const viewer: PhysicsViewer;
declare const vector: Vec3;
declare const massOut: Required<PhysicsMassProperties>;
declare const materialOut: PhysicsShapeMaterial;
const defaultThinPhysics: Promise<void> = enableHavokThinInstancePhysics(world);
const options: HavokThinInstancePhysicsOptions = { teleport: false };
const noExplicitTeleport: Promise<void> = enableHavokThinInstancePhysics(world, options);
enableHavokThinInstancePhysics(world, {});
enableHavokThinInstancePhysicsSync(world);
enableHavokThinInstancePhysicsSync(world, options);
// @ts-expect-error The teleport option is boolean.
enableHavokThinInstancePhysics(world, { teleport: "off" });
const worlds: readonly PhysicsWorld[] = getPhysicsWorlds(scene);
const bodies: readonly PhysicsBody[] = getPhysicsBodies(world);
const constraints: readonly PhysicsConstraint[] = getPhysicsConstraints(world);
const owner: PhysicsWorld = getPhysicsBodyWorld(body);
const prestep: PhysicsPrestepType = getPhysicsBodyPrestepType(body);
const baseShape: PhysicsShape | null = getPhysicsBodyShape(body);
const mass: Required<PhysicsMassProperties> = getPhysicsBodyMassPropertiesToRef(world, body, massOut);
getPhysicsBodyMassPropertiesToRef(world, body, massOut, 1);
const linear: Vec3 = getPhysicsBodyLinearVelocityToRef(world, body, vector);
getPhysicsBodyLinearVelocityToRef(world, body, vector, 1);
const angular: Vec3 = getPhysicsBodyAngularVelocityToRef(world, body, vector);
getPhysicsBodyAngularVelocityToRef(world, body, vector, 1);
const dampingGetters: ((world: PhysicsWorld, body: PhysicsBody, instanceIndex?: number) => number)[] =
    [getPhysicsBodyLinearDamping, getPhysicsBodyAngularDamping, getPhysicsBodyGravityFactor];
const dampingSetters: ((world: PhysicsWorld, body: PhysicsBody, value: number) => void)[] =
    [setPhysicsBodyLinearDamping, setPhysicsBodyAngularDamping, setPhysicsBodyGravityFactor];
const type: PhysicsShapeType = getPhysicsShapeType(shape);
const parameters: Readonly<PhysicsShapeParameters> | null = getPhysicsShapeParameters(shape);
const material: PhysicsShapeMaterial = getPhysicsShapeMaterialToRef(world, shape, materialOut);
const scalarGetters: ((world: PhysicsWorld, shape: PhysicsShape) => number)[] = [
    getPhysicsShapeFilterMembershipMask, getPhysicsShapeFilterCollideMask, getPhysicsShapeDensity, getPhysicsShapeChildCount,
];
const enabled: boolean = isPhysicsConstraintEnabled(world, constraint);
setPhysicsConstraintEnabled(world, constraint, false);
const debug: PhysicsConstraintDebug = getPhysicsConstraintDebug(constraint);
const hidden: boolean = hidePhysicsConstraint(viewer, debug);
// @ts-expect-error World discovery registry is internal.
scene._physicsWorlds;
// @ts-expect-error Constraint registry is internal.
world._constraints;
// @ts-expect-error Cached shape parameters are internal.
shape._parameters;
// @ts-expect-error Cached viewer mapping is internal.
constraint._debug;
// @ts-expect-error Owning world field is internal.
body._world;
// @ts-expect-error Discovery arrays are readonly.
worlds.push(world);
// @ts-expect-error Discovery arrays are readonly.
bodies.push(body);
// @ts-expect-error Discovery arrays are readonly.
constraints.push(constraint);
// @ts-expect-error Cached parameters are readonly.
if (parameters) { parameters.radius = 1; }
void [defaultThinPhysics, noExplicitTeleport, owner, prestep, baseShape, mass, linear, angular, dampingGetters, dampingSetters, type, material, scalarGetters, enabled, hidden];
`
            );
            const result = spawnSync(
                NODE,
                [TSC_JS, "--ignoreConfig", "--noEmit", "--strict", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler", "--skipLibCheck", probePath],
                { cwd: BUILD_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes read-mostly skeleton, morph, and particle discovery without internal registries", () => {
        const probePath = resolve(BUILD_DIR, "p9-discovery.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    getMeshSkeleton, createMorphTargets, getParticleSystems, isParticleSystemStarted,
    type Bone, type Skeleton, type Mesh, type MorphTargetData, type ParticleSystem,
    type SceneContext, type EngineContext,
} from "./index.js";
declare const mesh: Mesh;
declare const scene: SceneContext;
declare const engine: EngineContext;
declare const bone: Bone;
declare const morph: MorphTargetData;
declare const system: ParticleSystem;
const skeleton: Skeleton | undefined = getMeshSkeleton(mesh);
const parent: Bone | null = bone.parent;
const names: readonly string[] | undefined = morph.names;
const name: string | undefined = system.name;
const systems: readonly ParticleSystem[] = getParticleSystems(scene);
const started: boolean = isParticleSystemStarted(system);
createMorphTargets(engine, [{ positions: new Float32Array(3), normals: null }], 1, [0], ["Smile"]);
createMorphTargets(engine, [{ positions: new Float32Array(3), normals: null }], 1, null);
// @ts-expect-error Parent references are readonly.
bone.parent = null;
// @ts-expect-error A bone's index is its array position, not a public field.
bone.index;
// @ts-expect-error glTF node indices are internal.
bone._nodeIndex;
// @ts-expect-error Public-handle associations are internal.
mesh.skeleton?._skeleton;
// @ts-expect-error Particle storage is not a public scene collection.
scene._particleSystems;
// @ts-expect-error The enumeration result is readonly.
systems.push(system);
// @ts-expect-error Names are readonly.
morph.names?.push("extra");
void [skeleton, parent, names, name, started];
`
            );
            const result = spawnSync(
                NODE,
                [TSC_JS, "--ignoreConfig", "--noEmit", "--strict", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler", "--skipLibCheck", probePath],
                { cwd: BUILD_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes standalone device state and hides observer cleanup hooks", () => {
        const probePath = resolve(BUILD_DIR, "device-input.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    createKeyboardInput, isKeyboardKeyDown, disposeKeyboardInput,
    createPointerInput, resetPointerInput, disposePointerInput, readGamepad,
    type KeyboardInput, type PointerInput, type GamepadState, type GamepadButtonState,
} from "./index.js";
const keyboard: KeyboardInput = createKeyboardInput(window);
const pointer: PointerInput = createPointerInput(document.createElement("canvas"));
const held: boolean = isKeyboardKeyDown(keyboard, "KeyW");
const codeSet: ReadonlySet<string> = keyboard.keys;
const delta: number = pointer.deltaX;
const pad: GamepadState | null = readGamepad(0);
const button: GamepadButtonState | undefined = pad?.buttons[0];
// @ts-expect-error The held-key set has no public mutation API.
keyboard.keys.add("KeyW");
// @ts-expect-error Listener cleanup is internal and removed from declarations.
keyboard._dispose;
// @ts-expect-error Listener cleanup is internal and removed from declarations.
pointer._dispose;
resetPointerInput(pointer);
disposeKeyboardInput(keyboard);
disposePointerInput(pointer);
void [held, codeSet, delta, button];
`
            );
            const result = spawnSync(
                NODE,
                [TSC_JS, "--ignoreConfig", "--noEmit", "--strict", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler", "--skipLibCheck", probePath],
                { cwd: BUILD_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("type-checks for a strict consumer that loads no ambient @types packages", () => {
        // A consumer with `compilerOptions.types: []` (or one that never lists `webxr`) gets no
        // automatic @types inclusion. The public WebXR API still references ambient XR globals, so the
        // rolled-up declaration must pull `@types/webxr` in itself via a reference directive.
        const probePath = resolve(BUILD_DIR, "no-ambient-types.probe.ts");
        const configPath = resolve(BUILD_DIR, "no-ambient-types.tsconfig.json");
        try {
            writeFileSync(probePath, `import type { EngineContext, XrSessionContext } from "./index.js";\nexport type Probe = [EngineContext, XrSessionContext];\n`);
            writeFileSync(
                configPath,
                JSON.stringify({
                    compilerOptions: {
                        strict: true,
                        noEmit: true,
                        skipLibCheck: false,
                        target: "es2022",
                        module: "esnext",
                        moduleResolution: "bundler",
                        lib: ["es2022", "dom", "dom.iterable"],
                        types: [],
                    },
                    files: ["no-ambient-types.probe.ts"],
                })
            );
            expect(readFileSync(DTS_PATH, "utf-8").startsWith('/// <reference types="webxr" />\n')).toBe(true);
            const result = spawnSync(NODE, [TSC_JS, "-p", configPath], { cwd: BUILD_DIR, encoding: "utf-8" });
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
            rmSync(configPath, { force: true });
        }
    });

    it("exposes optional sprite instance parameters through the root API without internal GPU descriptors", () => {
        const probePath = resolve(BUILD_DIR, "sprite-instance-params.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    enableSprite2DInstanceParams, setSprite2DInstanceParamsIndex, setSprite2DInstanceParams,
    type Sprite2DInstanceParams, type Sprite2DLayer, type Sprite2DHandle,
} from "./index.js";
declare const layer: Sprite2DLayer;
declare const handle: Sprite2DHandle;
const tuple: Sprite2DInstanceParams = [1, 2, 3, 4] as const;
const buffer: Sprite2DInstanceParams = new Float32Array(4);
enableSprite2DInstanceParams(layer);
setSprite2DInstanceParamsIndex(layer, 0, tuple);
setSprite2DInstanceParamsIndex(layer, 0, buffer);
setSprite2DInstanceParams(handle, tuple);
// @ts-expect-error A tuple must contain exactly four components.
setSprite2DInstanceParams(handle, [1, 2, 3]);
// @ts-expect-error Instance vertex descriptors are internal.
layer._vertexExtension;
// @ts-expect-error Raw GPU extension types are not part of the public root API.
import type { SpriteVertexExtension } from "./index.js";
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes voxel collision through the root API without GPU types", () => {
        const probePath = resolve(BUILD_DIR, "voxel-collision.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import { loadSplatVoxelCollision, parseSplatVoxelCollision, moveSplatVoxelCamera, type SplatVoxelCollision } from "./index.js";
declare const metadata: unknown;
declare const buffer: ArrayBuffer;
const collision: SplatVoxelCollision = parseSplatVoxelCollision(metadata, buffer);
const position: [number, number, number] = moveSplatVoxelCamera(collision, [1, 2, 3], [4, 5, 6], 0.2);
const loaded: Promise<SplatVoxelCollision> = loadSplatVoxelCollision("https://example.test/scene.voxel.json", new AbortController().signal);
void [position, loaded];
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes task removal for graphs and scenes through the root API", () => {
        const probePath = resolve(BUILD_DIR, "remove-task.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import { removeTask, type FrameGraph, type SceneContext, type Task } from "./index.js";
declare const graph: FrameGraph;
declare const scene: SceneContext;
declare const task: Task;
const removedFromGraph: boolean = removeTask(graph, task);
const removedFromScene: boolean = removeTask(scene, task);
// @ts-expect-error A target must be a graph or scene.
removeTask({}, task);
// @ts-expect-error A task must satisfy the Task contract.
removeTask(graph, { name: "incomplete" });
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes readonly live task discovery through the root API without internal storage", () => {
        const dts = readFileSync(DTS_PATH, "utf-8");
        expect(dts).toContain("export declare function getFrameGraphTasks(frameGraph: FrameGraph): readonly Task[];");
        expect(dts.match(/declare function getFrameGraphTasks\(/g)).toHaveLength(1);
        expect(dts).not.toMatch(/^\s*_tasks:/m);
        const probePath = resolve(BUILD_DIR, "frame-graph-task-discovery.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import { getFrameGraph, getFrameGraphTasks, type FrameGraph, type FrameGraphContext, type SceneContext, type Task } from "./index.js";
declare const graph: FrameGraph;
declare const scene: SceneContext;
declare const context: FrameGraphContext;
declare const task: Task;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const exactSignature: Equal<typeof getFrameGraphTasks, (frameGraph: FrameGraph) => readonly Task[]> = true;
const sceneTasks: readonly Task[] = getFrameGraphTasks(getFrameGraph(scene));
const standaloneTasks: readonly Task[] = getFrameGraphTasks(context.frameGraph);
const tasks = getFrameGraphTasks(graph);
// The array is readonly; task execution gates remain writable.
tasks[0]!.executionEnabled = false;
// @ts-expect-error The live list is not a mutable array.
const mutable: Task[] = tasks;
// @ts-expect-error Consumers must not append to the live list.
tasks.push(task);
// @ts-expect-error Consumers must not replace entries.
tasks[0] = task;
// @ts-expect-error Consumers must not clear the live list.
tasks.length = 0;
// @ts-expect-error There is no SceneContext overload.
getFrameGraphTasks(scene);
// @ts-expect-error Internal storage is not public.
graph._tasks;
// @ts-expect-error The argument must be a frame graph.
getFrameGraphTasks({});
void [exactSignature, sceneTasks, standaloneTasks];
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes frame graph texture tasks through the root API with typed output aliases", () => {
        const probePath = resolve(BUILD_DIR, "frame-graph-texture-tasks.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    createClearTextureTask, createGenerateMipMapsTask, createMipMappedRenderTarget,
    createTextureRenderTarget, disposeRenderTarget,
    type ClearTextureTask, type ClearTextureTaskConfig,
    type GenerateMipMapsTask, type GenerateMipMapsTaskConfig,
    tentMipmapFilter, type MipmapFilter,
    type EngineContext, type RenderTarget, type Texture2D,
} from "./index.js";
declare const engine: EngineContext;
declare const texture: Texture2D;
const wrapper: RenderTarget = createTextureRenderTarget(engine, texture, { layer: 0, mipLevel: 0 });
disposeRenderTarget(wrapper);
const target = createMipMappedRenderTarget({ format: "rgba8unorm", samples: 1, size: engine });
const config: ClearTextureTaskConfig = {
    targetTexture: [target], depthTexture: target,
    color: { r: 0.2, g: 0.2, b: 0.3, a: 1 },
    clearColor: true, convertColorToLinearSpace: false,
    clearDepth: true, clearStencil: false, stencilValue: 0,
};
const clear: ClearTextureTask = createClearTextureTask(config, engine);
const colorOutput: RenderTarget | undefined = clear.outputTexture;
const depthOutput: RenderTarget | undefined = clear.outputDepthTexture;
const mipConfig: GenerateMipMapsTaskConfig<RenderTarget> = { targetTexture: target };
const mips: GenerateMipMapsTask<RenderTarget> = createGenerateMipMapsTask(mipConfig, engine);
const mipOutput: RenderTarget = mips.outputTexture;
const sampledOutput: Texture2D = createGenerateMipMapsTask({ targetTexture: texture }, engine).outputTexture;
const binomial: MipmapFilter = tentMipmapFilter;
mips.filter = createGenerateMipMapsTask({ targetTexture: target, filter: binomial }, engine).filter;
// @ts-expect-error A mip filter's preparation is internal.
binomial._prepare;
clear.executionEnabled = false;
// @ts-expect-error Outputs are read-only aliases.
clear.outputTexture = target;
// @ts-expect-error Outputs are read-only aliases.
mips.outputTexture = target;
// @ts-expect-error GPU allocation state is internal.
target._colorTexture;
// @ts-expect-error GPU sampling views are internal.
target._colorSamplingView;
void [colorOutput, depthOutput, mipOutput, sampledOutput];
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes conditional material rebuild completion", () => {
        const probePath = resolve(BUILD_DIR, "material-rebuild-api.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    rebuildMaterial,
    type Material,
    type MaterialView,
    type RebuildMaterialOptions,
    type SceneContext,
} from "./index.js";
// @ts-expect-error Completion policy is represented by the return value, not an options type.
import type { AwaitedRebuildMaterialOptions } from "./index.js";

declare const scene: SceneContext;
declare const material: Material;
declare const view: MaterialView;
declare const options: RebuildMaterialOptions;

const defaultResult: void | Promise<void> = rebuildMaterial(scene, material);
const configuredResult: void | Promise<void> = rebuildMaterial(scene, view, {
    rebuildViews: true,
    rebuildFrameGraph: true,
});
const variableResult: void | Promise<void> = rebuildMaterial(scene, view, options);
// @ts-expect-error Rebuild completion is conditional.
const promiseOnly: Promise<void> = rebuildMaterial(scene, material);
// @ts-expect-error Rebuild completion is conditional.
const voidOnly: void = rebuildMaterial(scene, material);

void [defaultResult, configuredResult, variableResult, promiseOnly, voidOnly];
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes graph-specific Node block loaders only through the root API", () => {
        const probePath = resolve(BUILD_DIR, "node-block-loader.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    createNodeMaterialBlockLoader, nodeInputBlock, nodeTextureBlock, nodeMatrixBuilder,
    nodePbrMetallicRoughnessBlockFull, type ParseNodeMaterialOptions, type NodeMaterialBlock,
} from "./index.js";
const blocks: readonly NodeMaterialBlock[] = [nodeInputBlock, nodeTextureBlock, nodeMatrixBuilder];
const options: ParseNodeMaterialOptions = { blockLoader: createNodeMaterialBlockLoader(blocks) };
createNodeMaterialBlockLoader([nodePbrMetallicRoughnessBlockFull]);
// @ts-expect-error Implementation callbacks are internal, not public GPU/compiler API.
nodeInputBlock._load();
void options;
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("requires at least one source for separate-file KTX2 arrays", () => {
        const probePath = resolve(BUILD_DIR, "ktx2-array-sources.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    loadKtx2Texture2DArrayFromUrls,
    uploadKtx2Texture2DArrayFromBuffers,
    type EngineContext,
} from "./index.js";
declare const engine: EngineContext;
declare const buffer: ArrayBuffer;
uploadKtx2Texture2DArrayFromBuffers(engine, [buffer]);
loadKtx2Texture2DArrayFromUrls(engine, ["layer.ktx2"]);
// @ts-expect-error Separate-file KTX2 arrays require at least one buffer.
uploadKtx2Texture2DArrayFromBuffers(engine, []);
// @ts-expect-error Separate-file KTX2 arrays require at least one URL.
loadKtx2Texture2DArrayFromUrls(engine, []);
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes standalone tasks, opt-in RTTs, and storage-backed geometry", () => {
        const probePath = resolve(BUILD_DIR, "render-task-opt-in.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    createSceneContext, createRenderTask, addMeshToTask, createRenderTargetTexture,
    createSurfaceRenderTargetTexture, onRenderTargetTextureResize, withSampledDepthTexture,
    createStorageBuffer, readStorageBuffer, createMeshFromStorageBuffer,
    createShaderMaterial, setShaderAttributeFormats, resizeSharedMeshGeometry, setMeshDrawRange,
    enableShaderMaterialVisiblePacketUpdates,
    prepareShaderMaterialPipeline, prepareShaderMaterialPipelineForTask,
    type EngineContext, type Mesh, type StorageBufferOptions, type MeshFromStorageOptions, type RenderTargetSurfaceSize,
    type MeshDrawRange, type MeshGeometryRange, type MeshGPU,
} from "./index.js";
declare const engine: EngineContext;
declare const mesh: Mesh;
const fixed = createRenderTargetTexture(engine, {
    format: "rgba8unorm", samples: 1, size: { width: 32, height: 32 },
});
const fixedDepth = createRenderTargetTexture(engine, {
    dFormat: "depth32float", samples: 1, size: { width: 32, height: 32 },
}, withSampledDepthTexture);
const surface = createSurfaceRenderTargetTexture(engine, {
    format: "rgba8unorm", dFormat: "depth32float",
    depthClearValue: 1, depthCompare: "less-equal",
    samples: 1, size: engine,
}, withSampledDepthTexture);
const surfaceDepth = createSurfaceRenderTargetTexture(engine, {
    dFormat: "depth32float", samples: 1, size: engine,
}, withSampledDepthTexture);
const scaledSize: RenderTargetSurfaceSize = { surface: engine, scale: 0.5 };
createSurfaceRenderTargetTexture(engine, {
    format: "rgba8unorm", samples: 1, size: scaledSize,
});
const dynamicSize = Math.random() > 0.5 ? engine : scaledSize;
const forwardedDescriptor: Parameters<typeof createSurfaceRenderTargetTexture>[1] = {
    format: "rgba8unorm", samples: 1, size: dynamicSize,
};
createSurfaceRenderTargetTexture(engine, forwardedDescriptor);
const task = createRenderTask({ name: "explicit", rt: fixed.rt }, engine, createSceneContext(engine));
addMeshToTask(task, mesh);
// @ts-expect-error Task mesh population is a tree-shakable standalone API.
task.addMesh(mesh);
onRenderTargetTextureResize(surface, () => {})();
onRenderTargetTextureResize(surfaceDepth, () => {})();
fixedDepth.texture satisfies typeof fixedDepth.depthTexture;
const storageOptions: StorageBufferOptions = { writable: true, vertex: true, indirect: true };
const storage = createStorageBuffer(engine, 1024, storageOptions);
const indices = createStorageBuffer(engine, new Uint32Array([0, 1, 2]), { index: true });
const geometryOptions: MeshFromStorageOptions = {
    storage, indices, indexCount: 3, indexFormat: "uint32",
    vertexCount: 3, arrayStride: 16, baseVertex: 2,
    boundMin: [-1, -1, -1], boundMax: [1, 1, 1],
};
const storageMesh = createMeshFromStorageBuffer(engine, "storage", geometryOptions);
// @ts-expect-error Storage-backed attribute offsets do not support skinning streams.
const unsupportedOffsets: NonNullable<MeshFromStorageOptions["attributeOffsets"]> = { joints: 0 };
void unsupportedOffsets;
const shader = createShaderMaterial({ vertexSource: "", fragmentSource: "", attributes: ["position"] });
enableShaderMaterialVisiblePacketUpdates(shader);
// @ts-expect-error The packet seam is internal, not a public material property.
shader._deferPacketUpdate;
// @ts-expect-error The policy requires a ShaderMaterial.
enableShaderMaterialVisiblePacketUpdates({});
setShaderAttributeFormats(shader, { position: "float32x4" });
storageMesh.material = shader;
const prepared: Promise<void> = prepareShaderMaterialPipeline(engine, shader, "mesh", task, storageMesh);
const preparedForTask: Promise<void> = prepareShaderMaterialPipelineForTask(task, shader, "mesh", storageMesh);
void prepared;
void preparedForTask;
const readback: Promise<ArrayBuffer> = readStorageBuffer(storage);
const rangedReadback: Promise<ArrayBuffer> = readStorageBuffer(storage, 4, 8);
void readback;
void rangedReadback;
// @ts-expect-error GPU allocation handles remain internal.
storage._buffer;
resizeSharedMeshGeometry(engine, [mesh], new Float32Array(9), new Float32Array(9), new Uint32Array([0, 1, 2]));
const vertices: MeshGeometryRange = { offset: 1, count: 3 };
const range: MeshDrawRange = { vertices, indices: { offset: 3, count: 3 } };
setMeshDrawRange(engine, mesh, range);
// @ts-expect-error Draw ranges are immutable inputs, not mesh-owned mutable state.
range.vertices.count = 4;
declare const geometry: MeshGPU;
const activeIndexCount: number = geometry.indexCount;
void activeIndexCount;
// @ts-expect-error Geometry counts remain readonly public observations.
geometry.indexCount = 3;
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes the complete compute scheduling and immediate-data surface", () => {
        const probePath = resolve(BUILD_DIR, "compute-api.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    addComputeDispatch, armComputeOneShot, computeStorageBufferBinding, computeUniformBufferBinding,
    createComputeBindingSet, createComputeDispatch, createComputeImmediateShader, createComputeIndirectDispatch,
    createComputeOneShot, createComputePipelineVariant, createComputeTask, createComputeUniformArena,
    createComputeUniformLayout, createComputeUniformWriter, createEngineWithFeatures, createStorageBuffer, createUniformBuffer,
    isComputeImmediatesSupported, prepareComputeTask, setComputeDispatchDynamicOffset,
    setComputeDispatchImmediates, setComputeUniformF32, submitComputeTasks,
    type ComputeImmediateData, type EngineContext,
} from "./index.js";
declare const engine: EngineContext;
declare const canvas: OffscreenCanvas;
const featuredEngine: Promise<EngineContext> = createEngineWithFeatures(canvas, { requiredFeatures: ["shader-f16"] });
void featuredEngine;
const uniforms = createUniformBuffer(engine, 256);
const storage = createStorageBuffer(engine, 256, { writable: true, indirect: true });
const shader = createComputeImmediateShader(engine, {
    computeSource: "requires immediate_address_space; var<immediate> value: vec4f; @compute @workgroup_size(1) fn main() {}",
    immediateByteLength: 16,
    bindings: [
        computeUniformBufferBinding("params", { group: 0, binding: 0, dynamicOffset: true, minBindingSize: 16 }),
        computeStorageBufferBinding("data", { group: 0, binding: 1, access: "read-write" }),
    ],
});
const bindings = createComputeBindingSet(shader, { params: { buffer: uniforms, size: 16 }, data: storage });
const dispatch = createComputeDispatch(shader, bindings, { size: { x: 1 } });
const immediateData: ComputeImmediateData = new Float32Array(4);
setComputeDispatchImmediates(dispatch, immediateData);
setComputeDispatchDynamicOffset(dispatch, "params", 0);
const variant = createComputePipelineVariant(shader, { width: 4 });
void variant;
const indirect = createComputeIndirectDispatch(shader, bindings, { buffer: storage });
setComputeDispatchImmediates(indirect, new Uint32Array(4));
const task = createComputeTask(engine);
addComputeDispatch(task, dispatch);
addComputeDispatch(task, indirect);
const arena = createComputeUniformArena(task, 16, 1);
const layout = createComputeUniformLayout([{ name: "time", type: "f32" }]);
const writer = createComputeUniformWriter(arena, 0, layout);
setComputeUniformF32(writer, "time", 1);
const shot = createComputeOneShot(task);
const armed: Promise<void> = armComputeOneShot(shot);
const prepared: Promise<void> = prepareComputeTask(task);
submitComputeTasks([task]);
void armed;
void prepared;
isComputeImmediatesSupported() satisfies boolean;
// @ts-expect-error GPU pipeline handles remain internal.
shader._pipeline;
// @ts-expect-error GPU allocation handles remain internal.
uniforms._buffer;
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("type-checks cleanly with no references to internal-only types", () => {
        expect(existsSync(DTS_PATH)).toBe(true);

        // Type-check the generated declaration file in isolation, without
        // skipLibCheck, so that any unresolved (e.g. internal-only) types
        // leaking into the public API surface are caught.
        //
        // `--ignoreConfig` is required under TypeScript 6: passing a file on the
        // command line while a tsconfig.json exists in cwd is now an error
        // (TS5112) unless config loading is explicitly skipped.
        //
        // WebGPU types come from TypeScript 6's built-in `dom` lib (which now
        // bundles them). The `@webgpu/types` package is intentionally NOT loaded
        // here: doing so duplicates those declarations and, without skipLibCheck,
        // trips TS6200/TS2717 conflicts between the package and the native lib.
        //
        // WebXR types are NOT in the `dom` lib. The rollup loads `@types/webxr` (a
        // published types-only dependency) with `/// <reference types="webxr" />`;
        // `--types webxr` is kept so this check does not depend on that directive,
        // which the strict `types: []` consumer test above covers. The public WebXR
        // API references ambient WebXR globals (`XRSession`, `XRFrame`, `XRView`,
        // `XRReferenceSpace`, `XRProjectionLayer`, `XRSubImage`, ...) — see the
        // design note in src/xr/xr-webgpu-binding.ts.
        const result = spawnSync(
            NODE,
            [
                TSC_JS,
                "--ignoreConfig",
                "--noEmit",
                "--strict",
                "--target",
                "es2022",
                "--module",
                "esnext",
                "--moduleResolution",
                "bundler",
                "--lib",
                "es2022,dom,dom.iterable",
                "--types",
                "webxr",
                DTS_PATH,
            ],
            {
                cwd: PACKAGE_DIR,
                encoding: "utf-8",
            }
        );

        const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
        if (result.status !== 0) {
            // Rewrite tsc's relative paths (e.g. "dist/index.d.ts(619,52):")
            // into absolute paths so they're clickable in the VS Code terminal
            // / test output panel.
            const clickable = output.replace(/(^|\s)(build[\\/][^\s(]+)\((\d+),(\d+)\)/g, (_m, lead: string, rel: string, line: string, col: string) => {
                const abs = resolve(PACKAGE_DIR, rel).replace(/\\/g, "/");
                return `${lead}${abs}:${line}:${col}`;
            });
            throw new Error(`build/index.d.ts has TypeScript errors (likely internal-only types leaking into the public API):\n${clickable}`);
        }
        expect(result.status).toBe(0);
    }, 300_000);

    it("supports public enum values with verbatimModuleSyntax", () => {
        const probePath = resolve(BUILD_DIR, "public-enums-verbatim.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    CharacterSupportedState,
    FgAnimationValueType,
    FgBlockType,
    FgEventType,
    FgType,
    PhysicsConstraintAxis,
    PhysicsConstraintType,
    PhysicsMotionType,
    PhysicsPrestepType,
    PhysicsShapeType,
} from "./index.js";

const publicEnumValues = [
    CharacterSupportedState.SUPPORTED,
    FgAnimationValueType.Quaternion,
    FgBlockType.NoOp,
    FgEventType.Start,
    FgType.Number,
    PhysicsConstraintAxis.LINEAR_X,
    PhysicsConstraintType.HINGE,
    PhysicsMotionType.DYNAMIC,
    PhysicsPrestepType.TELEPORT,
    PhysicsShapeType.SPHERE,
] as const;
void publicEnumValues;
`
            );

            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--verbatimModuleSyntax",
                    "true",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                {
                    cwd: PACKAGE_DIR,
                    encoding: "utf-8",
                }
            );

            const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
            expect(result.status, output).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("accepts public and mutable matrix representations", () => {
        const probePath = resolve(BUILD_DIR, "public-matrix-types.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import { createIdentityMat4, setMat4Translation } from "./index.js";

const liteMatrix = createIdentityMat4();
const float32Matrix = new Float32Array(16);
const float64Matrix = new Float64Array(16);

const liteResult = setMat4Translation(liteMatrix, 1, 2, 3);
const float32Result = setMat4Translation(float32Matrix, 1, 2, 3);
const float64Result = setMat4Translation(float64Matrix, 1, 2, 3);

liteResult satisfies typeof liteMatrix;
float32Result satisfies Float32Array;
float64Result satisfies Float64Array;
`,
                "utf-8"
            );

            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                {
                    cwd: PACKAGE_DIR,
                    encoding: "utf-8",
                }
            );

            const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
            expect(result.status, output).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("does not reference any external (npm) modules", () => {
        expect(existsSync(DTS_PATH)).toBe(true);

        const dts = readFileSync(DTS_PATH, "utf-8");

        // Collect every module specifier the .d.ts file refers to via:
        //   - top-level `import ... from "X"` declarations
        //   - top-level `export ... from "X"` re-exports
        //   - inline `import("X").Y` type expressions
        //   - triple-slash `<reference types="X" />` directives
        const specifiers = new Set<string>();
        for (const m of dts.matchAll(/(?:^|\n)\s*(?:import|export)[^;\n]*?\sfrom\s+["']([^"']+)["']/g)) {
            specifiers.add(m[1]!);
        }
        for (const m of dts.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
            specifiers.add(m[1]!);
        }
        for (const m of dts.matchAll(/\/\/\/\s*<reference\s+types\s*=\s*["']([^"']+)["']/g)) {
            specifiers.add(m[1]!);
        }

        // Any specifier that is not a relative path is a leaked external type:
        // the rolled-up d.ts is supposed to be fully self-contained so that
        // consumers never need to install any of our build-time dependencies.
        // The one sanctioned exception is the `webxr` reference directive, backed
        // by the published types-only `@types/webxr` dependency (see the
        // package.json assertions below).
        const external = [...specifiers].filter((s) => !s.startsWith("./") && !s.startsWith("../") && s !== "webxr");
        expect(external, `build/index.d.ts leaks types from external modules: ${external.join(", ")}`).toEqual([]);
    });

    it("exports the WGSL tag while stripping the source brand so consumers can pass plain strings", () => {
        const dts = readFileSync(DTS_PATH, "utf-8");

        expect(dts).not.toContain("WgslSource");
        expect(dts).not.toContain("wgslSourceBrand");
        expect(dts).toContain("declare function wgsl(");
        expect(dts).toContain("readonly vertexSource: string;");
        expect(dts).toContain("readonly fragmentSource: string;");

        const probePath = resolve(BUILD_DIR, "wgsl-source-types.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import { wgsl, type ShaderMaterialOptions } from "./index.js";
const options: ShaderMaterialOptions = {
    vertexSource: wgsl\`tagged consumer vertex WGSL\`,
    fragmentSource: "plain consumer fragment WGSL",
    attributes: [],
};
void options;
`,
                "utf-8"
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                {
                    cwd: PACKAGE_DIR,
                    encoding: "utf-8",
                }
            );
            const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
            expect(result.status, output).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes custom RenderTarget post-processes without internal shader fields", () => {
        const probePath = resolve(BUILD_DIR, "custom-post-process.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    createCustomPostProcessTask, wgsl,
    type CustomPostProcessTaskConfig, type PostProcessTask, type EngineContext,
    type SceneContext, type RenderTarget,
} from "./index.js";
declare const engine: EngineContext;
declare const scene: SceneContext;
declare const source: RenderTarget;
declare const destination: RenderTarget;
const config: CustomPostProcessTaskConfig = {
    sourceTexture: source, targetTexture: destination,
    fragmentWGSL: wgsl\`fn applyPostProcess(c:vec4f,uv:vec2f)->vec4f{return c;}\`,
    extraTextures: [source],
    extraTextureWGSL: "@group(0) @binding(2) var second:texture_2d<f32>;",
    uniformWGSL: "@group(0) @binding(3) var<uniform> gain:vec4f;",
    uniformByteLength: 16,
    writeUniforms: data => { data[0] = 0.5; },
};
const standalone: PostProcessTask = createCustomPostProcessTask(config, engine);
const inScene: PostProcessTask = createCustomPostProcessTask(config, engine, scene);
standalone.updateUniforms();
const output: RenderTarget = inScene.outputTexture;
void output;
// @ts-expect-error Application shaders are required.
createCustomPostProcessTask({ sourceTexture: source }, engine);
// @ts-expect-error The internal shader configuration is not public.
config._shader;
// @ts-expect-error Bindings follow the public fixed convention.
config.uniformBinding = 7;
// @ts-expect-error Internal GPU rebuild hooks are not public.
standalone._rebuildGpuState();
`
            );
            const result = spawnSync(
                NODE,
                [TSC_JS, "--ignoreConfig", "--noEmit", "--strict", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler", probePath],
                {
                    cwd: BUILD_DIR,
                    encoding: "utf-8",
                }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes the root zero-argument pipeline-sharing enabler without its internal setter or cache type", () => {
        const dts = readFileSync(DTS_PATH, "utf-8");

        expect(dts).toContain("declare function enableShaderMaterialPipelineSharing(): void;");
        expect(dts).not.toContain("declare function _setSharedShaderPipelineCache");
        expect(dts).not.toContain("interface ShaderPipelineCache");
        expect(dts).not.toContain("declare function _getShaderDeviceCache");
        expect(dts).not.toContain("declare function _setShaderVertexBuffersKey");
        expect(dts).not.toContain("declare function _serializeShaderVertexBuffers");
        expect(dts).not.toContain("_shaderPipelineCache");
        expect(dts).not.toContain("_shaderModuleMemo");

        const probePath = resolve(BUILD_DIR, "shader-pipeline-sharing.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import { enableShaderMaterialPipelineSharing } from "./index.js";
enableShaderMaterialPipelineSharing();
// @ts-expect-error The public enabler does not accept an engine, cache, or options.
enableShaderMaterialPipelineSharing({});
`,
                "utf-8"
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                {
                    cwd: PACKAGE_DIR,
                    encoding: "utf-8",
                }
            );
            const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
            expect(result.status, output).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes external video textures without exposing WebGPU handles", () => {
        const dts = readFileSync(DTS_PATH, "utf-8");

        expect(dts).toContain("interface ExternalTexture");
        expect(dts).toContain("readonly video: HTMLVideoElement;");
        expect(dts).toContain("declare function createExternalTexture");
        expect(dts).toContain("declare function setShaderExternalTexture");
        expect(dts).not.toContain("GPUExternalTexture");

        const probePath = resolve(BUILD_DIR, "external-texture-api.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    createExternalTexture,
    createShaderMaterial,
    getShaderExternalTexture,
    isExternalTextureReady,
    setShaderExternalTexture,
    type ExternalTexture,
    type ShaderMaterialOptions,
} from "./index.js";

declare const video: HTMLVideoElement;
const externalTexture: ExternalTexture = createExternalTexture(video);
const options: ShaderMaterialOptions = {
    vertexSource: "",
    fragmentSource: "",
    attributes: ["position"],
    externalTextures: ["videoSampler"],
};
const material = createShaderMaterial(options);
setShaderExternalTexture(material, "videoSampler", externalTexture);
const current: ExternalTexture | null = getShaderExternalTexture(material, "videoSampler");
const ready: boolean = isExternalTextureReady(externalTexture);
// @ts-expect-error Browser video elements must be wrapped before binding.
setShaderExternalTexture(material, "videoSampler", video);
void [current, ready];
`,
                "utf-8"
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                {
                    cwd: PACKAGE_DIR,
                    encoding: "utf-8",
                }
            );
            const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
            expect(result.status, output).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes only the build-time moving-emitter provider API", () => {
        const dts = readFileSync(DTS_PATH, "utf-8");

        expect(dts).toContain("withNodeParticleEmitterProvider");
        expect(dts).toContain("withNodeParticleEmitterProvider<T extends object = BuildNodeParticleOptions>");
        expect(dts).toContain("options?: T & BuildNodeParticleOptions): T & BuildNodeParticleOptions;");
        expect(dts).toContain("buildNodeParticleSetWithEmitterProvider");
        expect(dts).not.toContain("enableNodeParticleEmitterProvider");
        expect(dts).not.toMatch(/\b_(?:capture|setup)Emitter\b|\b_emitterProvider\b|\bParticleEmitterState\b/);
    });

    it("exposes the graph normalizer without its internal runtime or marker", () => {
        const dts = readFileSync(DTS_PATH, "utf-8");

        expect(dts).toContain("normalizeNodeParticleGraph");
        expect(dts).toMatch(/normalizeNodeParticleGraph\(graph: ParticleGraph\): Promise<ParticleGraph>/);
        expect(dts).not.toContain("normalizeNodeParticleGraphRuntime");
        expect(dts).not.toContain("_isGraphPlumbingNormalized");
        expect(dts).not.toContain("_localVariableLoopEpoch");
    });

    it("exposes rigid-body rotation axis locks", () => {
        const dts = readFileSync(DTS_PATH, "utf-8");

        expect(dts).toContain('type PhysicsRotationAxis = "x" | "y" | "z"');
        expect(dts).toMatch(/lockPhysicsBodyRotationAxes\(world: PhysicsWorld, body: PhysicsBody, axes: readonly PhysicsRotationAxis\[\]\): void/);
        expect(dts).toMatch(/unlockPhysicsBodyRotationAxes\(world: PhysicsWorld, body: PhysicsBody, axes: readonly PhysicsRotationAxis\[\]\): void/);
    });

    it("exposes deferred absolute world-space bone poses", () => {
        const dts = readFileSync(DTS_PATH, "utf-8");

        expect(dts).toMatch(/setBoneWorldPoseDeferred\(skeleton: Skeleton, bone: Bone, px: number, py: number, pz: number, rx: number, ry: number, rz: number, rw: number\): void/);
        expect(dts).toMatch(/@public\s*\*\/\s*export declare function setBoneWorldPoseDeferred/);
    });

    it("exposes readonly rendering-context introspection without internal registries", () => {
        const dts = readFileSync(DTS_PATH, "utf-8");

        expect(dts).toMatch(/getRenderingContextKind\(context: RenderingContext(?:_\d+)?\): string/);
        expect(dts).toMatch(/getRenderingContexts\(surface: SurfaceContext\): readonly RenderingContext(?:_\d+)?\[\]/);
        expect(dts).toMatch(/moveRenderingContext\(surface: SurfaceContext, context: RenderingContext(?:_\d+)?, index: number\): boolean/);
        expect(dts).not.toMatch(/\btype RenderingContextKind\b/);
        expect(dts).not.toMatch(/declare interface RenderingContext(?:_\d+)? \{[^}]*\bkind:/s);
        expect(dts).not.toContain("_renderingContextKind");
        expect(dts).not.toMatch(/^\s*_renderingContexts:/m);
        expect(dts).not.toMatch(/^\s*_overlayBase\??:/m);
        expect(dts).not.toContain("_installOverlaySceneRegistration");
        expect(dts).toMatch(/interface SceneContext extends RenderingContext(?:_\d+)? \{[^}]*name\?: string;/s);
    });

    it("exposes the overlay-scene and utility-layer factories without an engine argument", () => {
        const probePath = resolve(BUILD_DIR, "utility-layer-api.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import { createOverlayScene, createUtilityLayer, type EngineContext, type SceneContext, type UtilityLayer } from "./index.js";
declare const engine: EngineContext;
declare const scene: SceneContext;
const layer: UtilityLayer = createUtilityLayer(scene, { rt: engine.scRT });
const overlay: SceneContext = createOverlayScene(scene, { rt: engine.scRT });
createUtilityLayer(overlay, { rt: engine.scRT });
if (scene.defaultRenderTask) {
    createUtilityLayer(scene, scene.defaultRenderTask.config);
}
// @ts-expect-error Color destinations are explicit, not discovered.
createOverlayScene(scene);
// @ts-expect-error Utility layers also require an explicit destination.
createUtilityLayer(scene);
// @ts-expect-error Overlay scenes derive their surface from the base scene.
createOverlayScene(engine);
createUtilityLayer(scene, { rt: engine.scRT, addDefaultLight: false, lightIntensity: 0.5 });
// @ts-expect-error The utility layer derives its engine from the main scene.
createUtilityLayer(engine, scene);
void layer;
`
            );
            const result = spawnSync(
                NODE,
                [TSC_JS, "--ignoreConfig", "--noEmit", "--strict", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler", "--skipLibCheck", probePath],
                { cwd: BUILD_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("exposes readonly material texture introspection without internal slots", () => {
        const dts = readFileSync(DTS_PATH, "utf-8");

        expect(dts).toMatch(/getMaterialTextures\(material: Material(?:_\d+)?\): readonly Texture2D(?:_\d+)?\[\]/);
        expect(dts).not.toMatch(/^\s*_textureSlots:/m);
    });

    it("exposes root-only material and texture domain accessors", () => {
        const dts = readFileSync(DTS_PATH, "utf-8");
        expect(dts).not.toMatch(/\b\w*Inspection\w*\b/);
        expect(dts).not.toMatch(/\bMaterialTextureBinding\w*\b/);

        const requiredSymbols = [
            "getMaterialSource",
            "isMaterialView",
            "getMaterialFamily",
            "getMaterialTextures",
            "getStandardEmissiveTexture",
            "getStandardBumpTexture",
            "getStandardSpecularTexture",
            "getStandardAmbientTexture",
            "getStandardLightmapTexture",
            "getStandardOpacityTexture",
            "getStandardReflectionTexture",
            "getStandardReflectionCubeTexture",
            "getPbrAlphaCutoff",
            "getPbrEmissiveColor",
            "getPbrMetallicReflectance",
            "getPbrClearCoat",
            "getPbrSheen",
            "getPbrIridescence",
            "getPbrAnisotropy",
            "getPbrSubsurface",
            "getPbrTransmission",
            "getPbrDispersion",
            "isPbrGammaAlbedo",
            "getPbrUnlit",
            "isPbrSkybox",
            "getShadowOnly",
            "hasMaterialUvTransform",
            "getShaderUniform",
            "getShaderTexture",
            "getTextureMetadata",
            "getTextureTransform",
            "setTextureTransform",
            "getTextureCoordinateIndex",
            "hasTextureTransform",
            "TextureMetadata",
            "TextureTransform",
        ] as const;
        const missingSymbols = requiredSymbols.filter((symbol) => !new RegExp(`\\b(?:function|interface|type) ${symbol}\\b`).test(dts));
        expect(missingSymbols, "Missing domain accessor root exports").toEqual([]);

        const probePath = resolve(BUILD_DIR, "domain-accessor-api.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import {
    getMaterialSource, isMaterialView, getMaterialFamily, getMaterialTextures,
    getStandardEmissiveTexture, getStandardReflectionCubeTexture,
    getPbrClearCoat, getPbrSubsurface, getPbrUnlit, getShadowOnly,
    hasMaterialUvTransform, getShaderUniform, getShaderTexture,
    getTextureMetadata, getTextureTransform, setTextureTransform,
    getTextureCoordinateIndex, hasTextureTransform,
    type ClearCoatProps, type Material, type MaterialView, type PbrMaterialProps, type ShaderMaterial,
    type SubSurfaceProps,
    type StandardMaterialProps, type Texture2D, type TextureMetadata, type TextureTransform,
} from "./index.js";
// @ts-expect-error The Inspector-shaped dispatcher was removed from Lite.
import { inspectMaterial } from "./index.js";

declare const material: Material;
declare const view: MaterialView;
declare const standard: StandardMaterialProps;
declare const pbr: PbrMaterialProps;
declare const shader: ShaderMaterial;
declare const texture: Texture2D;
declare const transform: TextureTransform;
declare function consumeFloat32Array(value: Float32Array): void;

const source: Material = getMaterialSource(view);
const viewFlag: boolean = isMaterialView(material);
const family: string | undefined = getMaterialFamily(material);
const materialTextures: readonly Texture2D[] = getMaterialTextures(view);
const standardTexture: Texture2D | null | undefined = getStandardEmissiveTexture(standard);
getStandardReflectionCubeTexture(standard);
const clearCoat: Readonly<ClearCoatProps> | undefined = getPbrClearCoat(pbr);
const subsurface: Readonly<SubSurfaceProps> | undefined = getPbrSubsurface(pbr);
const unlit: readonly [number, number, number] | undefined = getPbrUnlit(pbr);
const shadowOnly = getShadowOnly(pbr);
const hasUv: boolean = hasMaterialUvTransform(view);
const uniform: number | Float32Array = getShaderUniform(shader, "color");
const shaderTexture: Texture2D | null = getShaderTexture(shader, "colorMap");
const metadata: TextureMetadata | undefined = getTextureMetadata(texture);
const textureTransform: TextureTransform | undefined = getTextureTransform(texture);
const changed: boolean = setTextureTransform(texture, transform);
const coordinateIndex: 0 | 1 = getTextureCoordinateIndex(texture);
const hasTransform: boolean = hasTextureTransform(texture);
if (clearCoat) {
    // @ts-expect-error Getter configuration objects are compile-time readonly.
    clearCoat.roughness = 1;
}
if (unlit) {
    // @ts-expect-error Getter tuples are compile-time readonly.
    unlit[0] = 1;
}
if (typeof uniform !== "number") {
    const nativeArray: Float32Array = uniform;
    const view: Float32Array = uniform.subarray();
    consumeFloat32Array(uniform);
    void [nativeArray, view, uniform.buffer];
}
// @ts-expect-error Metadata never exposes the backing GPU texture.
metadata?.texture;
// @ts-expect-error Metadata never exposes the backing texture view.
metadata?.view;
void [
    inspectMaterial, source, viewFlag, family, materialTextures, standardTexture,
    clearCoat, subsurface, unlit, shadowOnly, hasUv, uniform, shaderTexture,
    metadata, textureTransform, changed, coordinateIndex, hasTransform,
];
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("rejects invalid emitter fields while preserving extended provider options", () => {
        const probePath = resolve(BUILD_DIR, "public-api-types.probe.ts");
        try {
            writeFileSync(
                probePath,
                `import { withNodeParticleEmitterProvider, type NodeParticleEmitterProvider } from "./index.js";
declare const provider: NodeParticleEmitterProvider;
// @ts-expect-error emitter remains Vec3-only when generic extension fields are accepted
withNodeParticleEmitterProvider(provider, { emitter: "not-a-vec3" });
const extended = withNodeParticleEmitterProvider(provider, { snippetServer: "https://example.invalid" });
const snippetServer: string = extended.snippetServer;
void snippetServer;
`
            );

            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probePath,
                ],
                {
                    cwd: PACKAGE_DIR,
                    encoding: "utf-8",
                }
            );

            const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
            expect(result.status, output).toBe(0);
        } finally {
            rmSync(probePath, { force: true });
        }
    });

    it("is the only declaration file in the published package", () => {
        const declarationFiles = readdirSync(BUILD_DIR, { recursive: true, encoding: "utf-8" })
            .filter((file) => file.endsWith(".d.ts"))
            .sort();
        expect(declarationFiles).toEqual(["index.d.ts"]);
    });
});

describe("build/package.json", () => {
    it("exposes only the root entry in source and published package manifests", () => {
        expect(existsSync(SOURCE_PACKAGE_JSON_PATH)).toBe(true);
        expect(existsSync(PACKAGE_JSON_PATH)).toBe(true);

        const sourcePkg = JSON.parse(readFileSync(SOURCE_PACKAGE_JSON_PATH, "utf-8")) as {
            exports?: Record<string, { import?: string; types?: string }>;
        };
        const publishedPkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf-8")) as {
            exports?: Record<string, { import?: string; types?: string }>;
        };

        expect(sourcePkg.exports).toEqual({
            ".": {
                import: "./src/index.ts",
                types: "./src/index.ts",
            },
        });
        expect(publishedPkg.exports).toEqual({
            ".": {
                types: "./index.d.ts",
                import: "./lib/index.js",
            },
        });
    });

    it("declares only the WebXR type dependency and strictly-optional allowlisted peers", () => {
        expect(existsSync(PACKAGE_JSON_PATH)).toBe(true);

        const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf-8")) as Record<string, unknown>;

        // The published package must bundle every transitive *runtime* dep as an
        // opaque implementation detail, so a plain `npm i @babylonjs/lite` (or CDN
        // usage) pulls in no runtime code. The single dependency is the types-only
        // `@types/webxr`: the rolled-up index.d.ts references it with
        // `/// <reference types="webxr" />`, so it must install with the package for
        // strict consumers that do not use WebXR to type-check (LITE-002).
        expect(Object.keys((pkg.dependencies ?? {}) as Record<string, string>)).toEqual(["@types/webxr"]);

        // A small, curated allowlist of OPTIONAL peer dependencies is permitted.
        // These are never bundled and — being optional — are never auto-installed
        // or warned about by npm/pnpm/yarn when the corresponding feature is unused:
        //   - @babylonjs/havok: injected by the caller into `createHavokWorld()`;
        //     Lite never imports it. The peer entry only advertises the supported range.
        //   - @webgpu/types: ambient/global types referenced by the public .d.ts;
        //     TypeScript consumers need them at compile time.
        // Every allowlisted peer MUST be marked optional. Keep this allowlist in sync
        // with `emitPackageJson()` in packages/babylon-lite/vite.config.ts.
        const ALLOWED_OPTIONAL_PEERS = ["@babylonjs/havok", "@webgpu/types"];
        const peers = (pkg.peerDependencies ?? {}) as Record<string, string>;
        const peerMeta = (pkg.peerDependenciesMeta ?? {}) as Record<string, { optional?: boolean }>;

        // The declared peers must be EXACTLY the allowlist: no unexpected peer may
        // leak in, and — just as importantly — the whole `peerDependencies` block
        // must not be accidentally dropped from `emitPackageJson()`, which would
        // silently regress the feature while still passing a subset check.
        expect(Object.keys(peers).sort()).toEqual([...ALLOWED_OPTIONAL_PEERS].sort());

        // ...and every one of them must be strictly optional so no package manager
        // errors or auto-installs when the corresponding feature is unused.
        for (const name of ALLOWED_OPTIONAL_PEERS) {
            expect(peerMeta[name]?.optional, `peer dependency '${name}' must be marked optional in peerDependenciesMeta`).toBe(true);
        }
    });
});

describe("Navcat published root contract", () => {
    it("keeps SDK internals out of the root declaration and exposes the full optional API", () => {
        const probe = resolve(BUILD_DIR, "navcat-root.probe.ts");
        try {
            writeFileSync(
                probe,
                `import {
    createNavcatManager, findNavcatNearestPoly, findNavcatPath, raycastNavcat, moveAlongNavcatSurface,
    replaceNavcatMesh, exportNavcatMesh, setNavcatFilter, disposeNavcatManager,
    extractNavcatGeometry, generateNavcatMesh, addNavcatConnection, removeNavcatConnection,
    isNavcatConnectionConnected, createNavcatDebugGeometry,
    type Mesh, type NavcatManager, type NavcatOptions, type NavcatGeometry, type NavcatConnection,
} from "./index.js";
declare const json: string;
declare const meshes: readonly Mesh[];
const options: NavcatOptions = { filter: { pass: n => n.flags !== 0, cost: (a,b,n,prev,next) => Math.hypot(b.x-a.x,b.y-a.y,b.z-a.z) } };
const manager: NavcatManager = await createNavcatManager(json, options);
const point = {x: 1,y: 0,z: 2};
const near = findNavcatNearestPoly(manager, point);
if (near.success) {
    raycastNavcat(manager, near.location, point);
    moveAlongNavcatSurface(manager, near.location, point);
}
const path = findNavcatPath(manager, point, point);
const complete: boolean = path.complete;
const geometry: NavcatGeometry = extractNavcatGeometry(meshes);
await generateNavcatMesh(geometry, { agentRadius: .3 });
const link: NavcatConnection = await addNavcatConnection(manager, { start: point,end: point,radius: .5 });
await isNavcatConnectionConnected(manager, link);
await removeNavcatConnection(manager, link);
await createNavcatDebugGeometry(manager, { search: path });
setNavcatFilter(manager, null);
replaceNavcatMesh(manager, exportNavcatMesh(manager));
disposeNavcatManager(manager);
// @ts-expect-error manager internals are not part of the published interface
manager._mesh;
// @ts-expect-error behavior is standalone, never attached to a public state handle
manager.findPath(point, point);
void complete;
`
            );
            const result = spawnSync(
                NODE,
                [
                    TSC_JS,
                    "--ignoreConfig",
                    "--noEmit",
                    "--strict",
                    "--target",
                    "es2022",
                    "--module",
                    "esnext",
                    "--moduleResolution",
                    "bundler",
                    "--lib",
                    "es2022,dom,dom.iterable",
                    "--types",
                    "webxr",
                    probe,
                ],
                { cwd: PACKAGE_DIR, encoding: "utf-8" }
            );
            expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
            const dts = readFileSync(DTS_PATH, "utf8");
            expect(dts).not.toMatch(/from ["'](?:navcat|mathcat)(?:\/[^"']*)?["']/);
        } finally {
            rmSync(probe, { force: true });
        }
    });

    it("ships both bundled MIT license texts", () => {
        const notice = readFileSync(resolve(BUILD_DIR, "NOTICE.txt"), "utf8");
        const navcatPackagePath = realpathSync(resolve(PACKAGE_DIR, "node_modules/navcat/package.json"));
        const navcatRequire = createRequire(navcatPackagePath);
        const navcat = JSON.parse(readFileSync(navcatPackagePath, "utf8")) as { version: string };
        const mathcat = JSON.parse(readFileSync(navcatRequire.resolve("mathcat/package.json"), "utf8")) as { version: string };
        for (const [name, { version }] of [
            ["navcat", navcat],
            ["mathcat", mathcat],
        ] as const) {
            const start = notice.indexOf(`${name} ${version}`);
            expect(start).toBeGreaterThanOrEqual(0);
            expect(notice.slice(start)).toContain("Copyright © 2025 Isaac Mason");
            expect(notice.slice(start)).toContain("Permission is hereby granted");
        }
    });
});
