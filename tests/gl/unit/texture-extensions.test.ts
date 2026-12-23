import { afterEach, describe, expect, it, vi } from "vitest";
import { createGLEngine } from "../../../packages/babylon-lite-gl/src/context";
import {
    createRawTexture,
    createFloatTexture,
    generateTextureMipMaps,
    updateRawTexture,
    updateTextureSamplingMode,
    updateTextureWrapMode,
    createTextureFromHandle,
    loadTexture2D,
    type GLTexture,
} from "../../../packages/babylon-lite-gl/src/texture";
import { setTextureAnisotropy } from "../../../packages/babylon-lite-gl/src/texture-anisotropy";
import { createTexture3DFromPixels } from "../../../packages/babylon-lite-gl/src/texture-3d";
import { createMockCanvas, createMockGL, fireLost, fireRestored, type MockCall, type MockGL } from "./_lite-gl-mock";

function makeEngine() {
    const mock = createMockGL();
    const canvas = createMockCanvas(mock);
    const engine = createGLEngine(canvas);
    return { mock, canvas, engine };
}

// EXT_texture_filter_anisotropic enums.
const MAX_TEXTURE_MAX_ANISOTROPY_EXT = 0x84ff;
const TEXTURE_MAX_ANISOTROPY_EXT = 0x84fe;

