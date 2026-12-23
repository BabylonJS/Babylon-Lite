# @babylonjs/lite-gl

A tiny, **function-based, tree-shakeable WebGL2 micro-engine** for fullscreen
shader effects, sprites and dynamic textures — the WebGL counterpart of
[`@babylonjs/lite`](https://github.com/BabylonJS/Babylon-Lite). No classes, no
scene graph: you call plain functions against an opaque `GLEngineContext`, so a
bundler keeps only what you import.

It is a focused subset of Babylon.js' rendering primitives, validated to render
**near-identically** (within ±1–2 LSB ANGLE / SwiftShader codegen noise) to
Babylon's `ThinEngine` / `EffectRenderer` / `SpriteRenderer` / `HtmlElementTexture`
path — every feature has a side-by-side parity scene in `tests/gl/parity/`. Swapping `@babylonjs/core` for lite-gl
typically shrinks an effect's shipped bundle **~10–16×** (≈4–6 KB gzip vs
≈40–80 KB).

> **WebGL2 only.** The context is created with `canvas.getContext("webgl2")`.

## Install

```bash
npm install @babylonjs/lite-gl
```

## Quick start — an animated fullscreen effect

```ts
import { createGLEngine, createEffectWrapper, applyEffectWrapper, drawEffect, setViewport, setEffectFloat, runRenderLoop, resizeGLEngine } from "@babylonjs/lite-gl";

const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
const engine = createGLEngine(canvas, { alpha: false });

// The wrapper compiles + owns the effect. `vertexSource` defaults to a built-in
// fullscreen-quad shader (exposing a `vUv` varying), so only `fragmentSource`
// is required.
const wrapper = createEffectWrapper(engine, {
    name: "gradient",
    fragmentSource: `#version 300 es
        precision highp float;
        in vec2 vUv;
        out vec4 glFragColor;
        uniform float uTime;
        void main() {
            glFragColor = vec4(0.5 + 0.5 * cos(uTime + vUv.xyx + vec3(0.0, 2.0, 4.0)), 1.0);
        }`,
    uniformNames: ["uTime"],
});

const start = performance.now();
runRenderLoop(engine, () => {
    resizeGLEngine(engine);
    setViewport(engine);
    // false (and nothing bound) until the shaders finish compiling asynchronously
    if (!applyEffectWrapper(wrapper)) return;
    setEffectFloat(wrapper.effect, "uTime", (performance.now() - start) / 1000);
    drawEffect(engine);
});
```

## Effect readiness and errors

`createEffect` / `createEffectWrapper` submit compilation and linking without
querying their results. With `KHR_parallel_shader_compile`, readiness checks
poll completion before inspecting link status. Shader status and info logs are
queried only after link failure, avoiding premature compilation stalls.
Without the extension, checking link status can block.

Manual polling stays available: call `isEffectReady(effect)` in your
render loop and inspect `getEffectCompilationError(effect)` when it
returns false. The error accessor also polls once; `null` means no failure has
been recorded, not necessarily that the effect is ready. Errors include the
program log and failing shader stages' logs and are logged once. Neither this
accessor nor `executeWhenCompiled` starts automatic polling.

To wait before starting a render loop, opt into the tree-shakeable helper:

```ts
import { waitForEffect } from "@babylonjs/lite-gl";

const controller = new AbortController();
try {
    await waitForEffect(wrapper.effect, { signal: controller.signal });
    // The effect is finalized; rendering can now start.
} catch (error) {
    console.error("Effect could not become ready:", error);
}
```

The helper polls once per animation frame without registering a render loop.
It rejects on compile/link/restore failure, context loss, disposal (on the next
poll), or cancellation via `controller.abort()`, and cleans up its frame and
listeners on every exit. Cancelling a wait does not dispose a shared effect.
After context restoration, call it again to wait for the replacement program.
Already ready effects resolve without scheduling a frame; consumers that only
use manual polling ship none of the helper's scheduling code.

**Migration:** shader syntax errors no longer throw synchronously from
`createEffect` or `createEffectWrapper`. Poll `isEffectReady` and inspect
`getEffectCompilationError`, or catch a rejected `waitForEffect` promise instead.
For wrappers, pass `wrapper.effect` to these readiness/error APIs.
Shader/program allocation failures still throw synchronously.

### Upgrading: changes the type checker won't catch

Most of the receiver-first reshape surfaces as compile errors. These changes
still compile but alter behavior, so check them by hand:

