/** TextRenderer — a standalone `RenderingContext` that draws one or more
 *  `TextLayer`s directly to the swapchain. Sibling of `SpriteRenderer`:
 *  owns its own render pass, no scene / camera dependency.
 *
 *  `TextLayer` is the 2D pixel-space placement record bound to a single TextData; it
 *  lives here because it is consumed exclusively by `TextRenderer`. */

import { registerRenderingContext, unregisterRenderingContext } from "../engine/engine.js";
import type { RenderingContext } from "../engine/engine.js";
import type { SurfaceContext } from "../engine/surface.js";
import { createEmptyUniformBuffer } from "../resource/empty-uniform-buffer.js";
import type { TextData } from "./text-data.js";
import { TEXT_INSTANCE_BYTES } from "./text-data.js";
import type { CurveSetId } from "./glyph-storage.js";
import { ensureSharedAtlasGpu } from "./_gpu/text-textures.js";
import { createStyleBuffer, ensureStyleGpu } from "./_gpu/text-style-gpu.js";
import { getOrCreateTextPipeline, getTextPipelineCache } from "./_gpu/text-pipeline.js";

// ─── TextLayer ────────────────────────────────────────────────────────────

/** Initial placement and compositing options for a 2D text layer in a standalone text renderer. */
export interface TextLayerOptions {
    /** Top-left origin (in canvas pixels) for the layer's local coordinate frame. Default (0, 0). */
    readonly positionPx?: { readonly x: number; readonly y: number };
    /** Z-axis rotation about `positionPx`, in radians. Default 0. */
    readonly rotationRad?: number;
    /** Uniform scale applied to the laid-out text. Default 1. */
    readonly scale?: number;
    /** Sort order within a renderer (lower draws first). Default 0. */
    readonly order?: number;
    /** Alpha multiplier in [0, 1]. Default 1. */
    readonly opacity?: number;
    /** Coverage gamma for anti-aliased edges. Raises per-pixel coverage to `1/coverageGamma`
     *  before compositing, darkening/thickening anti-aliased edges to mimic the gamma-space
     *  blending used by native text renderers (DirectWrite/CoreText "stem darkening"). Only
     *  meaningful when rendering into an sRGB (linear-blended) surface, where correct linear
     *  AA otherwise makes text look lighter/thinner than gamma-space rasterizers. Values \>1
     *  thicken; 1 (default) is a no-op. Typical text values are ~1.8–2.2. */
    readonly coverageGamma?: number;
    /** Default true. */
    readonly visible?: boolean;
}

/** Pure-data 2D text layer. Mutate fields directly between frames. */
export interface TextLayer {
    /** @internal */
    readonly _kind: "text-layer";
    readonly data: TextData;
    positionPx: { x: number; y: number };
    rotationRad: number;
    scale: number;
    order: number;
    opacity: number;
    /** Coverage gamma for anti-aliased edges (see `TextLayerOptions.coverageGamma`). Default 1. */
    coverageGamma: number;
    visible: boolean;
    /** @internal Monotonic version bumped by helpers that mutate placement. */
    _version: number;
}

/** Create a 2D text layer that places a `TextData` block in canvas pixel space.
 *
 *  @param data - Text data block drawn by the layer.
 *  @param options - Optional pixel placement, scale, order, opacity, and visibility.
 *  @returns A mutable layer object for use with a `TextRenderer`. */
export function createTextLayer(data: TextData, options?: TextLayerOptions): TextLayer {
    return {
        _kind: "text-layer",
        data,
        positionPx: { x: options?.positionPx?.x ?? 0, y: options?.positionPx?.y ?? 0 },
        rotationRad: options?.rotationRad ?? 0,
        scale: options?.scale ?? 1,
        order: options?.order ?? 0,
        opacity: options?.opacity ?? 1,
        coverageGamma: options?.coverageGamma ?? 1,
        visible: options?.visible ?? true,
        _version: 0,
    };
}

/** Update the layer's pixel position. Convenience wrapper. */
export function setTextLayerPosition(layer: TextLayer, x: number, y: number): void {
    layer.positionPx.x = x;
    layer.positionPx.y = y;
    layer._version++;
}

// ─── TextRenderer ─────────────────────────────────────────────────────────

const KIND = "text-renderer" as const;