function callsNamed(mock: MockGL, name: string): MockCall[] {
    return mock.log.filter((c) => c.name === name);
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("lite-gl context caps: float render", () => {
    it("reports float/half-float render caps from the extensions", () => {
        const { engine } = makeEngine();
        expect(engine.caps.textureFloatRender).toBe(true);
        expect(engine.caps.textureFloatLinearFiltering).toBe(true);
        expect(engine.caps.textureHalfFloatRender).toBe(true);
        expect(engine.caps.textureHalfFloatLinearFiltering).toBe(true);
        expect(engine.caps.needPOTTextures).toBe(false);
    });

    it("reports textureFloatRender=false when EXT_color_buffer_float is absent", () => {
        const mock = createMockGL();
        mock.setExtensionAvailable("EXT_color_buffer_float", false);
        const engine = createGLEngine(createMockCanvas(mock));
        expect(engine.caps.textureFloatRender).toBe(false);
        // half-float still renderable via the dedicated extension
        expect(engine.caps.textureHalfFloatRender).toBe(true);
    });
});

describe("lite-gl texture: raw update + sampling/wrap", () => {
    it("updateRawTexture re-uploads via texImage2D and can resize", () => {
        const { mock, engine } = makeEngine();
        const tex = createRawTexture(engine, new Uint8Array([0, 0, 0, 0]), 1, 1);
        mock.clear();
        const next = new Uint8Array(2 * 2 * 4);
        updateRawTexture(tex, next, { width: 2, height: 2 });
        const ti = callsNamed(mock, "texImage2D")[0];
        expect(ti?.args[3]).toBe(2); // width
        expect(ti?.args[4]).toBe(2); // height
        expect(tex.width).toBe(2);
        expect(tex.height).toBe(2);
        expect(mock.count("texParameteri")).toBe(0);
    });

    it("updateRawTexture applies UNPACK_ALIGNMENT (cached) and restores 4 on the next default upload", () => {
        const { mock, engine } = makeEngine();
        const tex = createRawTexture(engine, new Uint8Array(3), 1, 1, { format: engine.gl.RGB });
        mock.clear();
        // Align-1 upload: a single cached pixelStorei(ALIGNMENT, 1) — no per-call reset.
        updateRawTexture(tex, new Uint8Array(3), { unpackAlignment: 1 });
        let align = callsNamed(mock, "pixelStorei").filter((c) => c.args[0] === engine.gl.UNPACK_ALIGNMENT);
        expect(align.map((c) => c.args[1])).toEqual([1]);
        mock.clear();
        // A subsequent default-alignment upload restores it to 4 via the cache (1 → 4).
        updateRawTexture(tex, new Uint8Array(3));
        align = callsNamed(mock, "pixelStorei").filter((c) => c.args[0] === engine.gl.UNPACK_ALIGNMENT);
        expect(align.map((c) => c.args[1])).toEqual([4]);
    });

    it("updateRawTexture survives context-restore with the latest data", () => {
        const { mock, canvas, engine } = makeEngine();
        const tex = createRawTexture(engine, new Uint8Array([1, 1, 1, 1]), 1, 1);
        const latest = new Uint8Array([9, 9, 9, 9]);
        updateRawTexture(tex, latest);
        fireLost(canvas);
        mock.clear();
        fireRestored(canvas);
        const ti = callsNamed(mock, "texImage2D")[0];
        expect(ti?.args[8]).toBe(latest);
        expect(mock.count("texParameteri")).toBe(4);
    });

    it("createRawTexture initializes all four texture parameters", () => {
        const { mock, engine } = makeEngine();
        mock.clear();
        createRawTexture(engine, null, 1, 1);
        expect(mock.count("texParameteri")).toBe(4);
    });

    it("updateTextureSamplingMode sets min/mag filters", () => {
        const { mock, engine } = makeEngine();
        const tex = createRawTexture(engine, null, 1, 1);
        mock.clear();
        updateTextureSamplingMode(tex, engine.gl.NEAREST, engine.gl.NEAREST);
        const tp = callsNamed(mock, "texParameteri");
        expect(tp.some((c) => c.args[1] === engine.gl.TEXTURE_MIN_FILTER && c.args[2] === engine.gl.NEAREST)).toBe(true);
        expect(tp.some((c) => c.args[1] === engine.gl.TEXTURE_MAG_FILTER && c.args[2] === engine.gl.NEAREST)).toBe(true);
    });

    it("updateTextureWrapMode supports MIRRORED_REPEAT", () => {
        const { mock, engine } = makeEngine();
        const tex = createRawTexture(engine, null, 1, 1);
        mock.clear();
        updateTextureWrapMode(tex, engine.gl.MIRRORED_REPEAT, engine.gl.REPEAT);
        const tp = callsNamed(mock, "texParameteri");
        expect(tp.some((c) => c.args[1] === engine.gl.TEXTURE_WRAP_S && c.args[2] === engine.gl.MIRRORED_REPEAT)).toBe(true);
        expect(tp.some((c) => c.args[1] === engine.gl.TEXTURE_WRAP_T && c.args[2] === engine.gl.REPEAT)).toBe(true);
    });

    it("setTextureAnisotropy clamps to the device maximum and needs the extension", () => {
        const { mock, engine } = makeEngine();
        const tex = createRawTexture(engine, null, 1, 1);
        mock.setExtensionAvailable("EXT_texture_filter_anisotropic", false);
        expect(setTextureAnisotropy(tex, 4)).toBe(0);
        expect(callsNamed(mock, "texParameterf")).toHaveLength(0);

        mock.setExtensionAvailable("EXT_texture_filter_anisotropic", true);
        const getParameter = mock.gl.getParameter.bind(mock.gl);
        vi.spyOn(mock.gl, "getParameter").mockImplementation((p: number) => (p === MAX_TEXTURE_MAX_ANISOTROPY_EXT ? 8 : getParameter(p)));
        expect(setTextureAnisotropy(tex, 16)).toBe(8);
        expect(setTextureAnisotropy(tex, 4)).toBe(4);
        expect(callsNamed(mock, "texParameterf").map((c) => [c.args[1], c.args[2]])).toEqual([
            [TEXTURE_MAX_ANISOTROPY_EXT, 8],
            [TEXTURE_MAX_ANISOTROPY_EXT, 4],
        ]);
    });

    it("setTextureAnisotropy treats NaN as 1 and clamps infinities", () => {
        const { mock, engine } = makeEngine();
        mock.setExtensionAvailable("EXT_texture_filter_anisotropic", true);
        const getParameter = mock.gl.getParameter.bind(mock.gl);
        vi.spyOn(mock.gl, "getParameter").mockImplementation((p: number) => (p === MAX_TEXTURE_MAX_ANISOTROPY_EXT ? 8 : getParameter(p)));
        const tex = createRawTexture(engine, null, 1, 1, { minFilter: engine.gl.LINEAR, magFilter: engine.gl.LINEAR });
        mock.clear();
        expect(setTextureAnisotropy(tex, NaN)).toBe(1);
        expect(setTextureAnisotropy(tex, Infinity)).toBe(8);
        expect(setTextureAnisotropy(tex, -Infinity)).toBe(1);
        expect(callsNamed(mock, "texParameterf").map((c) => [c.args[1], c.args[2]])).toEqual([
            [TEXTURE_MAX_ANISOTROPY_EXT, 1],
            [TEXTURE_MAX_ANISOTROPY_EXT, 8],
            [TEXTURE_MAX_ANISOTROPY_EXT, 1],
        ]);
    });

    it("setTextureAnisotropy rejects a 3D texture without touching the bound 2D texture", () => {
        const { mock, engine } = makeEngine();
        mock.setExtensionAvailable("EXT_texture_filter_anisotropic", true);
        const tex2d = createRawTexture(engine, null, 1, 1, { minFilter: engine.gl.LINEAR, magFilter: engine.gl.LINEAR });
        const volume = createTexture3DFromPixels(engine, new Uint8Array(4), 1, 1, 1);
        // Leave the 2D texture bound on unit 0, as a draw-texture setup would.
        updateTextureSamplingMode(tex2d, engine.gl.LINEAR, engine.gl.LINEAR);
        mock.clear();
        expect(setTextureAnisotropy(volume, 8)).toBe(0);
        expect(mock.log).toEqual([]);
        expect(mock.gl.getTexParameter(engine.gl.TEXTURE_2D, TEXTURE_MAX_ANISOTROPY_EXT)).toBeNull();
    });
    it("setTextureAnisotropy forces 1 unless sampling is fully linear, like ThinEngine", () => {
        const { mock, engine } = makeEngine();
        const gl = engine.gl;
        mock.setExtensionAvailable("EXT_texture_filter_anisotropic", true);
        const getParameter = mock.gl.getParameter.bind(mock.gl);
        vi.spyOn(mock.gl, "getParameter").mockImplementation((p: number) => (p === MAX_TEXTURE_MAX_ANISOTROPY_EXT ? 16 : getParameter(p)));
        const tex = createRawTexture(engine, null, 1, 1, { minFilter: gl.NEAREST, magFilter: gl.NEAREST });
        const other = createRawTexture(engine, null, 1, 1);
        expect(setTextureAnisotropy(tex, 8)).toBe(1);

        updateTextureSamplingMode(tex, gl.LINEAR_MIPMAP_LINEAR, gl.NEAREST);
        expect(setTextureAnisotropy(tex, 8)).toBe(1);
        updateTextureSamplingMode(tex, gl.NEAREST_MIPMAP_LINEAR, gl.LINEAR);
        expect(setTextureAnisotropy(tex, 8)).toBe(1);

        for (const minFilter of [gl.LINEAR, gl.LINEAR_MIPMAP_NEAREST, gl.LINEAR_MIPMAP_LINEAR]) {
            updateTextureSamplingMode(tex, minFilter, gl.LINEAR);
            // Binding another texture in between must not change which filters are read.
            setTextureAnisotropy(other, 1);
            expect(setTextureAnisotropy(tex, 8)).toBe(8);
        }
    });
});

describe("lite-gl texture: asynchronous image upload", () => {
    it("skips parameters for the final image upload and restores them on a fresh handle", async () => {
        const { mock, canvas, engine } = makeEngine();
        const bitmap = { width: 8, height: 4, close: vi.fn() } as unknown as ImageBitmap;
        vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, blob: async () => ({}) as Blob })) as unknown as typeof fetch);
        vi.stubGlobal(
            "createImageBitmap",
            vi.fn(async () => bitmap)
        );

        mock.clear();
        const loaded = new Promise<GLTexture>((resolve, reject) => {
            loadTexture2D(engine, "texture.png", undefined, resolve, reject);
        });
        expect(mock.count("texParameteri")).toBe(4);
        mock.clear();
        const tex = await loaded;

        expect(callsNamed(mock, "texImage2D")).toHaveLength(1);
        expect(callsNamed(mock, "texImage2D")[0]?.args[5]).toBe(bitmap);
        expect(mock.count("texParameteri")).toBe(0);
        expect(tex.width).toBe(8);
        expect(tex.height).toBe(4);

        fireLost(canvas);
        mock.clear();
        fireRestored(canvas);
        expect(callsNamed(mock, "texImage2D")[0]?.args[5]).toBe(bitmap);
        expect(mock.count("texParameteri")).toBe(4);
    });
});

