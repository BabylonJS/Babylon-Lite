import { describe, expect, it } from "vitest";
import { breakingApiLines } from "../../../scripts/report-api-changes";

function apiDiff(removed: string, added: string): string {
    return ["diff --git a/target.api.md b/current.api.md", "--- a/target.api.md", "+++ b/current.api.md", "@@", `-${removed}`, `+${added}`].join("\n");
}

describe("API report breaking-change classifier", () => {
    it("treats trailing optional function parameters as additive", () => {
        const diff = apiDiff("export declare function createMesh(name: string): Mesh;", "export declare function createMesh(name: string, options?: MeshOptions): Mesh;");

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("treats trailing optional parameters on multiline functions as additive", () => {
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            " export function prepareShaderMaterialPipeline(",
            "     engine: EngineContext,",
            "     material: ShaderMaterial,",
            "     layout: ShaderMaterialPipelineLayout,",
            "-    target: RenderTarget | RenderTask",
            "+    target: RenderTarget | RenderTask,",
            "+    mesh?: Mesh",
            " ): Promise<void>;",
        ].join("\n");

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("flags trailing required parameters on multiline functions as breaking", () => {
        const removed = "target: RenderTarget | RenderTask";
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            " export function prepareShaderMaterialPipeline(",
            "-    target: RenderTarget | RenderTask",
            "+    target: RenderTarget | RenderTask,",
            "+    mesh: Mesh",
            " ): Promise<void>;",
        ].join("\n");

        expect(breakingApiLines(diff)).toEqual([removed]);
    });

    it("flags multiline parameter type changes even when an optional parameter is appended", () => {
        const removed = "target: RenderTarget | RenderTask";
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            " export function prepareShaderMaterialPipeline(",
            "-    target: RenderTarget | RenderTask",
            "+    target: RenderTarget,",
            "+    mesh?: Mesh",
            " ): Promise<void>;",
        ].join("\n");

        expect(breakingApiLines(diff)).toEqual([removed]);
    });

    it("does not let an optional parameter in another hunk excuse a comma change", () => {
        const removed = "target: RenderTarget | RenderTask";
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@ -1,2 +1,2 @@",
            "-    target: RenderTarget | RenderTask",
            "+    target: RenderTarget | RenderTask,",
            "@@ -20,1 +20,2 @@",
            "+    mesh?: Mesh",
        ].join("\n");

        expect(breakingApiLines(diff)).toEqual([removed]);
    });

    it("treats trailing rest parameters as additive", () => {
        const diff = apiDiff("export declare function setDefines(name: string): void;", "export declare function setDefines(name: string, ...defines: string[]): void;");

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("flags added required function parameters as breaking", () => {
        const diff = apiDiff("export declare function createMesh(name: string): Mesh;", "export declare function createMesh(name: string, options: MeshOptions): Mesh;");

        expect(breakingApiLines(diff)).toEqual(["export declare function createMesh(name: string): Mesh;"]);
    });

    it("flags parameter type changes as breaking", () => {
        const diff = apiDiff("export declare function setColor(color: string): void;", "export declare function setColor(color: Color3): void;");

        expect(breakingApiLines(diff)).toEqual(["export declare function setColor(color: string): void;"]);
    });

    it("treats a parameter widening to a union superset as additive", () => {
        const diff = apiDiff(
            "export declare function removeFromScene(scene: SceneContext, mesh: Mesh): void;",
            "export declare function removeFromScene(scene: SceneContext, entity: Mesh | LightBase | Camera): void;"
        );

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("treats the storage-buffer input and options widening as additive", () => {
        const diff = apiDiff(
            "export function createStorageBuffer(engine: EngineContext, data: ArrayBufferView, label?: string): StorageBuffer;",
            "export function createStorageBuffer(engine: EngineContext, source: ArrayBufferView | number, labelOrOptions?: string | StorageBufferOptions): StorageBuffer;"
        );

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("treats a non-union parameter widening into a union as additive", () => {
        const diff = apiDiff("export declare function add(entity: Mesh): void;", "export declare function add(entity: Mesh | LightBase): void;");

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("flags a parameter union that drops the original type as breaking", () => {
        const diff = apiDiff("export declare function add(entity: Mesh): void;", "export declare function add(entity: LightBase | Camera): void;");

        expect(breakingApiLines(diff)).toEqual(["export declare function add(entity: Mesh): void;"]);
    });

    it("flags a pure parameter rename (no widening) as breaking", () => {
        const diff = apiDiff("export declare function add(mesh: Mesh): void;", "export declare function add(entity: Mesh): void;");

        expect(breakingApiLines(diff)).toEqual(["export declare function add(mesh: Mesh): void;"]);
    });

    it("flags return type changes as breaking", () => {
        const diff = apiDiff("export declare function createMesh(name: string): Mesh;", "export declare function createMesh(name: string): Promise<Mesh>;");

        expect(breakingApiLines(diff)).toEqual(["export declare function createMesh(name: string): Mesh;"]);
    });

    it("treats a standalone function's void return becoming an unsubscribe callback as additive", () => {
        const diff = apiDiff(
            "export declare function onSceneDispose(scene: SceneContext, cb: () => void): void;",
            "export declare function onSceneDispose(scene: SceneContext, callback: () => void): () => void;"
        );

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("preserves an unchanged explicit this parameter when a void return becomes an unsubscribe callback", () => {
        const diff = apiDiff(
            "export declare function subscribe(this: object, cb: () => void): void;",
            "export declare function subscribe(this: object, callback: () => void): () => void;"
        );

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("flags an explicit this parameter becoming a positional parameter", () => {
        const removed = "export declare function subscribe(this: object, cb: () => void): void;";
        const diff = apiDiff(removed, "export declare function subscribe(context: object, cb: () => void): () => void;");

        expect(breakingApiLines(diff)).toEqual([removed]);
    });

    it("does not hide an explicit this parameter change behind input widening", () => {
        const removed = "export declare function subscribe(this: Mesh, cb: () => void): void;";
        const diff = apiDiff(removed, "export declare function subscribe(context: Mesh | LightBase, cb: () => void): void;");

        expect(breakingApiLines(diff)).toEqual([removed]);
    });

    it("does not excuse changed inputs when a void return becomes an unsubscribe callback", () => {
        const removed = "export declare function onSceneDispose(scene: SceneContext, callback: () => void): void;";
        const diff = apiDiff(removed, "export declare function onSceneDispose(scene: Scene, callback: () => void): () => void;");

        expect(breakingApiLines(diff)).toEqual([removed]);
    });

    it("does not apply the unsubscribe-return rule to methods or unrelated returns", () => {
        expect(breakingApiLines(apiDiff("onDispose(callback: () => void): void;", "onDispose(callback: () => void): () => void;"))).toEqual([
            "onDispose(callback: () => void): void;",
        ]);
        expect(breakingApiLines(apiDiff("export declare function load(): Mesh;", "export declare function load(): () => void;"))).toEqual([
            "export declare function load(): Mesh;",
        ]);
        expect(breakingApiLines(apiDiff("export declare function start(): void;", "export declare function start(): Promise<() => void>;"))).toEqual([
            "export declare function start(): void;",
        ]);
    });

    it("treats a const literal widening to its primitive base as additive", () => {
        const diff = apiDiff('export const VERSION = "0.1.0";', "export const VERSION: string;");

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("treats numeric and boolean const literal widening as additive", () => {
        expect(breakingApiLines(apiDiff("export const MAX = 100;", "export const MAX: number;"))).toEqual([]);
        expect(breakingApiLines(apiDiff("export const ENABLED = true;", "export const ENABLED: boolean;"))).toEqual([]);
    });

    it("flags a const widening to an unrelated type as breaking", () => {
        const diff = apiDiff('export const VERSION = "0.1.0";', "export const VERSION: number;");

        expect(breakingApiLines(diff)).toEqual(['export const VERSION = "0.1.0";']);
    });

    it("flags a renamed const as breaking", () => {
        const diff = apiDiff('export const VERSION = "0.1.0";', "export const REVISION: string;");

        expect(breakingApiLines(diff)).toEqual(['export const VERSION = "0.1.0";']);
    });

    it("treats a TypedArray gaining its TS 5.7 buffer type argument as additive", () => {
        expect(breakingApiLines(apiDiff("readonly weights: Float32Array;", "readonly weights: Float32Array<ArrayBuffer>;"))).toEqual([]);
        expect(breakingApiLines(apiDiff("readonly weights: Float32Array<ArrayBuffer>;", "readonly weights: Float32Array;"))).toEqual([]);
    });

    it("treats TypedArray buffer-argument changes inside composite types as additive", () => {
        const diff = apiDiff(
            "readonly targets: readonly { positions: Float32Array; normals: Float32Array | null }[];",
            "readonly targets: readonly { positions: Float32Array<ArrayBuffer>; normals: Float32Array<ArrayBuffer> | null }[];"
        );

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("still flags a genuine TypedArray element-type change as breaking", () => {
        const diff = apiDiff("readonly weights: Float32Array<ArrayBuffer>;", "readonly weights: Float64Array<ArrayBuffer>;");

        expect(breakingApiLines(diff)).toEqual(["readonly weights: Float32Array<ArrayBuffer>;"]);
    });

    it("still flags a non-default backing-buffer change as breaking", () => {
        const diff = apiDiff("readonly weights: Float32Array<ArrayBuffer>;", "readonly weights: Float32Array<SharedArrayBuffer>;");

        expect(breakingApiLines(diff)).toEqual(["readonly weights: Float32Array<ArrayBuffer>;"]);
    });

    it("treats a union type alias gaining members as additive", () => {
        const diff = apiDiff(
            'export type ShaderAttributeName = "position" | "normal" | "uv" | "uv2" | "tangent" | "color";',
            'export type ShaderAttributeName = "position" | "normal" | "uv" | "uv2" | "tangent" | "color" | "joints" | "weights" | "joints1" | "weights1";'
        );

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("treats a `declare type` union gaining members as additive", () => {
        const diff = apiDiff('export declare type Mode = "a" | "b";', 'export declare type Mode = "a" | "b" | "c";');

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("flags a union that drops a member as breaking", () => {
        const removed = 'export type Mode = "a" | "b" | "c";';
        const diff = apiDiff(removed, 'export type Mode = "a" | "b";');

        expect(breakingApiLines(diff)).toEqual([removed]);
    });

    it("flags a union that renames a member as breaking", () => {
        const removed = 'export type Mode = "a" | "b";';
        const diff = apiDiff(removed, 'export type Mode = "a" | "c";');

        expect(breakingApiLines(diff)).toEqual([removed]);
    });

    it("flags a renamed union alias as breaking even when it gains members", () => {
        const removed = 'export type Mode = "a" | "b";';
        const diff = apiDiff(removed, 'export type Kind = "a" | "b" | "c";');

        expect(breakingApiLines(diff)).toEqual([removed]);
    });

    it("does not flag purely added API lines", () => {
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            "+export declare function createMesh(name: string): Mesh;",
        ].join("\n");

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("ignores API Extractor moving undocumented comments onto declarations", () => {
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            " export interface ShaderMaterial extends Material {",
            "     // (undocumented)",
            "-    readonly attributes: readonly ShaderAttributeName[];",
            "-    // (undocumented)",
            "-    readonly blend?: GPUBlendState;",
            "+    readonly attributes: readonly ShaderAttributeName[]; // (undocumented)",
            "+    readonly blend?: GPUBlendState; // (undocumented)",
            " }",
        ].join("\n");

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("still flags a member type change when an undocumented comment also moves", () => {
        const removed = "readonly blend?: GPUBlendState;";
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            "-    readonly blend?: GPUBlendState;",
            "-    // (undocumented)",
            "+    readonly blend?: GPUColorTargetState; // (undocumented)",
        ].join("\n");

        expect(breakingApiLines(diff)).toEqual([removed]);
    });

    it("still flags an actual member removal amid undocumented comment churn", () => {
        const removed = "readonly removedValue: string;";
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            "-    readonly removedValue: string;",
            "-    readonly stableValue: number;",
            "-    // (undocumented)",
            "+    readonly stableValue: number; // (undocumented)",
        ].join("\n");

        expect(breakingApiLines(diff)).toEqual([removed]);
    });

    it("treats properties that only drop their readonly modifier as additive", () => {
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@ -5288,10 +5288,8 @@ export interface GlowPostProcessTask extends Task {",
            "     neutralColor: GlowColor;",
            "-    // (undocumented)",
            "-    readonly outputTexture: RenderTarget;",
            "-    // (undocumented)",
            "-    readonly resolveTexture: RenderTarget | undefined;",
            "+    outputTexture: RenderTarget;",
            "+    resolveTexture: RenderTarget | undefined;",
            " }",
        ].join("\n");

        expect(breakingApiLines(diff)).toEqual([]);
        expect(breakingApiLines(apiDiff("static readonly DefaultSize: number;", "static DefaultSize: number;"))).toEqual([]);
    });

    it("still flags a relaxed readonly property whose type changes, and a readonly array parameter becoming mutable", () => {
        expect(breakingApiLines(apiDiff("readonly outputTexture: RenderTarget;", "outputTexture: RenderTarget | null;"))).toEqual(["readonly outputTexture: RenderTarget;"]);
        const parameter = "export declare function setValues(values: readonly number[]): void;";
        expect(breakingApiLines(apiDiff(parameter, "export declare function setValues(values: number[]): void;"))).toEqual([parameter]);
    });

    it("treats overloads collapsed into one widened union signature as additive", () => {
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            "-export function loadGltf(engine: EngineContext, url: string): Promise<AssetContainer>;",
            "-export function loadGltf(engine: EngineContext, data: ArrayBuffer | Blob): Promise<AssetContainer>;",
            "+export function loadGltf(engine: EngineContext, source: string | ArrayBuffer | Blob): Promise<AssetContainer>;",
        ].join("\n");

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("treats a widened single parameter type as additive", () => {
        const diff = apiDiff("export declare function setColor(color: string): void;", "export declare function setColor(color: string | Color3): void;");

        expect(breakingApiLines(diff)).toEqual([]);
    });

    it("flags a narrowed parameter union as breaking", () => {
        const removed = "export declare function setColor(color: string | Color3): void;";
        const diff = apiDiff(removed, "export declare function setColor(color: string): void;");

        expect(breakingApiLines(diff)).toEqual([removed]);
    });

    it("does not treat a widened optional parameter as matching a required one", () => {
        const removed = "export declare function setColor(color: string): void;";
        const diff = apiDiff(removed, "export declare function setColor(color?: string | Color3): void;");

        expect(breakingApiLines(diff)).toEqual([removed]);
    });
});

/**
 * A parameter's interface type may be swapped for one that only adds OPTIONAL members —
 * usually via `extends`. TypeScript is structural, so existing callers keep compiling.
 * Proving that needs the full `.api.md`: the inherited members typically live in a base
 * type that pre-dates the PR and therefore never shows up in the diff.
 */
function apiReport(...declarations: string[]): string {
    return ['## API Report File for "@babylonjs/lite"', "", "```ts", ...declarations, "```", ""].join("\n");
}

describe("API report type-alias parameter classifier", () => {
    const sceneEntity = "export type SceneEntity = Mesh | LightBase | Camera | ShadowGenerator | TransformNode | AssetContainer;";

    it("treats an inline input union replaced by an equal non-generic alias as additive", () => {
        const report = apiReport(sceneEntity);
        const inline = "Mesh | LightBase | Camera | ShadowGenerator | TransformNode | AssetContainer";

        expect(
            breakingApiLines(
                apiDiff(
                    `export declare function addToScene(scene: SceneContext, entity: ${inline}): void;`,
                    "export declare function addToScene(scene: SceneContext, entity: SceneEntity): void;"
                ),
                report
            )
        ).toEqual([]);
    });

    it("does not resolve a callable type parameter when its constraint contains an arrow", () => {
        const removed = "export declare function take<Choice extends string, T extends () => void>(value: string | number): void;";
        const added = "export declare function take<Choice extends string, T extends () => void>(value: Choice): void;";
        const report = apiReport("export type Choice = string | number;");

        expect(breakingApiLines(apiDiff(removed, added), report)).toEqual([removed]);
    });

    it("does not resolve a callable type parameter as a report-level alias", () => {
        const removed = "export declare function take<Choice extends string>(value: string | number): void;";
        const added = "export declare function take<Choice extends string>(value: Choice): void;";
        const report = apiReport("export type Choice = string | number;");

        expect(breakingApiLines(apiDiff(removed, added), report)).toEqual([removed]);
    });

    it("does not resolve a method parameter as a report-level alias", () => {
        const removed = "take(value: string | number): void;";
        const added = "take(value: Choice): void;";
        const report = apiReport("export type Choice = string | number;");

        expect(breakingApiLines(apiDiff(removed, added), report)).toEqual([removed]);
    });

    it("flags narrowed, unresolved, recursive, and generic aliases", () => {
        const removed = "export declare function add(entity: Mesh | LightBase): void;";

        expect(breakingApiLines(apiDiff(removed, "export declare function add(entity: SceneEntity): void;"), apiReport("export type SceneEntity = Mesh;"))).toEqual([removed]);
        expect(breakingApiLines(apiDiff(removed, "export declare function add(entity: SceneEntity): void;"), apiReport("export type SceneEntity = MissingAlias;"))).toEqual([
            removed,
        ]);
        expect(breakingApiLines(apiDiff(removed, "export declare function add(entity: SceneEntity): void;"), apiReport("export type SceneEntity = SceneEntity;"))).toEqual([
            removed,
        ]);
        expect(
            breakingApiLines(apiDiff(removed, "export declare function add(entity: SceneEntity<Mesh | LightBase>): void;"), apiReport("export type SceneEntity<T> = T;"))
        ).toEqual([removed]);
    });

    it("does not apply alias equivalence to returns or excuse a pure rename", () => {
        const report = apiReport(sceneEntity);
        const removedReturn = "export declare function current(): Mesh | LightBase | Camera | ShadowGenerator | TransformNode | AssetContainer;";

        expect(breakingApiLines(apiDiff(removedReturn, "export declare function current(): SceneEntity;"), report)).toEqual([removedReturn]);
        expect(breakingApiLines(apiDiff("export declare function add(mesh: Mesh): void;", "export declare function add(entity: Mesh): void;"), report)).toEqual([
            "export declare function add(mesh: Mesh): void;",
        ]);
    });

    it("clears the exact scene lifecycle lines emitted by the current report", () => {
        const report = apiReport(sceneEntity);
        const inline = "Mesh | LightBase | Camera | ShadowGenerator | TransformNode | AssetContainer";
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            `-export function addToScene(scene: SceneContext, entity: ${inline}): void;`,
            "-export function onSceneDispose(scene: SceneContext, cb: () => void): void;",
            `-export function removeFromScene(scene: SceneContext, entity: ${inline}): void;`,
            "+export function addToScene(scene: SceneContext, entity: SceneEntity): void;",
            "+export function onSceneDispose(scene: SceneContext, callback: () => void): () => void;",
            "+export function removeFromScene(scene: SceneContext, entity: SceneEntity): void;",
        ].join("\n");

        expect(breakingApiLines(diff, report)).toEqual([]);
    });
});

describe("API report interface-substitution classifier", () => {
    const baseOptions = ["export interface TextureArrayOptions {", "    mipMaps?: boolean;", "    srgb?: boolean;", "}"].join("\n");
    const uploadOptions = ["export interface ArrayLayerUploadOptions {", "    invertY?: boolean;", "    premultiplyAlpha?: boolean;", "}"].join("\n");
    const removed = "export declare function createTexture2DArrayFromUrls(engine: EngineContext, urls: readonly string[], options?: TextureArrayOptions): Promise<Texture2DArray>;";
    const added =
        "export declare function createTexture2DArrayFromUrls(engine: EngineContext, urls: readonly string[], options?: TextureArrayFromUrlsOptions): Promise<Texture2DArray>;";

    it("treats a parameter interface that only adds optional members as additive", () => {
        const report = apiReport(baseOptions, uploadOptions, "export interface TextureArrayFromUrlsOptions extends TextureArrayOptions, ArrayLayerUploadOptions {}");

        expect(breakingApiLines(apiDiff(removed, added), report)).toEqual([]);
    });

    it("resolves optional members inherited through a multi-level extends chain", () => {
        const report = apiReport(
            baseOptions,
            uploadOptions,
            "export interface MidOptions extends TextureArrayOptions {}",
            "export interface TextureArrayFromUrlsOptions extends MidOptions, ArrayLayerUploadOptions {}"
        );

        expect(breakingApiLines(apiDiff(removed, added), report)).toEqual([]);
    });

    it("preserves interface substitution for non-generic methods", () => {
        const report = apiReport(baseOptions, uploadOptions, "export interface TextureArrayFromUrlsOptions extends TextureArrayOptions, ArrayLayerUploadOptions {}");
        const removedMethod = "configure(options?: TextureArrayOptions): void;";
        const addedMethod = "configure(options?: TextureArrayFromUrlsOptions): void;";

        expect(breakingApiLines(apiDiff(removedMethod, addedMethod), report)).toEqual([]);
    });

    it("does not resolve interface substitutions for generic callables", () => {
        const report = apiReport(baseOptions, uploadOptions, "export interface TextureArrayFromUrlsOptions extends TextureArrayOptions, ArrayLayerUploadOptions {}");
        const removedGeneric = "export declare function configure<Choice extends string, T extends () => void>(options?: TextureArrayOptions): void;";
        const addedGeneric = "export declare function configure<Choice extends string, T extends () => void>(options?: TextureArrayFromUrlsOptions): void;";

        expect(breakingApiLines(apiDiff(removedGeneric, addedGeneric), report)).toEqual([removedGeneric]);
    });

    it("flags a parameter interface that adds a required member as breaking", () => {
        const report = apiReport(baseOptions, "export interface TextureArrayFromUrlsOptions extends TextureArrayOptions {", "    invertY: boolean;", "}");

        expect(breakingApiLines(apiDiff(removed, added), report)).toEqual([removed]);
    });

    it("flags a parameter interface that drops an inherited member as breaking", () => {
        const report = apiReport(baseOptions, "export interface TextureArrayFromUrlsOptions {", "    mipMaps?: boolean;", "    invertY?: boolean;", "}");

        expect(breakingApiLines(apiDiff(removed, added), report)).toEqual([removed]);
    });

    it("flags a parameter interface that re-types a shared member as breaking", () => {
        const report = apiReport(baseOptions, "export interface TextureArrayFromUrlsOptions {", "    mipMaps?: number;", "    srgb?: boolean;", "}");

        expect(breakingApiLines(apiDiff(removed, added), report)).toEqual([removed]);
    });

    it("stays breaking when a base type cannot be resolved from the report", () => {
        const report = apiReport(baseOptions, "export interface TextureArrayFromUrlsOptions extends TextureArrayOptions, SomeExternalOptions {}");

        expect(breakingApiLines(apiDiff(removed, added), report)).toEqual([removed]);
    });

    it("stays breaking when no report is supplied", () => {
        expect(breakingApiLines(apiDiff(removed, added))).toEqual([removed]);
    });

    it("stays breaking for generic interfaces, which are never indexed", () => {
        const report = apiReport(baseOptions, "export interface TextureArrayFromUrlsOptions<T> extends TextureArrayOptions {}");

        expect(breakingApiLines(apiDiff(removed, added), report)).toEqual([removed]);
    });

    it("does not let an interface substitution excuse an unrelated parameter change", () => {
        const report = apiReport(baseOptions, uploadOptions, "export interface TextureArrayFromUrlsOptions extends TextureArrayOptions, ArrayLayerUploadOptions {}");
        const removedTwo = "export declare function load(source: string, options?: TextureArrayOptions): void;";
        const addedTwo = "export declare function load(source: Color3, options?: TextureArrayFromUrlsOptions): void;";

        expect(breakingApiLines(apiDiff(removedTwo, addedTwo), report)).toEqual([removedTwo]);
    });

    it("clears the exact lines API Extractor emitted for the 2D-array URL loader", () => {
        // Verbatim from the report that tripped the gate, including API Extractor's
        // `export function` (not `export declare function`) and the tuple parameter.
        const report = apiReport(
            "// @public",
            "export interface TextureArrayOptions {",
            "    mipMaps?: boolean;",
            "    srgb?: boolean;",
            "    addressModeU?: GPUAddressMode;",
            "    addressModeV?: GPUAddressMode;",
            "    minFilter?: GPUFilterMode;",
            "    magFilter?: GPUFilterMode;",
            "}",
            "",
            "// @public",
            "export interface ArrayLayerUploadOptions {",
            "    invertY?: boolean;",
            "    premultiplyAlpha?: boolean;",
            "}",
            "",
            "// @public",
            "export interface TextureArrayFromUrlsOptions extends TextureArrayOptions, ArrayLayerUploadOptions {}"
        );
        const removedReal =
            "export function createTexture2DArrayFromUrls(engine: EngineContext, urls: readonly [string, ...string[]], options?: TextureArrayOptions): Promise<Texture2DArray>;";
        const addedReal =
            "export function createTexture2DArrayFromUrls(engine: EngineContext, urls: readonly [string, ...string[]], options?: TextureArrayFromUrlsOptions): Promise<Texture2DArray>;";

        expect(breakingApiLines(apiDiff(removedReal, addedReal), report)).toEqual([]);
    });
});

describe("API report optional config member classifier", () => {
    const configReport = (name: string, member: string): string => apiReport("// @public", `export interface ${name} {`, "    bias?: number;", `    ${member}`, "}");
    const removed = 'composition?: "none" | "additive" | "color-bleed";';
    const added = 'composition?: "none" | "additive" | "color-bleed" | "accumulate";';

    it("treats an optional config member gaining union members as additive", () => {
        expect(breakingApiLines(apiDiff(removed, added), configReport("ScreenSpaceGlobalIlluminationPostProcessTaskConfig", added))).toEqual([]);
        expect(breakingApiLines(apiDiff("mode?: string;", "mode?: string | number;"), configReport("FogOptions", "mode?: string | number;"))).toEqual([]);
    });

    it("flags the same widening outside input configuration interfaces", () => {
        expect(breakingApiLines(apiDiff(removed, added), configReport("ScreenSpaceGlobalIlluminationPostProcessTask", added))).toEqual([removed]);
        const both = apiReport("export interface FooConfig {", `    ${added}`, "}", "export interface FooTask {", `    ${added}`, "}");
        expect(breakingApiLines(apiDiff(removed, added), both)).toEqual([removed]);
    });

    it("flags required members, dropped union members and a missing report", () => {
        const requiredRemoved = 'composition: "none" | "additive";';
        const requiredAdded = 'composition: "none" | "additive" | "accumulate";';
        expect(breakingApiLines(apiDiff(requiredRemoved, requiredAdded), configReport("FooConfig", requiredAdded))).toEqual([requiredRemoved]);
        const narrowed = 'composition?: "none" | "accumulate" | "other";';
        expect(breakingApiLines(apiDiff(removed, narrowed), configReport("FooConfig", narrowed))).toEqual([removed]);
        expect(breakingApiLines(apiDiff(removed, added))).toEqual([removed]);
    });

    it("flags a template member added to an optional config member", () => {
        const event = 'event?: "load";';
        const widened = 'event?: "load" | `on${string}`;';
        const report = apiReport("// @public", "export function getDefaults(): LoaderOptions;", "export interface LoaderOptions {", `    ${widened}`, "}");
        expect(breakingApiLines(apiDiff(event, widened), report)).toEqual([event]);
    });
});

describe("API report required-to-optional input classifier", () => {
    const functionReport = apiReport(
        "// @public",
        "export function loadEnvironment(",
        "    scene: SceneContext,",
        "    url: string,",
        "    options?: {",
        "        brdfUrl?: string;",
        "        signal?: AbortSignal;",
        "    }",
        "): Promise<EnvironmentLoadResult>;"
    );
    const blockDiff = (...lines: string[]): string => ["diff --git a/target.api.md b/current.api.md", "--- a/target.api.md", "+++ b/current.api.md", "@@", ...lines].join("\n");

    it("treats the CI-reported optional function options lines as additive", () => {
        const diff = blockDiff(
            "     url: string,",
            "-    options: {",
            "-        brdfUrl: string;",
            "+    options?: {",
            "+        brdfUrl?: string;",
            "         signal?: AbortSignal;"
        );

        expect(breakingApiLines(diff, functionReport)).toEqual([]);
    });

    it("does not let one relaxation excuse an unrelated removal in the same hunk", () => {
        const report = apiReport(
            "// @public",
            "export function load(",
            "    options: {",
            "        url?: string;",
            "    }",
            "): LoadResult;",
            "",
            "// @public",
            "export interface LoadResult {",
            "}"
        );
        const diff = blockDiff(
            " export function load(",
            "     options: {",
            "-        url: string;",
            "+        url?: string;",
            "     }",
            " ): LoadResult;",
            " export interface LoadResult {",
            "-    url: string;",
            " }"
        );

        expect(breakingApiLines(diff, report)).toEqual(["url: string;"]);
    });

    it("flags the relaxation on named interfaces, even ones named Options", () => {
        const namedReport = apiReport(
            "// @public",
            "export function getDefaults(): LoaderOptions;",
            "",
            "// @public",
            "export interface LoaderOptions {",
            "    readonly url?: string;",
            "}"
        );
        const nestedReport = apiReport(
            "// @public",
            "export function load(",
            "    options?: {",
            "        nested: {",
            "            url?: string;",
            "        };",
            "    }",
            "): void;"
        );
        const mixedReport = [functionReport, apiReport("// @public", "export class Loader {", "    brdfUrl?: string;", "}")].join("\n");

        expect(breakingApiLines(apiDiff("readonly url: string;", "readonly url?: string;"), namedReport)).toEqual(["readonly url: string;"]);
        expect(breakingApiLines(apiDiff("url: string;", "url?: string;"), nestedReport)).toEqual(["url: string;"]);
        expect(breakingApiLines(apiDiff("brdfUrl: string;", "brdfUrl?: string;"), mixedReport)).toEqual(["brdfUrl: string;"]);
        expect(breakingApiLines(apiDiff("brdfUrl: string;", "brdfUrl?: string;"))).toEqual(["brdfUrl: string;"]);
    });

    it("flags optional properties inside a wrapped callback parameter", () => {
        const report = apiReport(
            "// @public",
            "export function listen(",
            "    listener: (",
            "        details: {",
            "            token?: string;",
            "        }",
            "    ) => void,",
            "    options?: {",
            "        brdfUrl?: string;",
            "    }",
            "): void;"
        );

        expect(breakingApiLines(apiDiff("token: string;", "token?: string;"), report)).toEqual(["token: string;"]);
        expect(breakingApiLines(apiDiff("brdfUrl: string;", "brdfUrl?: string;"), report)).toEqual([]);
    });

    it("flags wrapped callback parameters when string literals contain parentheses", () => {
        const report = apiReport("// @public", "export function listen(", "    listener: (", '        quote: ")",', "        token?: string", "    ) => void", "): void;");

        expect(breakingApiLines(apiDiff("token: string", "token?: string"), report)).toEqual(["token: string"]);
    });

    it("does not mistake braces in string literals for the end of a nested object", () => {
        const report = apiReport(
            "// @public",
            "export function load(",
            "    options: {",
            "        nested: {",
            '            marker: "}";',
            "            url?: string;",
            "        };",
            "    }",
            "): void;"
        );

        expect(breakingApiLines(apiDiff("url: string;", "url?: string;"), report)).toEqual(["url: string;"]);
    });

    it("flags optional properties nested in generic tuple inputs", () => {
        const report = apiReport(
            "// @public",
            "export function listen(",
            "    listener: Handler<[",
            "        details: {",
            "            token?: string;",
            "        }",
            "    ]>,",
            "    options: {",
            "        brdfUrl?: string;",
            "    }",
            "): void;"
        );

        expect(breakingApiLines(apiDiff("token: string;", "token?: string;"), report)).toEqual(["token: string;"]);
        expect(breakingApiLines(apiDiff("brdfUrl: string;", "brdfUrl?: string;"), report)).toEqual([]);
    });

    it("fails closed when optionalizing an input on an overloaded function", () => {
        const report = apiReport("// @public", "export function load(", "    url?: string", "): Asset;", "// @public", "export function load(): Defaults;");

        expect(breakingApiLines(apiDiff("url: string", "url?: string"), report)).toEqual(["url: string"]);
    });

    it("counts overloads whose type parameter list wraps", () => {
        const report = apiReport("// @public", "export function load(", "    url?: string", "): Asset;", "// @public", "export function load<", "    T", ">(): T;");

        expect(breakingApiLines(apiDiff("url: string", "url?: string"), report)).toEqual(["url: string"]);
    });

    it("flags optional-to-required or type changes as breaking", () => {
        expect(breakingApiLines(apiDiff("brdfUrl?: string;", "brdfUrl: string;"), functionReport)).toEqual(["brdfUrl?: string;"]);
        expect(breakingApiLines(apiDiff("brdfUrl: string;", "brdfUrl?: number;"), functionReport)).toEqual(["brdfUrl: string;"]);
    });
});

describe("API report wrapped signature classifier", () => {
    const wrappedDiff = (addedType: string): string =>
        [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            " // @public",
            "-export function loadSky(scene: SceneContext, options: SkyLoadOptions): Promise<Sky>;",
            "+export function loadSky(",
            "+    scene: SceneContext,",
            `+    options: ${addedType}`,
            "+): Promise<Sky>;",
        ].join("\n");

    it("reports wrapped union widening conservatively when overload order is unknown", () => {
        expect(breakingApiLines(wrappedDiff("SkyOptions | SkyLoadOptions"))).toEqual(["export function loadSky(scene: SceneContext, options: SkyLoadOptions): Promise<Sky>;"]);
    });

    it("accepts wrapped union widening when both reports prove a single declaration", () => {
        const target = apiReport("// @public", "export function loadSky(scene: SceneContext, options: SkyLoadOptions): Promise<Sky>;");
        const current = apiReport("// @public", "export function loadSky(", "    scene: SceneContext,", "    options: SkyOptions | SkyLoadOptions", "): Promise<Sky>;");

        expect(breakingApiLines(wrappedDiff("SkyOptions | SkyLoadOptions"), current, target)).toEqual([]);
        expect(breakingApiLines(wrappedDiff("SkyOptions"), current, target)).toEqual(["export function loadSky(scene: SceneContext, options: SkyLoadOptions): Promise<Sky>;"]);
    });

    it("still flags a wrapped signature that replaces the parameter type", () => {
        expect(breakingApiLines(wrappedDiff("SkyOptions"))).toEqual(["export function loadSky(scene: SceneContext, options: SkyLoadOptions): Promise<Sky>;"]);
    });

    it("flags a wrapped widened overload moved after a broad overload", () => {
        const removed = 'export function classify(value: "x"): "specific";';
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            `-${removed}`,
            " export function classify(value: string): string;",
            "+export function classify(",
            '+    value: "x" | "y"',
            '+): "specific";',
        ].join("\n");
        const report = apiReport(
            "// @public",
            "export function classify(value: string): string;",
            "// @public",
            "export function classify(",
            '    value: "x" | "y"',
            '): "specific";'
        );
        const target = apiReport("// @public", removed, "// @public", "export function classify(value: string): string;");

        expect(breakingApiLines(diff, report, target)).toEqual([removed]);
    });

    function singleWrappedChange(removed: string, addedLines: string[]): string[] {
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            `-${removed}`,
            ...addedLines.map((line) => `+${line}`),
        ].join("\n");
        return breakingApiLines(diff, apiReport("// @public", ...addedLines), apiReport("// @public", removed));
    }

    it("flags a wrapped signature that appends a required rest tuple", () => {
        const removed = "export function loadSky(scene: SceneContext, url: string): Promise<Sky>;";
        expect(
            singleWrappedChange(removed, ["export function loadSky(", "    scene: SceneContext,", "    url: string,", "    ...args: [signal: AbortSignal]", "): Promise<Sky>;"])
        ).toEqual([removed]);
        expect(
            singleWrappedChange(removed, ["export function loadSky(", "    scene: SceneContext,", "    url: string,", "    ...signals: AbortSignal[]", "): Promise<Sky>;"])
        ).toEqual([]);
    });

    it("keeps multidimensional array rests optional", () => {
        const removed = "export function group(scene: SceneContext): void;";
        expect(singleWrappedChange(removed, ["export function group(", "    scene: SceneContext,", "    ...groups: string[][]", "): void;"])).toEqual([]);
        expect(singleWrappedChange(removed, ["export function group(", "    scene: SceneContext,", "    ...groups: [name: string][]", "): void;"])).toEqual([]);
        expect(singleWrappedChange(removed, ["export function group(", "    scene: SceneContext,", "    ...groups: [names: string[]]", "): void;"])).toEqual([removed]);
        expect(singleWrappedChange(removed, ["export function group(", "    scene: SceneContext,", "    ...values: Array<number | string>", "): void;"])).toEqual([]);
        expect(singleWrappedChange(removed, ["export function group(", "    scene: SceneContext,", "    ...values: [number] | string[]", "): void;"])).toEqual([removed]);
    });

    it("keeps an Array rest breaking when the report shadows Array", () => {
        const removed = "export function group(scene: SceneContext): void;";
        const addedLines = ["export function group(", "    scene: SceneContext,", "    ...values: Array<number | string>", "): void;"];
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            `-${removed}`,
            ...addedLines.map((line) => `+${line}`),
        ].join("\n");
        const report = apiReport("type Array<T> = [value: T];", "// @public", ...addedLines);
        expect(breakingApiLines(diff, report, apiReport("type Array<T> = [value: T];", "// @public", removed))).toEqual([removed]);
    });

    it("accepts a built-in Array rest when the report only shadows ReadonlyArray", () => {
        const removed = "export function group(scene: SceneContext): void;";
        const addedLines = ["export function group(", "    scene: SceneContext,", "    ...values: Array<number | string>", "): void;"];
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            `-${removed}`,
            ...addedLines.map((line) => `+${line}`),
        ].join("\n");
        const shadow = "type ReadonlyArray<T> = [value: T];";
        expect(breakingApiLines(diff, apiReport(shadow, "// @public", ...addedLines), apiReport(shadow, "// @public", removed))).toEqual([]);
        const readonlyDiff = diff.replace("Array<number | string>", "ReadonlyArray<number | string>");
        const readonlyLines = addedLines.map((line) => line.replace("Array<", "ReadonlyArray<"));
        expect(breakingApiLines(readonlyDiff, apiReport(shadow, "// @public", ...readonlyLines), apiReport(shadow, "// @public", removed))).toEqual([removed]);
    });

    it("accepts a parameter widening to a template union", () => {
        const removed = 'export function setEvent(event: "load"): void;';
        const added = 'export function setEvent(event: "load" | `on${string}`): void;';
        expect(breakingApiLines(apiDiff(removed, added), apiReport(added), apiReport(removed))).toEqual([]);
    });

    it("keeps template parameter widening breaking for callable types and unproven functions", () => {
        const handler = 'export type Handler = (event: "load") => void;';
        const widenedHandler = 'export type Handler = (event: "load" | `on${string}`) => void;';
        expect(breakingApiLines(apiDiff(handler, widenedHandler), apiReport(widenedHandler), apiReport(handler))).toEqual([handler]);
        const removed = 'export function setEvent(event: "load"): void;';
        expect(breakingApiLines(apiDiff(removed, 'export function setEvent(event: "load" | `on${string}`): void;'))).toEqual([removed]);
        const reading = 'export function setEvent(event: "load"): typeof event;';
        const widenedReading = 'export function setEvent(event: "load" | `on${string}`): typeof event;';
        expect(breakingApiLines(apiDiff(reading, widenedReading), apiReport(widenedReading), apiReport(reading))).toEqual([reading]);
    });

    it("rejects a sibling Array import before trusting an Array rest", () => {
        const removed = "export function group(scene: SceneContext): void;";
        const addedLines = ["export function group(", "    scene: SceneContext,", "    ...values: Array<number>", "): void;"];
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            `-${removed}`,
            ...addedLines.map((line) => `+${line}`),
        ].join("\n");
        const imports = ['import { Array } from "fixed-tuples";', "type ReadonlyArray<T> = [value: T];"];
        expect(breakingApiLines(diff, apiReport(...imports, "// @public", ...addedLines), apiReport(...imports, "// @public", removed))).toEqual([removed]);
        const aliased = ['import { from as Array } from "fixed-tuples";', "type ReadonlyArray<T> = [value: T];"];
        expect(breakingApiLines(diff, apiReport(...aliased, "// @public", ...addedLines), apiReport(...aliased, "// @public", removed))).toEqual([removed]);
    });

    it("accepts a required input relaxation when the return type is a type predicate", () => {
        const report = (returnType: string) => apiReport("// @public", "export function isReady(", "    options: {", "        url?: string;", "    }", `): ${returnType};`);
        expect(breakingApiLines(apiDiff("url: string;", "url?: string;"), report("options is ReadyOptions"))).toEqual([]);
        expect(breakingApiLines(apiDiff("url: string;", "url?: string;"), report("options is typeof options"))).toEqual(["url: string;"]);
    });

    it("flags a required input relaxation when a sibling parameter reads the input", () => {
        const report = apiReport(
            "// @public",
            "export function isReady(",
            "    options: {",
            "        url?: string;",
            "    },",
            "    validate: (value: typeof options) => void",
            "): options is ReadyOptions;"
        );
        expect(breakingApiLines(apiDiff("url: string;", "url?: string;"), report)).toEqual(["url: string;"]);
        const keyed = apiReport(
            "// @public",
            "export function isReady(",
            "    options: {",
            "        url?: string;",
            "    },",
            "    filter: {",
            "        typeof: string;",
            "    }",
            "): options is ReadyOptions;"
        );
        expect(breakingApiLines(apiDiff("url: string;", "url?: string;"), keyed)).toEqual([]);
    });

    it("keeps a union narrowing breaking when a nested template literal contains a pipe", () => {
        const removed = 'export type Key = `x${`a|b`}` | "c";';
        const diff = apiDiff(removed, 'export type Key = `x${`a|z`}` | `y${`q|b`}` | "c";');
        expect(breakingApiLines(diff)).toEqual([removed]);
    });

    it("keeps a template union widening breaking when the alias can be returned", () => {
        const removed = 'export type EventName = `on${string}` | "load";';
        const report = apiReport("// @public", 'export type EventName = `on${string}` | "load" | "error";', "export function currentEvent(): EventName;");
        expect(breakingApiLines(apiDiff(removed, 'export type EventName = `on${string}` | "load" | "error";'), report)).toEqual([removed]);
    });

    it("still splits unions when a quoted string contains a placeholder", () => {
        expect(breakingApiLines(apiDiff('export type Label = "${name}" | "none";', 'export type Label = "${name}" | "none" | "default";'))).toEqual([]);
    });

    it("flags a required input relaxation when the return type reads the parameter", () => {
        const report = apiReport("// @public", "export function f(", "    options: {", "        url?: string;", "    }", "): typeof options;");
        expect(breakingApiLines(apiDiff("url: string;", "url?: string;"), report)).toEqual(["url: string;"]);
    });

    it("accepts a required input relaxation when a return template has no type query", () => {
        const report = (returnType: string) => apiReport("// @public", "export function f(", "    options: {", "        url?: string;", "    }", `): ${returnType};`);
        expect(breakingApiLines(apiDiff("url: string;", "url?: string;"), report("`resolved:${string}`"))).toEqual([]);
        expect(breakingApiLines(apiDiff("url: string;", "url?: string;"), report("`resolved:${typeof options.url}`"))).toEqual(["url: string;"]);
    });

    it("accepts a required input relaxation when the return type only quotes typeof", () => {
        const report = apiReport("// @public", "export function f(", "    options: {", "        url?: string;", "    }", '): "typeof" | "instanceof";');
        expect(breakingApiLines(apiDiff("url: string;", "url?: string;"), report)).toEqual([]);
    });

    it("flags a wrapped generic signature whose widening can change inference", () => {
        const removed = "export function identity<T>(value: T, label: string): T;";
        expect(singleWrappedChange(removed, ["export function identity<T>(", "    value: T | unknown,", "    label: string", "): T;"])).toEqual([removed]);
    });

    it("compares whole string literal union members in a wrapped signature", () => {
        const removed = 'export function copy(scene: SceneContext, mode: "source|destination"): void;';
        expect(singleWrappedChange(removed, ["export function copy(", "    scene: SceneContext,", '    mode: "source|intermediate" | "staging|destination"', "): void;"])).toEqual([
            removed,
        ]);
        expect(singleWrappedChange(removed, ["export function copy(", "    scene: SceneContext,", '    mode: "source|destination" | "staging"', "): void;"])).toEqual([]);
    });
});

describe("API report wrapped signature block boundaries", () => {
    it("does not join a wrapped signature across unchanged context lines", () => {
        const diff = [
            "diff --git a/target.api.md b/current.api.md",
            "--- a/target.api.md",
            "+++ b/current.api.md",
            "@@",
            "-export function loadSky(scene: SceneContext, options: SkyLoadOptions): Promise<Sky>;",
            "+export function loadSky(",
            "+    scene: SceneContext,",
            "     extra: number,",
            "+    options: SkyOptions | SkyLoadOptions",
            "+): Promise<Sky>;",
        ].join("\n");

        expect(breakingApiLines(diff)).toEqual(["export function loadSky(scene: SceneContext, options: SkyLoadOptions): Promise<Sky>;"]);
    });
});
