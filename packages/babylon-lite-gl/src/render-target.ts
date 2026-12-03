/**
 * Render-to-texture (offscreen framebuffer) support.
 *
 * Part of the public API via the `@babylonjs/lite-gl` barrel. The package is
 * `sideEffects: false`, so consumers that only render fullscreen effects to the
 * canvas tree-shake the FBO code out.
 *
 * This is the lite-gl equivalent of Babylon's `RenderTargetWrapper` +
 * `ThinEngine.createRenderTargetTexture` / `bindFramebuffer` /
 * `restoreDefaultFramebuffer` / `_readTexturePixelsSync`. A render target owns a
 * color {@link GLTexture} (or attaches a caller-supplied one) plus an optional
 * depth and/or stencil renderbuffer, all wrapped in a single
 * `WebGLFramebuffer`.
 *
 * The default {@link createRenderTarget} makes an 8-bit **RGBA8** (or, via
 * `format`, `R8` / `RG8`) color target and ships none of the HDR sized-format
 * knowledge; {@link createFloatRenderTarget}
 * is the separate opt-in for float / half-float color attachments (it alone
 * carries the `RGBA16F` / `RGBA32F` table, so RGBA8 consumers tree-shake it
 * away).
 *
 * Unless the engine is host-owned (`createHostOwnedGLEngine`), the full color/depth/stencil GPU set is rebuilt automatically on
 * `webglcontextrestored` — the render target registers itself with the engine's
 * `_renderTargets` registry, and the context-restore protocol calls its
 * `_restore` closure AFTER the standalone texture replay. A caller-supplied
 * (BYO) color texture lives in the engine's `_textures` registry and is restored
 * there first; the RT then re-attaches its freshly-swapped handle.
 */
import { bindTextureForUpload, pickSizedInternalFormat, resolveLdrInternalFormat, setBoundTextureParams, type GLTexture } from "./texture.js";
import type { GLEngineContext } from "./context.js";
import { validateFramebuffer } from "./framebuffer-validation.js";

/**
 * Presents a retained composition target to the whole canvas without disturbing
 * its contents; an active scissor rectangle does not clip the presentation.
 * Presentation copies framebuffers, which WebGL2 forbids into a multisampled
 * canvas, so it throws for an engine created with `antialias: true`.
 */
