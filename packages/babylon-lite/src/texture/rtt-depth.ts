import type { RenderTarget } from "../engine/render-target.js";
import { getNearestSampler } from "../resource/samplers.js";
import type { Texture2D } from "./texture-2d.js";

/** @internal Read only depth from the same subresource selected for rendering. */
export function _createSampledDepthView(target: RenderTarget, depth: GPUTexture): GPUTextureView {
    return depth.createView(target._sampledDepthViewDescriptor ?? { aspect: "depth-only" });
}

/** Opt in to a sampled depth facade by passing this helper to an RTT factory.
 *  Requires a single-sample depth attachment. The target keeps attachment ownership;
 *  materials acquire their own sampling references. */
export function withSampledDepthTexture(target: RenderTarget): Texture2D {
    const engine = target._engine!;
    const depth = target._depthTexture;
    if (depth?.sampleCount !== 1) {
        throw new Error("withSampledDepthTexture requires a single-sample depth attachment.");
    }
    return {
        texture: depth,
        view: _createSampledDepthView(target, depth),
        sampler: getNearestSampler(engine),
        width: target._width,
        height: target._height,
        invertY: false,
        _sampleType: "depth",
        _engine: engine,
        _depthTarget: target,
    };
}