/** UBO: mat4 mvp (64B) + viewport vec4 (16B) + color vec4 (16B). */
const TEXT_UBO_BYTES = 96;

/** Options for creating a standalone text renderer that draws directly to a surface. */
export interface TextRendererOptions {
    layers: readonly TextLayer[];
    /** Default true. Set false for HUD overlays so the text pass preserves existing scene color. */
    clear?: boolean;
    /** Default `{ r: 0, g: 0, b: 0, a: 1 }`. */
    clearValue?: GPUColorDict;
}

/** Standalone rendering context that draws sorted 2D text layers directly to the swapchain. */
export interface TextRenderer extends RenderingContext {
    /** @internal */
    readonly _kind: typeof KIND;
    readonly layers: readonly TextLayer[];
    /** @internal Mutable alias of {@link layers} (same array reference). */
    _layers: TextLayer[];
    /** @internal */ readonly _surface: SurfaceContext;
    /** @internal Per-layer GPU resources, keyed by layer. */
    _layerGpu: Map<TextLayer, LayerGpu>;
    /** @internal */ _targetWidth: number;
    /** @internal */ _targetHeight: number;
    /** @internal */ _disposed: boolean;
    /** @internal */ _clear: boolean;
    /** @internal Reused scratch array of per-layer bundles collected each `_record`,
     *  replayed with a single `pass.executeBundles(...)`. */
    _visibleBundles: GPURenderBundle[];
}

/** @internal One cached bind group plus the inputs it was built from. Bundling the three
 *  together makes the cache self-describing: an entry can never disagree with its own
 *  invalidation keys, and there is a single array to write, truncate, and clear. */
interface BindGroupCacheEntry {
    _bindGroup: GPUBindGroup;
    _atlasVersion: number;
    _curveSetId: CurveSetId;
}

/** @internal Per-layer GPU resources owned by the renderer. */
interface LayerGpu {
    _layer: TextLayer;
    _textU: GPUBuffer;
    _instanceBuf: GPUBuffer;
    _instanceCap: number;
    _styleBuf: GPUBuffer;
    _uploadedStyleVersion: number;
    _pipeline: GPURenderPipeline | null;
    /** Composed-variant pipeline for the same target signature. Aliases `_pipeline` unless an
     *  opt-in styling feature is installed, so the record loop needs no null check. */
    _variantPipeline: GPURenderPipeline | null;
    /** Per-draw-group bind groups; rebuilt when the atlas grows or the curve set at an index
     *  changes. Indexed by draw-group index, which is NOT stable: `data._groups` is spliced
     *  when a group empties and rebuilt in map-insertion order by `applyReset`. Each entry
     *  therefore carries the curve set it was built for, so a reordered group cannot inherit
     *  another curve set's atlas textures. */
    _bindGroupCache: BindGroupCacheEntry[];
    _uploadedDataVersion: number;
    _uploadedViewportW: number;
    _uploadedViewportH: number;
    /** Snapshot of (posX, posY, rot, scale, W, H) to skip mvp upload when unchanged. */
    _lastMvpInputs: Float32Array;
    _mvpUploaded: boolean;
    /** Pre-recorded GPU command bundle for this layer: `setPipeline` + quad/instance vertex
     *  buffers + per-draw-group `setBindGroup` + `draw`. Replayed via `pass.executeBundles`
     *  for near-zero per-frame command-recording cost (mirrors the sprite renderer). The
     *  bundle binds buffer *objects* (instance data, UBO), so freely-mutating contents
     *  (glyph instance bytes, mvp/opacity/gamma UBO) do NOT require a rebuild. Invalidated
     *  when the draw structure changes (`data._layoutVersion`) or a baked object reference
     *  changes: pipeline swap, instance-buffer reallocation, or atlas-driven bind-group rebuild. */
    _renderBundle: GPURenderBundle | null;
    /** `data._layoutVersion` the cached `_renderBundle` was recorded against. */
    _bundleLayoutVersion: number;
    /** Draw-group count baked into the cached bundle (for the metrics return value). */
    _bundleDrawCalls: number;
}

const _mvpScratch = new Float32Array(16);

