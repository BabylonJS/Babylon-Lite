/**
 * 2D Texture loader — loads an image from URL into a GPU texture.
 *
 * Supports:
 * - rgba8unorm format (standard for diffuse/albedo textures)
 * - Automatic mipmap generation via copyExternalImageToTexture
 * - UV scaling via a texture matrix
 */

import { TU } from "../engine/gpu-flags.js";
import { acquireTexture } from "../resource/texture-acquire.js";
import { getOrCreateSampler } from "../resource/texture-sampler-pool.js";
import type { EngineContext } from "../engine/engine.js";
import type { RenderTarget } from "../engine/render-target.js";
import type { PixelsTexture2DOptions } from "./pixels-texture.js";
import type { AreaLightImage } from "../light/area-light-image.js";

/** A loaded 2D texture: the GPU texture, its default view and sampler, pixel
 *  dimensions, and an optional per-texture UV transform. This is the public
 *  texture handle returned by `loadTexture2D()`, `createSolidTexture2D()`, etc. */
export interface Texture2D {
    texture: GPUTexture;
    view: GPUTextureView;
    sampler: GPUSampler;
    width: number;
    height: number;
    /** @internal Engine that owns this facade's allocation, when created by Lite. */
    readonly _engine?: EngineContext;
    /** @internal Target whose depth attachment this facade samples. */
    readonly _depthTarget?: RenderTarget;
    /** Per-texture UV transform fields. All optional; defaults make identity.
     *  Match BJS Texture.uScale/vScale/uOffset/vOffset/uAng semantics. These
     *  fields are **build-time**: they are sampled when a material pipeline
     *  is first compiled. Mutating them after the pipeline is built requires
     *  a material rebuild (flag-based rebuild path). If a cached texture
     *  wrapper needs a different transform than another use site, create a
     *  fresh wrapper via `cloneTexture2D()`. */
    uScale?: number;
    vScale?: number;
    uOffset?: number;
    vOffset?: number;
    /** Rotation in radians around the (0,0) UV corner. */
    uAng?: number;
    /** True if the texel data is stored with origin at the top (y-down) and
     *  must be flipped in V when sampled with standard (y-up) UVs. Applied at
     *  UV-transform time in the material, so compressed-format textures (where
     *  in-place row flipping is impractical) remain correct. */
    invertY?: boolean;
    /** @internal Depth textures require texture_depth_2d shader bindings. */
    _sampleType?: "float" | "depth";
    /** @internal This texture cannot participate in material UV transforms. */
    _uvTransformDisabled?: true;
    /** @internal Retained source for opt-in device-lost recovery. */
    _recoverySource?: Texture2DRecoverySource;
    /** @internal Processed emitter identity; ordinary clones preserve this image provenance. */
    _areaLightImage?: AreaLightImage;
}

export type Texture2DRecoverySource =
    | { kind: "url"; url: string; opts: Texture2DOptions }
    | { kind: "solid"; rgba: readonly [number, number, number, number] }
    | { kind: "bitmap"; bitmap: ImageBitmap | null; srgb: boolean; mipMaps: boolean; fallback?: Uint8Array }
    | {
          /** Factory-owned decoded image retained only while opt-in device-lost recovery is active. */
          kind: "external";
          bitmap: ImageBitmap | null;
          width: number;
          height: number;
          format: GPUTextureFormat;
          levels: number;
          samplerDesc: GPUSamplerDescriptor;
          flipY: boolean;
          premultipliedAlpha: boolean;
      }
    | {
          kind: "pixels";
          data: Uint8Array;
          width: number;
          height: number;
          options: PixelsTexture2DOptions & { format?: GPUTextureFormat };
          bytesPerTexel?: number;
      }
    | {
          kind: "render";
          width: number;
          height: number;
          format: GPUTextureFormat;
          samplerDesc: GPUSamplerDescriptor;
      }
    | {
          /** A `createDynamicTexture` texture. Like the url/solid/bitmap kinds,
           *  this carries only the *data* needed to rebuild after device loss — no
           *  logic. The rebuild itself lives in the `dynamic-texture-recovery`
           *  module, which device-lost-recovery dynamically imports only when a
           *  dynamic texture actually needs rebuilding. So the create/update API
           *  never bundles recovery code, and a scene that enables recovery but
           *  never creates a dynamic texture never bundles the rebuild logic
           *  either (it lands in a lazily-loaded chunk). `source` is the live
           *  external image retained by the last `updateDynamicTexture` (a
           *  persistent canvas survives loss and is re-blitted); it is null until
           *  the first update. The caller owns the source's lifetime, so it is not
           *  cleared here on texture release. */
          kind: "dynamic";
          width: number;
          height: number;
          format: GPUTextureFormat;
          levels: number;
          samplerDesc: GPUSamplerDescriptor;
          source: GPUCopyExternalImageSource | null;
          flipY: boolean;
          premultipliedAlpha: boolean;
      };

