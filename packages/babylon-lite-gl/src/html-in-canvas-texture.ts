/**
 * HTML-in-Canvas element textures — live DOM elements rasterised by the browser
 * straight into a WebGL2 texture through the WICG
 * {@link https://github.com/WICG/html-in-canvas | HTML-in-Canvas}
 * `texElementSubImage2D` upload (Chrome / Edge 157+).
 *
 * A texture holds one or more regions. {@link createHtmlInCanvasTexture} sizes
 * a texture to one element; {@link createHtmlInCanvasAtlas} packs many elements
 * into fixed-size storage, each uploaded into its own sub-rectangle so a change
 * to one element re-uploads only that region. Every region exposes the
 * `uOffset` / `vOffset` / `uSize` / `vSize` manual UV rect consumed by
 * `createSpriteRenderer`.
 *
 * Opt-in only: the package is `sideEffects: false` and nothing outside this
 * module references it, so an application that does not import these functions
 * ships none of this code. See `docs/gl/architecture/05-html-in-canvas-texture.md`.
 */
import { offContextLost, offContextRestored, onContextLost, onContextRestored, type GLEngineContext } from "./context.js";
import { bindTextureForUpload, disposeTexture, setBoundTextureParams, setUnpackState, type GLTexture, type GLTextureOptions } from "./texture.js";

/**
 * A snapshot of a drawable element returned by the WICG
 * `HTMLCanvasElement.captureElementImage(element)`. It can be transferred to a
 * worker and uploaded into a texture of an `OffscreenCanvas` engine. The
 * caller owns it and closes it once no texture region uses it.
 */
export interface GLElementImage {
    /** Releases the snapshot. */
    close(): void;
}

/** Reason a region's readiness promise rejected. */
export type GLHtmlInCanvasErrorCode =
    /** The engine, canvas or source does not support HTML-in-Canvas uploads. */
    | "unsupported"
    /** The canvas or the element is not rendered (`display:none`, `visibility:hidden`). */
    | "not-rendered"
    /** The browser kept reporting no paint record for the element. */
    | "retry-exhausted"
    /** The element's resolved size does not fit at its atlas position. */
    | "out-of-bounds"
    /** The browser rejected the upload, or the element could no longer be hosted; see `cause`. */
    | "upload-failed"
    /** The texture was disposed, or the region removed, before it became ready. */
    | "disposed"
    /** The context of a host-owned engine was lost; it is never restored. */
    | "context-lost";

/** The error a readiness promise rejects with. `name` is `"GLHtmlInCanvasError"`. */
export interface GLHtmlInCanvasError extends Error {
    /** Why the region cannot become ready. */
    readonly code: GLHtmlInCanvasErrorCode;
}

/** A source rectangle relative to the element's border box, in CSS pixels.
 *  Negative `x` / `y` with a larger `width` / `height` adds outsets, e.g. to
 *  include `box-shadow` ink that is otherwise clipped to the border box. */
export interface GLHtmlInCanvasSourceRect {
    /** Left edge, in CSS pixels from the border box's left edge. */
    x: number;
    /** Top edge, in CSS pixels from the border box's top edge. */
    y: number;
    /** Width, in CSS pixels. */
    width: number;
    /** Height, in CSS pixels. */
    height: number;
}

/** Per-region options for {@link setHtmlInCanvasAtlasElement} (and the single
 *  region of {@link createHtmlInCanvasTexture}). */
export interface GLHtmlInCanvasRegionOptions {
    /** Region width in texels. Set together with `height`; by default both come
     *  from the element's default size in canvas grid pixels at its first paint
     *  (`getElementImageDefaultSize`, scaled to `sourceRect` when set). The
     *  element is scaled to fill the region. */
    width?: number;
    /** Region height in texels. See {@link GLHtmlInCanvasRegionOptions.width}. */
    height?: number;
    /** Capture only this part of the element (or add outsets). Default: the border box. */
    sourceRect?: GLHtmlInCanvasSourceRect;
}

/** Options for {@link createHtmlInCanvasAtlas}. */
export interface GLHtmlInCanvasAtlasOptions extends Pick<GLTextureOptions, "invertY" | "premultiplyAlpha" | "minFilter" | "magFilter" | "wrapS" | "wrapT"> {
    /** Re-upload a region on every `paint` event whose `changedElements` touch
     *  its element. Default true. Unready regions always retry. */
    autoUpdate?: boolean;
    /** Allocate a full mip chain and regenerate it after uploads. The default
     *  `minFilter` then becomes `LINEAR_MIPMAP_LINEAR`. Storage is immutable, so
     *  a texture created without it has a single level. Default false. */
    mipMaps?: boolean;
    /** After a region's first successful upload, keep an `ElementImage`
     *  snapshot, restore the element to its original DOM position and stop
     *  tracking it. The application may then hide or detach the element without
     *  losing pixels; a context restore replays the snapshot, and
     *  {@link requestHtmlInCanvasTextureUpdate} re-hosts and re-captures it. When
     *  the browser cannot capture a snapshot, the element stays hosted and
     *  tracked as without this option. Default false. */
    captureOnce?: boolean;
}

