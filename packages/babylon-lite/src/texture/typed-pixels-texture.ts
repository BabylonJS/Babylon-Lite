import { TU } from "../engine/gpu-flags.js";
import type { Texture2D } from "./texture-2d.js";
import type { EngineContext } from "../engine/engine.js";
import { acquireTexture } from "../resource/texture-acquire.js";
import { getOrCreateSampler, type TextureSamplerDescriptor } from "../resource/texture-sampler-pool.js";
import type { PixelsTexture2DOptions } from "./pixels-texture.js";

/** Raw formats for the Lite equivalents of lite-gl `createRawTexture` and `createFloatTexture`. */
export type PixelsTexture2DFormat = "r8unorm" | "rg8unorm" | "rgba8unorm" | "rgba8unorm-srgb" | "r16float" | "rg16float" | "rgba16float" | "r32float" | "rg32float" | "rgba32float";

/** Tightly packed raw data, like lite-gl `createRawTexture` / `createFloatTexture`:
 * bytes for unorm, binary16 bit patterns for half float, and float32 values for full float. */
export type PixelsTexture2DData = Uint8Array | Uint16Array | Float32Array;

/** Sampler and format overrides for the Lite counterpart of lite-gl `createRawTexture` / `createFloatTexture`. */
export interface TypedPixelsTexture2DOptions extends PixelsTexture2DOptions {
    /** Storage format. Defaults to RGBA8; `srgb` can select its sRGB variant. */
    format?: PixelsTexture2DFormat;
}

let engines: WeakMap<Texture2D, EngineContext> | undefined;

function bytesPerTexel(format: GPUTextureFormat, data: PixelsTexture2DData): number {
    const layout = /^(r|rg|rgba)(8unorm|16float|32float)$/.exec(format === "rgba8unorm-srgb" ? "rgba8unorm" : format);
    if (!layout) {
        throw new Error(`Unsupported 2D pixel upload format: ${format}.`);
    }
    const scalar = layout[2] === "8unorm" ? Uint8Array : layout[2] === "16float" ? Uint16Array : Float32Array;
    if (!(data instanceof scalar)) {
        throw new Error(`${format} pixel data must be a ${scalar.name}.`);
    }
    return layout[1]!.length * scalar.BYTES_PER_ELEMENT;
}

function validatePixelData(data: PixelsTexture2DData, width: number, height: number, stride: number): void {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
        throw new Error(`Pixel upload width and height must be positive integers (got ${width}x${height}).`);
    }
    const expected = width * height * stride;
    if (data.byteLength < expected) {
        throw new Error(`Pixel data too short: need ${expected} bytes for ${width}x${height}, got ${data.byteLength}.`);
    }
}

/** @internal Reject filtering unsupported by the WebGPU device for float32 color formats. */
export function _validateFloat32Sampling(device: GPUDevice, format: GPUTextureFormat, linear: boolean): void {
    if (linear && (format === "r32float" || format === "rg32float" || format === "rgba32float") && !device.features.has("float32-filterable")) {
        throw new Error(`${format} linear sampling requires float32-filterable; use nearest sampling and an unfilterable-float binding.`);
    }
}

/**
 * Create a `Texture2D` from tightly packed raw pixels, like lite-gl `createRawTexture`
 * and `createFloatTexture`. Defaults to RGBA8. Allocates one level and does not generate
 * mipmaps. Linear filtering of float32 formats requires `float32-filterable`; without
 * it use a custom `unfilterable-float` binding with a non-filtering sampler or `textureLoad`.
 *
 * @param engine - Engine context.
 * @param data - Pixel data matching the format, row-major in storage order, straight alpha.
 * @param width - Texture width in pixels (\>= 1).
 * @param height - Texture height in pixels (\>= 1).
 * @param options - Sampler / format overrides.
 */