function buildLayerMvp(layer: TextLayer, targetW: number, targetH: number, out: Float32Array): void {
    const s = layer.scale;
    const r = layer.rotationRad;
    const cr = Math.cos(r);
    const sr = Math.sin(r);
    const px = layer.positionPx.x;
    const py = layer.positionPx.y;
    // Map glyph-local (font Y-up) coords through (scale, flip-Y) → rotate → translate → ortho(W,H, Y-down).
    // Equivalent compact affine — see plan note for derivation. Column-major.
    const cx = (2 * s) / targetW;
    const cy = (2 * s) / targetH;
    out.fill(0);
    out[0] = cx * cr; // col 0, row 0
    out[1] = -cy * sr; // col 0, row 1
    out[4] = cx * sr; // col 1, row 0
    out[5] = cy * cr; // col 1, row 1
    out[10] = 1; // depth pass-through (we don't write depth)
    out[12] = (2 * px) / targetW - 1;
    out[13] = 1 - (2 * py) / targetH;
    out[15] = 1;
}

function ensureLayerGpu(rr: TextRenderer, layer: TextLayer): LayerGpu {
    let lg = rr._layerGpu.get(layer);
    if (lg) {
        return lg;
    }
    const engine = rr._surface.engine;
    const device = engine._device;
    const cap = Math.max(layer.data._instanceCount, 8);
    lg = {
        _layer: layer,
        _textU: createEmptyUniformBuffer(engine, TEXT_UBO_BYTES, "text-layer-ubo"),
        _instanceBuf: device.createBuffer({
            label: "text-layer-instances",
            size: cap * TEXT_INSTANCE_BYTES,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        }),
        _instanceCap: cap,
        _styleBuf: createStyleBuffer(device, 1),
        _uploadedStyleVersion: -1,
        _pipeline: null,
        _variantPipeline: null,
        _bindGroupCache: [],
        _uploadedDataVersion: -1,
        _uploadedViewportW: 0,
        _uploadedViewportH: 0,
        _lastMvpInputs: new Float32Array(6),
        _mvpUploaded: false,
        _renderBundle: null,
        _bundleLayoutVersion: -1,
        _bundleDrawCalls: 0,
    };
    rr._layerGpu.set(layer, lg);
    return lg;
}