/** Options for {@link createHtmlInCanvasTexture}. */
export interface GLHtmlInCanvasTextureOptions extends GLHtmlInCanvasAtlasOptions, GLHtmlInCanvasRegionOptions {}

/**
 * One element (or `ElementImage`) uploaded into a sub-rectangle of a
 * {@link GLHtmlInCanvasTexture}. Plain data maintained by this module; read it,
 * do not write it. The UV fields match `GLSprite`'s manual UV rect, so a
 * sprite drawing the region copies them as they are.
 */
export interface GLHtmlInCanvasRegion {
    /** The hosted element or uploaded snapshot. */
    readonly source: HTMLElement | GLElementImage;
    /** Left texel of the region (the `xoffset` of the upload). */
    x: number;
    /** First texel row of the region (the `yoffset` of the upload). */
    y: number;
    /** Region width in texels; 0 until the default size is resolved. */
    width: number;
    /** Region height in texels; 0 until the default size is resolved. */
    height: number;
    /** `x / texture width` — `GLSprite.uOffset`. */
    uOffset: number;
    /** `y / texture height` — `GLSprite.vOffset`. */
    vOffset: number;
    /** Region width in texels — `GLSprite.uSize`. */
    uSize: number;
    /** Region height in texels — `GLSprite.vSize`. */
    vSize: number;
    /** True while the region holds valid pixels: after its first upload, until
     *  the context is lost or it is moved, and again after the restore re-upload. */
    isReady: boolean;
    /** @internal Owning texture. */
    _tex: GLHtmlInCanvasTexture;
    /** @internal Optional capture rectangle. */
    _rect: GLHtmlInCanvasSourceRect | undefined;
    /** @internal Upload on the next paint regardless of `changedElements`. */
    _force: boolean;
    /** @internal Consecutive paints without a paint record. */
    _attempts: number;
    /** @internal True while the element is hosted under the engine canvas. */
    _hosted: boolean;
    /** @internal `captureOnce` snapshot owned (and closed) by this region. */
    _image: GLElementImage | null;
    /** @internal Terminal failure until the next request. */
    _error: GLHtmlInCanvasError | null;
    /** @internal Set once the region is removed or its texture disposed. */
    _released: boolean;
    /** @internal Pending readiness waiter. */
    _wait: { promise: Promise<void>; resolve: () => void; reject: (e: GLHtmlInCanvasError) => void } | null;
}

/** A WebGL2 texture filled from HTML-in-Canvas uploads. `isReady` reports that
 *  storage exists (sampling reads transparent black until a region uploads);
 *  per-element content readiness is `region.isReady` or
 *  {@link whenHtmlInCanvasTextureReady}. Release with
 *  {@link disposeHtmlInCanvasTexture}, not `disposeTexture`. */
export interface GLHtmlInCanvasTexture extends GLTexture {
    /** The uploaded regions, in insertion order. */
    readonly regions: readonly GLHtmlInCanvasRegion[];
    /** @internal Mutable alias of {@link GLHtmlInCanvasTexture.regions}. */
    _regions: GLHtmlInCanvasRegion[];
    /** @internal DOM host, or null on an `OffscreenCanvas` / unsupported engine. */
    _host: (HTMLCanvasElement & HicCanvas) | null;
    /** @internal Texture size follows its single region (`createHtmlInCanvasTexture`). */
    _single: boolean;
    /** @internal */
    _autoUpdate: boolean;
    /** @internal */
    _captureOnce: boolean;
    /** @internal Attached `paint`, lost and restored listeners. */
    _onPaint: (ev: Event) => void;
    /** @internal */
    _onLost: () => void;
    /** @internal */
    _onRestored: () => void;
}

/** WICG canvas surface, declared structurally (absent from the DOM lib). @internal */
interface HicCanvas {
    content?: string;
    requestPaint?(): void;
    captureElementImage?(element: Element): GLElementImage;
    getElementImageDefaultSize?(source: Element | GLElementImage): { width: number; height: number };
}

/** `paint` event payload. @internal */
interface HicPaintEvent extends Event {
    readonly changedElements?: readonly Element[];
}

/** WICG WebGL upload. @internal */
type HicUpload = (target: GLenum, level: GLint, x: GLint, y: GLint, source: Element | GLElementImage, config: object) => void;

/** Paint attempts without a paint record before a region rejects with `"retry-exhausted"`. */
const MAX_UPLOAD_ATTEMPTS = 8;

/** Element hosting state shared by every region built from the element. @internal */
interface HostedElement {
    count: number;
    host: HTMLCanvasElement;
    /** Placeholder at the original DOM position, or null for a detached element. */
    marker: Comment | null;
    inert: boolean;
    drawable: boolean;
}