export function createTypedTexture2DFromPixels(
    engine: EngineContext,
    data: PixelsTexture2DData,
    width: number,
    height: number,
    options: TypedPixelsTexture2DOptions = {}
): Texture2D {
    const requestedFormat = options.format ?? "rgba8unorm";
    if (options.srgb && requestedFormat !== "rgba8unorm" && requestedFormat !== "rgba8unorm-srgb") {
        throw new Error("createTypedTexture2DFromPixels: srgb requires an RGBA8 format.");
    }
    const format = options.srgb ? "rgba8unorm-srgb" : requestedFormat;
    const stride = bytesPerTexel(format, data);
    validatePixelData(data, width, height, stride);
    const device = engine._device;
    _validateFloat32Sampling(device, format, options.minFilter === "linear" || options.magFilter === "linear");

    const texture = device.createTexture({
        size: { width, height },
        format,
        usage: TU.TEXTURE_BINDING | TU.COPY_DST,
    });

    device.queue.writeTexture({ texture }, data as ArrayBufferView<ArrayBuffer>, { bytesPerRow: width * stride, rowsPerImage: height }, { width, height });

    const samplerDesc: TextureSamplerDescriptor = {
        addressModeU: options.addressModeU ?? "clamp-to-edge",
        addressModeV: options.addressModeV ?? "clamp-to-edge",
        minFilter: options.minFilter ?? "nearest",
        magFilter: options.magFilter ?? "nearest",
    };
    const sampler = getOrCreateSampler(engine, samplerDesc);

    const tex: Texture2D = { texture, view: texture.createView(), sampler, width, height, _engine: engine };
    engine._dlr?.t(tex, {
        kind: "pixels",
        data: new Uint8Array(data.buffer, data.byteOffset, width * height * stride).slice(),
        width,
        height,
        options: { ...options, format },
        bytesPerTexel: stride,
    });
    acquireTexture(tex);
    (engines ??= new WeakMap()).set(tex, engine);
    return tex;
}

/** Region of a level-zero 2D pixel upload, the Lite counterpart of lite-gl `updateRawTexture`. */
export interface PixelsTexture2DUpdateOptions {
    /** Origin X in texels, default 0. */
    x?: number;
    /** Origin Y in texels, default 0. */
    y?: number;
    /** Upload width, default remaining width from `x`. */
    width?: number;
    /** Upload height, default remaining height from `y`. */
    height?: number;
    /** Optional assertion of the allocation format; an upload cannot change it. */
    format?: PixelsTexture2DFormat;
}

/** Upload tightly packed pixels to level zero, like lite-gl `updateRawTexture`.
 * Pass the original facade from `createTypedTexture2DFromPixels`.
 * Without a region this replaces the entire base level. */
export function updateTypedTexture2DFromPixels(tex: Texture2D, data: PixelsTexture2DData, options?: PixelsTexture2DUpdateOptions): void {
    const engine = engines?.get(tex);
    if (!engine) {
        throw new Error("updateTypedTexture2DFromPixels: expected a typed pixel texture.");
    }
    const x = options?.x ?? 0;
    const y = options?.y ?? 0;
    const width = options?.width ?? tex.width - x;
    const height = options?.height ?? tex.height - y;
    const format = tex.texture.format;
    if (options?.format !== undefined && options.format !== format) {
        throw new Error(`updateTypedTexture2DFromPixels: format ${options.format} does not match ${format}.`);
    }
    const stride = bytesPerTexel(format, data);
    validatePixelData(data, width, height, stride);
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x + width > tex.width || y + height > tex.height) {
        throw new Error("updateTypedTexture2DFromPixels: the upload region exceeds the texture dimensions.");
    }
    const bytesPerRow = width * stride;
    engine._device.queue.writeTexture({ texture: tex.texture, origin: { x, y } }, data as ArrayBufferView<ArrayBuffer>, { bytesPerRow, rowsPerImage: height }, { width, height });
    engine._dlr?.w(tex, data, x, y, width, height, 0, bytesPerRow);
}
