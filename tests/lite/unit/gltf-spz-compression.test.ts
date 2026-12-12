import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GltfFeature, GltfLoadCtx } from "../../../packages/babylon-lite/src/loader-gltf/gltf-feature";
import type { AssetContainer } from "../../../packages/babylon-lite/src/asset-container";
import type { GltfSpzCompressionOptions } from "../../../packages/babylon-lite/src/loader-gltf/gltf-feature-spz-compression";
import type { GltfSpzData } from "../../../packages/babylon-lite/src/loader-gltf/gltf-spz-decode";
import { createTransformNode } from "../../../packages/babylon-lite/src/scene/transform-node";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";

const mocks = vi.hoisted(() => ({ attach: vi.fn(), wasm: vi.fn() }));
vi.mock("../../../packages/babylon-lite/src/loader-gltf/gltf-spz-attach", () => ({ attachSpzSplat: mocks.attach }));
vi.mock("../../../packages/babylon-lite/src/loader-gltf/gltf-spz-wasm", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    decodeSpzWasm: mocks.wasm,
}));

const NAME = "KHR_gaussian_splatting_compression_spz";

function spz(version = 2, degree = 0): Uint8Array<ArrayBuffer> {
    const components = ((degree + 1) ** 2 - 1) * 3;
    const bytes = new Uint8Array(16 + 19 + (version === 3 ? 1 : 0) + components);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 0x5053474e, true);
    view.setUint32(4, version, true);
    view.setUint32(8, 1, true);
    bytes[12] = degree;
    bytes[13] = 12;
    // Position (1, -2, 3), including signed 24-bit negative Y.
    bytes.set([0, 16, 0, 0, 224, 255, 0, 48, 0], 16);
    bytes.set([200, 128, 128, 128, 160, 176, 192], 25);
    if (version === 3) {
        view.setUint32(32, 3 << 30, true); // Largest W = 1; XYZ = 0.
    } else {
        bytes.set([140, 150, 160], 32);
    }
    bytes.fill(96, bytes.length - components);
    return bytes;
}

function spzV4(): Uint8Array<ArrayBuffer> {
    const streamSizes = [9, 1, 3, 3, 4];
    const tocOffset = 32;
    const bytes = new Uint8Array(tocOffset + streamSizes.length * 16 + streamSizes.length);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 0x5053474e, true);
    view.setUint32(4, 4, true);
    view.setUint32(8, 1, true);
    bytes[13] = 12;
    bytes[15] = streamSizes.length;
    view.setUint32(16, tocOffset, true);
    streamSizes.forEach((size, index) => {
        const entry = tocOffset + index * 16;
        view.setBigUint64(entry, 1n, true);
        view.setBigUint64(entry + 8, BigInt(size), true);
    });
    return bytes;
}

async function decode(bytes: Uint8Array, options: GltfSpzCompressionOptions = {}): Promise<GltfSpzData> {
    const { decodeGltfSpz } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-spz-decode");
    return decodeGltfSpz(bytes, options);
}

function testScene(): SceneContext {
    return {
        surface: { engine: {} },
        _deferredBuilders: [],
        _renderables: [],
        _disposables: [],
        _renderableVersion: 0,
    } as unknown as SceneContext;
}

async function ordinaryContainer(count = 1): Promise<AssetContainer> {
    const { default: feature } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-feature-gaussian-splatting");
    const parent = createTransformNode("parent");
    const json = {
        accessors: [{ type: "VEC3", count: 1 }],
        __gsSplats: Array.from({ length: count }, (_, index) => ({ name: `ordinary${index}`, attributes: { POSITION: 0 } })),
    };
    const ctx = { _json: json, _binChunk: new DataView(new ArrayBuffer(0)) } as unknown as GltfLoadCtx;
    return { entities: [parent], ...(await feature.applyAsset!([], parent, ctx)) };
}

function expectReported(report: () => void, error: Error): void {
    let actual: unknown;
    try {
        report();
    } catch (failure) {
        actual = failure;
    }
    expect(actual).toBe(error);
}

beforeEach(() => {
    vi.resetModules();
    mocks.attach.mockReset().mockImplementation(async (_scene, name: string) => ({ mesh: createTransformNode(name), detach: vi.fn() }));
    mocks.wasm.mockReset();
});