let hostRefs: WeakMap<HTMLCanvasElement, { count: number; content: string | null }> | null = null;
let elementRefs: WeakMap<HTMLElement, HostedElement> | null = null;
/** Elements whose DOM state is being restored right now. */
let restoring: Set<HTMLElement> | null = null;

/**
 * True when the engine can upload HTML-in-Canvas content: the WebGL2 context
 * exposes `texElementSubImage2D` and the canvas `getElementImageDefaultSize`,
 * and — for live elements — the canvas is an `HTMLCanvasElement` with
 * `content` / `requestPaint`. An `OffscreenCanvas` engine reports true only
 * when it can upload transferred {@link GLElementImage} snapshots; it never
 * accepts live elements.
 *
 * @param engine - The engine.
 * @returns Whether HTML-in-Canvas uploads are available.
 */
export function isHtmlInCanvasSupported(engine: GLEngineContext): boolean {
    const canvas = engine.canvas as HicCanvas & object;
    return (
        typeof (engine.gl as unknown as { texElementSubImage2D?: HicUpload }).texElementSubImage2D === "function" &&
        typeof canvas.getElementImageDefaultSize === "function" &&
        // A DOM canvas must also drive paint events; an OffscreenCanvas has no `style`.
        (!("style" in canvas) || ("content" in canvas && typeof canvas.requestPaint === "function"))
    );
}

/**
 * Create a texture holding one element (or `ElementImage`), sized to
 * `options.width` × `options.height` or — by default — to the element's default
 * size in canvas grid pixels, resolved at its first paint (the texture has no
 * storage and `isReady` is false until then). The element is hosted under the
 * engine canvas (`content="drawable"` on the canvas, `drawable` and `inert` on
 * the element; restored on dispose) and uploaded inside `paint` events.
 *
 * Never throws for an unsupported browser: the readiness promise rejects with
 * code `"unsupported"` instead, so the application can keep its DOM path.
 *
 * @param engine - The engine; its canvas hosts the element.
 * @param source - A live element, or a snapshot from `captureElementImage`.
 * @param options - See {@link GLHtmlInCanvasTextureOptions}.
 * @returns The texture; its single region is `regions[0]`.
 */
export function createHtmlInCanvasTexture(engine: GLEngineContext, source: HTMLElement | GLElementImage, options?: GLHtmlInCanvasTextureOptions): GLHtmlInCanvasTexture {
    const o = options ?? {};
    const sized = !!(o.width && o.height);
    if (sized) {
        checkSize(engine, o.width!, o.height!);
    }
    const tex = createTexture(engine, sized ? o.width! : 0, sized ? o.height! : 0, o);
    tex._single = true;
    try {
        setHtmlInCanvasAtlasElement(tex, source, 0, 0, o);
    } catch (error) {
        disposeHtmlInCanvasTexture(tex);
        throw error;
    }
    return tex;
}

/**
 * Create an empty `width` × `height` RGBA8 atlas. Add elements with
 * {@link setHtmlInCanvasAtlasElement}; each uploads into its own region.
 *
 * @param engine - The engine; its canvas hosts the elements.
 * @param width - Atlas width in texels.
 * @param height - Atlas height in texels.
 * @param options - See {@link GLHtmlInCanvasAtlasOptions}.
 * @returns The atlas texture.
 * @throws RangeError unless both sizes are positive integers up to `caps.maxTextureSize`.
 */
export function createHtmlInCanvasAtlas(engine: GLEngineContext, width: number, height: number, options?: GLHtmlInCanvasAtlasOptions): GLHtmlInCanvasTexture {
    checkSize(engine, width, height);
    return createTexture(engine, width, height, options ?? {});
}

/**
 * Place `source` in the atlas with its top-left texel at (`x`, `y`) and upload
 * it: live elements on the next `paint` event, snapshots immediately. Calling
 * it again for the same source moves or resizes its region (the region is
 * unready until re-uploaded). Removed or moved regions leave their old pixels.
 *
 * @param atlas - An atlas from {@link createHtmlInCanvasAtlas}.
 * @param source - A live element, or a snapshot from `captureElementImage`.
 * @param x - Left texel.
 * @param y - First texel row.
 * @param options - Explicit size and source rectangle.
 * @returns The region (also listed in `atlas.regions`).
 * @throws RangeError unless `x` / `y` are non-negative integers and an explicit
 *  size is positive integers that fit at (`x`, `y`).
 */