describe("lite-gl texture: external handle wrap", () => {
    it("wraps an existing WebGLTexture, ready, and NOT registered for restore", () => {
        const { engine } = makeEngine();
        const external = {} as WebGLTexture;
        const tex = createTextureFromHandle(engine, external, 16, 8);
        expect(tex.handle).toBe(external);
        expect(tex.width).toBe(16);
        expect(tex.height).toBe(8);
        expect(tex.isReady).toBe(true);
        expect(engine._textures.size).toBe(0); // external — owner manages restore
    });
});

describe("lite-gl texture: LDR internal-format resolution + passthrough", () => {
    it("defaults format/type to RGBA / UNSIGNED_BYTE (RGBA8)", () => {
        const { mock, engine } = makeEngine();
        mock.clear();
        createRawTexture(engine, null, 2, 2);
        const args = callsNamed(mock, "texImage2D")[0]?.args;
        expect([args?.[2], args?.[6], args?.[7]]).toEqual([engine.gl.RGBA8, engine.gl.RGBA, engine.gl.UNSIGNED_BYTE]);
    });

    it("resolves RG / RED byte formats to the sized RG8 / R8 internal formats", () => {
        const { mock, engine } = makeEngine();
        mock.clear();
        createRawTexture(engine, null, 2, 2, { format: engine.gl.RG });
        expect(callsNamed(mock, "texImage2D")[0]?.args[2]).toBe(engine.gl.RG8);
        mock.clear();
        createRawTexture(engine, null, 2, 2, { format: engine.gl.RED });
        expect(callsNamed(mock, "texImage2D")[0]?.args[2]).toBe(engine.gl.R8);
    });

    it("honors an explicit options.internalFormat passthrough", () => {
        const { mock, engine } = makeEngine();
        mock.clear();
        createRawTexture(engine, null, 2, 2, { internalFormat: engine.gl.RGBA8 });
        expect(callsNamed(mock, "texImage2D")[0]?.args[2]).toBe(engine.gl.RGBA8);
    });
});