export function presentRenderTarget(target: GLRenderTarget): void {
    const engine = target._engine;
    if (engine._isLost || engine._disposed || target._disposed || !target.isReady) {
        return;
    }
    const gl = engine.gl;
    const s = engine._state;
    restoreDefaultFramebuffer(engine);
    // Queried with the canvas framebuffer bound; its sample count is fixed when the context is created.
    engine._canvasSamples ??= Number(gl.getParameter(gl.SAMPLES));
    if (engine._canvasSamples > 0) {
        throw new Error("lite-gl: presentRenderTarget cannot copy into a multisampled canvas; create the engine without antialias");
    }
    let scissorEnabled = s.scissorEnabled;
    if (scissorEnabled === -1) {
        scissorEnabled = gl.isEnabled(gl.SCISSOR_TEST) ? 1 : 0;
    }
    if (scissorEnabled === 1) {
        gl.disable(gl.SCISSOR_TEST);
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target._framebuffer);
    gl.blitFramebuffer(0, 0, target.width, target.height, 0, 0, engine.canvas.width, engine.canvas.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    if (scissorEnabled === 1) {
        gl.enable(gl.SCISSOR_TEST);
    }
    s.scissorEnabled = scissorEnabled;
}

/** GL `gl.UNSIGNED_BYTE` — the default (RGBA8) color attachment type. */
const UNSIGNED_BYTE = 0x1401;
/** GL `gl.HALF_FLOAT`. */
const HALF_FLOAT = 0x140b;
/** GL `gl.FLOAT`. */
const FLOAT = 0x1406;
/** GL `gl.RGBA`. */
const RGBA = 0x1908;
/** GL `gl.RED`. */
const RED = 0x1903;
/** GL `gl.RG`. */
const RG = 0x8227;
/** GL `gl.LINEAR`. */
const LINEAR = 0x2601;
/** GL `gl.CLAMP_TO_EDGE`. */
const CLAMP_TO_EDGE = 0x812f;

/** Options for {@link createRenderTarget}. Every field has a Babylon-matching
 *  default: the bare `createRenderTarget(engine, width, height)` makes an RGBA8
 *  color-only target with linear filtering and clamp wrapping. */
export interface GLRenderTargetOptions {
    /** Allocate a depth renderbuffer (`DEPTH_COMPONENT16`). Default `false`.
     *  Stencil is NOT a create option — opt in (packed depth+stencil, or
     *  stencil-only) via `generateRenderTargetStencil`
     *  (`@babylonjs/lite-gl`), which keeps the stencil/packed
     *  renderbuffer code out of the render-target core bundle. */
    generateDepthBuffer?: boolean;
    /** 8-bit color attachment format: `gl.RGBA` (default, `RGBA8`), `gl.RG`
     *  (`RG8`) or `gl.RED` (`R8`) — ≙ Babylon's `RenderTargetCreationOptions.format`.
     *  Ignored when {@link colorTexture} is supplied. Read single/two-channel
     *  targets tightly via `readRenderTargetPixels(rt, { format })`. */
    format?: GLenum;
    /** Color texture minification filter. Default `gl.LINEAR`. */
    minFilter?: GLenum;
    /** Color texture magnification filter. Default `gl.LINEAR`. */
    magFilter?: GLenum;
    /** Color texture S wrap. Default `gl.CLAMP_TO_EDGE`. */
    wrapS?: GLenum;
    /** Color texture T wrap. Default `gl.CLAMP_TO_EDGE`. */
    wrapT?: GLenum;
    /** Attach a caller-supplied (BYO) color {@link GLTexture} instead of creating
     *  one. When supplied the render target does NOT own or restore it — the
     *  texture is engine-managed (restored by the standard texture-restore path
     *  first) and the RT re-attaches its swapped handle afterwards. The caller is
     *  responsible for sizing it to `width`×`height` and for disposing it.
     *  Readbacks use the creator's texel type, so a float / half-float texture
     *  must be attached via `createFloatRenderTarget` with a matching `type`
     *  (`createRenderTarget` reads as `UNSIGNED_BYTE`). */
    colorTexture?: GLTexture;
}

/** Options for {@link createFloatRenderTarget} — {@link GLRenderTargetOptions}
 *  (always RGBA, so without `format`) plus the float color `type`. */
export interface GLFloatRenderTargetOptions extends Omit<GLRenderTargetOptions, "format"> {
    /** Float color attachment type. Default `gl.HALF_FLOAT`. Pass `gl.FLOAT` for
     *  full 32-bit. Downgraded to the best renderable type the engine supports
     *  (`caps.textureFloatRender` / `caps.textureHalfFloatRender`), mirroring
     *  Babylon's `getTextureType`. */
    type?: GLenum;
}

/** Read rectangle and channel layout shared by {@link readRenderTargetPixels}
 *  and {@link readRenderTargetPixelsToBuffer}. Every field is optional: the
 *  defaults read the whole target as RGBA. */
export interface GLReadPixelsRegionOptions {
    /** Lower-left X of the read rectangle, in texels. Default `0`. */
    x?: number;
    /** Lower-left Y of the read rectangle, in texels. Default `0`. */
    y?: number;
    /** Read rectangle width in texels. Default: the target's width. */
    width?: number;
    /** Read rectangle height in texels. Default: the target's height. */
    height?: number;
    /** Read format: `gl.RGBA` (default, 4 channels), `gl.RG` (2) or `gl.RED` (1). */
    format?: GLenum;
}

/** Options for {@link readRenderTargetPixels}. Every field is optional: the bare
 *  `readRenderTargetPixels(rt)` reads the whole target as RGBA into a fresh
 *  buffer. */
export interface GLReadPixelsOptions extends GLReadPixelsRegionOptions {
    /** Preallocated buffer (`width*height*channels` elements of the matching
     *  type), reused to avoid per-call allocation. Default: a fresh buffer. */
    into?: ArrayBufferView;
}

/** Options for {@link readRenderTargetPixelsToBuffer}. */
export interface GLReadPixelsToBufferOptions extends GLReadPixelsRegionOptions {
    /** Byte offset into the destination `WebGLBuffer` where the first texel is
     *  written. Must be a multiple of the read type's size. Default `0`. */
    offset?: number;
}

/** Resolved (defaults-applied) attachment description, retained on the render
 *  target so `webglcontextrestored` can rebuild the exact same GPU set. */
interface ResolvedRTConfig {
    internalFormat: GLenum;
    format: GLenum;
    type: GLenum;
    hasDepth: boolean;
    minFilter: GLenum;
    magFilter: GLenum;
    wrapS: GLenum;
    wrapT: GLenum;
    /** True when the RT created (and therefore owns/restores/deletes) its color
     *  texture; false for a BYO {@link GLRenderTargetOptions.colorTexture}. */
    ownsColorTexture: boolean;
}

/**
 * An offscreen render target — a `WebGLFramebuffer` wrapping a color
 * {@link GLTexture} and an optional depth / stencil renderbuffer. The lite-gl
 * counterpart of Babylon's `RenderTargetWrapper`.
 */
export interface GLRenderTarget {
    /** The color attachment, sampleable like any other {@link GLTexture}
     *  (`setEffectTexture` / `bindTexture`). For an owned attachment its handle
     *  is swapped on `webglcontextrestored` while consumers keep this same
     *  reference. */
    texture: GLTexture;
    /** Color attachment width in texels. */
    width: number;
    /** Color attachment height in texels. */
    height: number;
    /** True once the color attachment + framebuffer are allocated. */
    isReady: boolean;
    /** @internal The framebuffer object. Swapped on context-restore. */
    _framebuffer: WebGLFramebuffer | null;
    /** @internal Depth-only (`DEPTH_COMPONENT16`) renderbuffer built by the core,
     *  OR the packed/stencil renderbuffer installed by `generateRenderTargetStencil`
     *  — a single field either way. Null when neither depth nor stencil is used. */
    _depthStencil: WebGLRenderbuffer | null;
    /**
     * @internal Optional stencil rebuild hook installed by
     * `generateRenderTargetStencil` (`@babylonjs/lite-gl`). When
     * present it OWNS the depth/stencil renderbuffer (replacing the core
     * depth-only buffer) and is re-invoked after every FBO rebuild
     * (create-via-helper, resize, context-restore) so the attachment survives.
     */
    _rebuildDepthStencil?: (engine: GLEngineContext) => void;
    /** @internal Resolved attachment config, for context-restore rebuild. */
    _config: ResolvedRTConfig;
    /** The engine that created (and owns) this render target. Operations on it derive
     *  their engine from here, so they take the render target alone. @internal */
    _engine: GLEngineContext;
    /** @internal */
    _disposed: boolean;
    /** @internal Delete every GPU object the target owns (FBO, renderbuffer, and
     *  the color texture iff owned). Resets the bound-framebuffer cache if it
     *  pointed at this target. Called by `disposeRenderTarget`, `resizeRenderTarget`
     *  and engine dispose. */
    _deleteGpu: (gl: WebGL2RenderingContext) => void;
    /** @internal Rebuild the FBO + renderbuffer (+ owned color texture) into
     *  fresh handles after `webglcontextrestored`. */
    _restore?: (engine: GLEngineContext) => void;
}

/**
 * Create an offscreen 8-bit render target — **RGBA8** by default, or `R8` /
 * `RG8` via {@link GLRenderTargetOptions.format}.
 *
 * The color attachment is an owned {@link GLTexture} (rebuilt by this target's
 * own restore hook), unless {@link GLRenderTargetOptions.colorTexture} supplies a
 * caller-managed (BYO) one. Mirrors Babylon's `createRenderTargetTexture`.
 *
 * @remarks Unlike `@babylonjs/lite`'s descriptor-only `createRenderTarget`,
 * this takes an engine and fixed dimensions and allocates attachments immediately.
 *
 * @param engine - The engine to allocate GL resources on.
 * @param width - Color attachment width in texels. Must be a positive integer up to `caps.maxTextureSize`.
 * @param height - Color attachment height in texels. Must be a positive integer up to `caps.maxTextureSize`.
 * @param options - See {@link GLRenderTargetOptions}.
 * @returns The new {@link GLRenderTarget}.
 * @throws If `format` is not `RGBA` / `RG` / `RED`, `width`/`height` are not
 *  positive integers up to `caps.maxTextureSize`, a GL handle could not be allocated, or the resulting
 *  framebuffer is not complete (unless `setFramebufferValidation(engine, false)`
 *  opted out of completeness checks). On failure every partial GPU object (including
 *  an owned color texture) is released first.
 */
export function createRenderTarget(engine: GLEngineContext, width: number, height: number, options?: GLRenderTargetOptions): GLRenderTarget {
    const opts = options ?? {};
    const format = opts.format ?? RGBA;
    if (format !== RGBA && format !== RG && format !== RED) {
        throw new Error(`lite-gl: unsupported render target format 0x${format.toString(16)}`);
    }
    return buildRT(engine, width, height, opts, resolveLdrInternalFormat(engine.gl, format, UNSIGNED_BYTE), format, UNSIGNED_BYTE);
}

/**
 * Create an offscreen **float / half-float** render target — the HDR opt-in
 * counterpart of {@link createRenderTarget}. This is the only render-target
 * factory that references the `RGBA16F` / `RGBA32F` sized-format table, so RGBA8
 * consumers ship none of it.
 *
 * Defaults to `gl.HALF_FLOAT`; pass `options.type = gl.FLOAT` for full 32-bit.
 * The requested type is downgraded to the best renderable type the engine
 * supports (mirroring Babylon's `getTextureType`).
 *
 * @param engine - The engine to allocate GL resources on.
 * @param width - Color attachment width in texels. Must be a positive integer up to `caps.maxTextureSize`.
 * @param height - Color attachment height in texels. Must be a positive integer up to `caps.maxTextureSize`.
 * @param options - See {@link GLFloatRenderTargetOptions}.
 * @returns The new {@link GLRenderTarget}.
 * @throws As {@link createRenderTarget}.
 */
export function createFloatRenderTarget(engine: GLEngineContext, width: number, height: number, options?: GLFloatRenderTargetOptions): GLRenderTarget {
    const opts = options ?? {};
    const type = resolveColorType(engine, opts.type ?? HALF_FLOAT);
    const internalFormat = pickSizedInternalFormat(engine.gl, RGBA, type);
    return buildRT(engine, width, height, opts, internalFormat, RGBA, type);
}

/**
 * Bind the render target's framebuffer as the draw target and set the viewport
 * to cover it. Use {@link restoreDefaultFramebuffer} to return to the canvas.
 * Subsequent `drawEffect` / `drawIndexed` / `clearEngine` calls write into the
 * bound target.
 *
 * Cached. No-op on a lost/disposed context or a disposed `rt`. Mipmaps are NOT
 * regenerated here — refresh a target's mip chain explicitly via
 * {@link generateRenderTargetMipMaps} after rendering into it.
 *
 * @param rt - The render target to draw into.
 */
export function bindRenderTarget(rt: GLRenderTarget): void {
    const engine = rt._engine;
    if (engine._isLost || engine._disposed || rt._disposed) {
        return;
    }
    bindFramebufferAndViewport(engine, rt, rt._framebuffer, rt.width, rt.height);
}

/**
 * Bind the default (canvas) framebuffer and reset the viewport to the full
 * canvas — the counterpart of Babylon's `restoreDefaultFramebuffer`. Cached;
 * no-op on a lost/disposed context.
 *
 * @param engine - The engine.
 */
export function restoreDefaultFramebuffer(engine: GLEngineContext): void {
    if (engine._isLost || engine._disposed) {
        return;
    }
    bindFramebufferAndViewport(engine, null, null, engine.canvas.width, engine.canvas.height);
}

function bindFramebufferAndViewport(engine: GLEngineContext, rt: GLRenderTarget | null, fb: WebGLFramebuffer | null, width: number, height: number): void {
    const s = engine._state;
    if (s.boundFramebuffer !== fb) {
        engine.gl.bindFramebuffer(engine.gl.FRAMEBUFFER, fb);
        s.boundFramebuffer = fb;
    }
    engine._currentRenderTarget = rt;
    setViewportCached(engine, 0, 0, width, height);
}

/** Regenerate a render target's color-attachment mip chain from its (freshly
 *  rendered) level-0 — mipmaps for render targets are a pure manual opt-in
 *  (call this after rendering into the target). No-op for a disposed target, a
 *  handle-less color attachment, or a lost/disposed context. */
export function generateRenderTargetMipMaps(rt: GLRenderTarget): void {
    const engine = rt._engine;
    if (engine._isLost || engine._disposed || rt._disposed || rt.texture.handle === null) {
        return;
    }
    bindTextureForUpload(engine, rt.texture.handle);
    engine.gl.generateMipmap(engine.gl.TEXTURE_2D);
}

/**
 * Resize the render target's color attachment (and depth/stencil renderbuffer).
 * Reallocates storage at the new size; the contents are discarded. The
 * `GLRenderTarget` / `GLTexture` identity is preserved, so consumers and
 * effect-sampler bindings holding the reference stay valid. If this target was
 * the live draw target, it is rebound (with the new-size viewport) afterwards.
 *
 * No-op when the size is unchanged or `rt` is disposed. While the context is
 * lost the new size is recorded but the GL reallocation is deferred to the
 * restore hook.
 *
 * @param rt - The render target to resize.
 * @param width - New width in texels (1 to `caps.maxTextureSize`).
 * @param height - New height in texels (1 to `caps.maxTextureSize`).
 * @throws If the size is invalid; the target keeps its current size.
 */
export function resizeRenderTarget(rt: GLRenderTarget, width: number, height: number): void {
    const engine = rt._engine;
    if (rt._disposed) {
        return;
    }
    validateSize(engine, width, height);
    if (rt.width === width && rt.height === height) {
        return;
    }
    rt.width = width;
    rt.height = height;
    rt.texture.width = width;
    rt.texture.height = height;
    if (engine._isLost || engine._disposed) {
        return;
    }
    // Capture the live binding BEFORE we delete the old FBO so we can restore it.
    const wasBound = engine._state.boundFramebuffer === rt._framebuffer && rt._framebuffer !== null;
    // For a BYO color texture, re-specify the caller's storage at the new size
    // (contents discarded, like the owned path). `_updateRaw` updates the
    // texture's tracked dims AND re-runs its upload closure — `_upload` alone
    // would re-upload at the stale ORIGINAL size, leaving the attachment a
    // different size than the FBO. An external handle without `_updateRaw` must
    // be resized by its owner; we then just rebuild the FBO around it. An owned
    // texture is recreated wholesale by allocateRenderTargetGpu.
    if (!rt._config.ownsColorTexture) {
        rt.texture._updateRaw?.(engine, null, width, height, 4);
    }
    rt._deleteGpu(engine.gl);
    allocateRenderTargetGpu(engine, rt);
    if (wasBound) {
        bindRenderTarget(rt);
    }
}

/**
 * Synchronously read back a rectangle of the render target's color attachment
 * via `gl.readPixels` — the lite-gl equivalent of Babylon's
 * `_readTexturePixelsSync`. Binds the target's framebuffer (leaving it bound,
 * matching Babylon).
 *
 * The returned array element type follows the color attachment type:
 * `Uint8Array` for `UNSIGNED_BYTE`, `Float32Array` for `FLOAT`, `Uint16Array`
 * for `HALF_FLOAT`. Origin is GL bottom-left.
 *
 * Reads `RGBA` by default (like Babylon; always readable, a `RED` target reads
 * back as `R,0,0,1`). Pass `format` `gl.RED` / `gl.RG` to read 1 / 2 channels
 * per texel into a tightly packed buffer (`PACK_ALIGNMENT` is set to 1 and left
 * there — lite-gl does not otherwise use it). WebGL only guarantees non-RGBA
 * reads when they match the implementation-chosen
 * `gl.IMPLEMENTATION_COLOR_READ_FORMAT` (`RED` for `R8`, `RG` for `RG8` in all
 * major browsers).
 *
 * @param rt - The render target to read from.
 * @param options - See {@link GLReadPixelsOptions}. Default: the whole target,
 *  as RGBA, into a fresh buffer.
 * @returns The pixel buffer (the provided `into`, or a freshly allocated one).
 *  Empty buffer on a lost/disposed context.
 */
export function readRenderTargetPixels(rt: GLRenderTarget, options?: GLReadPixelsOptions): ArrayBufferView {
    const opts = options ?? {};
    const width = opts.width ?? rt.width;
    const height = opts.height ?? rt.height;
    const format = opts.format ?? RGBA;
    const into = opts.into;
    const gl = bindForRead(rt, format);
    if (gl === null) {
        return into ?? new Uint8Array(0);
    }
    const type = rt._config.type;
    let buffer = into;
    if (buffer === undefined) {
        const elements = width * height * (format === RED ? 1 : format === RG ? 2 : 4);
        buffer = type === gl.FLOAT ? new Float32Array(elements) : type === gl.HALF_FLOAT ? new Uint16Array(elements) : new Uint8Array(elements);
    }
    gl.readPixels(opts.x ?? 0, opts.y ?? 0, width, height, format, type, buffer);
    return buffer;
}

/**
 * Read a rectangle of the render target's color attachment into a GPU
 * `WebGLBuffer` (`PIXEL_PACK_BUFFER` readback): `gl.readPixels` with a byte
 * offset instead of a CPU array, so the copy stays on the GPU and can be
 * consumed later without a sync stall (e.g. `gl.fenceSync` +
 * `gl.getBufferSubData`, or as vertex data).
 *
 * Same rectangle / `format` rules as {@link readRenderTargetPixels}: whole
 * target as RGBA by default, `gl.RED` / `gl.RG` read 1 / 2 channels per texel
 * tightly packed (`PACK_ALIGNMENT` 1). The texel type follows the color
 * attachment type. `buffer` must already be allocated (`gl.bufferData`) large
 * enough for `offset + width*height*channels*bytesPerChannel` bytes, and (per
 * WebGL2) must never have been bound to `ELEMENT_ARRAY_BUFFER`.
 *
 * Binds the target's framebuffer (left bound, like
 * {@link readRenderTargetPixels}), binds `buffer` to `PIXEL_PACK_BUFFER` for
 * the read and then unbinds it (`null`), so later CPU readbacks keep working.
 * No-op on a lost/disposed context or a disposed target.
 *
 * @param rt - The render target to read from.
 * @param buffer - Destination `WebGLBuffer`, created on `rt`'s context.
 * @param options - See {@link GLReadPixelsToBufferOptions}.
 */
export function readRenderTargetPixelsToBuffer(rt: GLRenderTarget, buffer: WebGLBuffer, options?: GLReadPixelsToBufferOptions): void {
    const opts = options ?? {};
    const format = opts.format ?? RGBA;
    const gl = bindForRead(rt, format);
    if (gl === null) {
        return;
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.readPixels(opts.x ?? 0, opts.y ?? 0, opts.width ?? rt.width, opts.height ?? rt.height, format, rt._config.type, opts.offset ?? 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
}

/** Shared readback prologue: bail on a lost/disposed context or target, bind
 *  `rt`'s framebuffer (cached), and set `PACK_ALIGNMENT` 1 for the tightly
 *  packed `RED` / `RG` reads. Returns the context, or `null` to skip the read. */
function bindForRead(rt: GLRenderTarget, format: GLenum): WebGL2RenderingContext | null {
    const engine = rt._engine;
    if (engine._isLost || engine._disposed || rt._disposed) {
        return null;
    }
    const gl = engine.gl;
    const s = engine._state;
    if (s.boundFramebuffer !== rt._framebuffer) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, rt._framebuffer);
        s.boundFramebuffer = rt._framebuffer;
    }
    if (format !== RGBA) {
        // Not cached: a sync readback dwarfs it, and callers may change it directly.
        gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    }
    return gl;
}

/**
 * Release the render target's framebuffer, depth/stencil renderbuffer and (iff
 * owned) color texture, and unregister it from the engine. Idempotent, and a
 * no-op for `null`/`undefined` (so an optional target can be released
 * unconditionally). Clears the bound-framebuffer cache if it pointed at this
 * target, and any sampler slot that held the color texture handle.
 *
 * A BYO {@link GLRenderTargetOptions.colorTexture} is NOT disposed here — it is
 * engine-managed and the caller owns its lifetime.
 *
 * @param rt - The render target to dispose, or `null`/`undefined` for a no-op.
 */
export function disposeRenderTarget(rt: GLRenderTarget | null | undefined): void {
    if (rt === null || rt === undefined || rt._disposed) {
        return;
    }
    const engine = rt._engine;
    rt._disposed = true;
    // Only the owned color texture is marked disposed here; a BYO texture stays
    // live for its caller-owner.
    if (rt._config.ownsColorTexture) {
        rt.texture._disposed = true;
    }
    if (engine._currentRenderTarget === rt) {
        engine._currentRenderTarget = null;
    }
    const i = engine._renderTargets.indexOf(rt);
    if (i !== -1) {
        engine._renderTargets.splice(i, 1);
    }
    // Capture the handle before _deleteGpu nulls it (owned case).
    const handle = rt.texture.handle;
    if (!engine._isLost && !engine._disposed) {
        rt._deleteGpu(engine.gl);
    } else {
        rt._framebuffer = null;
        rt._depthStencil = null;
    }
    if (handle !== null) {
        const bound = engine._state.boundTextures;
        for (let u = 0; u < bound.length; u++) {
            if (bound[u] === handle) {
                bound[u] = null;
            }
        }
    }
}

/* ────────────────────────────  internal helpers  ──────────────────────────── */

/** Shared private constructor. Validates size, resolves the config (given the
 *  exact sized `internalFormat` by the caller — NO format-table lookup), wires
 *  the owned-or-BYO color texture, allocates the GPU set atomically, and
 *  registers the target. */
function buildRT(engine: GLEngineContext, width: number, height: number, options: GLRenderTargetOptions, internalFormat: GLenum, format: GLenum, type: GLenum): GLRenderTarget {
    validateSize(engine, width, height);
    const gl = engine.gl;
    const byo = options.colorTexture;
    const config: ResolvedRTConfig = {
        internalFormat,
        format,
        type,
        hasDepth: options.generateDepthBuffer ?? false,
        minFilter: options.minFilter ?? LINEAR,
        magFilter: options.magFilter ?? LINEAR,
        wrapS: options.wrapS ?? CLAMP_TO_EDGE,
        wrapT: options.wrapT ?? CLAMP_TO_EDGE,
        ownsColorTexture: byo === undefined,
    };

    const texture: GLTexture = byo ?? {
        handle: null as unknown as WebGLTexture,
        target: gl.TEXTURE_2D,
        width,
        height,
        isReady: false,
        _engine: engine,
        _disposed: false,
        _refCount: 1,
        // Owned-by-RT: its storage is (re)allocated by allocateRenderTargetGpu,
        // never via the engine `_textures` replay (it is NOT registered there).
        _upload: () => {},
        _wasReady: false,
    };

    const rt: GLRenderTarget = {
        texture,
        width,
        height,
        isReady: false,
        _framebuffer: null,
        _depthStencil: null,
        _rebuildDepthStencil: undefined,
        _config: config,
        _engine: engine,
        _disposed: false,
        _deleteGpu: () => {},
    };

    rt._deleteGpu = (glc: WebGL2RenderingContext): void => {
        const s = engine._state;
        if (rt._framebuffer !== null) {
            // Deleting the bound FBO reverts GL to framebuffer 0 (spec) — just
            // reset the cache, no explicit rebind needed.
            if (s.boundFramebuffer === rt._framebuffer) {
                s.boundFramebuffer = null;
            }
            glc.deleteFramebuffer(rt._framebuffer);
            rt._framebuffer = null;
        }
        if (rt._depthStencil !== null) {
            glc.deleteRenderbuffer(rt._depthStencil);
            rt._depthStencil = null;
        }
        // Never delete a BYO color texture — the caller-owner manages it.
        if (config.ownsColorTexture && rt.texture.handle !== null) {
            glc.deleteTexture(rt.texture.handle);
            rt.texture.handle = null as unknown as WebGLTexture;
        }
        rt.texture.isReady = false;
        rt.isReady = false;
    };

    if (!engine._noRestore) {
        rt._restore = (target: GLEngineContext): void => {
            // Resilient: a restore failure must not break the engine's restore loop.
            try {
                // The restored context may support a smaller size; fail before
                // re-specifying storage and leave the target not ready.
                validateSize(target, rt.width, rt.height);
                const tex = rt.texture;
                // A BYO raw texture replays its last upload; apply a resize made
                // during loss before reattaching it (contents discarded, as in resize).
                if (!config.ownsColorTexture && (tex.width !== rt.width || tex.height !== rt.height)) {
                    tex._updateRaw?.(target, null, rt.width, rt.height, 4);
                }
                allocateRenderTargetGpu(target, rt);
            } catch (err) {
                // Loss leaves the flag set; a target whose rebuild failed must not
                // report ready over its dead framebuffer.
                rt.isReady = false;
                console.error("lite-gl: render target restore failed", err);
            }
        };
    }

    allocateRenderTargetGpu(engine, rt);
    engine._renderTargets.push(rt);
    return rt;
}

/** Downgrade a requested float/half-float color type to the best renderable
 *  type the engine supports, mirroring Babylon's `getTextureType`. */
function resolveColorType(engine: GLEngineContext, type: GLenum): GLenum {
    const gl = engine.gl;
    if (type === FLOAT && !engine.caps.textureFloatRender) {
        return engine.caps.textureHalfFloatRender ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    }
    if (type === HALF_FLOAT && !engine.caps.textureHalfFloatRender) {
        return gl.UNSIGNED_BYTE;
    }
    return type;
}

/** Validate a render-target size is a pair of positive integers within the
 *  engine's `MAX_TEXTURE_SIZE`. Checked before any storage is (re)specified:
 *  WebGL rejects an oversized `texImage2D` without throwing, and a caller-owned
 *  color texture would keep its old storage, completing the framebuffer at the
 *  wrong size. */
function validateSize(engine: GLEngineContext, width: number, height: number): void {
    const max = engine.caps.maxTextureSize;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > max || height > max) {
        throw new Error(`lite-gl: render target size must be positive integers up to ${max}, got ${width}x${height}`);
    }
}

