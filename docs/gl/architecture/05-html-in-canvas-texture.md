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
// `renderer` is a `createSpriteRenderer(engine, { …, epsilon: 0 })`; `sprites[i]` draws `overlays[i]`.
let atlas: GLHtmlInCanvasTexture | null = null;
let regions: GLHtmlInCanvasRegion[] = [];

/** Host the overlays in a new atlas, then publish its texture, regions and UVs together. */
async function useSpriteOverlays(): Promise<void> {
    const current = createHtmlInCanvasAtlas(engine, 1024, 1024);
    atlas = current; // so a loss while waiting disposes it
    const next = overlays.map((el, i) => setHtmlInCanvasAtlasElement(current, el, (i % 4) * 256, Math.floor(i / 4) * 256));
    try {
        await whenHtmlInCanvasTextureReady(current);
    } catch {
        useDomOverlays(); // unsupported or never paintable: hand the elements back to the page
        return;
    }
    if (atlas !== current) {
        return; // replaced or disposed while waiting
    }
    regions = next;
    setSpriteRendererTexture(renderer, current);
    regions.forEach((r, i) => Object.assign(sprites[i]!, { uOffset: r.uOffset, vOffset: r.vOffset, uSize: r.uSize, vSize: r.vSize }));
}

/** Disposing returns every element to its original DOM position, so the page renders it again. */
function useDomOverlays(): void {
    if (atlas) {
        disposeHtmlInCanvasTexture(atlas);
        atlas = null;
        regions = [];
    }
}

onContextLost(engine, useDomOverlays);
onContextRestored(engine, () => void useSpriteOverlays());
await useSpriteOverlays();

// Each frame: position the sprites, then
sprites.forEach((sprite, i) => (sprite.isVisible = regions[i]?.isReady === true));
```

The sprites always read the published atlas's regions: each new atlas returns
new region objects (with new UVs), so the example keeps them local until the
atlas is ready and still current, then publishes the region list, the renderer
texture and the sprite UVs in one step. Until then the frame loop keeps reading
the previous (disposed, so not ready) regions and hides the sprites. While an atlas is alive its live
elements stay hosted (inert, not drawn by the page) even during a context loss;
the atlas restores its pixels automatically on `webglcontextrestored`. Keeping
it alive suits fallbacks that use separate DOM; to show the hosted elements
themselves while the context is lost, dispose the atlas on loss and create it
again on restore, as above.

## Internal Architecture

### Texture

`GLHtmlInCanvasTexture` is a `GLTexture` registered in `engine._textures`, so
the engine's existing context-restore replay creates its fresh handle and calls
its `_upload`. Internal fields (all `@internal`): `_regions` (mutable alias of
`regions`), `_host` (the DOM canvas when supported and it is an
`HTMLCanvasElement`, else `null`), `_single`, `_autoUpdate`, `_captureOnce`,
the `_onPaint` / `_onLost` / `_onRestored` listeners, and the shared
`GLTexture` fields `_invertY` / `_premultiplyAlpha` (upload flags) and
`_hasMipMaps` (set from `mipMaps`).

Storage is immutable RGBA8 (`texStorage2D`, levels =
`floor(log2(max(w, h))) + 1` with `mipMaps`, else 1). `_upload` binds through
`bindTextureForUpload`, allocates storage when the size is known, sets
`isReady = true` and applies the creation sampling state
(`setBoundTextureParams`). `isReady` therefore means "storage exists"; content
readiness is per region.

Because `_hasMipMaps` is the shared `GLTexture` field, `updateTextureSamplingPreset`
picks the mipmapped `TRILINEAR` filter for a `mipMaps` texture. Storage is
immutable: calling `generateTextureMipMaps` on a texture created without
`mipMaps` sets `_hasMipMaps` (uploads then regenerate) but there is only one
level to fill, so create the texture with `mipMaps: true` instead.

Sizes are validated before anything is allocated: `createHtmlInCanvasAtlas`
and an explicit `createHtmlInCanvasTexture` size throw `RangeError` unless both
are positive integers up to `caps.maxTextureSize`. A paint-derived size that
exceeds the limit allocates nothing and rejects `"out-of-bounds"`.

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
`ceil(rect.width × canvas.width / contentWidth)` by
`ceil(rect.height × canvas.height / contentHeight)`, where the content box comes from the canvas's
computed style (unrounded; padding and, for `box-sizing: border-box`, borders excluded; transforms
ignored). The canvas bitmap maps to this box, and the element's rounded (possibly zero)
`offsetWidth` / `offsetHeight` is never used. Sizes are `max(1, ceil(extent × (1 − 1e-5)))`:
computed styles serialize lengths to 6 significant digits, so an overshoot below 1e-5 of the extent
is treated as rounding noise and an exact fit does not gain a texel.
A newly inferred size is bounds-checked before its UVs are published, once; later refreshes reuse
them (explicit placements publish in the setter). An atlas region that does not fit (or has a
non-finite size) rejects `"out-of-bounds"`.
`setHtmlInCanvasAtlasElement` throws `RangeError` before any region is added or
changed unless `x` / `y` are non-negative integers and an explicit size is
positive integers that fit. Placing a region (new or moved) clears its previous
failure, retry count and snapshot.

### Hosting (ref-counted, lazily-allocated `WeakMap`s)

- Canvas: the first hosted element saves the raw `content` attribute (null when
  absent — the reflected property reads `"fallback"` then) and sets
  `content = "drawable"`; the last release restores or removes the attribute.
- Element: the first host rejects an element that is, or contains, the
  rendering canvas (it could never move into it), then inserts an empty comment
  placeholder at the element's position (when it has a parent), records
  `inert` and whether `drawable` was present, sets `drawable`, `inert = true`
  and appends the element to the canvas. The last release replaces the
  placeholder with the element (or removes it from the canvas when the
  placeholder was detached), removes the placeholder, restores `inert` and
  removes `drawable` only if it was absent. Placeholders keep each element's
  own position, so siblings return in their original order whatever order they
  were hosted and released in.
- Errors: an element hosted by another canvas, or one containing the canvas,
  throws before the DOM or any opt-in changes; the new region is not kept, and
  `createHtmlInCanvasTexture` disposes its texture before rethrowing. The canvas
  opt-in is taken last.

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
              captureOnce → keep captureElementImage(element), then mark unhosted and unhost
                            (capture unavailable or throwing → stay hosted and tracked;
                             restore throwing → references already released, error logged);
              resolve waiter only if still ready (a hand-back callback that moved
              the region leaves its waiter pending for the new upload)
  on InvalidStateError for a live element:
      canvas or element fails checkVisibility({ visibilityProperty: true }) → reject "not-rendered"
      else ++attempts ≥ 8 → reject "retry-exhausted"
  on a failed captureOnce snapshot replay: no rejection (caller re-captures live)
  any other failure → reject "upload-failed" (cause = browser error)
```