/** Create a fresh Texture2D wrapper that shares GPU resources with `base`
 *  but carries its own UV transform. Use this when the same underlying image
 *  is referenced with different transforms (e.g. glTF KHR_texture_transform
 *  on different textureInfos pointing at the same source). The caller is
 *  responsible for acquireTexture/release pairing if the wrapper outlives
 *  the base. RTT-derived clones follow replacement attachment generations;
 *  ordinary clones snapshot the GPU fields. */
export function cloneTexture2D(
    base: Texture2D,
    transform: Partial<Pick<Texture2D, "uScale" | "vScale" | "uOffset" | "vOffset" | "uAng">> & { _texCoord?: 0 | 1; _hasTx?: true }
): Texture2D {
    const derived = { ...base, ...transform } as Texture2D;
    _sharedTextureCloneHook?.(base, derived);
    _derivedTextureHook?.(base, derived);
    return derived;
}

let _sharedTextureCloneHook: ((base: Texture2D, derived: Texture2D) => void) | null = null;

/** @internal Install clone backing for replaceable facades, independently of recovery tracking. */
export function _setSharedTextureCloneHook(hook: (base: Texture2D, derived: Texture2D) => void): void {
    _sharedTextureCloneHook = hook;
}

/** Notified when a wrapper is derived from another, so device-lost recovery can track the derived
 *  wrapper and carry a rebuilt texture across to it. Installed by the recovery capture, null
 *  otherwise, so a scene that never enables recovery carries none of the bookkeeping.
 *
 *  An ordinary derived wrapper starts as a spread of its base: it inherits `_recoverySource` without ever
 *  passing through the capture stamp, so nothing tracks it even though it owns its own `texture`
 *  field. Left untracked it survives recovery still holding the lost device's `GPUTexture` — the
 *  use-after-free tracking exists to prevent, reached one hop later.
 *
 *  This is a module-level hook rather than the `engine._dlr` capture seam used everywhere else
 *  because `cloneTexture2D` is public API and its glTF callers reach it through
 *  `GltfFeature.wrapTexture`, so no engine is in scope. Call sites that do have an engine use
 *  `engine._dlr.d` instead, which avoids adding a runtime import edge to this module. */
let _derivedTextureHook: ((base: Texture2D, derived: Texture2D) => void) | null = null;

/** @internal Install the device-lost recovery hook for derived texture wrappers. */
export function _setDerivedTexture2DHook(hook: (base: Texture2D, derived: Texture2D) => void): void {
    _derivedTextureHook = hook;
}

/** Sampler, format, and decode options for `loadTexture2D()`. */
export interface Texture2DOptions {
    /** Generate mipmaps. Default true. */
    mipMaps?: boolean;
    /** Address mode U. Default 'repeat'. */
    addressModeU?: GPUAddressMode;
    /** Address mode V. Default 'repeat'. */
    addressModeV?: GPUAddressMode;
    /** Min filter. Default 'linear'. */
    minFilter?: GPUFilterMode;
    /** Mag filter. Default 'linear'. */
    magFilter?: GPUFilterMode;
    /** Flip Y axis during upload. Default true (matches Babylon.js convention). */
    invertY?: boolean;
    /** Use sRGB format (rgba8unorm-srgb). Enables hardware sRGB→linear on sample.
     *  Use for color/albedo textures in PBR workflows. Default false. */
    srgb?: boolean;
    /** Premultiply alpha at decode time. Default false (straight RGBA, matches PNG-on-disk).
     *  Set true for sprite atlases that will be rendered with a premultiplied blend pipeline
     *  (`srcFactor: ONE`); doing so produces mathematically correct soft edges and stacked
     *  translucency. */
    premultiplyAlpha?: boolean;
}

