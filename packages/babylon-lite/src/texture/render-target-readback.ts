import type { RenderTarget } from "../engine/render-target.js";
import type { EngineContext } from "../engine/engine.js";
import { readTexturePixelsRGBA8 } from "./texture-pixel-readback.js";
import type { Texture2D } from "./texture-2d.js";

/** Top-left color rectangle for Lite's async counterpart of lite-gl `readRenderTargetPixels`. */
export interface RenderTargetReadbackOptions {
    /** Left edge in target texels. Default 0. */
    x?: number;
    /** Top edge in target texels. Default 0. */
    y?: number;
    /** Rectangle width. Defaults to the remaining target width. */
    width?: number;
    /** Rectangle height. Defaults to the remaining target height. */
    height?: number;
}

/**
 * Read the built target's color attachment asynchronously, like lite-gl `readRenderTargetPixels`.
 * Returns tightly packed RGBA8 in top-to-bottom order, not source-format or bottom-up data.
 * Float values clamp to [0,1] without tone mapping. Resolve MSAA before reading.
 * Pass the owning engine. Only already-submitted work is observed; this does not flush an
 * active frame. A rectangle crops the selected subresource after the full subresource readback.
 */
export async function readRenderTargetPixels(rt: RenderTarget, engine: EngineContext, options?: RenderTargetReadbackOptions): Promise<Uint8Array<ArrayBuffer>> {
    const source = rt._colorTexture;
    if (!source || rt._disposed || engine.surfaces?.some((surface) => surface.scRT === rt)) {
        throw new Error("readRenderTargetPixels: expected a built offscreen color target.");
    }
    const { layer, mipLevel } = rt._colorSubresource ?? { layer: 0, mipLevel: 0 };
    const fullWidth = Math.max(1, source.width >> mipLevel);
    const fullHeight = Math.max(1, source.height >> mipLevel);
    const { x = 0, y = 0, width = fullWidth - x, height = fullHeight - y } = options ?? {};
    for (const [value, min, max, name] of [
        [x, 0, fullWidth - 1, "x"],
        [y, 0, fullHeight - 1, "y"],
        [width, 1, fullWidth - x, "width"],
        [height, 1, fullHeight - y, "height"],
    ] as const) {
        if (!Number.isInteger(value) || value < min || value > max) {
            throw new Error(`readRenderTargetPixels: ${name} must be an integer in [${min}, ${max}].`);
        }
    }
    // The preview helper only consumes the allocation, not sampled facade bindings.
    const { pixels } = await readTexturePixelsRGBA8(engine, { texture: source } as Texture2D, { mipLevel, layer: source.depthOrArrayLayers > 1 ? layer : undefined });
    if (width === fullWidth && height === fullHeight) {
        return pixels;
    }
    const rowBytes = width * 4;
    const crop = new Uint8Array(rowBytes * height);
    for (let row = 0; row < height; row++) {
        const offset = ((y + row) * fullWidth + x) * 4;
        crop.set(pixels.subarray(offset, offset + rowBytes), row * rowBytes);
    }
    return crop;
}
