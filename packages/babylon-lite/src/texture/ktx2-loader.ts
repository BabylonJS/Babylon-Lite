/** KTX2/Basis Universal decoder for glTF KHR_texture_basisu.
 *
 *  Kept separate from `basis-loader.ts` so existing `.basis` texture scenes do
 *  not pay for KTX2 decoder glue. The CDN decoder is still fetched lazily only
 *  after an asset declares KHR_texture_basisu.
 */

import { U8C, U8 } from "../engine/typed-arrays.js";
import { TU } from "../engine/gpu-flags.js";
import type { EngineContext } from "../engine/engine.js";
import { acquireTexture } from "../resource/texture-acquire.js";
import { getOrCreateSampler } from "../resource/texture-sampler-pool.js";
import type { Texture2D } from "./texture-2d.js";
import { getCompressedFormat } from "./compressed-formats.js";
import type { CompressedFormatInfo } from "./compressed-formats.js";

/** @internal */
export interface Ktx2DecoderCaps {
    astc: boolean;
    bptc: boolean;
    s3tc: boolean;
    pvrtc: boolean;
    etc2: boolean;
    etc1: boolean;
}

/** @internal One decoded mip level of one array layer, as reported by the KTX2 decoder. */
export interface Ktx2DecodedMip {
    width: number;
    height: number;
    data: Uint8Array;
    /** Array layer this entry belongs to. Only reported by decoders with 2D-array support. */
    layerIndex?: number;
}

/** @internal Validated output of the KTX2 decoder. */
export interface Ktx2DecodedData {
    width: number;
    height: number;
    transcodedFormat: number;
    isInGammaSpace: boolean;
    hasAlpha: boolean;
    transcoderName: string;
    errors?: string;
    /** For an array texture, `mipmaps` holds `layerCount` consecutive entries per mip level, ordered by
     *  layer. Only reported by decoders with 2D-array support; absent (undefined) on older decoders. */
    layerCount?: number;
    mipmaps: Ktx2DecodedMip[];
}

/** @internal Shared decoder handle type (used by the tree-shakeable 2D-array KTX2 helper). */
export interface Ktx2Decoder {
    decode(data: Uint8Array, caps: Ktx2DecoderCaps, options?: { forceRGBA?: boolean }): Promise<Ktx2DecodedData>;
}

interface Ktx2DecoderModule {
    KTX2Decoder: new () => Ktx2Decoder;
    MSCTranscoder: { UseFromWorkerThread: boolean };
    WASMMemoryManager: Ktx2WasmLoader;
}

/** The decoder's WASM fetcher. `LoadWASM` is absent on decoder builds that predate it. */
interface Ktx2WasmLoader {
    LoadBinariesFromCurrentThread: boolean;
    LoadWASM?: (path: string) => Promise<ArrayBuffer>;
}

/** Attempts made by a transcoder WASM fetch before its failure is final. */
const KTX2_WASM_LOAD_ATTEMPTS = 3;

/** Retry a failed transcoder WASM fetch before the decoder sees it. Each transcoder caches the FIRST promise its
 *  `LoadWASM` call returns, rejected or not, so a single network hiccup would otherwise fail every later KTX2
 *  texture of the page. Idempotent: an already-wrapped loader is left alone. The decoding worker
 *  (`_ktx2WorkerMain`) carries its own copy of this wrapper because its body cannot import. */
function retryKtx2WasmLoads(loader: Ktx2WasmLoader): void {
    const load = loader.LoadWASM;
    if (typeof load !== "function" || (load as { _ktx2Retry?: true })._ktx2Retry) {
        return;
    }
    const retrying = async (path: string): Promise<ArrayBuffer> => {
        for (let attempt = 1; ; attempt++) {
            try {
                return await load.call(loader, path);
            } catch (error) {
                if (attempt >= KTX2_WASM_LOAD_ATTEMPTS) {
                    throw error;
                }
                await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
            }
        }
    };
    loader.LoadWASM = Object.assign(retrying, { _ktx2Retry: true as const });
}