export function setHtmlInCanvasAtlasElement(
    atlas: GLHtmlInCanvasTexture,
    source: HTMLElement | GLElementImage,
    x: number,
    y: number,
    options?: GLHtmlInCanvasRegionOptions
): GLHtmlInCanvasRegion {
    if (atlas._disposed) {
        throw new Error("lite-gl: the HTML-in-Canvas texture is disposed");
    }
    const o = options ?? {};
    const sized = !!(o.width && o.height);
    const w = o.width!;
    const h = o.height!;
    if (!isTexels(x, 0) || !isTexels(y, 0) || (sized && (!isTexels(w, 1) || !isTexels(h, 1) || (!atlas._single && (x + w > atlas.width || y + h > atlas.height))))) {
        throw new RangeError("lite-gl: HTML-in-Canvas region must use integer texels and fit in the atlas");
    }
    let region = findRegion(atlas, source);
    const added = region === undefined;
    if (region === undefined) {
        region = {
            source,
            x,
            y,
            width: 0,
            height: 0,
            uOffset: 0,
            vOffset: 0,
            uSize: 0,
            vSize: 0,
            isReady: false,
            _tex: atlas,
            _rect: undefined,
            _force: false,
            _attempts: 0,
            _hosted: false,
            _image: null,
            _error: null,
            _released: false,
            _wait: null,
        };
    }
    region.x = x;
    region.y = y;
    region.width = sized ? w : 0;
    region.height = sized ? h : 0;
    region._rect = o.sourceRect;
    region.isReady = false;
    if (sized) {
        placeRegion(atlas, region);
    }
    // Register a new region before hosting, so a DOM callback that runs during
    // attachment (for example one that disposes the atlas) sees and releases it.
    // Hosting throws for an element it cannot host; such a region is rolled back.
    if (added) {
        atlas._regions.push(region);
    }
    try {
        finishUploads(atlas, requestUpload(atlas, region, false));
    } catch (error) {
        const index = atlas._regions.indexOf(region);
        if (added && index !== -1) {
            atlas._regions.splice(index, 1);
            // Hosting already released its own references; just retire the region.
            region._released = true;
        }
        // Waiters created by a DOM callback during the attempt must still settle.
        fail(region, "upload-failed", error);
        throw error;
    }
    return region;
}

/**
 * Remove `source` from the atlas, restoring the element's DOM state once no
 * other region hosts it. A pending readiness promise rejects with `"disposed"`.
 * The region's pixels are left in place. No-op when `source` is not in the atlas.
 *
 * @param atlas - The atlas.
 * @param source - The element or snapshot to remove.
 */
export function removeHtmlInCanvasAtlasElement(atlas: GLHtmlInCanvasTexture, source: HTMLElement | GLElementImage): void {
    const region = findRegion(atlas, source);
    if (region !== undefined) {
        // Unlink before DOM code runs: a hand-back callback that places the element
        // again then creates a fresh region instead of reusing this departing one.
        atlas._regions.splice(atlas._regions.indexOf(region), 1);
        releaseRegion(region);
    }
}

/**
 * Force a re-upload of every region (or only `source`'s) on the next `paint`
 * event via `canvas.requestPaint()`, even when `autoUpdate` is false. Clears a
 * previous failure, so it also retries a rejected region; `captureOnce`
 * regions are re-hosted and re-captured. Snapshot sources re-upload immediately.
 * There is no signal that a requested refresh completed: the next paint is only
 * an upload attempt and may leave the previous pixels, and
 * {@link whenHtmlInCanvasTextureReady} does not wait for it. For an atomic swap,
 * place the new content in a fresh region or atlas and wait for that (see the
 * HTML-in-Canvas architecture guide).
 *
 * @param tex - The texture or atlas.
 * @param source - Restrict the update to this element or snapshot.
 */
export function requestHtmlInCanvasTextureUpdate(tex: GLHtmlInCanvasTexture, source?: HTMLElement | GLElementImage): void {
    if (!tex._disposed) {
        requestUploads(
            tex,
            tex._regions.filter((region) => source === undefined || region.source === source),
            false
        );
    }
}

/**
 * Resolve once every current region (or only `source`'s) holds valid pixels.
 * This reports usable texels, not completion of a requested refresh: after
 * {@link requestHtmlInCanvasTextureUpdate}, a ready region resolves at once
 * with its previous pixels, and a later failure of that refresh only rejects
 * readiness calls made after it. Always settles:
 * - resolves after the first successful upload, retrying the transient
 *   "No cached paint record" failure of a newly inserted element for up to
 *   8 paints, whatever `autoUpdate` is;
 * - after a context loss a fresh call returns a pending promise that resolves
 *   once the restore re-upload completes;
 * - rejects with a {@link GLHtmlInCanvasError} when the API is unavailable,
 *   the canvas or element is not rendered, retries are exhausted, the region
 *   does not fit, the texture (or its engine) is disposed first, `source` is
 *   not in the texture, or a host-owned engine loses its context.
 *
 * @param tex - The texture or atlas.
 * @param source - Wait for this element or snapshot only.
 * @returns A promise that settles as described.
 */
export function whenHtmlInCanvasTextureReady(tex: GLHtmlInCanvasTexture, source?: HTMLElement | GLElementImage): Promise<void> {
    const regions = source === undefined ? tex._regions : tex._regions.filter((region) => region.source === source);
    if (tex._disposed || (source !== undefined && regions.length === 0)) {
        return Promise.reject(htmlInCanvasError("disposed"));
    }
    return Promise.all(regions.map(regionReady)).then(() => undefined);
}