describe("lite-gl texture: float / half-float (HDR opt-in)", () => {
    it("createFloatTexture defaults to HALF_FLOAT → RGBA16F", () => {
        const { mock, engine } = makeEngine();
        mock.clear();
        const tex = createFloatTexture(engine, null, 4, 4);
        const ti = callsNamed(mock, "texImage2D")[0];
        // texImage2D(target, level, internalFormat, w, h, border, format, type, data)
        expect(ti?.args[2]).toBe(engine.gl.RGBA16F);
        expect(ti?.args[6]).toBe(engine.gl.RGBA);
        expect(ti?.args[7]).toBe(engine.gl.HALF_FLOAT);
        // Registered like any raw texture, so it survives context restore.
        expect(engine._textures).toContain(tex);
    });

    it("createFloatTexture with type FLOAT → RGBA32F and uploads the provided data", () => {
        const { mock, engine } = makeEngine();
        mock.clear();
        const data = new Float32Array(4 * 4 * 4);
        createFloatTexture(engine, data, 4, 4, { type: engine.gl.FLOAT });
        const ti = callsNamed(mock, "texImage2D")[0];
        expect(ti?.args[2]).toBe(engine.gl.RGBA32F);
        expect(ti?.args[7]).toBe(engine.gl.FLOAT);
        expect(ti?.args[8]).toBe(data);
    });

    it("generateTextureMipMaps issues exactly one generateMipmap; a no-op on a lost context", () => {
        const { mock, canvas, engine } = makeEngine();
        const tex = createRawTexture(engine, null, 4, 4);
        mock.clear();
        generateTextureMipMaps(tex);
        expect(mock.count("generateMipmap")).toBe(1);
        fireLost(canvas);
        mock.clear();
        generateTextureMipMaps(tex);
        expect(mock.count("generateMipmap")).toBe(0);
    });
});

describe("lite-gl texture: UNPACK pixel-store state (no premultiply leak)", () => {
    function premultiplyCalls(mock: MockGL, gl: WebGL2RenderingContext): MockCall[] {
        return callsNamed(mock, "pixelStorei").filter((c) => c.args[0] === gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL);
    }

    it("resets UNPACK_PREMULTIPLY_ALPHA to 0 for a non-premultiply upload after a premultiply one", () => {
        const { mock, engine } = makeEngine();
        const gl = engine.gl;
        // A premultiplying raw texture sets the global flag to 1.
        createRawTexture(engine, new Uint8Array(4), 1, 1, { premultiplyAlpha: true });
        expect(premultiplyCalls(mock, gl).at(-1)?.args[1]).toBe(1);

        mock.clear();
        // A subsequent NON-premultiply upload MUST explicitly reset it to 0 — otherwise
        // it would inherit the leaked global 1 and silently premultiply.
        createRawTexture(engine, new Uint8Array(4), 1, 1);
        const pm = premultiplyCalls(mock, gl);
        expect(pm).toHaveLength(1);
        expect(pm[0]?.args[1]).toBe(0);
    });

    it("elides a redundant UNPACK_PREMULTIPLY_ALPHA pixelStorei when it already matches the cache", () => {
        const { mock, engine } = makeEngine();
        const gl = engine.gl;
        createRawTexture(engine, new Uint8Array(4), 1, 1); // sets premultiply 0
        mock.clear();
        // Same flag value again → cached, no pixelStorei for premultiply.
        createRawTexture(engine, new Uint8Array(4), 1, 1);
        expect(premultiplyCalls(mock, gl)).toHaveLength(0);
    });
});