// Pin the default decoder to a published release with matching transcoder JS/WASM assets. Override via
// `setKtx2DecoderUrl()` to self-host the decoder (e.g. to avoid the cross-origin CDN dependency).
let _ktx2DecoderUrl = "https://cdn.babylonjs.com/v9.32.1/babylon.ktx2Decoder.js";
// Optional overrides for the WASM/JS modules the decoder pulls after it loads (keyed by the property
// name on the matching KTX2DECODER transcoder, e.g. MSCTranscoder→{JSModuleURL,WASMModuleURL},
// ZSTDDecoder→{WASMModuleURL}, LiteTranscoder_*→{WASMModuleURL}). Needed to FULLY self-host — the
// decoder otherwise fetches these from the CDN regardless of the script URL above.
let _ktx2WasmUrls: Record<string, Record<string, string>> | null = null;

/** Override the URL of the KTX2/Basis decoder script (and, optionally, the URLs of the WASM/JS transcoder
 *  modules it pulls). Call before the first KHR_texture_basisu texture loads. */
export function setKtx2DecoderUrl(url: string, wasmUrls?: Record<string, Record<string, string>>): void {
    _ktx2DecoderUrl = url;
    _ktx2WasmUrls = wasmUrls ?? null;
}
let _ktx2DecoderPromise: Promise<Ktx2Decoder> | null = null;
// Decoder source installed by an opt-in decoding mode (`enableKtx2WorkerDecoding`); null = the main-thread decoder.
let _ktx2DecoderSource: (() => Promise<Ktx2Decoder>) | null = null;

/** @internal Install (or clear, with null) the decoder source `loadKtx2Decoder` hands out instead of the main-thread decoder. */
export function _setKtx2DecoderSource(source: (() => Promise<Ktx2Decoder>) | null): void {
    _ktx2DecoderSource = source;
}

/** @internal The decoder script URL and transcoder module overrides set by `setKtx2DecoderUrl`. */
export function _getKtx2DecoderUrls(): { url: string; wasmUrls: Record<string, Record<string, string>> | null } {
    return { url: _ktx2DecoderUrl, wasmUrls: _ktx2WasmUrls };
}

const GL_RGBA8 = 0x8058;
const GL_R8 = 0x8229;
const GL_RG8 = 0x822b;
/** @internal RGBA8 (uncompressed) transcode caps — used by the tree-shakeable 2D-array KTX2 helper. */
export const RGBA_CAPS: Ktx2DecoderCaps = { astc: false, bptc: false, s3tc: false, pvrtc: false, etc2: false, etc1: false };

/** Build the decoder's transcode-target caps from the device's enabled compressed-texture features, so the
 *  Basis transcoder emits a GPU-compressed format (BC7/BC3/ETC2/ASTC) instead of uncompressed RGBA8 — a few
 *  times less data to upload (writeTexture) and to keep resident in VRAM. Mirrors basis-loader.ts's format
 *  selection. Falls back to RGBA8 automatically on devices without any compression feature (all caps false).
 *  PVRTC is intentionally false (WebGPU does not expose it). */
function deviceKtx2Caps(engine: EngineContext): Ktx2DecoderCaps {
    const f = engine._device.features;
    const bc = f.has("texture-compression-bc"); // BC1–BC7 (S3TC/DXT + BPTC)
    const etc2 = f.has("texture-compression-etc2");
    return {
        astc: f.has("texture-compression-astc"),
        bptc: bc, // BC6H/BC7
        s3tc: bc, // BC1/BC2/BC3
        pvrtc: false, // unsupported on WebGPU
        etc2,
        etc1: etc2, // ETC1 content transcodes on ETC2-capable GPUs
    };
}

/** @internal Load (once) and cache the shared KTX2/Basis decoder, honoring `setKtx2DecoderUrl` — or hand out the
 *  decoder of an enabled opt-in mode (`enableKtx2WorkerDecoding`). */