/**
 * Remove the `paint` listener, release every region (restoring each element's
 * DOM position, `inert` state and `drawable` attribute, and the canvas
 * `content` attribute once unused), reject pending readiness with
 * `"disposed"` and delete the GL texture. Repeated calls are no-ops.
 *
 * @param tex - The texture or atlas.
 */
export function disposeHtmlInCanvasTexture(tex: GLHtmlInCanvasTexture): void {
    // Marking the texture disposed releases its DOM state (see `_disposed`);
    // release explicitly too so a shared reference cannot keep it hosted.
    releaseTexture(tex);
    disposeTexture(tex);
}

/* ─────────────────────────────  internals  ───────────────────────────── */

function createTexture(engine: GLEngineContext, width: number, height: number, o: GLHtmlInCanvasAtlasOptions): GLHtmlInCanvasTexture {
    const gl = engine.gl;
    const handle = gl.createTexture();
    if (handle === null) {
        throw new Error("lite-gl: gl.createTexture returned null");
    }
    const mipMaps = o.mipMaps ?? false;
    const minFilter = o.minFilter ?? (mipMaps ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    const magFilter = o.magFilter ?? gl.LINEAR;
    const wrapS = o.wrapS ?? gl.CLAMP_TO_EDGE;
    const wrapT = o.wrapT ?? gl.CLAMP_TO_EDGE;
    const canvas = engine.canvas as HTMLCanvasElement & HicCanvas;
    const supported = isHtmlInCanvasSupported(engine);
    const regions: GLHtmlInCanvasRegion[] = [];
    let disposed = false;

    const tex: GLHtmlInCanvasTexture = {
        handle,
        target: gl.TEXTURE_2D,
        width,
        height,
        isReady: false,
        regions,
        _regions: regions,
        _engine: engine,
        // `disposeTexture` and `disposeGLEngine` (also during a context loss)
        // mark textures disposed by writing this flag; releasing the hosted
        // elements and pending readiness here makes engine teardown restore the
        // DOM synchronously without any HTML-in-Canvas code in the engine.
        get _disposed(): boolean {
            return disposed;
        },
        set _disposed(value: boolean) {
            disposed = value;
            if (value) {
                releaseTexture(tex);
            }
        },
        _refCount: 1,
        _wasReady: false,
        _invertY: o.invertY ?? false,
        _premultiplyAlpha: o.premultiplyAlpha ?? false,
        _host: supported && "requestPaint" in canvas ? canvas : null,
        _single: false,
        _autoUpdate: o.autoUpdate ?? true,
        _captureOnce: o.captureOnce ?? false,
        _hasMipMaps: mipMaps,
        // Context-restore replay: immutable storage on the fresh handle, plus
        // the creation sampling state. Pixels come back through `_onRestored`.
        _upload: (target) => {
            bindTextureForUpload(target, tex.handle);
            if (tex.width > 0) {
                const g = target.gl;
                g.texStorage2D(g.TEXTURE_2D, mipMaps ? Math.floor(Math.log2(Math.max(tex.width, tex.height))) + 1 : 1, g.RGBA8, tex.width, tex.height);
                tex.isReady = true;
            }
            setBoundTextureParams(target.gl, minFilter, magFilter, wrapS, wrapT);
        },
        _onPaint: (ev) => {
            if (engine._isLost) {
                return;
            }
            const changed = (ev as HicPaintEvent).changedElements;
            let uploaded = false;
            let pending = false;
            // A stable copy: a callback during an upload (for example a captureOnce hand-back) can remove regions.
            for (const region of regions.slice()) {
                const element = region.source as HTMLElement;
                if (!region._hosted) {
                    continue;
                }
                // A failure stays terminal until the region is placed or requested again.
                if (region._error !== null || (region.isReady && !region._force && !(tex._autoUpdate && (!changed || changed.some((c) => c === element || element.contains(c)))))) {
                    continue;
                }
                region._force = false;
                if (upload(tex, region)) {
                    uploaded = true;
                } else if (region._error === null) {
                    region._force = pending = true;
                }
            }
            finishUploads(tex, uploaded);
            if (pending) {
                canvas.requestPaint!();
            }
        },
        _onLost: () => {
            for (const region of regions) {
                region.isReady = false;
                region._attempts = 0;
                if (engine._noRestore) {
                    fail(region, "context-lost");
                }
            }
        },
        _onRestored: () => {
            requestUploads(
                tex,
                regions.filter((region) => region._error === null),
                true
            );
        },
    };
    tex._upload(engine);
    engine._textures.add(tex);
    tex._host?.addEventListener("paint", tex._onPaint);
    onContextLost(engine, tex._onLost);
    onContextRestored(engine, tex._onRestored);
    return tex;
}

/** Schedule several regions, isolating failures: a region whose element can no
 *  longer be hosted (for example another canvas took it) rejects on its own
 *  while the others continue. Mipmaps are regenerated once for the batch. */
function requestUploads(tex: GLHtmlInCanvasTexture, list: GLHtmlInCanvasRegion[], replay: boolean): void {
    let uploaded = false;
    for (const region of list) {
        // An earlier entry's DOM callback may have removed this region meanwhile.
        if (region._released) {
            continue;
        }
        try {
            uploaded = requestUpload(tex, region, replay) || uploaded;
        } catch (error) {
            fail(region, "upload-failed", error);
        }
    }
    finishUploads(tex, uploaded);
}

function findRegion(tex: GLHtmlInCanvasTexture, source: HTMLElement | GLElementImage): GLHtmlInCanvasRegion | undefined {
    return tex._regions.find((region) => region.source === source);
}

function isElement(source: HTMLElement | GLElementImage): source is HTMLElement {
    return (source as Node).nodeType === 1;
}

/** Schedule `region`'s upload: snapshots now, live elements on the next paint.
 *  `replay` re-uploads a retained `captureOnce` snapshot; otherwise (a placement
 *  or an explicit request) the previous failure and snapshot are dropped, even
 *  while the context is lost, so the live element is captured again.
 *  Returns true when a snapshot uploaded now (the caller regenerates mipmaps). */
function requestUpload(tex: GLHtmlInCanvasTexture, region: GLHtmlInCanvasRegion, replay: boolean): boolean {
    if (!replay) {
        region._error = null;
        region._attempts = 0;
        region._image?.close();
        region._image = null;
    }
    const engine = tex._engine;
    if (engine._isLost || engine._disposed) {
        // `_onRestored` re-requests every region.
        return false;
    }
    if (region._image !== null || !isElement(region.source)) {
        // Snapshots upload outside paint events.
        if (!isHtmlInCanvasSupported(engine)) {
            fail(region, "unsupported");
            return false;
        }
        if (upload(tex, region)) {
            return true;
        }
        if (region._image === null) {
            return false;
        }
        // A failed snapshot replay falls back to a live re-capture.
        region._image.close();
        region._image = null;
    }
    const host = tex._host;
    if (host === null) {
        fail(region, "unsupported");
        return false;
    }
    if (!region._hosted) {
        const element = region.source as HTMLElement;
        if (restoring?.has(element)) {
            // Requested from a DOM callback (for example `connectedCallback`) while the
            // element is being handed back: host it again once the hand-back is done.
            queueMicrotask(() => {
                if (!region._released) {
                    requestUploads(tex, [region], false);
                }
            });
            return false;
        }
        // Own the reference before attachment: a DOM callback that runs during it
        // then reuses this hosting (a nested refresh) or releases it (a removal).
        region._hosted = true;
        try {
            hostElement(host, element);
        } catch (error) {
            region._hosted = false;
            throw error;
        }
        if (region._released) {
            // A DOM callback during attachment removed the region and already released its reference.
            return false;
        }
    }
    region._force = true;
    host.requestPaint!();
    return false;
}

/** Upload one region, resolving its default size first. Returns true on success. */
function upload(tex: GLHtmlInCanvasTexture, region: GLHtmlInCanvasRegion): boolean {
    const engine = tex._engine;
    const gl = engine.gl;
    const canvas = engine.canvas as HicCanvas;
    const source = region._image ?? region.source;
    const rect = region._rect;
    try {
        const inferred = region.width === 0;
        if (inferred) {
            const size = canvas.getElementImageDefaultSize!(source);
            // A crop is in CSS pixels; the default size is in canvas grid pixels. Scale each axis by
            // bitmap size / unrounded content-box size (padding and transforms are not part of the grid).
            const host = rect && isElement(region.source) ? tex._host : null;
            region.width = texels(rect ? (host ? (rect.width * host.width) / contentSize(host, "width", "left", "right") : rect.width) : size.width);
            region.height = texels(rect ? (host ? (rect.height * host.height) / contentSize(host, "height", "top", "bottom") : rect.height) : size.height);
            // An oversized element allocates nothing and fails the bounds check below.
            const max = engine.caps.maxTextureSize;
            if (tex._single && tex.width === 0 && region.width <= max && region.height <= max) {
                tex.width = region.width;
                tex.height = region.height;
                tex._upload(engine);
            }
        }
        // Checked on every attempt: a retry of a failed region must not issue an out-of-range upload.
        // Positions are validated non-negative texels on placement; written so a non-finite size also fails.
        if (!(region.x + region.width <= tex.width && region.y + region.height <= tex.height)) {
            fail(region, "out-of-bounds");
            return false;
        }
        if (inferred) {
            // Newly inferred sizes publish UVs once they fit; explicit placements publish in the setter.
            placeRegion(tex, region);
        }
        setUnpackState(engine, tex._invertY!, tex._premultiplyAlpha!);
        bindTextureForUpload(engine, tex.handle);
        (gl as unknown as { texElementSubImage2D: HicUpload }).texElementSubImage2D(
            gl.TEXTURE_2D,
            0,
            region.x,
            region.y,
            source,
            rect ? { sx: rect.x, sy: rect.y, swidth: rect.width, sheight: rect.height, width: region.width, height: region.height } : { width: region.width, height: region.height }
        );
    } catch (error) {
        if (source === region._image) {
            // A failed snapshot replay falls back to a live re-capture (see `requestUpload`).
        } else if (!isElement(source) || (error as Error).name !== "InvalidStateError") {
            fail(region, "upload-failed", error);
        } else if (!isRendered(tex._host!, region.source as HTMLElement)) {
            fail(region, "not-rendered");
        } else if (++region._attempts >= MAX_UPLOAD_ATTEMPTS) {
            fail(region, "retry-exhausted");
        }
        return false;
    }
    region._attempts = 0;
    region._error = null;
    region.isReady = true;
    if (tex._captureOnce && region._hosted) {
        // Keep the pixels recoverable, then hand the element back to the page.
        // Without a snapshot (no `captureElementImage`, or it throws) the element
        // stays hosted and tracked, so it can still be re-captured.
        let captured = true;
        try {
            region._image = engine._noRestore ? null : tex._host!.captureElementImage!(region.source as HTMLElement);
        } catch {
            captured = false;
        }
        if (captured) {
            // Ownership ends before the DOM is touched: `unhostElement` releases the
            // shared references even when restoring the element throws.
            region._hosted = false;
            try {
                unhostElement(tex._host!, region.source as HTMLElement);
            } catch (error) {
                console.error("lite-gl: failed to restore an HTML-in-Canvas element", error);
            }
        }
    }
    // A callback during the hand-back may have moved the region; its waiters then wait for the new upload.
    if (region.isReady) {
        region._wait?.resolve();
        region._wait = null;
    }
    return true;
}

/**
 * Round a measured extent up to whole texels (at least one). Computed styles serialize lengths
 * to 6 significant digits, so an exact fit can come out a hair above an integer; an overshoot
 * below 1e-5 of the extent is that rounding noise, not content, and does not add a texel.
 */
function texels(extent: number): number {
    return Math.max(1, Math.ceil(extent * (1 - 1e-5)));
}

/** The canvas's unrounded CSS content-box size on one axis; its bitmap maps to this box. */
function contentSize(host: HTMLCanvasElement, size: string, start: string, end: string): number {
    const style = getComputedStyle(host);
    let value = parseFloat(style.getPropertyValue(size));
    if (style.boxSizing === "border-box") {
        for (const side of [start, end]) {
            value -= parseFloat(style.getPropertyValue(`padding-${side}`)) + parseFloat(style.getPropertyValue(`border-${side}-width`));
        }
    }
    return value;
}

function finishUploads(tex: GLHtmlInCanvasTexture, uploaded: boolean): void {
    if (uploaded && tex._hasMipMaps) {
        bindTextureForUpload(tex._engine, tex.handle);
        tex._engine.gl.generateMipmap(tex._engine.gl.TEXTURE_2D);
    }
}

function placeRegion(tex: GLHtmlInCanvasTexture, region: GLHtmlInCanvasRegion): void {
    region.uOffset = region.x / tex.width;
    region.vOffset = region.y / tex.height;
    region.uSize = region.width;
    region.vSize = region.height;
}

function isRendered(host: HTMLCanvasElement, element: HTMLElement): boolean {
    const options = { visibilityProperty: true };
    return host.checkVisibility(options) && element.checkVisibility(options);
}

function htmlInCanvasError(code: GLHtmlInCanvasErrorCode, cause?: unknown): GLHtmlInCanvasError {
    const error = new Error(`lite-gl: HTML-in-Canvas upload ${code}`, { cause }) as Error & { code: GLHtmlInCanvasErrorCode };
    error.name = "GLHtmlInCanvasError";
    error.code = code;
    return error;
}

function fail(region: GLHtmlInCanvasRegion, code: GLHtmlInCanvasErrorCode, cause?: unknown): void {
    region._error = htmlInCanvasError(code, cause);
    region._wait?.reject(region._error);
    region._wait = null;
}

function regionReady(region: GLHtmlInCanvasRegion): Promise<void> {
    const engine = region._tex._engine;
    if (engine._isLost && engine._noRestore) {
        return Promise.reject(region._error ?? htmlInCanvasError("context-lost"));
    }
    // A failed refresh rejects even though the region keeps its previous pixels (`isReady`).
    if (region._error !== null) {
        return Promise.reject(region._error);
    }
    if (region.isReady && !engine._isLost) {
        return Promise.resolve();
    }
    if (region._wait === null) {
        let resolve!: () => void;
        let reject!: (e: GLHtmlInCanvasError) => void;
        const promise = new Promise<void>((res, rej) => {
            resolve = res;
            reject = rej;
        });
        region._wait = { promise, resolve, reject };
    }
    return region._wait.promise;
}

/** Release every region and listener. Never throws: it also runs inside
 *  `disposeGLEngine`, so a failing DOM restore is reported and the remaining
 *  regions, textures and GPU resources are still released. */
function releaseTexture(tex: GLHtmlInCanvasTexture): void {
    const regions = tex._regions.splice(0);
    tex._host?.removeEventListener("paint", tex._onPaint);
    offContextLost(tex._engine, tex._onLost);
    offContextRestored(tex._engine, tex._onRestored);
    for (const region of regions) {
        try {
            releaseRegion(region);
        } catch (error) {
            console.error("lite-gl: failed to restore an HTML-in-Canvas element", error);
        }
    }
}

function releaseRegion(region: GLHtmlInCanvasRegion): void {
    const tex = region._tex;
    region._released = true;
    fail(region, "disposed");
    region.isReady = false;
    const image = region._image;
    region._image = null;
    try {
        if (region._hosted) {
            region._hosted = false;
            unhostElement(tex._host!, region.source as HTMLElement);
        }
    } finally {
        image?.close();
    }
}

function hostElement(host: HTMLCanvasElement & HicCanvas, element: HTMLElement): void {
    const elements = (elementRefs ??= new WeakMap());
    let ref = elements.get(element);
    const attach = ref === undefined;
    if (ref === undefined) {
        // Reject before changing anything: an element containing the canvas cannot move into it.
        if (element.contains(host)) {
            throw new Error("lite-gl: an element that contains the rendering canvas cannot be hosted");
        }
        // A placeholder keeps the original position, whatever order siblings are hosted and released in.
        const parent = element.parentNode;
        ref = {
            count: 0,
            host,
            marker: parent && parent.insertBefore(element.ownerDocument.createComment(""), element),
            inert: element.inert,
            drawable: element.hasAttribute("drawable"),
        };
        elements.set(element, ref);
    } else if (ref.host !== host) {
        throw new Error("lite-gl: the element is already hosted by another canvas");
    }
    // Every reference is taken before the element is touched: attribute and
    // attachment changes can run custom-element callbacks that host or release it.
    ref.count++;
    const hosts = (hostRefs ??= new WeakMap());
    let hostRef = hosts.get(host);
    if (hostRef === undefined) {
        // The reflected `content` reads "fallback" when absent; keep the raw attribute.
        hostRef = { count: 0, content: host.getAttribute("content") };
        hosts.set(host, hostRef);
    }
    // Counted before the write, so a callback that releases the host restores `content`.
    if (hostRef.count++ === 0) {
        host.content = "drawable";
    }
    if (attach) {
        // Each write can run a callback that releases this hosting record (it then
        // restores the element itself); stop touching the element once it has no owner.
        const owned = (): boolean => elements.get(element) === ref;
        try {
            if (owned()) {
                element.setAttribute("drawable", "");
            }
            if (owned()) {
                element.inert = true;
            }
            if (owned()) {
                host.appendChild(element);
            }
        } catch (error) {
            if (owned()) {
                unhostElement(host, element);
            }
            throw error;
        }
    }
}

function unhostElement(host: HTMLCanvasElement, element: HTMLElement): void {
    const active = (restoring ??= new Set());
    active.add(element);
    try {
        const ref = elementRefs?.get(element);
        if (ref !== undefined && --ref.count === 0) {
            elementRefs!.delete(element);
            const marker = ref.marker;
            if (element.parentNode === host) {
                if (marker?.parentNode) {
                    marker.parentNode.replaceChild(element, marker);
                } else {
                    host.removeChild(element);
                }
            }
            marker?.remove();
            element.inert = ref.inert;
            if (!ref.drawable) {
                element.removeAttribute("drawable");
            }
        }
    } finally {
        active.delete(element);
        // The canvas opt-in is released even when restoring the element threw.
        releaseHost(host);
    }
}

function releaseHost(host: HTMLCanvasElement): void {
    const hostRef = hostRefs?.get(host);
    if (hostRef !== undefined && --hostRef.count === 0) {
        hostRefs!.delete(host);
        if (hostRef.content === null) {
            host.removeAttribute("content");
        } else {
            host.setAttribute("content", hostRef.content);
        }
    }
}

/** Throws unless both sizes are texel counts the device can allocate. */
function checkSize(engine: GLEngineContext, width: number, height: number): void {
    const max = engine.caps.maxTextureSize;
    if (!isTexels(width, 1) || !isTexels(height, 1) || width > max || height > max) {
        throw new RangeError("lite-gl: HTML-in-Canvas texture size must be a positive integer up to caps.maxTextureSize");
    }
}

function isTexels(value: number, min: number): boolean {
    return Number.isInteger(value) && value >= min;
}