describe("glTF SPZ decoding", () => {
    it.each([2, 3])("decodes real gzip V%i and converts positions, rotations and covariance to LUF", async (version) => {
        const { parseSpz } = await import("../../../packages/babylon-lite/src/loader-splat/load-spz");
        const { buildSplatGeometry } = await import("../../../packages/babylon-lite/src/loader-splat/splat-data");
        const source = spz(version);
        const original = parseSpz(source.buffer);
        const result = await decode(gzipSync(source));
        expect(Array.from(new Float32Array(result.data).slice(0, 3))).toEqual([-1, -2, -3]);
        const before = new Uint8Array(original.data);
        const after = new Uint8Array(result.data);
        expect(Array.from(after.slice(24, 32))).toEqual([before[24], before[25], before[26], 200, before[28], 255 - before[29]!, before[30], 255 - before[31]!]);
        const a = buildSplatGeometry(original.data);
        const b = buildSplatGeometry(result.data);
        expect(b.covARGBA[0]).toBeCloseTo(a.covARGBA[0]!, 5);
        expect(b.covARGBA[1]).toBeCloseTo(-a.covARGBA[1]!, 5);
        expect(b.covARGBA[2]).toBeCloseTo(a.covARGBA[2]!, 5);
        expect(b.covBRGBA[1]).toBeCloseTo(-a.covBRGBA[1]!, 5);
        expect(mocks.wasm).not.toHaveBeenCalled();
    });

    it.each([1, 2, 3, 4])("preserves degree %i SH and rotates the correct real-SH bands", async (degree) => {
        const result = await decode(gzipSync(spz(2, degree)));
        expect(result.shDegree).toBe(degree);
        const flipped = new Set([1, 2, 3, 4, 11, 12, 13, 14, 15, 16, 17, 18]);
        const count = (degree + 1) ** 2 - 1;
        expect(Array.from(result.sh!)).toEqual(Array.from({ length: count * 3 }, (_, channel) => (flipped.has(Math.floor(channel / 3)) ? 160 : 96)));
    });

    it("rejects malformed and truncated data before attachment", async () => {
        const truncated = spz().subarray(0, 34);
        const invalid = spz();
        invalid[0] = 0;
        const degree = spz();
        degree[12] = 5;
        await expect(decode(new Uint8Array(3))).rejects.toThrow("header");
        await expect(decode(gzipSync(truncated))).rejects.toThrow("truncated");
        await expect(decode(invalid)).rejects.toThrow("header");
        await expect(decode(degree)).rejects.toThrow("invalid");
        await expect(decode(new Uint8Array([0x1f, 0x8b, 0]))).rejects.toThrow();
    });

    it("bounds gzip expansion and decodes a view with a nonzero byte offset", async () => {
        const { decompressGltfSpzGzip } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-spz-decode");
        await expect(decompressGltfSpzGzip(gzipSync(new Uint8Array(1024)), 512)).rejects.toThrow("exceeds 512 bytes");

        const source = spz(2);
        const padded = new Uint8Array(source.byteLength + 5);
        padded.set(source, 3);
        const result = await decode(padded.subarray(3, 3 + source.byteLength));
        expect(Array.from(new Float32Array(result.data).slice(0, 3))).toEqual([-1, -2, -3]);
    });

    it.each([2, 3])("retains the V%i antialiased-training flag without changing splat data", async (version) => {
        const source = spz(version, 1);
        const original = await decode(source);
        source[14] = 1;
        const antialiased = await decode(gzipSync(source));
        expect(antialiased.trainedWithAntialiasing).toBe(true);
        expect(antialiased.data).toEqual(original.data);
        expect(antialiased.sh).toEqual(original.sh);
    });

    it("loads the V4 adapter only for V4, respecting explicit codec disable and URL override", async () => {
        const bytes = spzV4();
        mocks.wasm.mockResolvedValue({ data: new ArrayBuffer(32) });
        await expect(decode(bytes, { spzLibraryUrl: undefined })).rejects.toThrow("V4 requires");
        expect(mocks.wasm).not.toHaveBeenCalled();
        await decode(bytes, { spzLibraryUrl: "https://example.test/spz.js" });
        expect(mocks.wasm).toHaveBeenLastCalledWith(bytes, "https://example.test/spz.js");
        await decode(bytes);
        expect(mocks.wasm).toHaveBeenLastCalledWith(bytes, "https://unpkg.com/@adobe/spz@0.2.2/dist/spz.js");
        mocks.wasm.mockRejectedValueOnce(new Error("codec failure"));
        await expect(decode(bytes)).rejects.toThrow("codec failure");
    });

    it("rejects inconsistent V4 stream sizes before loading the codec", async () => {
        const bytes = spzV4();
        new DataView(bytes.buffer).setUint32(8, 0xffffffff, true);
        await expect(decode(bytes)).rejects.toThrow("V4 stream sizes");
        expect(mocks.wasm).not.toHaveBeenCalled();
    });

    it("rejects V4 tables outside the payload and oversized expanded streams before loading the codec", async () => {
        const invalidToc = spzV4();
        new DataView(invalidToc.buffer).setUint32(16, 0xffffffff, true);
        await expect(decode(invalidToc)).rejects.toThrow("header or table of contents");

        const oversized = spzV4();
        const view = new DataView(oversized.buffer);
        const count = 11_000_000;
        view.setUint32(8, count, true);
        [9, 1, 3, 3, 4].forEach((size, index) => {
            view.setBigUint64(32 + index * 16 + 8, BigInt(count * size), true);
        });
        await expect(decode(oversized)).rejects.toThrow("V4 payload exceeds its declared bounds");
        expect(mocks.wasm).not.toHaveBeenCalled();
    });

    it("retries codec initialization after a rejected promise", async () => {
        const { _loadSpzModule } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-spz-wasm");
        const codec = { CoordinateSystem: { LUF: 0 }, loadSpzFromBuffer: vi.fn() };
        const load = vi.fn().mockRejectedValueOnce(new Error("transient")).mockResolvedValue(codec);
        await expect(_loadSpzModule("retry-test", load)).rejects.toThrow("transient");
        await expect(_loadSpzModule("retry-test", load)).resolves.toBe(codec);
        expect(load).toHaveBeenCalledTimes(2);
    });

    it("packs a V4 LUF cloud without another coordinate conversion", async () => {
        const { packSpzCloud } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-spz-wasm");
        const result = packSpzCloud({
            numPoints: 1,
            shDegree: 1,
            positions: new Float32Array([-1, 2, -3]),
            scales: new Float32Array([0, Math.log(2), Math.log(3)]),
            colors: new Float32Array([0, -4, 4]),
            alphas: new Float32Array([0]),
            rotations: new Float32Array([0, 0, 0, 1]),
            sh: new Float32Array([-1, 0, 1, 0, 0, 0, 0, 0, 0]),
            antialiased: true,
        });
        expect(result.trainedWithAntialiasing).toBe(true);
        const floats = Array.from(new Float32Array(result.data).slice(0, 6));
        expect(floats.slice(0, 3)).toEqual([-1, 2, -3]);
        expect(floats[3]).toBe(1);
        expect(floats[4]).toBeCloseTo(2);
        expect(floats[5]).toBeCloseTo(3);
        expect(Array.from(new Uint8Array(result.data).slice(24))).toEqual([128, 0, 255, 128, 255, 128, 128, 128]);
        expect(Array.from(result.sh!.slice(0, 3))).toEqual([0, 128, 255]);
    });
});