export function loadKtx2Decoder(): Promise<Ktx2Decoder> {
    if (_ktx2DecoderSource) {
        return _ktx2DecoderSource();
    }
    if (_ktx2DecoderPromise) {
        return _ktx2DecoderPromise;
    }
    _ktx2DecoderPromise = new Promise<Ktx2Decoder>((resolve, reject) => {
        const w = globalThis as unknown as { KTX2DECODER?: Ktx2DecoderModule };
        const init = (): void => {
            const mod = w.KTX2DECODER;
            if (!mod) {
                reject(new Error("KTX2: decoder global KTX2DECODER not found after script load"));
                return;
            }
            mod.MSCTranscoder.UseFromWorkerThread = false;
            mod.WASMMemoryManager.LoadBinariesFromCurrentThread = true;
            retryKtx2WasmLoads(mod.WASMMemoryManager);
            // Redirect the decoder's WASM/JS module fetches to self-hosted copies, if configured. Each key
            // names a transcoder on the module (MSCTranscoder, ZSTDDecoder, LiteTranscoder_*); set props
            // that exist (JSModuleURL/WASMModuleURL) and ignore the rest, so it survives decoder updates.
            if (_ktx2WasmUrls) {
                const m = mod as unknown as Record<string, Record<string, string> | undefined>;
                for (const tName of Object.keys(_ktx2WasmUrls)) {
                    const t = m[tName];
                    if (t) {
                        for (const prop of Object.keys(_ktx2WasmUrls[tName]!)) {
                            t[prop] = _ktx2WasmUrls[tName]![prop]!;
                        }
                    }
                }
            }
            resolve(new mod.KTX2Decoder());
        };
        if (w.KTX2DECODER) {
            init();
            return;
        }
        const script = document.createElement("script");
        script.src = _ktx2DecoderUrl;
        script.async = true;
        script.onload = init;
        script.onerror = (): void => reject(new Error(`KTX2: failed to load ${script.src}`));
        document.head.appendChild(script);
    });
    _ktx2DecoderPromise.catch(() => {
        _ktx2DecoderPromise = null;
    });
    return _ktx2DecoderPromise;
}

/** @internal Map a linear GPU format to its sRGB twin (identity when there is none). Shared with
 *  texture-array.ts so the KTX2 array path resolves formats exactly like the 2D path. */
export function srgbFormat(format: GPUTextureFormat): GPUTextureFormat {
    switch (format) {
        case "rgba8unorm":
            return "rgba8unorm-srgb";
        case "bc1-rgba-unorm":
            return "bc1-rgba-unorm-srgb";
        case "bc2-rgba-unorm":
            return "bc2-rgba-unorm-srgb";
        case "bc3-rgba-unorm":
            return "bc3-rgba-unorm-srgb";
        case "bc7-rgba-unorm":
            return "bc7-rgba-unorm-srgb";
        case "etc2-rgb8unorm":
            return "etc2-rgb8unorm-srgb";
        case "etc2-rgb8a1unorm":
            return "etc2-rgb8a1unorm-srgb";
        case "etc2-rgba8unorm":
            return "etc2-rgba8unorm-srgb";
        case "astc-4x4-unorm":
            return "astc-4x4-unorm-srgb";
        case "astc-5x4-unorm":
            return "astc-5x4-unorm-srgb";
        case "astc-5x5-unorm":
            return "astc-5x5-unorm-srgb";
        case "astc-6x5-unorm":
            return "astc-6x5-unorm-srgb";
        case "astc-6x6-unorm":
            return "astc-6x6-unorm-srgb";
        case "astc-8x5-unorm":
            return "astc-8x5-unorm-srgb";
        case "astc-8x6-unorm":
            return "astc-8x6-unorm-srgb";
        case "astc-8x8-unorm":
            return "astc-8x8-unorm-srgb";
        case "astc-10x5-unorm":
            return "astc-10x5-unorm-srgb";
        case "astc-10x6-unorm":
            return "astc-10x6-unorm-srgb";
        case "astc-10x8-unorm":
            return "astc-10x8-unorm-srgb";
        case "astc-10x10-unorm":
            return "astc-10x10-unorm-srgb";
        case "astc-12x10-unorm":
            return "astc-12x10-unorm-srgb";
        case "astc-12x12-unorm":
            return "astc-12x12-unorm-srgb";
        default:
            return format;
    }
}

