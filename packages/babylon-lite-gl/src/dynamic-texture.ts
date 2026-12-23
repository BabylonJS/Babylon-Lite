/**
 * Dynamic (canvas-/bitmap-backed) textures.
 *
 * Part of the public API via the `@babylonjs/lite-gl` barrel. The package is
 * `sideEffects: false`, so consumers that never push 2D pixel sources into a
 * texture tree-shake this code out.
 *
 * The WebGL counterpart of Babylon's `ThinEngine.createDynamicTexture` +
 * `updateDynamicTexture`. A dynamic texture is a blank RGBA8 allocation whose
 * pixels are pushed on demand from a canvas / `OffscreenCanvas` / image / video
 * / `ImageBitmap` / `ImageData` source. The most recent source is retained
 * internally and replayed into the fresh handle on `webglcontextrestored` by the
 * engine's standard context-restore protocol unless the engine is host-owned
 * (`createHostOwnedGLEngine`); that mode drops the source reference after each upload.
 */
import { allocateTexture2D, bindTextureForUpload, setTexImageSourceSize, setUnpackState, type GLTexture, type GLTextureOptions, type GLTextureUpdateOptions } from "./texture.js";
import type { GLEngineContext } from "./context.js";
import { RGBA, RGBA8, TEXTURE_2D, UNSIGNED_BYTE } from "./gl-constants.js";

/** Create a texture backed by an empty (blank) `width × height` RGBA8
 *  allocation, whose pixels are pushed on demand with
 *  {@link updateDynamicTexture} — the WebGL counterpart of Babylon's
 *  `ThinEngine.createDynamicTexture` + `ThinTexture` wrapper.
 *
 *  The texture is immediately sampleable (reads as transparent black until the
 *  first update). It is context-restore-safe: the most recent source pushed via
 *  {@link updateDynamicTexture} is replayed into the fresh handle on
 *  `webglcontextrestored` (and re-blanked if no update happened yet), unless
 *  the engine is host-owned (`createHostOwnedGLEngine`).
 *
 *  @param engine - The engine to create GL resources on.
 *  @param width - Texture width in texels (clamped to ≥ 1).
 *  @param height - Texture height in texels (clamped to ≥ 1).
 *  @param options - The shared {@link GLTextureOptions}. `invertY` /
 *   `premultiplyAlpha` become the defaults of every {@link updateDynamicTexture}
 *   call that omits them. For mipmaps, call `generateTextureMipMaps` once; every
 *   later update rebuilds the chain.
 *  @returns The new {@link GLTexture}. */
export function createDynamicTexture(engine: GLEngineContext, width: number, height: number, options?: GLTextureOptions): GLTexture {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    const opts = options ?? {};
    const { invertY = false, premultiplyAlpha = false } = opts;

    const upload = (target: GLEngineContext): void => {
        bindTextureForUpload(target, tex.handle);
        const src = tex._dynSource;
        if (src !== null && src !== undefined) {
            setUnpackState(target, tex._invertY ?? invertY, tex._premultiplyAlpha ?? premultiplyAlpha);
            target.gl.texImage2D(TEXTURE_2D, 0, RGBA, RGBA, UNSIGNED_BYTE, src);
            // `texImage2D(source)` resizes the GL storage to the source size.
            setTexImageSourceSize(tex, src);
        } else {
            setUnpackState(target, false, false);
            target.gl.texImage2D(TEXTURE_2D, 0, RGBA8, w, h, 0, RGBA, UNSIGNED_BYTE, null);
            tex.width = w;
            tex.height = h;
        }
    };

    const tex = allocateTexture2D(engine, opts, w, h, true, upload);
    upload(engine);
    tex._initializeParameters(engine);
    engine._textures.add(tex);
    return tex;
}

/** Push 2D pixels into a {@link createDynamicTexture} texture from a canvas /
 *  `OffscreenCanvas` / image / video / `ImageBitmap` / `ImageData` source — the
 *  WebGL counterpart of Babylon's `ThinEngine.updateDynamicTexture`. The source
 *  is retained on the texture for `webglcontextrestored` unless the engine is
 *  host-owned (`createHostOwnedGLEngine`), and
 *  `tex.width` / `tex.height` follow the source's size (`texImage2D` resizes
 *  the storage). No-op when the context is lost/disposed or the texture is
 *  disposed.
 *
 *  @param tex - A texture created by {@link createDynamicTexture}.
 *  @param source - The 2D pixel source to upload.
 *  @param options - Per-update `invertY` / `premultiplyAlpha`; each defaults to
 *   the texture's creation value (like Babylon's `texture.invertY` fallback),
 *   itself `false` by default. */
export function updateDynamicTexture(tex: GLTexture, source: TexImageSource, options?: GLTextureUpdateOptions): void {
    const engine = tex._engine;
    if (engine._isLost || engine._disposed || tex._disposed) {
        return;
    }
    tex._dynSource = source;
    tex._invertY = options?.invertY;
    tex._premultiplyAlpha = options?.premultiplyAlpha;
    try {
        tex._upload(engine);
    } finally {
        // Also on a throwing upload (e.g. a cross-origin source): a host-owned
        // engine never replays, so it must not keep the source alive.
        if (engine._noRestore) {
            tex._dynSource = null;
        }
    }
}

/** Forget the source a dynamic texture retained for context-restore replay.
 *  The current GPU pixels are kept (no re-upload), but the source reference is
 *  dropped so it can be garbage-collected — and a subsequent
 *  `webglcontextrestored` will re-blank the texture instead of replaying. Use
 *  after the final {@link updateDynamicTexture} once the source (e.g. a large
 *  atlas canvas) is no longer needed. No-op on a non-dynamic texture. No GL
 *  call is made.
 *
 *  @param tex - A texture created by {@link createDynamicTexture}. */
export function clearDynamicTextureSource(tex: GLTexture): void {
    tex._dynSource = null;
}