function ensureInstanceCapacity(device: GPUDevice, lg: LayerGpu, needed: number): void {
    if (needed <= lg._instanceCap) {
        return;
    }
    let cap = lg._instanceCap;
    while (cap < needed) {
        cap *= 2;
    }
    lg._instanceBuf.destroy();
    lg._instanceBuf = device.createBuffer({
        label: "text-layer-instances",
        size: cap * TEXT_INSTANCE_BYTES,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    lg._instanceCap = cap;
    lg._uploadedDataVersion = -1;
    // Bundle baked a reference to the old GPUBuffer; force a re-record.
    lg._renderBundle = null;
}

function uploadLayer(rr: TextRenderer, lg: LayerGpu, bindGroupLayout: GPUBindGroupLayout): void {
    const device = rr._surface.engine._device;
    const layer = lg._layer;
    const data = layer.data;

    // Style palette first: a grown buffer invalidates every cached bind group.
    const styleRecreated = ensureStyleGpu(device, data, lg);

    // Atlas + bind groups per draw group.
    for (let i = 0; i < data._groups.length; i++) {
        const g = data._groups[i]!;
        const { _rebuilt: rebuilt, _gpu: atlasGpu } = ensureSharedAtlasGpu(device, g._curveSet._atlas);
        const cached = lg._bindGroupCache[i];
        if (!cached || rebuilt || styleRecreated || cached._atlasVersion !== atlasGpu._uploadedVersion || cached._curveSetId !== g._curveSetId) {
            lg._bindGroupCache[i] = {
                _bindGroup: device.createBindGroup({
                    label: "text-renderer-bg0-" + g._curveSetId,
                    layout: bindGroupLayout,
                    entries: [
                        { binding: 0, resource: { buffer: lg._textU } },
                        { binding: 1, resource: atlasGpu._curveTex.createView() },
                        { binding: 2, resource: atlasGpu._bandTex.createView() },
                        { binding: 3, resource: { buffer: atlasGpu._metaBuf } },
                        { binding: 4, resource: { buffer: lg._styleBuf } },
                    ],
                }),
                _atlasVersion: atlasGpu._uploadedVersion,
                _curveSetId: g._curveSetId,
            };
            // Bundle baked the old bind group; force a re-record.
            lg._renderBundle = null;
        }
    }
    if (lg._bindGroupCache.length > data._groups.length) {
        lg._bindGroupCache.length = data._groups.length;
        lg._renderBundle = null;
    }

    // Instance buffer.
    ensureInstanceCapacity(device, lg, data._instanceCount);
    if (lg._uploadedDataVersion !== data._version && data._instanceCount > 0) {
        const dirtyValid = lg._uploadedDataVersion !== -1 && data._dirtyEnd > data._dirtyStart;
        if (dirtyValid) {
            const startFloats = data._dirtyStart * (TEXT_INSTANCE_BYTES / 4);
            const endFloats = data._dirtyEnd * (TEXT_INSTANCE_BYTES / 4);
            const view = data._instances.subarray(startFloats, endFloats);
            device.queue.writeBuffer(lg._instanceBuf, data._dirtyStart * TEXT_INSTANCE_BYTES, view.buffer as ArrayBuffer, view.byteOffset, view.byteLength);
        } else {
            const view = data._instances.subarray(0, data._instanceCount * (TEXT_INSTANCE_BYTES / 4));
            device.queue.writeBuffer(lg._instanceBuf, 0, view.buffer as ArrayBuffer, view.byteOffset, view.byteLength);
        }
        lg._uploadedDataVersion = data._version;
        data._dirtyStart = 0;
        data._dirtyEnd = 0;
    }

    // MVP — skip upload when nothing relevant changed.
    const W = rr._targetWidth;
    const H = rr._targetHeight;
    const mi = lg._lastMvpInputs;
    if (!lg._mvpUploaded || mi[0] !== layer.positionPx.x || mi[1] !== layer.positionPx.y || mi[2] !== layer.rotationRad || mi[3] !== layer.scale || mi[4] !== W || mi[5] !== H) {
        buildLayerMvp(layer, W, H, _mvpScratch);
        device.queue.writeBuffer(lg._textU, 0, _mvpScratch.buffer as ArrayBuffer, _mvpScratch.byteOffset, 64);
        mi[0] = layer.positionPx.x;
        mi[1] = layer.positionPx.y;
        mi[2] = layer.rotationRad;
        mi[3] = layer.scale;
        mi[4] = W;
        mi[5] = H;
        lg._mvpUploaded = true;
    }

    // Viewport (only used by Slug dilation; pixel reciprocal is fine to refresh on resize).
    if (lg._uploadedViewportW !== W || lg._uploadedViewportH !== H) {
        const vp = new Float32Array([W, H, 0, 0]);
        device.queue.writeBuffer(lg._textU, 64, vp.buffer as ArrayBuffer, vp.byteOffset, 16);
        lg._uploadedViewportW = W;
        lg._uploadedViewportH = H;
    }

    // Color uniform carries the whole-layer opacity as alpha. The R slot (otherwise unused;
    // RGB does not tint per-glyph color) carries the coverage-gamma reciprocal applied to
    // anti-aliased edge coverage in the fragment shader. G/B stay 1.
    const gammaInv = layer.coverageGamma > 0 ? 1 / layer.coverageGamma : 1;
    const col = new Float32Array([gammaInv, 1, 1, layer.opacity]);
    device.queue.writeBuffer(lg._textU, 80, col.buffer as ArrayBuffer, col.byteOffset, 16);
}

function disposeLayerGpu(lg: LayerGpu): void {
    lg._textU.destroy();
    lg._instanceBuf.destroy();
    lg._styleBuf.destroy();
}

function compareLayers(a: TextLayer, b: TextLayer): number {
    return a.order - b.order;
}

/** Create a standalone text renderer for one surface.
 *
 *  @param surface - Surface whose swapchain receives the text pass.
 *  @param opts - Initial layers and clear settings.
 *  @returns A rendering context that can be registered with the engine. */
export function createTextRenderer(surface: SurfaceContext, opts: TextRendererOptions): TextRenderer {
    const canvas = surface.canvas;
    const layers = opts.layers.slice();

    const rr: TextRenderer = {
        _kind: KIND,
        _surface: surface,
        _layerGpu: new Map(),
        _targetWidth: canvas.width,
        _targetHeight: canvas.height,
        _disposed: false,
        _clear: opts.clear ?? true,
        _visibleBundles: [],
        layers,
        _layers: layers,
        clearColor: opts.clearValue ?? { r: 0, g: 0, b: 0, a: 1 },
        _drawCallsPre: 0,
        _update(): void {
            textRendererUpdate(rr);
        },
        _record(): number {
            return textRendererRecord(rr);
        },
    };
    return rr;
}

/**
 * Check whether this renderer has prepared the pipelines, atlas bindings, and uploads needed by its visible glyphs.
 * Like lite-gl `isTextRendererReady`, this ignores hidden layers. Visible empty layers also need no resources.
 * This only inspects state: it does not load fonts, prepare a frame, or wait for the GPU.
 * @param renderer - The standalone text renderer to check.
 * @returns False after disposal or while any visible glyph resources still need preparation.
 */
export function isTextRendererReady(renderer: TextRenderer): boolean {
    const surface = renderer._surface;
    const engine = surface.engine;
    if (renderer._disposed || !engine.surfaces.includes(surface)) {
        return false;
    }
    for (const layer of renderer._layers) {
        const data = layer.data;
        if (!layer.visible || data._instanceCount === 0) {
            continue;
        }
        const gpu = renderer._layerGpu.get(layer);
        if (!gpu?._pipeline || gpu._uploadedDataVersion !== data._version || gpu._uploadedStyleVersion !== data._styleVersion) {
            return false;
        }
        for (let i = 0; i < data._groups.length; i++) {
            const group = data._groups[i]!;
            const atlas = group._curveSet._atlas;
            const atlasGpu = atlas._gpu;
            const binding = gpu._bindGroupCache[i];
            if (
                (group._groupKey !== group._curveSetId && !gpu._variantPipeline) ||
                atlasGpu?._device !== engine._device ||
                atlasGpu._uploadedVersion !== atlas._version ||
                binding?._curveSetId !== group._curveSetId ||
                binding._atlasVersion !== atlasGpu._uploadedVersion
            ) {
                return false;
            }
        }
    }
    return true;
}

function textRendererUpdate(rr: TextRenderer): void {
    if (rr._disposed) {
        return;
    }
    const size = rr._surface.canvas;
    rr._targetWidth = size.width;
    rr._targetHeight = size.height;

    if (rr._layers.length > 1) {
        rr._layers.sort(compareLayers);
    }

    // Pipeline: depth-less, sampleCount=1, swapchain format. The key is identical for every
    // layer, so resolve it once per frame and reuse the pipeline + bind-group layout below.
    const { _pipeline: pipeline, _variantPipeline: variantPipeline, _cache: cache } = getOrCreateTextPipeline(rr._surface.engine, rr._surface.format, 1, null, false);

    for (const layer of rr._layers) {
        if (!layer.visible) {
            continue;
        }
        const lg = ensureLayerGpu(rr, layer);
        if (lg._pipeline !== pipeline || lg._variantPipeline !== variantPipeline) {
            lg._pipeline = pipeline;
            lg._variantPipeline = variantPipeline;
            // Pipeline change → bind groups must be rebuilt against new bindGroupLayout.
            lg._bindGroupCache.length = 0;
            // Bundle baked the old pipeline; force a re-record.
            lg._renderBundle = null;
        }
        uploadLayer(rr, lg, cache._bindGroupLayout);
    }
}

function textRendererRecord(rr: TextRenderer): number {
    if (rr._disposed) {
        return 0;
    }
    const eng = rr._surface.engine;
    const device = eng._device;
    const encoder = eng._currentEncoder;
    const swapView = rr._surface.scRT._colorView!;
    const format = rr._surface.format;

    const pass = encoder.beginRenderPass({
        colorAttachments: [
            {
                view: swapView,
                clearValue: rr.clearColor,
                loadOp: rr._clear ? "clear" : "load",
                storeOp: "store",
            },
        ],
    });

    let drawCalls = 0;
    const quadVertex = getTextPipelineCache(eng)._quadVertexBuffer;

    const visibleBundles = rr._visibleBundles;
    visibleBundles.length = 0;

    for (const layer of rr._layers) {
        if (!layer.visible) {
            continue;
        }
        const lg = rr._layerGpu.get(layer);
        if (!lg || !lg._pipeline) {
            continue;
        }
        const data = layer.data;
        if (data._instanceCount === 0) {
            continue;
        }

        // (Re)record the per-layer bundle when the draw structure changes. Only slot-range
        // moves (group grow/shrink/reset) bump `data._layoutVersion`; content-only edits
        // (same-length replace, add-into-free-slot, partial remove) leave it stable so the
        // cached bundle keeps replaying. Object-reference changes (pipeline swap,
        // instance-buffer realloc, atlas-driven bind-group rebuild) null the bundle at their
        // source. The steady-state win is frames with no structural edits: `data._layoutVersion`
        // is stable and the pre-baked bundle is replayed with zero per-call command recording.
        if (lg._renderBundle == null || lg._bundleLayoutVersion !== data._layoutVersion) {
            const be = device.createRenderBundleEncoder({
                colorFormats: [format],
                sampleCount: 1,
            });
            const base = lg._pipeline;
            be.setPipeline(base);
            be.setVertexBuffer(0, quadVertex);
            be.setVertexBuffer(1, lg._instanceBuf);
            let groupDraws = 0;
            // Mixed base/variant layers switch pipeline inside the bundle; a base-only layer
            // records exactly the commands it always did. Both pipelines were resolved in
            // `_update`. The bundle's state does not outlive `executeBundles`, so unlike the
            // `TextRenderable` path there is nothing to restore afterwards.
            let bound = base;
            for (let i = 0; i < data._groups.length; i++) {
                const g = data._groups[i]!;
                const bg = lg._bindGroupCache[i]?._bindGroup;
                if (g._slotCount === 0 || !bg) {
                    continue;
                }
                const p = g._groupKey === g._curveSetId ? base : lg._variantPipeline!;
                if (p !== bound) {
                    be.setPipeline(p);
                    bound = p;
                }
                be.setBindGroup(0, bg);
                be.draw(6, g._slotCount, 0, g._slotStart);
                groupDraws++;
            }
            lg._renderBundle = be.finish();
            lg._bundleLayoutVersion = data._layoutVersion;
            lg._bundleDrawCalls = groupDraws;
        }

        visibleBundles.push(lg._renderBundle);
        drawCalls += lg._bundleDrawCalls;
    }

    if (visibleBundles.length > 0) {
        pass.executeBundles(visibleBundles);
    }
    pass.end();
    return drawCalls;
}

/** Add a text layer to an existing renderer if it is not already present.
 *
 *  @param tr - Text renderer to mutate.
 *  @param layer - Layer to append; draw order is sorted during renderer update. */
export function addTextRendererLayer(tr: TextRenderer, layer: TextLayer): void {
    if (tr._disposed) {
        throw new Error("TextRenderer has been disposed.");
    }
    if (tr._layers.includes(layer)) {
        return;
    }
    tr._layers.push(layer);
}

/** Remove a text layer and release its per-layer GPU buffers.
 *
 *  @returns `true` when the layer was present and removed. */
export function removeTextRendererLayer(tr: TextRenderer, layer: TextLayer): boolean {
    const i = tr._layers.indexOf(layer);
    if (i < 0) {
        return false;
    }
    tr._layers.splice(i, 1);
    const lg = tr._layerGpu.get(layer);
    if (lg) {
        disposeLayerGpu(lg);
        tr._layerGpu.delete(layer);
    }
    return true;
}

/** Register a text renderer with its surface so the engine updates and records it each frame. */
export function registerTextRenderer(tr: TextRenderer): void {
    registerRenderingContext(tr._surface, tr);
}

/** Unregister a text renderer from its surface without disposing its layer data. */
export function unregisterTextRenderer(tr: TextRenderer): void {
    unregisterRenderingContext(tr._surface, tr);
}

/** Dispose a text renderer and all per-layer GPU resources it owns. Layer `TextData` remains caller-owned. */
export function disposeTextRenderer(tr: TextRenderer): void {
    if (tr._disposed) {
        return;
    }
    unregisterTextRenderer(tr);
    tr._disposed = true;
    for (const lg of tr._layerGpu.values()) {
        disposeLayerGpu(lg);
    }
    tr._layerGpu.clear();
    tr._layers.length = 0;
}