/** @internal Map an uncompressed transcode target (a GL internal format) to its WebGPU format + stride. */
export function uncompressedInfo(glFormat: number): { format: GPUTextureFormat; bytesPerPixel: number } | null {
    switch (glFormat) {
        case GL_RGBA8:
            return { format: "rgba8unorm", bytesPerPixel: 4 };
        case GL_R8:
            return { format: "r8unorm", bytesPerPixel: 1 };
        case GL_RG8:
            return { format: "rg8unorm", bytesPerPixel: 2 };
        default:
            return null;
    }
}

function validateDecoded(decoded: Ktx2DecodedData): Ktx2DecodedMip[] {
    if (decoded.errors) {
        throw new Error(`KTX2: ${decoded.errors}`);
    }
    if (!decoded.mipmaps.length) {
        throw new Error("KTX2: decoder produced no mipmaps");
    }
    for (let i = 0; i < decoded.mipmaps.length; i++) {
        if (!decoded.mipmaps[i]?.data) {
            throw new Error(`KTX2: decoder produced an empty mip ${i}`);
        }
    }
    return decoded.mipmaps;
}

/** @internal Sampler shared by every codec-decoded KTX2 texture, 2D or array. */
export function makeSampler(engine: EngineContext, mipCount: number): GPUSampler {
    return getOrCreateSampler(engine, {
        addressModeU: "repeat",
        addressModeV: "repeat",
        minFilter: "linear",
        magFilter: "linear",
        mipmapFilter: mipCount > 1 ? "linear" : "nearest",
        maxAnisotropy: mipCount > 1 ? 4 : 1,
    });
}

function uploadCompressed(engine: EngineContext, mips: Ktx2DecodedMip[], format: CompressedFormatInfo, sRGB: boolean): Texture2D {
    if (!engine._device.features.has(format.feature as GPUFeatureName)) {
        throw new Error(`KTX2: device does not support ${format.feature}`);
    }
    const width = mips[0]!.width;
    const height = mips[0]!.height;
    const texture = engine._device.createTexture({
        size: { width, height },
        format: sRGB ? srgbFormat(format.gpuFormat) : format.gpuFormat,
        mipLevelCount: mips.length,
        usage: TU.TEXTURE_BINDING | TU.COPY_DST,
    });
    for (let level = 0; level < mips.length; level++) {
        const mip = mips[level]!;
        const blocksPerRow = Math.ceil(mip.width / format.blockW);
        const rowBytes = blocksPerRow * format.blockBytes;
        // Copy extent must be block-padded (physical) size; tail mips smaller
        // than the block are copied as one full block (see ktx-loader.ts).
        const copyW = blocksPerRow * format.blockW;
        const copyH = Math.ceil(mip.height / format.blockH) * format.blockH;
        engine._device.queue.writeTexture({ texture, mipLevel: level }, mip.data as Uint8Array<ArrayBuffer>, { bytesPerRow: rowBytes }, { width: copyW, height: copyH });
    }
    const tex2d: Texture2D = { texture, view: texture.createView(), sampler: makeSampler(engine, mips.length), width, height, invertY: true, _engine: engine };
    acquireTexture(tex2d);
    return tex2d;
}

function uploadUncompressed(engine: EngineContext, mips: Ktx2DecodedMip[], info: { format: GPUTextureFormat; bytesPerPixel: number }, sRGB: boolean): Texture2D {
    const width = mips[0]!.width;
    const height = mips[0]!.height;
    const texture = engine._device.createTexture({
        size: { width, height },
        format: sRGB ? srgbFormat(info.format) : info.format,
        mipLevelCount: mips.length,
        usage: TU.TEXTURE_BINDING | TU.COPY_DST,
    });
    for (let level = 0; level < mips.length; level++) {
        const mip = mips[level]!;
        const expected = mip.width * mip.height * info.bytesPerPixel;
        if (mip.data.length !== expected) {
            throw new Error(`KTX2: uncompressed mip ${level} has ${mip.data.length} bytes, expected ${expected}`);
        }
        engine._device.queue.writeTexture(
            { texture, mipLevel: level },
            mip.data as Uint8Array<ArrayBuffer>,
            { bytesPerRow: mip.width * info.bytesPerPixel },
            { width: mip.width, height: mip.height }
        );
    }
    const tex2d: Texture2D = { texture, view: texture.createView(), sampler: makeSampler(engine, mips.length), width, height, invertY: true, _engine: engine };
    acquireTexture(tex2d);
    return tex2d;
}