With `_hasMipMaps`, `generateMipmap` runs once after each batch of uploads: one
paint, one `requestHtmlInCanvasTextureUpdate` call, one restore, or one
placement (`requestUpload` reports snapshot uploads to its caller).

### Paint listener (one per texture)

```
onPaint(ev):
  engine lost → return                       // never uploads while lost
  for each hosted region:
     touched = autoUpdate && (no changedElements || some changed c: c === el || el.contains(c))
     skip if error (terminal until the next placement or request)
     skip if isReady && !force && !touched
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
- Live element: no DOM host → reject `"unsupported"`; host it if not hosted,
  `force = true`, `canvas.requestPaint()`.

`setHtmlInCanvasAtlasElement` and `requestHtmlInCanvasTextureUpdate` schedule
with `replay = false`, which first clears the failure, retry count and any
`captureOnce` snapshot — even while the context is lost — so the live element
is captured again; the restore handler uses `replay = true`. Both batch paths
(`requestHtmlInCanvasTextureUpdate` and restore) go through `requestUploads`,
which catches a per-region scheduling failure — such as an element another
canvas took meanwhile — and rejects only that region with `"upload-failed"`
(`cause` = the hosting error); the other regions continue and mipmaps are
regenerated once for the successful uploads. A placement
(`setHtmlInCanvasAtlasElement`) still throws that error to the caller, except
when hosting is deferred during a hand-back (below).

## State Machine / Lifecycle

Region readiness (`whenHtmlInCanvasTextureReady` per region):

| Condition                     | Result                                   |
| ----------------------------- | ---------------------------------------- |
| texture disposed              | reject `"disposed"`                      |
| `source` not in the texture   | reject `"disposed"`                      |
| host-owned engine lost        | reject `"context-lost"`                  |
| `_error` set                  | reject with it                           |
| `isReady` and engine not lost | resolve                                  |
| otherwise                     | pending until the next upload or failure |

There is no refresh-completion signal: the next paint is only an upload attempt
and may leave the previous pixels. Readiness reports usable texels, not
completion of a requested refresh. After
`requestHtmlInCanvasTextureUpdate`, a ready region resolves at once with its
previous pixels; a later failure of that refresh only rejects readiness calls
made after it. To swap content atomically, place the new element in a new
region or atlas and wait for that instead.

A failed refresh of a ready region (for example a `captureOnce` re-capture whose
element another canvas now hosts) keeps `isReady` and the previous pixels, but
readiness rejects with that error until the region is placed or requested again.

Without `source`, the texture call waits for every current region
(`Promise.all`); an empty atlas resolves. Removing a region clears its
`isReady`.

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

Hand-back reentrancy: while an element's DOM state is being restored (its
placeholder swap can run custom-element callbacks such as `connectedCallback`),
a re-hosting request for that element (a placement or
`requestHtmlInCanvasTextureUpdate`) is deferred to a microtask, so the old
release finishes first and the new hosting records the restored attributes.
Because the placement has already returned, a hosting conflict found then (for
example another canvas took the element) rejects that region's readiness with
`"upload-failed"` instead of throwing, and `createHtmlInCanvasTexture` does not
dispose its texture: callers that place elements from such callbacks should
await readiness and remove the region or dispose the texture on that error.
Removal unlinks the region before running DOM code, so a callback that places
the element back into the same atlas gets a fresh region. A new region is
registered before its element is hosted (and rolled back if hosting throws), and
it is marked hosted with all references taken before any attribute change or
attachment runs custom-element callbacks. So a callback that removes the region
or disposes its texture during attachment releases that reference itself, and
a refresh requested during attachment reuses it instead of taking a second one.
Batch updates (`requestHtmlInCanvasTextureUpdate`, restore) skip regions that an
earlier entry's callback removed. Hosting checks after each attribute write that its record still
has an owner; if a callback released it (and so already restored the element),
the element is not made inert or moved. If a new placement's hosting throws, the
region is retired and any readiness waiter created meanwhile rejects with
`"upload-failed"` (`cause` = the error), while the placement still throws.

`captureOnce`: after the first successful upload the region keeps an
`ElementImage` (closed on re-capture, removal and disposal; not kept on
host-owned engines), restores the element's DOM state and ignores its paint
changes. The application may hide or detach the element. A restore replays the
snapshot; `requestHtmlInCanvasTextureUpdate` re-hosts and re-captures, also
when requested during a loss. If `captureElementImage` is missing or throws,
the element stays hosted and tracked as without `captureOnce`.

Disposal: the texture's `_disposed` field is an accessor. `disposeTexture` and
`disposeGLEngine` (in any state, including during a context loss) mark a
registered texture disposed by writing it, and the setter synchronously rejects
pending readiness (`"disposed"`), releases every region (DOM restored, snapshots
closed) and detaches the listeners. Engine teardown therefore restores the DOM
without any paint or animation frame, and without HTML-in-Canvas code in
`context.ts`. The release never throws: listeners are detached first, each
region is released on its own, and a failing DOM restore (for example a custom
element whose attribute callback throws) is reported with `console.error` while
the remaining regions, the canvas opt-in and — in `disposeGLEngine` — the other
textures and GPU resources are still released.
`disposeHtmlInCanvasTexture` performs the same release explicitly and then
calls `disposeTexture`; use it to dispose the texture itself.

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
- Both presets keep Babylon's alpha factors (`ONE, ONE`): destination alpha
  becomes `srcA + dstA`, not source-over `srcA + dstA × (1 − srcA)`. Where
  translucent sprites overlap on a transparent canvas, alpha over-accumulates
  (two 50 % layers write 1.0 instead of 0.75), so the page behind shows
  through less. Colour is unaffected, and an opaque canvas (`alpha: false`)
  ignores it. When overlapping translucent overlays must composite exactly,
  avoid the overlap or draw them with your own effect using `setBlendState`
  with `srcAlpha: ONE, dstAlpha: ONE_MINUS_SRC_ALPHA`.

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
- **Atlas regions are not isolated by filtering.** Regions are packed edge to
  edge with exact UVs, so a scaled sprite sampled with `LINEAR` can blend in the
  neighbouring region's edge texels, and whole-atlas mipmaps mix neighbours at
  coarser levels. When strict isolation matters, leave padding between regions
  (and keep content edges extruded or transparent), use `NEAREST` without
  mipmaps for 1:1 drawing, or use separate textures.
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
  disposal, synchronous engine disposal (pending and ready, no paint), `unsupported`, loss/restore
  re-upload with a fresh pending promise, host-owned `context-lost`,
  `captureOnce` snapshot replay and re-capture, atlas offsets/UVs and
  change-filtered re-upload, bounds, source rects + mipmaps, ElementImage
  sources; sibling order for every hosting and release order, rejecting a
  canvas-containing source without DOM changes, engine disposal during a loss
  (no paint or frame), a mixed atlas whose region cannot be re-hosted on restore, re-capture requested during a loss, `captureOnce` without a
  snapshot, size/position validation, terminal failures, removed-source waits,
  shared mipmap state and one mip regeneration per snapshot batch; crop scaling
  by the canvas content box (padding, `box-sizing`), and inferred UVs published once.
- `tests/gl/integration/html-in-canvas.spec.ts` + `lab/gl/html-in-canvas-test.html`
  (Chrome 157+; skipped only when an independent capability probe finds no
  HTML-in-Canvas support, and `isHtmlInCanvasSupported` must agree with it): corner pixels and orientation drawn
  through `createSpriteRenderer`, `invertY` / `premultiplyAlpha`, `autoUpdate`,
  manual update, `WEBGL_lose_context` loss/restore, `captureOnce` replay, atlas
  with independent region updates, `visibility:hidden` rejection, and a full
  border-box crop matching the default size on a padded canvas (both `box-sizing` values).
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
