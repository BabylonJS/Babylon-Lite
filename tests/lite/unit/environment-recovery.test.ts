import { afterEach, describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine.js";
import { parseEnvFile } from "../../../packages/babylon-lite/src/loader-env/env-parse.js";
import { rebuildSceneEnvironment } from "../../../packages/babylon-lite/src/loader-env/environment-recovery.js";
import type { EnvironmentRecoverySource } from "../../../packages/babylon-lite/src/loader-env/environment-recovery.js";
import { loadEnvironment, type EnvironmentTextures } from "../../../packages/babylon-lite/src/loader-env/load-env.js";
import * as envHelpers from "../../../packages/babylon-lite/src/loader-env/env-helpers.js";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core.js";

const hdrMocks = vi.hoisted(() => ({
    parseRGBE: vi.fn(() => ({ width: 1, height: 1, data: new Float32Array(3) })),
    computeSHFromEquirect: vi.fn(() => new Float32Array(27)),
    equirectToCubemapGPU: vi.fn(() => makeTexture("hdr-source")),
    prefilterHdrCubemap: vi.fn(() => makeTexture("hdr-specular")),
    generateBrdfLut: vi.fn(() => makeTexture("hdr-brdf")),
}));

vi.mock("../../../packages/babylon-lite/src/loader-env/rgbd-decode.js", () => ({
    uploadCubemapRGBD: vi.fn(() => makeTexture("specular")),
    decodeBrdfPng: vi.fn(() => makeTexture("brdf")),
}));

vi.mock("../../../packages/babylon-lite/src/loader-hdr/hdr-parser.js", () => ({
    parseRGBE: hdrMocks.parseRGBE,
    computeSHFromEquirect: hdrMocks.computeSHFromEquirect,
}));

vi.mock("../../../packages/babylon-lite/src/loader-hdr/hdr-ibl-pipeline.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../packages/babylon-lite/src/loader-hdr/hdr-ibl-pipeline.js")>()),
    equirectToCubemapGPU: hdrMocks.equirectToCubemapGPU,
    prefilterHdrCubemap: hdrMocks.prefilterHdrCubemap,
    generateBrdfLut: hdrMocks.generateBrdfLut,
}));

import { PREFILTER_LOD_GENERATION_SCALE } from "../../../packages/babylon-lite/src/texture/prefilter-cube-texture.js";

/** The subset of the fake texture the ref-count assertions need. */
type FakeTexture = { destroy: ReturnType<typeof vi.fn> };

function makeTexture(label: string): GPUTexture {
    return {
        label,
        createView: vi.fn(() => ({}) as GPUTextureView),
        destroy: vi.fn(),
    } as unknown as GPUTexture;
}

const SH_KEYS = ["x", "y", "z", "xx", "yy", "zz", "yz", "zx", "xy"] as const;

/** Build a byte-accurate `.env` container: 8-byte magic, NUL-terminated JSON manifest, then mip payloads. */
function buildEnvFile(options: { magic?: number[]; imageType?: string; width?: number } = {}): ArrayBuffer {
    const width = options.width ?? 1;
    const payloads = Array.from({ length: 6 }, (_, face) => new Uint8Array([100 + face, 200 + face, 300 - face]));
    const mipmaps: { position: number; length: number }[] = [];
    let position = 0;
    for (const payload of payloads) {
        mipmaps.push({ position, length: payload.length });
        position += payload.length;
    }

    const irradiance: Record<string, number[]> = {};
    SH_KEYS.forEach((key, index) => {
        irradiance[key] = [index * 3, index * 3 + 1, index * 3 + 2];
    });

    const manifest: Record<string, unknown> = { width, irradiance, specular: { mipmaps } };
    if (options.imageType) {
        manifest.imageType = options.imageType;
    }

    const json = new TextEncoder().encode(JSON.stringify(manifest));
    const magic = options.magic ?? [0x86, 0x16, 0x87, 0x96, 0xf6, 0xd6, 0x96, 0x36];
    const bytes = new Uint8Array(magic.length + json.length + 1 + position);
    bytes.set(magic, 0);
    bytes.set(json, magic.length);
    bytes[magic.length + json.length] = 0;
    let offset = magic.length + json.length + 1;
    for (const payload of payloads) {
        bytes.set(payload, offset);
        offset += payload.length;
    }
    return bytes.buffer;
}