// Per-device URL cache: same (url + options) → shared Texture2D promise.
// WeakMap ensures the cache is GC'd when the device is collected.
let _tex2dCache: WeakMap<GPUDevice, Map<string, Promise<Texture2D>>> | null = null;

/** Clear the texture cache for a device, releasing cache-held refs. */
export function clearTexture2DCache(engine: EngineContext): void {
    const device = engine._device;
    _tex2dCache?.delete(device);
}

/** Load an image from `url` into a GPU `Texture2D`, generating mipmaps by default.
 *  Results are cached per device by URL + options, so repeated calls with the
 *  same arguments share one texture promise.
 *  @param engine - Engine context.
 *  @param url - Image URL to fetch and decode.
 *  @param opts - Sampler, format, and decode overrides.
 *  @returns A promise resolving to the uploaded `Texture2D`. */
export function loadTexture2D(engine: EngineContext, url: string, opts: Texture2DOptions = {}): Promise<Texture2D> {
    const device = engine._device;
    if (!_tex2dCache) {
        _tex2dCache = new WeakMap();
    }
    let dc = _tex2dCache.get(device);
    if (!dc) {
        dc = new Map();
        _tex2dCache.set(device, dc);
    }

    const key = `${url}\0${opts.mipMaps ?? true}\0${opts.addressModeU ?? "repeat"}\0${opts.addressModeV ?? "repeat"}\0${opts.minFilter ?? "linear"}\0${opts.magFilter ?? "linear"}\0${opts.invertY ?? true}\0${opts.srgb ?? false}\0${opts.premultiplyAlpha ?? false}`;
    const hit = dc.get(key);
    if (hit) {
        return hit;
    }

    const map = dc;
    const p = loadTexture2DImpl(engine, url, opts);
    map.set(key, p);
    p.catch(() => map.delete(key));
    return p;
}

async function loadTexture2DImpl(engine: EngineContext, url: string, opts: Texture2DOptions): Promise<Texture2D> {
    const device = engine._device;
    const mipMaps = opts.mipMaps ?? true;
    const addressModeU = opts.addressModeU ?? "repeat";
    const addressModeV = opts.addressModeV ?? "repeat";
    const invertY = opts.invertY ?? true;
    const srgb = opts.srgb ?? false;
    const premultiplyAlpha = opts.premultiplyAlpha ?? false;
    const format: GPUTextureFormat = srgb ? "rgba8unorm-srgb" : "rgba8unorm";

    const response = await fetch(url);
    const blob = await response.blob();
    const imageBitmap = await createImageBitmap(blob, {
        premultiplyAlpha: premultiplyAlpha ? "premultiply" : "none",
        colorSpaceConversion: "none",
    });

    const width = imageBitmap.width;
    const height = imageBitmap.height;
    const mipLevelCount = mipMaps ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1;

    const texture = device.createTexture({
        size: { width, height },
        format,
        mipLevelCount,
        usage: TU.TEXTURE_BINDING | TU.COPY_DST | TU.RENDER_ATTACHMENT,
    });

    device.queue.copyExternalImageToTexture({ source: imageBitmap, flipY: invertY }, { texture, premultipliedAlpha: premultiplyAlpha }, { width, height });
    imageBitmap.close();

    if (mipMaps && mipLevelCount > 1) {
        const { generateMipmaps } = await import("./generate-mipmaps.js");
        generateMipmaps(engine, texture);
    }

    const minF = opts.minFilter ?? "linear";
    const magF = opts.magFilter ?? "linear";
    const mipF: GPUMipmapFilterMode = mipMaps ? "linear" : "nearest";
    const allLinear = minF === "linear" && magF === "linear" && mipF === "linear";
    const sampler = getOrCreateSampler(engine, {
        addressModeU,
        addressModeV,
        minFilter: minF,
        magFilter: magF,
        mipmapFilter: mipF,
        maxAnisotropy: allLinear ? 4 : 1,
    });

    const tex2d: Texture2D = { texture, view: texture.createView(), sampler, width, height, _engine: engine };
    engine._dlr?.u(tex2d, url, opts);
    acquireTexture(tex2d);
    return tex2d;
}