/**
 * (Re)allocate the color texture (iff owned), framebuffer and depth/stencil
 * renderbuffer into fresh handles, attach them, and validate completeness (unless opted out).
 * Shared by create / resize / context-restore. No-op on a lost/disposed context.
 *
 * ATOMIC: captures the previously-bound framebuffer and restores it in a
 * `finally`; on any failure deletes the partial FBO / renderbuffer (and the
 * owned color texture it created), nulls the fields, and rethrows — so a failed
 * build never leaks a GPU handle nor leaves a half-attached framebuffer bound.
 */
function allocateRenderTargetGpu(engine: GLEngineContext, rt: GLRenderTarget): void {
    if (engine._isLost || engine._disposed) {
        return;
    }
    const gl = engine.gl;
    const s = engine._state;
    const c = rt._config;
    // An unknown (wiped) binding is restored as the canvas.
    const prevFb = s.boundFramebuffer ?? null;
    let createdTexture: WebGLTexture | null = null;
    let fb: WebGLFramebuffer | null = null;
    let rb: WebGLRenderbuffer | null = null;
    try {
        // ── Color texture (owned only) ───────────────────────────────────────
        if (c.ownsColorTexture) {
            const texHandle = gl.createTexture();
            if (texHandle === null) {
                throw new Error("lite-gl: gl.createTexture returned null (render target color)");
            }
            createdTexture = texHandle;
            rt.texture.handle = texHandle;
            bindTextureForUpload(engine, texHandle);
            gl.texImage2D(gl.TEXTURE_2D, 0, c.internalFormat, rt.width, rt.height, 0, c.format, c.type, null);
            setBoundTextureParams(gl, c.minFilter, c.magFilter, c.wrapS, c.wrapT);
            rt.texture.isReady = true;
            rt.texture._wasReady = true;
        }

        // ── Framebuffer + attachments ────────────────────────────────────────
        fb = gl.createFramebuffer();
        if (fb === null) {
            throw new Error("lite-gl: gl.createFramebuffer returned null");
        }
        rt._framebuffer = fb;
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        s.boundFramebuffer = fb;
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rt.texture.handle, 0);

        // ── Depth (core, DEPTH-ONLY) ─────────────────────────────────────────
        // The core only ever builds a DEPTH_COMPONENT16 depth buffer. Stencil /
        // packed depth-stencil is an opt-in installed by
        // `generateRenderTargetStencil` (`@babylonjs/lite-gl`),
        // which sets `_rebuildDepthStencil` to a closure that REPLACES the
        // depth-only buffer below with its own packed/stencil renderbuffer. That
        // hook is re-run here on every rebuild (create / resize / context-restore)
        // so a helper-added stencil attachment survives at the new size.
        rt._depthStencil = null;
        if (c.hasDepth) {
            rb = gl.createRenderbuffer();
            if (rb === null) {
                throw new Error("lite-gl: gl.createRenderbuffer returned null");
            }
            gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
            gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, rt.width, rt.height);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
            gl.bindRenderbuffer(gl.RENDERBUFFER, null);
            rt._depthStencil = rb;
        }
        // A helper-attached stencil replaces/augments the depth-only buffer.
        rt._rebuildDepthStencil?.(engine);

        validateFramebuffer(engine, false);
        rt.isReady = true;
    } catch (e) {
        // Free whatever depth/stencil renderbuffer is currently attached. After a
        // `_rebuildDepthStencil` hook ran, `rt._depthStencil` may be a packed buffer
        // the hook swapped in (it deletes the core `rb` itself on success), so free
        // the live `rt._depthStencil` rather than the stale local `rb`.
        if (rt._depthStencil !== null) {
            gl.deleteRenderbuffer(rt._depthStencil);
        }
        rt._depthStencil = null;
        if (fb !== null) {
            gl.deleteFramebuffer(fb);
        }
        rt._framebuffer = null;
        // Delete ONLY a texture we created here (owned). Never a BYO texture.
        if (createdTexture !== null) {
            gl.deleteTexture(createdTexture);
            rt.texture.handle = null as unknown as WebGLTexture;
            rt.texture.isReady = false;
        }
        rt.isReady = false;
        throw e;
    } finally {
        // Restore the previously-bound draw target — creation/restore must not
        // silently redirect subsequent draws.
        if (s.boundFramebuffer !== prevFb) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb);
            s.boundFramebuffer = prevFb;
        }
    }
}

/** Inline cached `gl.viewport` — kept local so the render-target module has
 *  no runtime dependency on the effect-renderer module. */
function setViewportCached(engine: GLEngineContext, x: number, y: number, w: number, h: number): void {
    const s = engine._state;
    if (s.viewportX === x && s.viewportY === y && s.viewportW === w && s.viewportH === h) {
        return;
    }
    s.viewportX = x;
    s.viewportY = y;
    s.viewportW = w;
    s.viewportH = h;
    engine.gl.viewport(x, y, w, h);
}