async function enabledFeature(name = NAME + "_2"): Promise<GltfFeature> {
    const { enableGltfSpzCompression } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-feature-spz-compression");
    const { _appendEnabledGltfFeatures } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-feature-hooks");
    enableGltfSpzCompression();
    enableGltfSpzCompression();
    const features: GltfFeature[] = [{ id: "uncompressed" }];
    _appendEnabledGltfFeatures({ extensionsUsed: [name] }, features);
    expect(features.map((feature) => feature.id)).toEqual([NAME, "uncompressed"]);
    return features[0]!;
}

function asset(name = NAME + "_2", antialiased = false) {
    const source = spz(2, 3);
    source[14] = antialiased ? 1 : 0;
    const payload = gzipSync(source);
    const binary = new Uint8Array(payload.length + 20);
    binary.set(payload, 16);
    const compressed = { mode: 0, attributes: {}, extensions: { KHR_gaussian_splatting: { extensions: { [name]: { bufferView: 0 } } } } };
    const triangle = { mode: 4, attributes: { POSITION: 1 } };
    const json = {
        extensionsUsed: ["KHR_gaussian_splatting", name],
        bufferViews: [{ byteOffset: 12, byteLength: payload.length }],
        meshes: [{ primitives: [compressed, triangle] }],
        nodes: [{ mesh: 0 }, { mesh: 0 }, { mesh: 0 }],
        scenes: [{ nodes: [0, 1] }],
        scene: 0,
    };
    return { json, triangle, compressed, binary: new DataView(binary.buffer, 4) };
}

