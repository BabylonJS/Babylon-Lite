import { _installEffectPixelScissor, type EffectRenderer, type EffectRenderTask } from "./effect-renderer.js";

/** Fullscreen-effect draw region in target pixels, with lite-gl `setScissor`'s bottom-left origin. */
export interface EffectScissorPixels {
    /** Left edge in pixels. */
    x: number;
    /** Bottom edge in pixels. */
    y: number;
    /** Horizontal extent in pixels. */
    width: number;
    /** Vertical extent in pixels. */
    height: number;
}

/**
 * Clip a fullscreen effect to a pixel rectangle, like lite-gl `setScissor` but local to this task or renderer.
 * The rectangle is read each draw, rounded outward and clamped to the current target. Its bottom-left origin
 * is converted to WebGPU's top-left origin. An empty or non-finite rectangle skips drawing, not the clear.
 * @param target - The offscreen task or direct swapchain renderer to clip.
 * @param rect - Pixel rectangle overriding any normalized task scissor, or `null` to remove the override.
 */
export function setEffectScissor(target: EffectRenderTask | EffectRenderer, rect: EffectScissorPixels | null): void {
    target._pixelScissor = rect;
    _installEffectPixelScissor(applyPixelScissor);
}

function applyPixelScissor(pass: GPURenderPassEncoder, rect: EffectScissorPixels, width: number, height: number): boolean {
    const { x, y, width: w, height: h } = rect;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
        return false;
    }
    const x0 = Math.max(0, Math.floor(x));
    const x1 = Math.min(width, Math.ceil(x + w));
    const y0 = Math.max(0, Math.floor(height - (y + h)));
    const y1 = Math.min(height, Math.ceil(height - y));
    if (x1 <= x0 || y1 <= y0) {
        return false;
    }
    pass.setScissorRect(x0, y0, x1 - x0, y1 - y0);
    return true;
}
