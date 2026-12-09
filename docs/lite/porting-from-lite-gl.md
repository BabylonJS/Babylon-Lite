# Porting from Lite-GL to Lite

`@babylonjs/lite-gl` (WebGL2) mirrors `@babylonjs/lite` (WebGPU) where the API can carry over. Lite provides portable counterparts, not a WebGL compatibility layer. Keep your application logic and assets, but replace GLSL with WGSL and move immediate GL draws into Lite's surface renderers or frame-graph tasks.

Use the [API parity manifest](../../tests/gl/unit/lite-gl-parity-manifest.json) to look up any Lite-GL root value export. `same` means the same name and a compatible purpose; `drift` means the same name with a porting difference. `renamed` gives the closest differently named Lite operation, which may still require adaptation. `option` points to a Lite descriptor or option instead of an equivalent operation. `n/a` is intentional; `missing` marks a capability with no public equivalent. The [Lite-GL porting guide](../gl/porting-guide.md#same-name-apis-that-differ-from-babylonjslite) describes the GL side of the shared names.

## Engine, surface, and sizing

- Replace `createGLEngine(canvas, opts)` with `await createEngine(canvas, opts)` and `disposeGLEngine` with `disposeEngine`. Translate GL context attributes into Lite device/surface options rather than reusing the GL options object.
- Lite's primary surface is the engine itself. Use `getRenderingCanvas`, `getRenderWidth` / `getRenderHeight`, and `getHardwareScalingLevel` / `setHardwareScalingLevel` on the intended surface.
- `resizeEngine` auto-sizes all layout-backed surfaces using each surface's capped DPR divided by its hardware-scaling level. `resizeSurface` handles one. Unlike GL's `setGLEngineSize`, Lite's `setEngineSize` and `setSurfaceSize` take raw backing-store pixels and **do not divide** by the scaling level. Use explicit sizing for `OffscreenCanvas`.
- Replace context-loss callbacks with `onEngineDeviceLost` (call its returned function to unsubscribe). For supported scenes, sprites, and text, Lite's device-loss recovery is opt-in; its callbacks are not browser `webglcontextrestored` events.

## Render loop

`runRenderLoop(engine, callback)` still registers a callback by identity with delta in milliseconds. Use it to update inputs **before** Lite renders its registered contexts, not to replay GL draw calls. `stopRenderLoop` removes callbacks but does not stop a loop explicitly owned by `startEngine`; use `stopEngine` for that. For manual driving, call `renderFrame(engine, deltaMs)` rather than porting the GL `beginFrame` / `endFrame` pair.

## Effects and uniforms

- For fullscreen effects, use `createEffectWrapper(engine, { fragmentWGSL, bindings, … })`. Replace `applyEffectWrapper` + `drawEffect` with `createEffectRenderer(surface, wrapper)` and `registerEffectRenderer`, or use `createEffectRenderTask` for an offscreen pass. For custom indexed draws, see [`createRenderShader` and `createRenderDrawTask`](architecture/56-render-shader.md).
- Replace `isEffectReady`, `getEffectCompilationError`, and `waitForEffect` with `isEffectWrapperReady`, `getEffectWrapperCompilationError`, and `whenEffectWrapperReady`. The last waits for WGSL module compilation, not a prepared pipeline for every target. Replace `executeWhenCompiled` with work after `await whenEffectWrapperReady(wrapper)`.
- Named `setEffect*` uniform setters take the **wrapper**, not a GL effect. Declare `fields` on the uniform `EffectBindingLayout` in WGSL member order and set `uniformByteLength` to fit. Lite validates names and types rather than silently skipping missing uniforms. Use `setEffectColor4` for `setEffectDirectColor4`, or `setEffectUniforms` to send packed bytes.
- `setEffectTexture(wrapper, nameOrIndex, texture)` stores a declared binding and **throws** on an unknown name; GL binds immediately and ignores an unknown sampler (warning once per effect/name in development). Lite does not accept `null` to unbind. Declare `viewDimension: "3d"` on the texture binding for a volume instead of calling `setEffectTexture3D`.

## Textures

- Lite’s receiver-first updates infer the engine from the resource. For example, use `updateTexture2DFromPixels(texture, data)` and `readTexturePixelsRGBA8(texture, options)`, without passing an engine first.
- **Await `loadTexture2D`.** Lite's `Promise<Texture2D>` resolves after upload; GL returns a transparent 1×1 placeholder immediately and signals completion separately. To preserve GL's ordinary URL defaults, pass `{ invertY: false, addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", mipMaps: false }`. Lite otherwise flips, repeats, and generates mipmaps.
- Use `updateDynamicTexture(texture, source, options)` with an explicitly sized destination. GL resizes to the source and inherits omitted upload flags from creation (normally both false). Lite defaults each update to `invertY: true` and `premultiplyAlpha: false`. Pass the flags explicitly to preserve the GL orientation and alpha treatment.
- Use `createTexture2DFromPixels` / `updateTexture2DFromPixels` for RGBA8 or `createTypedTexture2DFromPixels` / `updateTypedTexture2DFromPixels` for supported typed formats. Use `createTexture2DFromExternalImage` for a supported image source; it is asynchronous. For DOM capture, `createHtmlTexture` / `updateHtmlTexture` use HTML-in-Canvas, not GL's direct canvas/image/video upload.
- Translate GL sampling presets and wrap enums to explicit filters and address modes. `updateTextureSampling(texture, options, engine)` swaps an ordinary pooled sampler; refresh cached consumers by rebinding or rebuilding them. It does not allocate mip levels. For volumes, call `enableTexture3DMipmaps()` and pass `generateMipmaps: true` to `createTexture3DFromPixels`; Lite does not retrofit a volume mip chain.
- Use `isTextureReady` to check availability, not to wait for GPU work or detect device loss. Use `releaseTexture` in place of `disposeTexture` / `disposeTexture3D`; Lite releases one ownership reference. Use `disposeHtmlTexture` for HTML textures.

## Render targets

- GL's `createRenderTarget(engine, width, height, opts)` allocates a framebuffer immediately. Lite's `createRenderTarget({ size: { width, height }, samples: 1, format: "rgba8unorm" })` describes a target whose attachments are built later. Select it on the producing task rather than binding it globally. Choose the descriptor's color format for HDR; use `createTextureRenderTarget` to target an existing texture.
- `resizeRenderTarget(target, width, height, engine?)` supports owned fixed-size targets. Pass the engine for a built target unless it was made with `createResizableRenderTargetTexture`; rebuild consumers that cached the old views. For surface-relative targets, resize their surface instead.
- `await readRenderTargetPixels(target, engine, options)` reads a built offscreen color target into top-down RGBA8, not GL's synchronous, bottom-up, caller-selected format. Resolve multisampled targets first. `presentRenderTarget(surface, target)` returns a blit task to schedule **after** its producers; it does not immediately present and rejects sources owned by another engine.

## Stencil, scissor, and other draw state

- Use a stencil-capable `RenderTargetDescriptor.dFormat` (such as `"depth24plus-stencil8"`) rather than attaching a renderbuffer later. Enable material stencil support with `enableMaterialStencil()` and configure the material's stencil state, including `stencilFront` / `stencilBack` for separate face operations.
- `setEffectScissor(taskOrRenderer, { x, y, width, height })` uses GL-style bottom-left pixels but is **local to the effect** and does not clip the clear. Pass `null` to remove its pixel override; also clear the task's normalized `scissor` if set.
- `setAlphaToCoverage` / `getAlphaToCoverage` operate on a supported Lite material or renderable, not on the engine. Configure each target that needs it and use a multisampled pass. Translate global blend, color mask, cull, and depth toggles into pipeline/attachment settings; account for Lite's reverse-Z default.

## Text and sprites

Fonts, glyph storage, text data, and text layers keep their familiar function names. Create the text renderer on a Lite surface and call `registerTextRenderer(renderer)` before starting the engine. GL registration installs its own `runRenderLoop` draw callback; Lite registration schedules the renderer with the surface and does **not** start the loop. Use `clear: false` for an overlay. Lite's `isTextRendererReady` checks prepared glyph resources, not just linked shaders, and does not prepare a frame for you.

For sprites, replace the immediate `renderSprites` batch with a `createSpriteRenderer(surface, { layers })` backed by atlas layers, then `registerSpriteRenderer`.

## What does not carry over

- No current program, framebuffer, vertex-array object, or global texture-unit binding. Select resources on the pipeline, draw, or task. Do not port the matching bind/unbind, cache reset, or framebuffer validation calls.
- No wrapping a `WebGLTexture` handle or reading directly into a GL pixel-pack buffer. Upload into a Lite-owned texture and use asynchronous readback when you need CPU pixels.
- No public live texture count, GL-style running GPU timing counter (Lite exposes the latest `engine.gpuFrameTimeMs`), or per-texture API for forgetting a captured dynamic upload source. Lite's root entry also has no equivalent of the GL `/native` or `/family` subpath.
