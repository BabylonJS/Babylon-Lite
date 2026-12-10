import { flushGpuResourceRetirements, retireGpuResources, runGpuResourceCallbacks } from "./gpu-resource-retirement.js";
import { _assertRenderTargetOwner, buildRenderTarget, createRenderTarget, disposeRenderTarget, type RenderTarget } from "./render-target.js";
import { createRenderTargetTexture, disposeRenderTargetTexture, type RenderTargetDepthSampler, type RenderTargetTextureResult } from "../texture/rtt.js";
import { _installRenderTargetResizeSync } from "../texture/rtt-surface.js";
import type { EngineContext } from "./engine.js";
import type { RenderTargetDescriptor } from "./render-target.js";

/** Create a sampled fixed target whose facades and clones follow Lite's explicit
 * `resizeRenderTarget`, the counterpart of lite-gl `resizeRenderTarget`. */
export function createResizableRenderTargetTexture(engine: EngineContext, descriptor: RenderTargetDescriptor, sampleDepth?: RenderTargetDepthSampler): RenderTargetTextureResult {
    const result = createRenderTargetTexture(engine, descriptor, sampleDepth);
    try {
        _installRenderTargetResizeSync(engine, result);
        result.rt._resizable = "sampled";
        return result;
    } catch (error) {
        runGpuResourceCallbacks([() => disposeRenderTargetTexture(result)]);
        throw error;
    }
}

/**
 * Change an owned fixed-size render target's dimensions, like lite-gl `resizeRenderTarget`.
 * Preserves the target and sampled facade identities but discards the old contents.
 * Unbuilt targets allocate at the new size on their first build. Pass the owning engine
 * when resizing a built target not created with `createResizableRenderTargetTexture`.
 * An explicitly supplied engine must match the target's recorded owner.
 * Surface-relative, borrowed and ordinary fixed sampled targets cannot be resized here.
 *
 * Call between frames. Rebuild consumers that cached the old views before their next
 * draw (e.g. `getFrameGraph(scene).build()`); sampled facade consumers can subscribe via
 * `onRenderTargetTextureResize` and rebind their views in the callback. Await any
 * asynchronous material rebuild before resuming rendering.
 */
export function resizeRenderTarget(rt: RenderTarget, width: number, height: number, engine?: EngineContext): void {
    if (rt._disposed) {
        return;
    }
    const previousDescriptor = rt._descriptor;
    const previousSize = previousDescriptor.size;
    if ("canvas" in previousSize || "surface" in previousSize || (rt._eager && !rt._resizable) || rt._ownsDepthTexture === false) {
        throw new Error("resizeRenderTarget: expected an owned fixed-size target.");
    }
    if (rt._engine && engine && engine !== rt._engine) {
        throw new Error("resizeRenderTarget: the supplied engine does not own the target.");
    }
    if (engine) {
        _assertRenderTargetOwner(rt, engine);
    }
    const sampled = rt._resizable === "sampled";
    if (sampled) {
        engine ??= rt._engine;
    }
    const max = engine?._device.limits?.maxTextureDimension2D ?? 0xffffffff;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > max || height > max) {
        throw new Error(`resizeRenderTarget: dimensions must be integers in [1, ${max}].`);
    }
    if (previousSize.width === width && previousSize.height === height) {
        // A prior sampled replacement may have a failed resize callback to retry.
        if (sampled && engine) {
            buildRenderTarget(rt, engine);
        }
        return;
    }
    const descriptor = { ...previousDescriptor, size: { width, height } };
    if (!rt._colorTexture && !rt._depthTexture) {
        rt._descriptor = descriptor;
        return;
    }
    if (!engine) {
        throw new Error("resizeRenderTarget: pass the owning engine to resize an already-built target.");
    }
    if (rt._eager) {
        rt._descriptor = descriptor;
        try {
            buildRenderTarget(rt, engine);
        } catch (error) {
            if (rt._width !== width || rt._height !== height) {
                rt._descriptor = previousDescriptor;
            }
            throw error;
        }
        return;
    }
    const replacement = createRenderTarget(descriptor);
    try {
        buildRenderTarget(replacement, engine);
    } catch (error) {
        runGpuResourceCallbacks([() => disposeRenderTarget(replacement)]);
        throw error;
    }
    const color = rt._colorTexture;
    const depth = rt._depthTexture;
    rt._descriptor = descriptor;
    rt._width = width;
    rt._height = height;
    rt._colorTexture = replacement._colorTexture;
    rt._colorView = replacement._colorView;
    rt._depthTexture = replacement._depthTexture;
    rt._depthView = replacement._depthView;
    retireGpuResources(engine, () => runGpuResourceCallbacks([() => color?.destroy(), () => depth?.destroy()]));
    flushGpuResourceRetirements(engine);
}
