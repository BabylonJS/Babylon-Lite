# Module: HTML-in-Canvas element textures

> Package path: `packages/babylon-lite-gl/src/html-in-canvas-texture.ts`

## Purpose

Rasterise live, styled DOM elements (cards, charts, forms, SVG) straight into a
WebGL2 texture with the WICG
[HTML-in-Canvas](https://github.com/WICG/html-in-canvas) upload
`WebGL2RenderingContext.texElementSubImage2D` (unflagged in Chrome / Edge 157+).
Unlike `createHtmlElementTexture`, which uploads an already-rasterised
`<canvas>` / `<img>` / `<video>`, the browser lays out and paints the element
itself, inside the canvas `paint` event.

Typical use: pack many DOM overlays into one atlas, upload each once (or only
the region that changed), draw them as sprites every frame through
`createSpriteRenderer`, and fall back to DOM positioning when the API is
unavailable or the context is lost. Applications use only public exports — no
raw `gl.*` calls and no `wipeGLStateCache`.

The feature is **opt-in**: the module is reached only through its own exports.
No other module imports it, and it adds no seam to the engine, the texture
registry or the context-loss handlers, so an application that does not import
it ships zero extra bytes (`tests/gl/build/bundle-size.test.ts`).

## Public API Surface

All functions are host operations (`WebGLHostOps`, see
[04-backend-family.md](04-backend-family.md)): they exchange data with DOM
elements.

```ts
/** Snapshot from `HTMLCanvasElement.captureElementImage(element)`; caller-owned. */
export interface GLElementImage {
    close(): void;
}

export type GLHtmlInCanvasErrorCode = "unsupported" | "not-rendered" | "retry-exhausted" | "out-of-bounds" | "upload-failed" | "disposed" | "context-lost";

/** Readiness rejection; `name === "GLHtmlInCanvasError"`, `cause` set for "upload-failed". */
export interface GLHtmlInCanvasError extends Error {
    readonly code: GLHtmlInCanvasErrorCode;
}

/** CSS pixels relative to the element's border box; negative x/y + larger size = outsets. */
export interface GLHtmlInCanvasSourceRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface GLHtmlInCanvasRegionOptions {
    width?: number; // texels; with `height`, otherwise the default size at first paint
    height?: number;
    sourceRect?: GLHtmlInCanvasSourceRect;
}

export interface GLHtmlInCanvasAtlasOptions extends Pick<GLTextureOptions, "invertY" | "premultiplyAlpha" | "minFilter" | "magFilter" | "wrapS" | "wrapT"> {
    autoUpdate?: boolean; // default true
    mipMaps?: boolean; // default false; default minFilter becomes LINEAR_MIPMAP_LINEAR
    captureOnce?: boolean; // default false
}

export interface GLHtmlInCanvasTextureOptions extends GLHtmlInCanvasAtlasOptions, GLHtmlInCanvasRegionOptions {}

export interface GLHtmlInCanvasRegion {
    readonly source: HTMLElement | GLElementImage;
    x: number; // texel column (upload xoffset)
    y: number; // first texel row (upload yoffset)
    width: number; // texels, 0 until resolved
    height: number;
    uOffset: number; // x / texture width   — GLSprite.uOffset
    vOffset: number; // y / texture height  — GLSprite.vOffset
    uSize: number; // width in texels       — GLSprite.uSize
    vSize: number; // height in texels      — GLSprite.vSize
    isReady: boolean; // region holds valid pixels
}

export interface GLHtmlInCanvasTexture extends GLTexture {
    readonly regions: readonly GLHtmlInCanvasRegion[];
}

export function isHtmlInCanvasSupported(engine: GLEngineContext): boolean;
export function createHtmlInCanvasTexture(engine: GLEngineContext, source: HTMLElement | GLElementImage, options?: GLHtmlInCanvasTextureOptions): GLHtmlInCanvasTexture;
export function createHtmlInCanvasAtlas(engine: GLEngineContext, width: number, height: number, options?: GLHtmlInCanvasAtlasOptions): GLHtmlInCanvasTexture;
export function setHtmlInCanvasAtlasElement(
    atlas: GLHtmlInCanvasTexture,
    source: HTMLElement | GLElementImage,
    x: number,
    y: number,
    options?: GLHtmlInCanvasRegionOptions
): GLHtmlInCanvasRegion;
export function removeHtmlInCanvasAtlasElement(atlas: GLHtmlInCanvasTexture, source: HTMLElement | GLElementImage): void;
export function requestHtmlInCanvasTextureUpdate(tex: GLHtmlInCanvasTexture, source?: HTMLElement | GLElementImage): void;
export function whenHtmlInCanvasTextureReady(tex: GLHtmlInCanvasTexture, source?: HTMLElement | GLElementImage): Promise<void>;
export function disposeHtmlInCanvasTexture(tex: GLHtmlInCanvasTexture): void;
```

Like every lite-gl texture operation after creation, the update / readiness /
dispose functions take the texture alone; it carries its engine.

| Lite (WebGPU) `html-texture.ts` | lite-gl                                                                |
| ------------------------------- | ---------------------------------------------------------------------- |
| `isHtmlInCanvasSupported`       | `isHtmlInCanvasSupported`                                              |
| `createHtmlTexture`             | `createHtmlInCanvasTexture` (+ `createHtmlInCanvasAtlas`)              |
| `requestHtmlTextureUpdate`      | `requestHtmlInCanvasTextureUpdate(tex, source?)`                       |
| `whenHtmlTextureReady`          | `whenHtmlInCanvasTextureReady(tex, source?)`                           |
| `disposeHtmlTexture`            | `disposeHtmlInCanvasTexture`                                           |
| `updateHtmlTexture`             | — (uploads run inside the module's `paint` listener)                   |
| SVG `<foreignObject>` fallback  | — (readiness rejects `"unsupported"`; the app keeps its DOM rendering) |

### Usage: sprite overlays from one atlas

```ts
const atlas = createHtmlInCanvasAtlas(engine, 1024, 1024);
const regions = overlays.map((el, i) => setHtmlInCanvasAtlasElement(atlas, el, (i % 4) * 256, Math.floor(i / 4) * 256));
try {
    await whenHtmlInCanvasTextureReady(atlas);
} catch {
    disposeHtmlInCanvasTexture(atlas); // restores every element to its DOM position
    return useDomOverlays();
}
const renderer = createSpriteRenderer(engine, { capacity: regions.length, texture: atlas, epsilon: 0 });
const sprites = regions.map((r) => ({ position: { x: 0, y: 0, z: 0 }, width: 1, height: 1, angle: 0, uOffset: r.uOffset, vOffset: r.vOffset, uSize: r.uSize, vSize: r.vSize }));
onContextLost(engine, () => {
    useDomOverlays();
    void whenHtmlInCanvasTextureReady(atlas).then(useSpriteOverlays);
});
```

Each frame, position the sprites and set `isVisible = region.isReady`.

## Internal Architecture

### Texture

`GLHtmlInCanvasTexture` is a `GLTexture` registered in `engine._textures`, so
the engine's existing context-restore replay creates its fresh handle and calls
its `_upload`. Internal fields (all `@internal`): `_regions` (mutable alias of
`regions`), `_host` (the DOM canvas when supported and it is an
`HTMLCanvasElement`, else `null`), `_single`, `_autoUpdate`, `_captureOnce`,
`_mipMaps`, the `_onPaint` / `_onLost` / `_onRestored` listeners, and the
shared `_invertY` / `_premultiplyAlpha` upload flags.

Storage is immutable RGBA8 (`texStorage2D`, levels =
`floor(log2(max(w, h))) + 1` with `mipMaps`, else 1). `_upload` binds through
`bindTextureForUpload`, allocates storage when the size is known, sets
`isReady = true` and applies the creation sampling state
(`setBoundTextureParams`). `isReady` therefore means "storage exists"; content
readiness is per region.

A single-element texture (`_single`) without an explicit size has no storage
until the first paint: `getElementImageDefaultSize` throws `InvalidStateError`
before the element's first paint record, so the size is resolved inside the
first successful `paint` event, then `_upload` allocates.

### Region

Plain data per source, plus `@internal` `_tex`, `_rect` (source rect), `_force`
(upload on the next paint regardless of `changedElements`), `_attempts`
(consecutive paints without a paint record), `_hosted`, `_image` (owned
`captureOnce` snapshot), `_error` (terminal failure until the next request) and
`_wait` (lazily created `{ promise, resolve, reject }`). Promises are created
only when `whenHtmlInCanvasTextureReady` is called, so no unobserved rejection
is ever produced.

Size resolution: `getElementImageDefaultSize(source)` returns canvas grid
pixels (CSS px × `canvas.width / clientWidth`, independent of
`devicePixelRatio`). With a `sourceRect` the size is
`ceil(rect × default.width / element.offsetWidth)`. Sizes are `max(1, ceil(…))`.
An atlas region that does not fit rejects `"out-of-bounds"`; an explicit size
that does not fit throws `RangeError` from `setHtmlInCanvasAtlasElement` before
any region is added or changed. Placing a region (new or moved) clears its
previous failure and retry count.

### Hosting (ref-counted, lazily-allocated `WeakMap`s)

- Canvas: the first hosted element saves the raw `content` attribute (null when
  absent — the reflected property reads `"fallback"` then) and sets
  `content = "drawable"`; the last release restores or removes the attribute.
- Element: the first host records `parentNode`, `nextSibling`, `inert` and
  whether `drawable` was present, then sets `drawable`, `inert = true` and
  appends the element to the canvas. The last release reinserts it before its
  original next sibling; when that sibling is itself still hosted (or no longer
  in the parent), it follows that sibling's own saved next sibling until it
  finds a node still in the parent (or appends). Adjacent hosted siblings can
  therefore be released in any order and keep their original order. Without an
  original parent the element is removed from the canvas. The release restores
  `inert` and removes `drawable` only if it was absent. An element hosted by
  another canvas throws before any opt-in is changed; the new region is not
  kept, and `createHtmlInCanvasTexture` disposes its texture before rethrowing.

### Upload

```
upload(tex, region):
  source = region._image ?? region.source
  if region.width == 0: resolve size (see above), place UVs
  region outside the texture → reject "out-of-bounds" (checked on every attempt)
  setUnpackState(engine, invertY, premultiplyAlpha)     // cached pixelStorei
  bindTextureForUpload(engine, tex.handle)              // cached unit-0 bind
  gl.texElementSubImage2D(TEXTURE_2D, 0, region.x, region.y, source,
      { [sx, sy, swidth, sheight from sourceRect,] width: region.width, height: region.height })
  on success: attempts = 0, error = null, isReady = true,
              captureOnce → keep captureElementImage(element), unhost; resolve waiter
  on InvalidStateError for a live element:
      canvas or element fails checkVisibility({ visibilityProperty: true }) → reject "not-rendered"
      else ++attempts ≥ 8 → reject "retry-exhausted"
  on a failed captureOnce snapshot replay: no rejection (caller re-captures live)
  any other failure → reject "upload-failed" (cause = browser error)
```

With `mipMaps`, `generateMipmap` runs once after each batch of uploads.

### Paint listener (one per texture)

```
onPaint(ev):
  tex disposed (engine disposed under it) → release regions ("disposed"), detach listener; return
  engine lost → return                       // never uploads while lost
  for each hosted region:
     touched = autoUpdate && (no changedElements || some changed c: c === el || el.contains(c))
     skip unless touched || (!error && (!isReady || force))
     force = false
     if !upload(): if no error → force = pending = true
  generate mipmaps if anything uploaded
  pending → canvas.requestPaint()            // bounded retry, even with autoUpdate false
```

Chrome fires `paint` even for a `visibility:hidden` / `display:none` canvas
(the uploads then throw), so readiness always settles.

### Scheduling (`requestUpload(tex, region, replay)`)

- Engine lost or disposed → nothing (restore re-requests).
- `ElementImage` source, or `replay` with a retained snapshot → upload now
  (snapshots upload outside `paint`); success ends, a failed snapshot replay
  falls through to a live re-capture.
- Live element: drop any stale snapshot; no DOM host → reject `"unsupported"`;
  host it if not hosted, `force = true`, `canvas.requestPaint()`.

`setHtmlInCanvasAtlasElement` and `requestHtmlInCanvasTextureUpdate` schedule
with `replay = false` (re-capture); the restore handler uses `replay = true`.

## State Machine / Lifecycle

Region readiness (`whenHtmlInCanvasTextureReady` per region):

| Condition                     | Result                                   |
| ----------------------------- | ---------------------------------------- |
| texture disposed              | reject `"disposed"`                      |
| host-owned engine lost        | reject `"context-lost"`                  |
| `isReady` and engine not lost | resolve                                  |
| `_error` set                  | reject with it                           |
| otherwise                     | pending until the next upload or failure |

Without `source`, the texture call waits for every current region
(`Promise.all`); an empty atlas resolves.

Context loss (via `onContextLost` / `onContextRestored`, registered at
creation, removed on dispose):

1. Lost: every region `isReady = false`, attempts reset; on a host-owned
   engine every region rejects `"context-lost"` (it is never restored). A
   readiness call made while lost — even from an earlier-registered
   `onContextLost` callback — returns a pending promise.
2. Restored: the engine replays `_upload` (new handle, storage, sampling
   state). The module then re-requests every non-failed region with
   `replay = true`: snapshots (ElementImage sources, `captureOnce` captures)
   re-upload immediately; live elements are force-uploaded on the next paint.
   Pending readiness resolves when that upload succeeds. HTML-in-Canvas pixels
   are never retained on the CPU.

`captureOnce`: after the first successful upload the region keeps an
`ElementImage` (closed on re-capture, removal and disposal; not kept on
host-owned engines), restores the element's DOM state and ignores its paint
changes. The application may hide or detach the element. A restore replays the
snapshot; `requestHtmlInCanvasTextureUpdate` re-hosts and re-captures.

Disposal: `disposeHtmlInCanvasTexture` rejects pending readiness
(`"disposed"`), releases every region (DOM restored, snapshots closed),
detaches the listeners and calls `disposeTexture`. It is not gated on
`_disposed`, so it still restores the DOM after `disposeGLEngine` disposed the
texture. If the engine is disposed under a pending upload, the next `paint`
performs the same release. Use it instead of `disposeTexture`.

## Orientation and alpha

- `texElementSubImage2D` captures top-row-first, and `UNPACK_FLIP_Y_WEBGL` /
  `UNPACK_PREMULTIPLY_ALPHA_WEBGL` apply to it (verified in Chrome 158).
  `invertY` / `premultiplyAlpha` set those flags exactly like
  `createHtmlElementTexture`; both default to false. A flip is applied inside
  the region (rows `y … y + height − 1`), not the whole texture.
- With `invertY: false` (default), the element's top row is texel row `y`, so
  `vOffset = y / height` is the element's top. `createSpriteRenderer` samples
  `vOffset` at the sprite's top edge (y-up projection), so regions draw upright
  with the region fields copied as-is. Use `invertY: true` only for consumers
  that expect bottom-row-first texels (then set `GLSprite.invertV`).
- Set `epsilon: 0` on the sprite renderer for 1:1 overlays (the Babylon default
  `0.01` insets UVs and shrinks the quad).
- Without `premultiplyAlpha` the texels are straight alpha. The sprite
  renderer's `GLBlendMode.ALPHA` (`SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE`)
  then writes premultiplied colour into the drawing buffer, so an overlay
  canvas composited over the page needs `premultipliedAlpha: true` (the
  `createGLEngine` default); otherwise semi-transparent edges show a gray
  halo. With `premultiplyAlpha: true`, draw with `GLBlendMode.PREMULTIPLIED`.

## Pitfalls

- **Keep the engine canvas rendered while uploads are pending.** Drawables under
  a `display:none` or `visibility:hidden` canvas get no paint records; readiness
  rejects `"not-rendered"`. Make the canvas transparent instead of hiding it,
  or call `requestHtmlInCanvasTextureUpdate` once it is visible again.
- **Ink overflow is clipped to the border box.** Use `sourceRect` with outsets
  (CSS px, e.g. `{ x: -8, y: -8, width: w + 16, height: h + 16 }`) to include
  `box-shadow` or outlines.
- **Cross-origin content is not painted** (iframes, cross-origin images,
  cross-origin `url()` references) under the spec's privacy rules.
- Hosted elements are `inert` and laid out as canvas children (blockified,
  static position); they receive no input while hosted.
- Region size is fixed once resolved; a larger element is scaled to fit. Remove
  and re-add (or re-create the texture) after a resize.
- Removing or moving a region leaves its old pixels in the atlas.
- An `OffscreenCanvas` engine accepts only `GLElementImage` sources
  (`isHtmlInCanvasSupported` then reports whether snapshot uploads exist); live
  elements reject `"unsupported"`. Snapshots are caller-owned and replayed on
  restore by reference.

## Babylon.js Equivalence Map

Babylon.js has no WebGL HTML-in-Canvas texture. The closest analogs are
Babylon Lite's WebGPU `html-texture.ts` (see table above) and Babylon's
`HtmlElementTexture` (pre-rasterised sources, lite-gl `createHtmlElementTexture`).

## Dependencies

- `context.ts`: `onContextLost` / `offContextLost`, `onContextRestored` /
  `offContextRestored`, `GLEngineContext`.
- `texture.ts`: `bindTextureForUpload`, `setUnpackState`,
  `setBoundTextureParams`, `disposeTexture`, `GLTexture`, `GLTextureOptions`.
- WICG surface declared structurally inside the module (`HicCanvas`, paint
  event, upload signature) — the DOM lib has no types for it and no global
  augmentation is added.

## Test Specification

- `tests/gl/unit/html-in-canvas-texture.test.ts` (mock GL + mock DOM/paint):
  support detection (DOM and OffscreenCanvas), host/element ref-counting and
  exact DOM restoration, cross-canvas rejection without leaked opt-ins,
  first-paint sizing and cached state, retry-then-success with
  `autoUpdate: false`, retry exhaustion then manual retry, `not-rendered`,
  disposal, engine disposal under a pending upload, `unsupported`, loss/restore
  re-upload with a fresh pending promise, host-owned `context-lost`,
  `captureOnce` snapshot replay and re-capture, atlas offsets/UVs and
  change-filtered re-upload, bounds, source rects + mipmaps, ElementImage
  sources.
- `tests/gl/integration/html-in-canvas.spec.ts` + `lab/gl/html-in-canvas-test.html`
  (Chrome 157+, skipped when unsupported): corner pixels and orientation drawn
  through `createSpriteRenderer`, `invertY` / `premultiplyAlpha`, `autoUpdate`,
  manual update, `WEBGL_lose_context` loss/restore, `captureOnce` replay, atlas
  with independent region updates, `visibility:hidden` rejection.
- `tests/gl/build/bundle-size.test.ts`: bundles that do not import the module
  contain none of it; the full module stays within its byte budget.
- `tests/gl/unit/gl-family-conformance.test.ts`: every export is in
  `WebGLHostOps` and the web uber-kit.

## File Manifest

| File                                                                   | Role                   |
| ---------------------------------------------------------------------- | ---------------------- |
| `packages/babylon-lite-gl/src/html-in-canvas-texture.ts`               | Implementation         |
| `packages/babylon-lite-gl/src/index.ts`                                | Named re-exports       |
| `packages/babylon-lite-gl/src/web-family.ts`                           | `WebGLHostOps` members |
| `tests/gl/unit/html-in-canvas-texture.test.ts`                         | Unit tests             |
| `tests/gl/integration/html-in-canvas.spec.ts`                          | Browser tests          |
| `lab/gl/html-in-canvas-test.html`, `lab/gl/src/html-in-canvas-test.ts` | Browser test page      |