describe("opt-in SPZ glTF feature", () => {
    it.each([NAME, NAME + "_2"])("consumes only compressed primitives for %s and attaches each reachable node", async (name) => {
        const feature = await enabledFeature(name);
        const { json, triangle, binary } = asset(name);
        await feature.preParse!(json, binary);
        expect(json.meshes[0]!.primitives).toEqual([triangle]);
        const parent = createTransformNode("parent");
        const second = createTransformNode("second", 4, 5, 6);
        const ctx = { _json: json, _nodeMap: [parent, second, undefined] } as unknown as GltfLoadCtx;
        const fragment = await feature.applyAsset!([], parent, ctx);
        const container: AssetContainer = { entities: [parent], ...fragment };
        const scene = testScene();
        // A mixed asset's uncompressed feature may already have contributed its own promises.
        const existing = Promise.resolve(createTransformNode("existing"));
        container._gaussianSplats = [existing] as unknown as NonNullable<AssetContainer["_gaussianSplats"]>;
        container._sceneSetup!(scene, container);
        await Promise.all(scene._deferredBuilders.splice(0).map((build) => build()));
        expect(container._gaussianSplats).toHaveLength(3);
        expect(container._gaussianSplats![0]).toBe(existing);
        expect(mocks.attach).toHaveBeenCalledTimes(2);
        expect(mocks.attach.mock.calls[0]![2].shDegree).toBe(3);
        expect(parent.children[0]!.parent).toBe(parent);
        expect(second.children[0]!.parent).toBe(second);
        expect(parent.children[0]!.scaling.y).toBe(-1);
    });

    it("does not register or alter ordinary glTF loads", async () => {
        await enabledFeature();
        const { _appendEnabledGltfFeatures } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-feature-hooks");
        const features: GltfFeature[] = [];
        _appendEnabledGltfFeatures({ extensionsUsed: ["KHR_gaussian_splatting"] }, features);
        expect(features).toEqual([]);
    });

    it("selects compensated reconstruction only when the SPZ metadata requires it", async () => {
        const feature = await enabledFeature();
        for (const antialiased of [false, true]) {
            const source = asset(NAME + "_2", antialiased);
            await feature.preParse!(source.json, source.binary);
            const parent = createTransformNode("parent");
            const fragment = await feature.applyAsset!([], parent, { _json: source.json, _nodeMap: [parent] } as unknown as GltfLoadCtx);
            const container: AssetContainer = { entities: [parent], ...fragment };
            const scene = testScene();
            container._sceneSetup!(scene, container);
            await Promise.all(scene._deferredBuilders.splice(0).map((build) => build()));
            const fragments = mocks.attach.mock.lastCall![3] as { id: string }[] | undefined;
            expect(fragments?.map((fragment) => fragment.id)).toEqual(antialiased ? ["spzCompensation"] : undefined);
        }
    });

    it("rejects invalid topology and invalid binary windows", async () => {
        const feature = await enabledFeature();
        const wrongMode = asset();
        wrongMode.compressed.mode = 4;
        await expect(feature.preParse!(wrongMode.json, wrongMode.binary)).rejects.toThrow("POINTS");
        for (const offset of [-1, 1.5, 100000]) {
            const invalid = asset();
            invalid.json.bufferViews[0]!.byteOffset = offset;
            await expect(feature.preParse!(invalid.json, invalid.binary)).rejects.toThrow("bufferView");
        }
        const missing = asset();
        missing.json.bufferViews = [];
        await expect(feature.preParse!(missing.json, missing.binary)).rejects.toThrow("bufferView");
    });

    it("keeps concurrent asset preparation separate", async () => {
        const feature = await enabledFeature();
        const first = asset();
        const second = asset();
        second.json.meshes[0]!.primitives = [];
        await Promise.all([feature.preParse!(first.json, first.binary), feature.preParse!(second.json, second.binary)]);
        for (const [source, expected] of [
            [first, 1],
            [second, 0],
        ] as const) {
            const parent = createTransformNode("parent");
            const fragment = await feature.applyAsset!([], parent, { _json: source.json, _nodeMap: [parent] } as unknown as GltfLoadCtx);
            const container: AssetContainer = { entities: [parent], ...fragment };
            if (expected) {
                const scene = testScene();
                container._sceneSetup!(scene, container);
                expect(container._gaussianSplats).toHaveLength(expected);
                await Promise.all(scene._deferredBuilders.splice(0).map((build) => build()));
            } else {
                expect(container._gaussianSplats ?? []).toHaveLength(0);
            }
        }
    });

    it("does not decode compressed primitives outside the selected glTF scene", async () => {
        const feature = await enabledFeature();
        const source = asset();
        source.json.meshes[0]!.primitives = [source.triangle];
        source.json.meshes.push({ primitives: [source.compressed] });
        source.json.nodes = [{ mesh: 0 }, { mesh: 1 }];
        source.json.scenes = [{ nodes: [0] }, { nodes: [1] }];
        source.json.bufferViews[0]!.byteOffset = 0;
        const bytes = spzV4();
        source.binary = new DataView(bytes.buffer);
        source.json.bufferViews[0]!.byteLength = bytes.byteLength;
        await feature.preParse!(source.json, source.binary);

        const parent = createTransformNode("selected");
        const fragment = await feature.applyAsset!([], parent, { _json: source.json, _nodeMap: [parent, createTransformNode("other")] } as unknown as GltfLoadCtx);
        expect(source.json.meshes[1]!.primitives).toEqual([]);
        expect(fragment).toEqual({});
        expect(mocks.wasm).not.toHaveBeenCalled();
        expect(mocks.attach).not.toHaveBeenCalled();
    });

    it("applies the SPZ compensation fragment to the GPU picking shader", async () => {
        const { gsSpzCompensationFragment } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-spz-compensation");
        const { _buildPickingWgsl } = await import("../../../packages/babylon-lite/src/picking/gs-picking-pipeline");
        const shader = _buildPickingWgsl(false, [gsSpzCompensationFragment]);
        expect(shader).toContain("spzDetOriginal");
        expect(shader).toContain("c2[0][0] -= 0.2;");
        expect(shader).not.toContain("GS_VERTEX_KERNEL");
    });

    it("waits for async attachments during scene registration and inherits hidden-node state", async () => {
        const feature = await enabledFeature();
        const source = asset();
        await feature.preParse!(source.json, source.binary);
        const parent = createTransformNode("hidden");
        const { setSubtreeVisible } = await import("../../../packages/babylon-lite/src/scene/visibility");
        setSubtreeVisible(parent, false);
        const fragment = await feature.applyAsset!([], parent, { _json: source.json, _nodeMap: [parent] } as unknown as GltfLoadCtx);
        const container: AssetContainer = { entities: [parent], ...fragment };
        const scene = testScene();
        let release!: () => void;
        mocks.attach.mockReturnValueOnce(
            new Promise((resolve) => {
                release = () => resolve({ mesh: createTransformNode("splat"), detach: vi.fn() });
            })
        );
        container._sceneSetup!(scene, container);
        const build = scene._deferredBuilders[0]!();
        let settled = false;
        void Promise.resolve(build).then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);
        release();
        await build;
        const splat = parent.children[0]!;
        expect(splat.visible).toBe(false);
        expect(splat.parent).toBe(parent);
    });

    it("lets the remaining scene register without waiting for a removed pending container", async () => {
        const { addToScene } = await import("../../../packages/babylon-lite/src/scene/scene-core");
        const { removeFromScene } = await import("../../../packages/babylon-lite/src/scene/scene-remove");
        const feature = await enabledFeature();
        const source = asset();
        source.json.nodes = [{ mesh: 0 }];
        source.json.scenes = [{ nodes: [0] }];
        await feature.preParse!(source.json, source.binary);
        const parent = createTransformNode("parent");
        const fragment = await feature.applyAsset!([], parent, { _json: source.json, _nodeMap: [parent] } as unknown as GltfLoadCtx);
        const container: AssetContainer = { entities: [], ...fragment };
        const scene = testScene();
        let fail!: (error: Error) => void;
        mocks.attach.mockReturnValueOnce(
            new Promise((_resolve, reject) => {
                fail = reject;
            })
        );

        addToScene(scene, container);
        const cancelled = mocks.attach.mock.lastCall![4] as () => boolean;
        expect(cancelled()).toBe(false);
        removeFromScene(scene, container);
        expect(cancelled()).toBe(true);
        // Mirrors registerScene draining deferred builders; it must not wait for the removed asset.
        await Promise.all(scene._deferredBuilders.splice(0).map((build) => build()));
        fail(new Error("SH chunk failed"));
        await expect(container._gaussianSplats![0]).rejects.toThrow("SH chunk failed");
        expect(parent.children).toHaveLength(0);
    });

    it("still fails scene registration when a live splat attachment fails", async () => {
        const feature = await enabledFeature();
        const source = asset();
        source.json.nodes = [{ mesh: 0 }];
        source.json.scenes = [{ nodes: [0] }];
        await feature.preParse!(source.json, source.binary);
        const parent = createTransformNode("parent");
        const fragment = await feature.applyAsset!([], parent, { _json: source.json, _nodeMap: [parent] } as unknown as GltfLoadCtx);
        const container: AssetContainer = { entities: [], ...fragment };
        const scene = testScene();
        mocks.attach.mockRejectedValueOnce(new Error("SH chunk failed"));
        container._sceneSetup!(scene, container);
        await expect(Promise.all(scene._deferredBuilders.splice(0).map((build) => build()))).rejects.toThrow("SH chunk failed");
    });

    it.each(["live", "removed before registration", "removed during registration"])("handles an ordinary attachment failure in a mixed asset: %s", async (state) => {
        const error = new Error("ordinary splat failed");
        let reject!: (error: Error) => void;
        const promise = new Promise<never>((_resolve, fail) => {
            reject = fail;
        });
        vi.doMock("../../../packages/babylon-lite/src/loader-splat/load-splat", () => ({ attachParsedSplat: () => promise }));
        try {
            const { createNullEngine } = await import("../../../packages/babylon-lite/src/engine/null-engine");
            const { addToScene, createSceneContext, registerScene } = await import("../../../packages/babylon-lite/src/scene/scene-core");
            const { removeFromScene } = await import("../../../packages/babylon-lite/src/scene/scene-remove");
            const spzFeature = await enabledFeature();
            const { default: ordinaryFeature } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-feature-gaussian-splatting");
            const source = asset();
            source.json.nodes = [{ mesh: 0 }];
            source.json.scenes = [{ nodes: [0] }];
            await spzFeature.preParse!(source.json, source.binary);
            const parent = createTransformNode("parent");
            const json = Object.assign(source.json, { accessors: [{ type: "VEC3", count: 1 }], __gsSplats: [{ name: "ordinary", attributes: { POSITION: 0 } }] });
            const ctx = { _json: json, _binChunk: new DataView(new ArrayBuffer(0)), _nodeMap: [parent] } as unknown as GltfLoadCtx;
            // Compose fragments in feature order, as loadGltf does.
            const container: AssetContainer = { entities: [parent] };
            for (const { _sceneSetup, ...rest } of [await spzFeature.applyAsset!([], parent, ctx), await ordinaryFeature.applyAsset!([], parent, ctx)]) {
                Object.assign(container, rest);
                const previous = container._sceneSetup;
                container._sceneSetup = (scene, target) => {
                    previous?.(scene, target);
                    _sceneSetup?.(scene, target);
                };
            }
            const scene = createSceneContext(createNullEngine(), { defaultRenderTask: false });
            addToScene(scene, container);
            if (state === "removed during registration") {
                const registration = registerScene(scene);
                removeFromScene(scene, container);
                await registration;
                reject(error);
            } else {
                reject(error);
                // Let the attachment fail before registration starts.
                await new Promise<void>((resolve) => setImmediate(resolve));
                if (state === "live") {
                    await expect(registerScene(scene)).rejects.toBe(error);
                } else {
                    removeFromScene(scene, container);
                    await registerScene(scene);
                }
            }
            expect(mocks.attach).toHaveBeenCalledOnce();
        } finally {
            vi.doUnmock("../../../packages/babylon-lite/src/loader-splat/load-splat");
        }
    });

    it.each([false, true])("reports ordinary splat failures after scene registration only for live insertions (removed: %s)", async (removed) => {
        const error = new Error("ordinary runtime splat failed");
        vi.doMock("../../../packages/babylon-lite/src/loader-splat/load-splat", () => ({
            attachParsedSplat: () => Promise.reject(error),
        }));
        try {
            const { createNullEngine, stepScene } = await import("../../../packages/babylon-lite/src/engine/null-engine");
            const { addToScene, createSceneContext, registerScene } = await import("../../../packages/babylon-lite/src/scene/scene-core");
            const { removeFromScene } = await import("../../../packages/babylon-lite/src/scene/scene-remove");
            const container = await ordinaryContainer();
            const engine = createNullEngine();
            const scene = createSceneContext(engine, { defaultRenderTask: false });
            await registerScene(scene);
            addToScene(scene, container);
            if (removed) {
                removeFromScene(scene, container);
            }
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (removed) {
                expect(() => stepScene(engine, scene, 16)).not.toThrow();
            } else {
                expectReported(() => stepScene(engine, scene, 16), error);
                expect(() => stepScene(engine, scene, 16)).not.toThrow();
            }
        } finally {
            vi.doUnmock("../../../packages/babylon-lite/src/loader-splat/load-splat");
        }
    });

    it("keeps automatic rendering scheduled after a runtime attachment failure", async () => {
        const error = new Error("splat failed");
        const frames: FrameRequestCallback[] = [];
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
        vi.doMock("../../../packages/babylon-lite/src/loader-splat/load-splat", () => ({ attachParsedSplat: () => Promise.reject(error) }));
        try {
            const { createNullEngine } = await import("../../../packages/babylon-lite/src/engine/null-engine");
            const { startEngine } = await import("../../../packages/babylon-lite/src/engine/engine");
            const { addToScene, createSceneContext, registerScene } = await import("../../../packages/babylon-lite/src/scene/scene-core");
            const engine = createNullEngine();
            Object.assign(engine, {
                canvas: {},
                format: "bgra8unorm",
                scRT: {},
                _context: { getCurrentTexture: () => ({ width: 1, height: 1, createView: () => ({}) }) },
                _device: { createCommandEncoder: () => ({ finish: () => ({}) }), queue: { submit: vi.fn() } },
            });
            const scene = createSceneContext(engine, { defaultRenderTask: false });
            await registerScene(scene);
            vi.spyOn(scene, "_record").mockReturnValue(0);
            const started = startEngine(engine);
            frames.shift()!(1);
            await started;
            addToScene(scene, await ordinaryContainer());
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(() => frames.shift()!(17)).not.toThrow();
            expect(frames).toHaveLength(1);
            expect(log).toHaveBeenCalledOnce();
            expect(log).toHaveBeenCalledWith("glTF splat attachment failed:", error);
            expect(() => frames.shift()!(33)).not.toThrow();
            expect(frames).toHaveLength(1);
            expect(log).toHaveBeenCalledOnce();
        } finally {
            vi.doUnmock("../../../packages/babylon-lite/src/loader-splat/load-splat");
            vi.unstubAllGlobals();
            log.mockRestore();
        }
    });

    it("reports each attachment failure without overwriting an existing runtime-build failure", async () => {
        const errors = [new Error("first splat"), new Error("second splat")];
        const other = new Error("material build");
        const attach = vi.fn().mockRejectedValueOnce(errors[0]).mockRejectedValueOnce(errors[1]);
        vi.doMock("../../../packages/babylon-lite/src/loader-splat/load-splat", () => ({ attachParsedSplat: attach }));
        try {
            const { createNullEngine, stepScene } = await import("../../../packages/babylon-lite/src/engine/null-engine");
            const { addToScene, createSceneContext, registerScene } = await import("../../../packages/babylon-lite/src/scene/scene-core");
            const { installRuntimeBuilds } = await import("../../../packages/babylon-lite/src/scene/scene-runtime-build-hooks");
            const engine = createNullEngine();
            const scene = createSceneContext(engine, { defaultRenderTask: false });
            await registerScene(scene);
            installRuntimeBuilds(scene)._x(other);
            addToScene(scene, await ordinaryContainer(2));
            await new Promise<void>((resolve) => setImmediate(resolve));
            expectReported(() => stepScene(engine, scene, 16), other);
            expectReported(() => stepScene(engine, scene, 16), errors[0]!);
            expectReported(() => stepScene(engine, scene, 16), errors[1]!);
            expect(() => stepScene(engine, scene, 16)).not.toThrow();
        } finally {
            vi.doUnmock("../../../packages/babylon-lite/src/loader-splat/load-splat");
        }
    });

    it.each(["during preload", "after registration"])("reports a failed preload-window attachment %s at the frame boundary", async (failureTime) => {
        const error = new Error("preload window splat failed");
        let release!: () => void;
        let reject!: (error: Error) => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const attachment = new Promise<never>((_resolve, fail) => {
            reject = fail;
        });
        const entered = vi.fn();
        vi.doMock("../../../packages/babylon-lite/src/loader-splat/load-splat", () => ({ attachParsedSplat: () => attachment }));
        try {
            const { createNullEngine, stepScene } = await import("../../../packages/babylon-lite/src/engine/null-engine");
            const { addToScene, createSceneContext, registerScene } = await import("../../../packages/babylon-lite/src/scene/scene-core");
            const engine = createNullEngine();
            const scene = createSceneContext(engine, { defaultRenderTask: false });
            scene._frameGraph._tasks.push({ _preload: () => (entered(), gate) } as never);
            vi.spyOn(scene._frameGraph, "build").mockImplementation(() => undefined);
            const registration = registerScene(scene);
            await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
            addToScene(scene, await ordinaryContainer());
            if (failureTime === "during preload") {
                reject(error);
            }
            await new Promise<void>((resolve) => setImmediate(resolve));
            release();
            await registration;
            if (failureTime === "after registration") {
                reject(error);
                await new Promise<void>((resolve) => setImmediate(resolve));
            }
            expectReported(() => stepScene(engine, scene, 16), error);
            expect(() => stepScene(engine, scene, 16)).not.toThrow();
            expect(scene._deferredBuilders).toHaveLength(0);
        } finally {
            vi.doUnmock("../../../packages/babylon-lite/src/loader-splat/load-splat");
        }
    });

    it("awaits a failing ordinary attachment added while a built scene is unregistered", async () => {
        const error = new Error("detached splat failed");
        let reject!: (error: Error) => void;
        const attachment = new Promise<never>((_resolve, fail) => {
            reject = fail;
        });
        vi.doMock("../../../packages/babylon-lite/src/loader-splat/load-splat", () => ({ attachParsedSplat: () => attachment }));
        try {
            const { createNullEngine, stepScene } = await import("../../../packages/babylon-lite/src/engine/null-engine");
            const { addToScene, createSceneContext, registerScene, unregisterScene } = await import("../../../packages/babylon-lite/src/scene/scene-core");
            const engine = createNullEngine();
            const scene = createSceneContext(engine, { defaultRenderTask: false });
            await registerScene(scene);
            unregisterScene(scene);
            addToScene(scene, await ordinaryContainer());
            reject(error);
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(() => stepScene(engine, scene, 16)).not.toThrow();
            await expect(registerScene(scene)).rejects.toBe(error);
        } finally {
            vi.doUnmock("../../../packages/babylon-lite/src/loader-splat/load-splat");
        }
    });

    it("reports a registered insertion's failure when stepped after unregistration", async () => {
        const error = new Error("registered splat failed");
        let reject!: (error: Error) => void;
        const attachment = new Promise<never>((_resolve, fail) => {
            reject = fail;
        });
        vi.doMock("../../../packages/babylon-lite/src/loader-splat/load-splat", () => ({ attachParsedSplat: () => attachment }));
        try {
            const { createNullEngine, stepScene } = await import("../../../packages/babylon-lite/src/engine/null-engine");
            const { addToScene, createSceneContext, registerScene, unregisterScene } = await import("../../../packages/babylon-lite/src/scene/scene-core");
            const engine = createNullEngine();
            const scene = createSceneContext(engine, { defaultRenderTask: false });
            await registerScene(scene);
            addToScene(scene, await ordinaryContainer());
            unregisterScene(scene);
            reject(error);
            await new Promise<void>((resolve) => setImmediate(resolve));
            expectReported(() => stepScene(engine, scene, 16), error);
            expect(() => stepScene(engine, scene, 16)).not.toThrow();
            await registerScene(scene);
        } finally {
            vi.doUnmock("../../../packages/babylon-lite/src/loader-splat/load-splat");
        }
    });

    it("waits for a pending ordinary attachment on re-registration", async () => {
        const error = new Error("detached pending splat failed");
        let reject!: (error: Error) => void;
        const attachment = new Promise<never>((_resolve, fail) => {
            reject = fail;
        });
        vi.doMock("../../../packages/babylon-lite/src/loader-splat/load-splat", () => ({ attachParsedSplat: () => attachment }));
        try {
            const { createNullEngine } = await import("../../../packages/babylon-lite/src/engine/null-engine");
            const { addToScene, createSceneContext, registerScene, unregisterScene } = await import("../../../packages/babylon-lite/src/scene/scene-core");
            const scene = createSceneContext(createNullEngine(), { defaultRenderTask: false });
            await registerScene(scene);
            unregisterScene(scene);
            addToScene(scene, await ordinaryContainer());
            let settled = false;
            const registration = registerScene(scene).finally(() => {
                settled = true;
            });
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(settled).toBe(false);
            reject(error);
            await expect(registration).rejects.toBe(error);
        } finally {
            vi.doUnmock("../../../packages/babylon-lite/src/loader-splat/load-splat");
        }
    });

    it("cancels a pending splat attachment and detaches completed splats when the container is removed", async () => {
        const feature = await enabledFeature();
        const source = asset();
        source.json.nodes = [{ mesh: 0 }];
        source.json.scenes = [{ nodes: [0] }];
        await feature.preParse!(source.json, source.binary);
        const parent = createTransformNode("parent");
        const fragment = await feature.applyAsset!([], parent, { _json: source.json, _nodeMap: [parent] } as unknown as GltfLoadCtx);
        const pendingContainer: AssetContainer = { entities: [parent], ...fragment };
        const pendingScene = testScene();
        let release!: () => void;
        const pendingDetach = vi.fn();
        mocks.attach.mockReturnValueOnce(
            new Promise((resolve) => {
                release = () => resolve({ mesh: createTransformNode("pending"), detach: pendingDetach });
            })
        );
        pendingContainer._sceneSetup!(pendingScene, pendingContainer);
        pendingContainer._sceneCleanups!.get(pendingScene)!();
        release();
        await Promise.all(pendingContainer._gaussianSplats!);
        expect(parent.children).toHaveLength(0);
        expect(pendingDetach).toHaveBeenCalledOnce();

        const completeSource = asset();
        completeSource.json.nodes = [{ mesh: 0 }];
        completeSource.json.scenes = [{ nodes: [0] }];
        await feature.preParse!(completeSource.json, completeSource.binary);
        const completeFragment = await feature.applyAsset!([], parent, { _json: completeSource.json, _nodeMap: [parent] } as unknown as GltfLoadCtx);
        const completeContainer: AssetContainer = { entities: [parent], ...completeFragment };
        const completeScene = testScene();
        const completeDetach = vi.fn();
        mocks.attach.mockReturnValueOnce(Promise.resolve({ mesh: createTransformNode("complete"), detach: completeDetach }));
        completeContainer._sceneSetup!(completeScene, completeContainer);
        await Promise.all(completeScene._deferredBuilders.splice(0).map((build) => build()));
        expect(parent.children).toHaveLength(1);
        completeContainer._sceneCleanups!.get(completeScene)!();
        expect(parent.children).toHaveLength(0);
        expect(completeDetach).toHaveBeenCalledOnce();
    });
});