- **`applyEffectWrapper(wrapper)` returns `boolean`.** On `false` (still
  compiling, failed, disposed, or context lost) nothing is bound; skip the
  setters and `drawEffect`, or they target whichever program was current
  before. lite-gl deliberately does not clear the program for you, so hosts
  sharing the context keep their GL state.
- **`createHtmlElementTexture` defaults to linear filtering without mips**
  (previously TRILINEAR + mips). Restore the old sampling with
  `{ ...getSamplingModeFilters(GLSamplingMode.TRILINEAR, true) }` and call
  `generateTextureMipMaps(tex)`.
- **`updateHtmlElementTexture`'s `invertY` is the raw `UNPACK_FLIP_Y`, video
  included.** Babylon flips video with `!invertY`; port those calls as
  `{ invertY: !invertY }`.

## Entry points

The entire WebGL2 API is available from the `@babylonjs/lite-gl` entry:
engine + render loop, effects & uniform setters, textures (incl. float / HDR +
dynamic), the `EffectWrapper` fullscreen-quad renderer, render targets, meshes /
vertex-index buffers + instancing, depth / stencil / color-mask / clear, scissor,
blend modes, the sprite renderer, and HTML-element textures. The package is
`sideEffects: false`, so a bundler tree-shakes away whichever features you don't
use. A separate, **experimental and temporary** `@babylonjs/lite-gl/native` entry targets Babylon Native (see
[below](#babylon-native-babylonjslite-glnative)); the two entries share no
modules, so importing one never bundles the other. The type-only
`@babylonjs/lite-gl/family` entry describes the operations both backends share,
so code can be written once for either backend
([below](#shared-code-for-both-backends-babylonjslite-glfamily)).

### Core API (`@babylonjs/lite-gl`)

- **Engine / lifecycle** — `createGLEngine`, `disposeGLEngine`, `resizeGLEngine`,
  `getRenderWidth`, `getRenderHeight`, `get/setHardwareScalingLevel`,
  `getRenderingCanvas`, and `on/offContextLost` + `on/offContextRestored`
  (context-loss is handled: effects and textures are rebuilt on restore;
  `createHostOwnedGLEngine` opts out for hosts that recreate everything themselves).
- **Render loop** — `runRenderLoop`, `stopRenderLoop`, plus `beginFrame` /
  `endFrame` for hosts that drive their own frame.
- **GPU frame timing (optional)** — `captureGPUFrameTime`,
  `getGPUFrameTimeCounter` (`EXT_disjoint_timer_query_webgl2`; ≙ Babylon's
  `ThinEngine` APIs, tree-shaken unless imported).
- **Effects** — `createEffect`, `isEffectReady`, `getEffectCompilationError`,
  `executeWhenCompiled`, `waitForEffect` (optional cancellable readiness promise),
  `useEffect`, `disposeEffect`, and the cached uniform setters
  `setEffectFloat` / `…Float2` / `…Float3` / `…Float4` / `…Int` /
  `…Color3` / `…Color4` / `…Texture`.
- **Fullscreen renderer** — `createEffectWrapper`, `applyEffectWrapper`,
  `drawEffect`, `setViewport`, `disposeEffectWrapper`. A wrapper always holds an
  effect (there is no `setEffectWrapper`); `applyEffectWrapper` returns `false`
  and binds nothing until that effect is ready, so skip the frame's setters and
  draw on `false`. `drawEffect` lazily creates and binds the shared quad itself,
  so an existing effect can be drawn fullscreen without a wrapper:
  `isEffectReady` → `useEffect` → setters → `drawEffect`.
- **Textures** — `createRawTexture` (typed-array upload, LDR byte formats),
  `createTextureFromSource` (single upload from already-decoded bitmaps/canvases/images),
  `createTexture3DFromPixels` + `setEffectTexture3D` (optional native RGBA8
  LUT volumes with trilinear sampling and zero 2D-only bundle cost),
  `createFloatTexture` (float / half-float HDR opt-in), `generateTextureMipMaps`,
  `loadTexture2D` (async URL upload with a 1×1 placeholder), `bindTexture`,
  `disposeTexture`, `isTextureReady`, plus `updateRawTexture`,
  `updateTextureSamplingMode` (raw filters), `updateTextureSamplingPreset`
  (Babylon preset + `generateMipMaps`), `updateTextureWrapMode`, `setTextureAnisotropy` (opt-in anisotropic filtering), `createTextureFromHandle`. Every texture creator
  takes the same `GLTextureOptions` (`invertY`, `premultiplyAlpha`, filters /
  wraps). Babylon-style `GLSamplingMode` presets resolve to filters via the
  opt-in `getSamplingModeFilters`; `generateTextureMipMaps` builds the chain
  and keeps it current on every later upload and context restore.
- **Dynamic textures** — `createDynamicTexture`, `updateDynamicTexture`,
  `clearDynamicTextureSource` (the retained source is replayed on context-restore).
  `updateRawTexture` / `updateDynamicTexture` / `updateHtmlElementTexture` take
  optional `GLTextureUpdateOptions` (`invertY`, `premultiplyAlpha`).
- **HTML-in-Canvas textures (optional)** — `isHtmlInCanvasSupported`,
  `createHtmlInCanvasTexture`, `createHtmlInCanvasAtlas`,
  `setHtmlInCanvasAtlasElement` / `removeHtmlInCanvasAtlasElement`,
  `requestHtmlInCanvasTextureUpdate`, `whenHtmlInCanvasTextureReady`,
  `disposeHtmlInCanvasTexture`: live DOM elements rasterised by the browser
  (WICG `texElementSubImage2D`, Chrome / Edge 157+), packed into atlases whose
  regions draw as sprites. Tree-shaken unless imported. See
  [HTML-in-Canvas textures](#html-in-canvas-textures).
- **Render targets** — `createRenderTarget` (RGBA8 FBO, or single/two-channel
  `R8` / `RG8` via `format: gl.RED` / `gl.RG`, with a sampleable color
  `GLTexture` + optional depth / stencil renderbuffer), `createFloatRenderTarget`
  (float / half-float HDR opt-in), `bindRenderTarget` (cached) /
  `restoreDefaultFramebuffer` (back to the canvas), `resizeRenderTarget`,
  `generateRenderTargetMipMaps`, `readRenderTargetPixels` (CPU readback; the
  optional `{ x, y, width, height, into, format }` defaults to the whole target,
  and `format` reads `RED` / `RG` targets tightly packed),
  `readRenderTargetPixelsToBuffer` (same, into a `PIXEL_PACK_BUFFER` at a byte
  `offset`), `disposeRenderTarget`.
- **Meshes / buffers** — `createVertexBuffer`, `updateVertexBuffer`,
  `createIndexBuffer`, `bindAttributes` (or `bindAttributesCached` to elide unchanged
  pointers and divisors when rebinding every draw), `drawIndexed` (optionally instanced),
  `drawTriangles(engine, vertexCount, vertexStart = 0)` (consecutive vertices, no index buffer), `disposeBuffer`.
- **Depth / stencil / scissor** — `setDepthState`, `setStencilState`,
  `setStencilOpSeparate` (independent front/back operations), `setCullState`,
  `setColorMask`, `clearEngine`; `setScissor`, `disableScissor`; opt-in
  `setDepthBias` (polygon offset, Babylon's `material.zOffset` / `zOffsetUnits`;
  `docs/gl/architecture/06-depth-bias.md`).
- **Blend** — `setBlendMode` + `GLBlendMode` (`DISABLE` / `ADD` / `ALPHA` /
  `PREMULTIPLIED`), matching Babylon's `setAlphaMode` parameters.
- **Text (Slug)** — analytic, resolution-independent glyph rendering, the WebGL2
  counterpart of Lite's `TextRenderer`: `loadFont` / `createFontFromBuffer`,
  `createDefaultTextData` / `updateDefaultTextData` / `disposeDefaultTextData`
  (shape + extract + pack in one call), or `createGlyphStorage` + `createTextData`
  / `updateTextData` / `disposeTextData` to drive your own layout;
  `createTextLayer` / `setTextLayerPosition`, `createTextRenderer`,
  `registerTextRenderer` / `unregisterTextRenderer` / `renderText` /
  `isTextRendererReady`, and the optional synthetic-weight setter
  `setFontWeightOffset` (its shader is only bundled when you import it). Text uses `text-shaper` for shaping; it is a dependency, not bundled by
  consumers that never import the text API. See [Text](#text-slug) below.

### Text (Slug)

```ts
import { createGLEngine, loadFont, createDefaultTextData, createTextLayer, createTextRenderer, registerTextRenderer } from "@babylonjs/lite-gl";

const engine = createGLEngine(canvas);
const font = await loadFont("/fonts/Inter-Regular.ttf");
const data = createDefaultTextData(font, 48, "Hello, WebGL2", [1, 1, 1, 1]);
const layer = createTextLayer(data, { positionPx: { x: 24, y: 80 } });
const renderer = createTextRenderer(engine, { layers: [layer], clearValue: { r: 0.1, g: 0.1, b: 0.12 } });
registerTextRenderer(renderer); // draws every frame; unregisterTextRenderer to stop
```

Glyph outlines are stored as quadratic curves in a float texture with a spatial
band index in an `rg32uint` texture; the fragment shader resolves analytic
coverage per pixel, so text stays sharp at any scale or rotation. The text data
(and its glyph storage) is borrowed by layers and renderers — dispose it
yourself with `disposeDefaultTextData` / `disposeTextData`. One glyph storage
can be drawn by a single engine only. Text is blended as premultiplied
source-over, with no depth test.

### Already-decoded textures

```ts
import { createTextureFromSource, disposeTexture } from "@babylonjs/lite-gl";

const texture = createTextureFromSource(engine, bitmap);
// One texImage2D upload, linear filtering and clamp-to-edge by default.
// Later, release the GPU resource:
disposeTexture(texture);
```

The factory accepts `TexImageSource` (including `ImageBitmap`, `ImageData`,
canvas/offscreen canvas, decoded images, video and video frames), derives the
intrinsic size, and performs no placeholder or blank allocation first.
Video elements must have a decoded current frame (`readyState >= 2`,
`HAVE_CURRENT_DATA`), not just metadata with positive dimensions. A retained
video that loses its current frame restores as transparent black with a logged
error, like other unusable retained sources.
`GLTextureSourceOptions` configures filtering/wrapping and unpack flags.
For `ImageBitmap`, WebGL ignores unpack flip/premultiplication; choose those
settings during decoding instead. Convert SVG or density-selected (`srcset`)
images to an `ImageBitmap` first, since WebGL may upload them at a size other
than their natural size.

Sources are retained for automatic context restoration by default, so keep
retained bitmaps/frames open while their texture is live. Pass
`{ retainSource: false }` when your application owns recovery: the source
reference is dropped after upload and can be closed, but context restoration
produces a ready, transparent-black texture at the original size. Recreate
the texture after restore (for example from `onContextRestored`) to recover its
content. Mutable retained sources replay their current pixels and intrinsic
size. If a retained source was closed anyway, restore logs an error and falls
back to transparent black for that texture only. Mipmaps requested with
`generateTextureMipMaps` are rebuilt after the restored upload. No source is
closed by lite-gl.

### HTML-in-Canvas textures

```ts
import { createHtmlInCanvasAtlas, setHtmlInCanvasAtlasElement, whenHtmlInCanvasTextureReady, createSpriteRenderer } from "@babylonjs/lite-gl";

const atlas = createHtmlInCanvasAtlas(engine, 1024, 512);
const region = setHtmlInCanvasAtlasElement(atlas, cardElement, 0, 0); // hosted under the engine canvas
await whenHtmlInCanvasTextureReady(atlas); // rejects (with a `code`) when unsupported or never paintable
const sprites = createSpriteRenderer(engine, { capacity: 64, texture: atlas, epsilon: 0 });
// Each sprite copies the region's uOffset / vOffset / uSize / vSize.
```

Elements upload inside the canvas `paint` event, so keep the engine canvas
rendered (transparent, not `display:none` / `visibility:hidden`). By default
the texture follows DOM changes (`autoUpdate`); only the changed region is
re-uploaded. After a context loss the pixels are re-captured automatically, and
a fresh `whenHtmlInCanvasTextureReady` call waits for them. The default
straight-alpha texels drawn with `GLBlendMode.ALPHA` need the default
`premultipliedAlpha: true` canvas. Full specification:
`docs/gl/architecture/05-html-in-canvas-texture.md`.

### Babylon Native (`@babylonjs/lite-gl/native`)

> **Experimental and temporary.** This backend is a temporary implementation
> for evaluation, not a stable API or a long-term backend commitment. Its API
> and implementation may change, be replaced, or be removed.

The same function-based style, encoded into the Babylon Native engine protocol
(protocol 9) instead of a `WebGL2RenderingContext`. The native runtime is read
only when `createNativeEngine()` is called, never at import time. For the
operations it implements, the entry uses the web entry's `GL*` type names and
options; `NativeGLFamily` records where its signatures are narrower than the
web backend's. Engine creation, frames, and borrowed host textures are
native-specific.

```ts
import { createNativeEngine, beginFrame, endFrame, createEffect, setEffectFloat, createVertexBuffer, createIndexBuffer, createMeshVao, drawMesh } from "@babylonjs/lite-gl/native";

const engine = createNativeEngine();
const effect = createEffect(engine, { name: "gradient", vertexSource, fragmentSource, attributeNames: ["position"], uniformNames: ["uTime"], samplerNames: [] });
const vertices = createVertexBuffer(engine, new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]));
const indices = createIndexBuffer(engine, new Uint16Array([0, 1, 2, 0, 2, 3]));
const quad = createMeshVao(engine, [{ buffer: vertices, attributes: [{ name: "position", size: 2, divisor: 0 }] }], indices, effect);

beginFrame(engine);
setEffectFloat(effect, "uTime", time);
drawMesh(quad);
endFrame(engine);
```

- **Engine / frames** — `createNativeEngine`, `disposeNativeEngine`,
  `beginFrame` / `endFrame` (`endFrame` submits the remaining commands),
  `getRenderWidth`, `getRenderHeight` (native output size),
  `getCurrentRenderTarget`, and `engine.caps.maxTextureSize`.
- **Effects** — `createEffect` (accepts Lite GL `#version 300 es` sources;
  uniform setters affect only declared names),
  `useEffect`, `isEffectReady`, `getEffectCompilationError` (always `null`:
  compilation errors throw from `createEffect`), `disposeEffect`,
  and the cached setters `setEffectFloat` / `…Float2` / `…Float3` / `…Float4` /
  `…Int` / `…Matrix` / `…FloatArray` / `…FloatArray2` / `…FloatArray3` /
  `…FloatArray4` / `…Texture`.
- **Geometry** — `createVertexBuffer`, `createIndexBuffer`, `createMeshVao`,
  `bindMeshVao`, `drawMesh` (non-instanced: `instanceCount` must be `0`),
  `disposeBuffer`, `disposeMeshVao`. A mesh vertex array owns only itself, so
  several meshes can share one vertex/index buffer.
- **Textures / targets** — `wrapNativeTexture` (borrows host storage),
  `createRawTexture` (owns sampled-only storage; `RGBA` / `UNSIGNED_BYTE` only;
  creating one inside a frame first submits the commands recorded so far, so create raw
  textures before `beginFrame` when the submission count matters), `disposeTexture`
  (owned storage is deleted after the commands already recorded are submitted),
  `createRenderTarget` (`width, height, { colorTexture? }`; not a raw texture), `bindRenderTarget` /
  `restoreDefaultFramebuffer` (also set a full-target viewport), `updateWrappedNativeTexture`
  (replaces a borrowed handle and rebuilds its framebuffers; call it only when the host storage changed;
  if it throws, retry it or restore the host storage before using the texture or its targets),
  `disposeRenderTarget`.
- **State** — `setViewport` (pixel `GLViewport`), `setScissor` (an empty rectangle
  clips everything, as in WebGL), `disableScissor`,
  `setBlendMode`, `clearEngine` (`GLClearOptions`).

The ownership and device-reset contract is documented in
`docs/gl/architecture/03-native-lite-gl.md`.

### Shared code for both backends (`@babylonjs/lite-gl/family`)

The `family` entry is types only and needs no DOM library. `GLOps<F>` describes
every backend-neutral operation over a backend family `F` (`WebGLFamily` from
the web entry, `NativeGLFamily` from the native entry). Shared code names the
operations it uses as a `GLKit`, and each composition root fills the kit with
direct references to one backend's functions, so bundles keep only those
functions:

```ts
import type { GLFamily, GLKit } from "@babylonjs/lite-gl/family";

type QuadOps = "useEffect" | "setEffectTexture" | "drawMesh";
function drawLayer<F extends GLFamily>(gl: GLKit<F, QuadOps>, effect: F["effect"], mesh: F["meshVao"], layer: F["texture"]) {
    gl.useEffect(effect);
    gl.setEffectTexture(effect, "layer", layer);
    gl.drawMesh(mesh);
}

// Browser root; a native root imports the same names from "@babylonjs/lite-gl/native" with NativeGLFamily.
import { useEffect, setEffectTexture, drawMesh, type WebGLFamily } from "@babylonjs/lite-gl";
const webKit: GLKit<WebGLFamily, QuadOps> = { useEffect, setEffectTexture, drawMesh };
```

Each backend keeps its own signatures: for example the native `drawMesh` is
non-instanced and its `setEffectTexture` does not accept `null`. Engine creation
and host interop such as `createGLEngine` or `wrapNativeTexture` are
backend-specific and listed in `WebGLHostOps` / `NativeGLHostOps`. See
`docs/gl/architecture/04-backend-family.md`.

## Demos

Runnable scenes for every feature live in the repo's GL **lab**
(`lab/gl/`) — fullscreen effects, textures, sprites, blend modes,
HTML-element textures and render-to-texture round-trips. The standalone
`/gl/texture-3d-test.html` source test (`lab/gl/src/texture-3d-test.ts`) checks
native 3D texel addressing and trilinear filtering without a gallery demo.

## License

Apache-2.0
