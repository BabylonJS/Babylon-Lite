import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GltfFeature, GltfLoadCtx } from "../../../packages/babylon-lite/src/loader-gltf/gltf-feature";
import type { AssetContainer } from "../../../packages/babylon-lite/src/asset-container";
import type { GltfSpzData } from "../../../packages/babylon-lite/src/loader-gltf/gltf-spz-decode";
import { createTransformNode } from "../../../packages/babylon-lite/src/scene/transform-node";

const mocks = vi.hoisted(() => ({ attach: vi.fn(), wasm: vi.fn() }));
vi.mock("../../../packages/babylon-lite/src/loader-splat/load-splat", () => ({ attachParsedSplat: mocks.attach }));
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

async function decode(bytes: Uint8Array, options = {}): Promise<GltfSpzData> {
    const { decodeGltfSpz } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-spz-decode");
    return decodeGltfSpz(bytes, options);
}

beforeEach(() => {
    vi.resetModules();
    mocks.attach.mockReset().mockImplementation(async (_scene, name: string) => createTransformNode(name));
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
        const bytes = spz();
        new DataView(bytes.buffer).setUint32(4, 4, true);
        bytes[15] = 5; // V4 uses this byte for its stream count, not the V2/V3 reserved field.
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
        // A mixed asset's uncompressed feature may already have contributed its own promises.
        const existing = Promise.resolve(createTransformNode("existing"));
        container._gaussianSplats = [existing] as unknown as NonNullable<AssetContainer["_gaussianSplats"]>;
        container._sceneSetup!({} as never, container);
        await Promise.all(container._gaussianSplats!);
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
            container._sceneSetup!({} as never, container);
            await Promise.all(container._gaussianSplats!);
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
            container._sceneSetup!({} as never, container);
            expect(container._gaussianSplats).toHaveLength(expected);
            await Promise.all(container._gaussianSplats!);
        }
    });
});