describe("parseEnvFile", () => {
    it("rejects a buffer whose magic header is not a Babylon .env file", () => {
        expect(() => parseEnvFile(buildEnvFile({ magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] }))).toThrow(/Invalid \.env file: bad magic/);
    });

    it("expands the irradiance polynomial into 27 floats in x,y,z,xx,yy,zz,yz,zx,xy order", () => {
        const { irradianceSH } = parseEnvFile(buildEnvFile());

        expect(irradianceSH).toHaveLength(27);
        expect([...irradianceSH]).toEqual(Array.from({ length: 27 }, (_, index) => index));
    });

    it("slices mip payloads at offsets relative to the end of the manifest, not the start of the file", async () => {
        const { faceBlobs } = parseEnvFile(buildEnvFile());

        expect(faceBlobs).toHaveLength(6);
        const first = new Uint8Array(await faceBlobs[0]!.arrayBuffer());
        const last = new Uint8Array(await faceBlobs[5]!.arrayBuffer());
        expect([...first]).toEqual([100, 200, 44]);
        expect([...last]).toEqual([105, 205, 39]);
    });

    it("derives a full mip chain from the face width", () => {
        expect(parseEnvFile(buildEnvFile({ width: 256 })).mipCount).toBe(9);
        expect(parseEnvFile(buildEnvFile({ width: 1 })).mipCount).toBe(1);
    });

    it("defaults the blob MIME type to image/png and honours an explicit imageType", () => {
        expect(parseEnvFile(buildEnvFile()).faceBlobs[0]!.type).toBe("image/png");
        expect(parseEnvFile(buildEnvFile({ imageType: "image/webp" })).faceBlobs[0]!.type).toBe("image/webp");
    });
});

function makeEngine(): EngineContext {
    return {
        _device: { createSampler: vi.fn(() => ({}) as GPUSampler) },
    } as unknown as EngineContext;
}

function makeEnvironmentTextures(): EnvironmentTextures {
    return {
        specularCube: makeTexture("original-specular"),
        brdfLut: makeTexture("original-brdf"),
        irradianceSH: new Float32Array(27),
        sphericalHarmonics: new Float32Array(36),
        lodGenerationScale: 0.8,
    } as unknown as EnvironmentTextures;
}