/** @internal Load the decoder and transcode `buffer` with the device's compression caps. The seam other
 *  texture modules build on (mirrors Babylon.js `KhronosTextureContainer2._decodeAsync`) so they never touch
 *  the decoder script glue themselves. Transcodes to the best GPU-supported compressed format (or RGBA8 on
 *  devices without one): the compressed path uploads a few times less data than uncompressed RGBA8 and keeps
 *  the texture compressed in VRAM. */
export async function decodeKtx2Async(engine: EngineContext, buffer: ArrayBuffer): Promise<Ktx2DecodedData> {
    const decoder = await loadKtx2Decoder();
    const decoded = await decoder.decode(new U8(buffer), deviceKtx2Caps(engine));
    validateDecoded(decoded);
    return decoded;
}

/** Decode a KTX2 texture with the current WebGPU compression caps and upload the
 *  decoder-provided full mip chain directly to a Texture2D. */
export async function uploadKtx2Texture2D(engine: EngineContext, buffer: ArrayBuffer, sRGB: boolean): Promise<Texture2D> {
    const decoded = await decodeKtx2Async(engine, buffer);
    const mips = decoded.mipmaps;

    const compressed = getCompressedFormat(decoded.transcodedFormat);
    if (compressed) {
        return uploadCompressed(engine, mips, compressed, sRGB);
    }

    const uncompressed = uncompressedInfo(decoded.transcodedFormat);
    if (uncompressed) {
        return uploadUncompressed(engine, mips, uncompressed, sRGB);
    }

    throw new Error(`KTX2: unsupported transcoded format 0x${decoded.transcodedFormat.toString(16)}`);
}

/** Fetch and decode a standalone KTX2 (Basis Universal) texture from a URL into a Texture2D, transcoded to the
 *  device's best GPU-compressed format (BC7/ETC2/ASTC) so it STAYS compressed in VRAM (a few times less than the
 *  uncompressed RGBA8 `loadTexture2D` always uploads). Mirrors `loadKtxTexture2D` (KTX1) for app textures that
 *  live outside a glTF. Requires the KTX2 decoder (configure self-hosting via `setKtx2DecoderUrl`). `sRGB`
 *  selects the `*-srgb` GPU format (default false: raw/linear sampling, matching `loadTexture2D`'s `srgb:false`).
 *  The decoder uploads the stored mips as-is (no V-flip), so author the .ktx2 in the orientation you want. */
export async function loadKtx2Texture2D(engine: EngineContext, url: string, sRGB = false): Promise<Texture2D> {
    const resp = await fetch(url);
    if (!resp.ok) {
        throw new Error(`KTX2 fetch failed: ${resp.status} for ${url}`);
    }
    return uploadKtx2Texture2D(engine, await resp.arrayBuffer(), sRGB);
}

/** Decode the first mip level of a KTX2 texture into an ImageBitmap so glTF
 *  material extensions can reuse the core image upload path. */
export async function decodeKtx2ImageBitmapFromBuffer(buffer: ArrayBuffer): Promise<ImageBitmap> {
    const decoder = await loadKtx2Decoder();
    const decoded = await decoder.decode(new U8(buffer), RGBA_CAPS, { forceRGBA: true });
    const mip0 = validateDecoded(decoded)[0]!;
    if (mip0.data.length !== mip0.width * mip0.height * 4) {
        throw new Error("KTX2: RGBA decode size does not match image dimensions");
    }
    const pixels = new U8C(mip0.data.length);
    pixels.set(mip0.data);
    return createImageBitmap(new ImageData(pixels, mip0.width, mip0.height));
}
