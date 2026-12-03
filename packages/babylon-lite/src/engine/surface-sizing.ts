import type { RenderCanvas } from "./engine.js";
import type { SurfaceContext } from "./surface.js";
import { _installHardwareScaling, resizeSurface } from "./surface.js";

/** Return the surface's current backing-store width, in pixels. */
export function getRenderWidth(surface: SurfaceContext): number {
    return surface.canvas.width;
}

/** Return the surface's current backing-store height, in pixels. */
export function getRenderHeight(surface: SurfaceContext): number {
    return surface.canvas.height;
}

/** Return the DOM canvas or OffscreenCanvas owned by the surface. */
export function getRenderingCanvas(surface: SurfaceContext): RenderCanvas {
    return surface.canvas;
}

/** Return the surface's inverse hardware scaling multiplier, which defaults to 1. */
export function getHardwareScalingLevel(surface: SurfaceContext): number {
    return surface._hardwareScalingLevel ?? 1;
}

function scaleSurface(surface: SurfaceContext, baseline: number): number {
    return baseline / getHardwareScalingLevel(surface);
}

/**
 * Divide the capped device pixel ratio by a finite, positive level and resize immediately.
 * A level of 1 restores the default. Explicit pixel sizes and OffscreenCanvas are unaffected.
 */
export function setHardwareScalingLevel(surface: SurfaceContext, level: number): void {
    if (!(level > 0) || !Number.isFinite(level)) {
        throw new RangeError("setHardwareScalingLevel: level must be finite and positive.");
    }
    if (level !== 1) {
        _installHardwareScaling(scaleSurface);
    }
    surface._hardwareScalingLevel = level === 1 ? undefined : level;
    resizeSurface(surface);
}