describe("rebuildSceneEnvironment", () => {
    afterEach(() => {
        vi.clearAllMocks();
        vi.unstubAllGlobals();
    });

    function makeScene(textures: EnvironmentTextures | undefined, source?: EnvironmentRecoverySource): SceneContext {
        return {
            _envTextures: textures,
            _envRecoverySource: source,
            _disposables: [],
        } as unknown as SceneContext;
    }

    function stubNetwork(): void {
        const env = buildEnvFile();
        vi.stubGlobal(
            "fetch",
            vi.fn(async (url: string) => (url.endsWith(".env") ? new Response(env) : new Response(new Uint8Array([137, 80, 78, 71]))))
        );
        vi.stubGlobal(
            "createImageBitmap",
            vi.fn(async () => ({ close: vi.fn() }) as unknown as ImageBitmap)
        );
    }

    const envSource: EnvironmentRecoverySource = {
        kind: "env",
        url: "/assets/studio.env",
        brdfUrl: "/assets/brdf.png",
    };

    it("starts the environment fetch while the default LUT module is still loading", async () => {
        stubNetwork();
        let resolveLut!: (url: string) => void;
        const lutUrl = new Promise<string>((resolve) => {
            resolveLut = resolve;
        });
        const resolveUrl = vi.spyOn(envHelpers, "resolveBrdfUrl").mockReturnValueOnce(lutUrl);
        const scene = {
            surface: { engine: makeEngine() },
            _disposables: [],
            _deferredBuilders: [],
            imageProcessing: {},
        } as unknown as SceneContext;
        const loading = loadEnvironment(scene, "/studio.env");
        try {
            expect(fetch).toHaveBeenCalledWith("/studio.env");
        } finally {
            resolveLut("/brdf.png");
            try {
                await loading;
            } finally {
                resolveUrl.mockRestore();
            }
        }
    });

    it("reports an environment failure without waiting for the LUT module and observes a later LUT rejection", async () => {
        const envError = new Error("Environment download failed");
        let rejectLut!: (error: Error) => void;
        const lutUrl = new Promise<string>((_resolve, reject) => {
            rejectLut = reject;
        });
        const resolveUrl = vi.spyOn(envHelpers, "resolveBrdfUrl").mockReturnValueOnce(lutUrl);
        vi.stubGlobal("fetch", vi.fn().mockRejectedValue(envError));
        const scene = { surface: { engine: makeEngine() } } as unknown as SceneContext;

        try {
            await expect(loadEnvironment(scene, "/studio.env")).rejects.toBe(envError);
        } finally {
            rejectLut(new Error("LUT module download failed"));
            resolveUrl.mockRestore();
        }
    });

    it.each([undefined, "/custom-brdf.png"])("captures the resolved LUT source and reuses it on recovery (%s)", async (brdfUrl) => {
        stubNetwork();
        const engine = makeEngine();
        const capture = vi.fn((_scene: SceneContext, url: string, resolvedBrdfUrl: string) => {
            scene._envRecoverySource = { kind: "env", url, brdfUrl: resolvedBrdfUrl };
        });
        engine._dlr = { e: capture } as unknown as NonNullable<EngineContext["_dlr"]>;
        const scene = {
            surface: { engine },
            _disposables: [],
            _deferredBuilders: [],
            imageProcessing: {},
        } as unknown as SceneContext;

        const textures = await loadEnvironment(scene, "/studio.env", brdfUrl === undefined ? undefined : { brdfUrl });
        const resolvedBrdfUrl = capture.mock.calls[0]![2];
        if (brdfUrl === undefined) {
            expect(resolvedBrdfUrl).toMatch(/^data:image\/png;base64,/);
        } else {
            expect(resolvedBrdfUrl).toBe(brdfUrl);
        }
        await rebuildSceneEnvironment(engine, scene);
        expect(scene._envTextures).toBe(textures);
        expect(fetch).toHaveBeenNthCalledWith(2, resolvedBrdfUrl);
        expect(fetch).toHaveBeenNthCalledWith(4, resolvedBrdfUrl);
    });

    it("is a no-op for a scene that never loaded an environment", async () => {
        const scene = makeScene(undefined);

        await rebuildSceneEnvironment(makeEngine(), scene);

        expect(scene._envTextures).toBeUndefined();
        expect(scene._disposables).toHaveLength(0);
    });

    it("fails loudly when the environment was loaded before recovery capture was enabled", async () => {
        const textures = makeEnvironmentTextures();
        const scene = makeScene(textures);

        await expect(rebuildSceneEnvironment(makeEngine(), scene)).rejects.toThrow(/requires environment loading after recovery was enabled/);
        // The guards run before the textures are detached, so a scene that cannot recover is not
        // additionally left without its environment while the error propagates.
        expect(scene._envTextures).toBe(textures);
    });

    it("rebuilds a scene whose environment also owns loader-built backgrounds", async () => {
        stubNetwork();
        const textures = makeEnvironmentTextures();
        const scene = makeScene(textures, envSource);

        // Backgrounds used to abort recovery outright; the textures must now rebuild like any other
        // environment. The background renderables themselves are recreated separately, by replaying
        // the rebuild thunks recovery discovers on them, so this path is unaffected by their presence.
        await rebuildSceneEnvironment(makeEngine(), scene);

        expect(scene._envTextures).toBe(textures);
        expect(scene._envRecoverySource).toEqual(envSource);
    });

    it("names the URL and status when a recovery source can no longer be fetched", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("<!doctype html>", { status: 404, statusText: "Not Found" }))
        );
        vi.stubGlobal(
            "createImageBitmap",
            vi.fn(async () => ({ close: vi.fn() }) as unknown as ImageBitmap)
        );
        const scene = makeScene(makeEnvironmentTextures(), envSource);

        // Without the status check this surfaces as "Invalid .env file: bad magic", which names
        // neither the asset nor the reason it went missing.
        await expect(rebuildSceneEnvironment(makeEngine(), scene)).rejects.toThrow(/could not refetch '\/assets\/studio\.env' \(404 Not Found\)/);
    });

    it("preserves the EnvironmentTextures identity and its spherical harmonics across a rebuild", async () => {
        stubNetwork();
        const textures = makeEnvironmentTextures();
        const originalHarmonics = textures.sphericalHarmonics;
        const originalCube = textures.specularCube;
        const scene = makeScene(textures, envSource);

        await rebuildSceneEnvironment(makeEngine(), scene);

        expect(scene._envTextures).toBe(textures);
        expect(scene._envRecoverySource).toEqual(envSource);
        // Re-parsing the same file rebuilds an identical polynomial, so recovery reuses the existing
        // pre-scaled array rather than allocating a fresh one the scene UBO would have to re-read.
        expect(textures.sphericalHarmonics).toBe(originalHarmonics);
        expect(textures.specularCube).not.toBe(originalCube);
    });

    it("preserves Babylon.js' HDR LOD generation scale across recovery", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response(new ArrayBuffer(0)))
        );
        const textures = makeEnvironmentTextures();
        textures.lodGenerationScale = 1;
        const source: EnvironmentRecoverySource = {
            kind: "hdr",
            url: "/assets/studio.hdr",
            faceSize: 128,
        };
        const scene = makeScene(textures, source);

        await rebuildSceneEnvironment(makeEngine(), scene);

        expect(PREFILTER_LOD_GENERATION_SCALE).toBe(0.8);
        expect(textures.lodGenerationScale).toBe(PREFILTER_LOD_GENERATION_SCALE);
        expect(hdrMocks.equirectToCubemapGPU).toHaveBeenCalledWith(expect.anything(), expect.anything(), source.faceSize);
        expect(hdrMocks.prefilterHdrCubemap).toHaveBeenCalledWith(expect.anything(), hdrMocks.equirectToCubemapGPU.mock.results[0]!.value);
    });

    it("releases every generation of replacement textures, not just the most recent one", async () => {
        stubNetwork();
        const engine = makeEngine();
        const textures = makeEnvironmentTextures();
        const scene = makeScene(textures, envSource);

        await rebuildSceneEnvironment(engine, scene);
        const first = {
            specularCube: textures.specularCube as unknown as FakeTexture,
            brdfLut: textures.brdfLut as unknown as FakeTexture,
        };

        await rebuildSceneEnvironment(engine, scene);
        const second = {
            specularCube: textures.specularCube as unknown as FakeTexture,
            brdfLut: textures.brdfLut as unknown as FakeTexture,
        };

        expect(second.specularCube).not.toBe(first.specularCube);
        expect(scene._disposables).toHaveLength(2);

        for (const dispose of scene._disposables) {
            dispose();
        }

        // A disposable that read the textures at disposal time would have released the second
        // generation twice and leaked the first, so assert each generation is destroyed exactly once.
        for (const texture of [first.specularCube, first.brdfLut, second.specularCube, second.brdfLut]) {
            expect(texture.destroy).toHaveBeenCalledOnce();
        }
    });
});
