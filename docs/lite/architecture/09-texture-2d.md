# Module: Texture2D + KTX/KTX2 Loaders

> Package paths:
>
> - `packages/babylon-lite/src/texture/texture-2d.ts` — Image-based texture loading
> - `packages/babylon-lite/src/texture/external-image-texture.ts` — Independently-owned texture creation from decoded external images
> - `packages/babylon-lite/src/texture/ktx-loader.ts` — KTX1 compressed texture loading
> - `packages/babylon-lite/src/texture/ktx2-loader.ts` — KTX2/BasisU upload for glTF `KHR_texture_basisu`
> - `packages/babylon-lite/src/texture/compressed-formats.ts` — GL→WebGPU format mapping
> - `packages/babylon-lite/src/texture/mip-count.ts` — Biased mip-count helper for transmission refraction
> - `packages/babylon-lite/src/texture/pixels-texture.ts` — Raw RGBA8 upload, including volumes
> - `packages/babylon-lite/src/texture/texture-3d-mipmaps.ts` — Opt-in volume mipmap generation

## Purpose

Loads textures into WebGPU from four sources:

1. **Image textures** (`loadTexture2D`) — Loads PNG/JPG from URL via `ImageBitmap` → `rgba8unorm` GPU texture with optional mipmap generation.
2. **Decoded external images** (`createTexture2DFromExternalImage`) — Uploads an `ImageBitmap`, `ImageData`, canvas, image, video, or `VideoFrame` into a fresh, independently-owned texture, with optional aspect-preserving downscaling.
3. **KTX1 compressed textures** (`loadKtxTexture2D`) — Loads GPU-compressed textures (ASTC, BC/DXT, ETC2) from KTX1 files with automatic format selection and PNG fallback. Fully tree-shakable: zero bytes if unused.
4. **KTX2/BasisU glTF texture sources** (`uploadKtx2Texture2D`) — Internal dynamic path used by the glTF `KHR_texture_basisu` extension. It loads Babylon's KTX2 decoder lazily, decodes/upload the full mip chain, and remains out of all scenes that do not declare `KHR_texture_basisu`.

Both return the same `Texture2D` interface — callers can't tell whether they got compressed or uncompressed.

### Raw 3D textures

```typescript
interface PixelsTexture3DOptions {
    addressMode?: GPUAddressMode;
    filter?: GPUFilterMode;
    srgb?: boolean;
    generateMipmaps?: boolean;
}
function enableTexture3DMipmaps(): void;
function createTexture3DFromPixels(engine: EngineContext, data: Uint8Array, width: number, height: number, depth: number, options?: PixelsTexture3DOptions): Texture3D;
```

By default the texture has one mip level. Call `enableTexture3DMipmaps()` once before
creating volumes with `generateMipmaps: true`. This is the creation-time counterpart
to lite-gl `generateTexture3DMipMaps`; WebGPU fixes the mip count at allocation.
The enabler alone does not change existing textures or default allocations. Without it
the factory does not include volume-mipmap code.

Mipmapped volumes upload level 0 and allocate `1 + floor(log2(max(width, height, depth)))`
levels. A compute dispatch per level reads a single-level 3D view and writes a disjoint
3D `rgba8unorm` storage view, using 4×4×4 workgroups with a destination bounds check.
Each destination voxel is the volume-weighted average of the source texels intersecting
its footprint; this includes odd-sized edges and applies along X, Y, and Z. For sRGB,
sample through an `rgba8unorm-srgb` view and re-encode only the filtered RGB before
storing to `rgba8unorm`; alpha remains linear. The final sampled sRGB view uses the
same compatible view format across the full chain. Upload and generation are queued
before the factory returns, so later submissions can sample the texture directly.
Mip-level filtering follows `filter` (default `"linear"`).

---

## Public API Surface

### Interfaces

```typescript
export interface Texture2D {
    texture: GPUTexture;
    view: GPUTextureView;
    sampler: GPUSampler;
    width: number;
    height: number;
}

export interface Texture2DOptions {
    /** Generate mipmaps. Default true. */
    mipMaps?: boolean;
    /** Address mode U. Default 'repeat'. */
    addressModeU?: GPUAddressMode;
    /** Address mode V. Default 'repeat'. */
    addressModeV?: GPUAddressMode;
    /** Min filter. Default 'linear'. */
    minFilter?: GPUFilterMode;
    /** Mag filter. Default 'linear'. */
    magFilter?: GPUFilterMode;
    /** Flip Y axis during upload. Default true (matches Babylon.js convention). */
    invertY?: boolean;
    /** Use sRGB format (rgba8unorm-srgb). Enables hardware sRGB→linear on sample.
     *  Use for color/albedo textures in PBR workflows. Default false. */
    srgb?: boolean;
}

export interface ExternalImageTexture2DOptions extends Texture2DOptions {
    /**
     * Downscale images whose larger dimension exceeds this value. The larger
     * output dimension is exactly `maxDimension`; the other is rounded to the
     * nearest positive integer to preserve aspect ratio. Smaller images are
     * never enlarged. Must be a positive integer when provided.
     */
    maxDimension?: number;
}
```

### Functions

```typescript
export async function loadTexture2D(engine: Engine, url: string, opts?: Texture2DOptions): Promise<Texture2D>;

/**
 * Create a fresh Texture2D from an already-decoded WebGPU external-image
 * source. Every invocation allocates a distinct GPUTexture; there is no URL or
 * source-identity cache. The caller retains ownership of `source`, and the
 * function never closes or mutates it.
 *
 * The returned texture owns one resource-pool reference. The caller must call
 * `releaseTexture(texture)` after all material bindings have released it.
 * Decode/resample, source validation, allocation, upload, and mip-generation
 * failures reject the promise; no fallback texture is returned.
 */
export async function createTexture2DFromExternalImage(engine: EngineContext, source: GPUCopyExternalImageSource, options?: ExternalImageTexture2DOptions): Promise<Texture2D>;

/**
 * Load a texture with KTX compressed format auto-selection and fallback.
 * Tries each suffix in priority order, picks the first whose compressed format
 * the GPU supports, fetches and parses the KTX1 file, and uploads compressed
 * mip data. Falls back to loadTexture2D(engine, baseUrl) if none work.
 *
 * Fully tree-shakable: only bundled when explicitly imported.
 */
export async function loadKtxTexture2D(engine: Engine, baseUrl: string, suffixes: string[], opts?: Texture2DOptions): Promise<Texture2D>;

/**
 * Internal glTF KHR_texture_basisu upload path.
 * Not exported from the public barrel; imported only by gltf-ext-basisu.ts.
 */
export async function uploadKtx2Texture2D(engine: EngineContextInternal, buffer: ArrayBuffer, sRGB: boolean): Promise<Texture2D>;

/**
 * Internal KTX2 mip0 decode for ORM composition fallback.
 */
export async function decodeKtx2ImageBitmapFromBuffer(buffer: ArrayBuffer): Promise<ImageBitmap>;
```

### Portable texture operations

Pass the texture first when updating it. Lite-created textures retain their owning engine
internally; an application-authored facade without that ownership must still use the
deprecated engine-first form. Both forms use the same upload defaults and validation.

```typescript
type PixelsTexture2DFormat = "r8unorm" | "rg8unorm" | "rgba8unorm" | "rgba8unorm-srgb" | "r16float" | "rg16float" | "rgba16float" | "r32float" | "rg32float" | "rgba32float";
type PixelsTexture2DData = Uint8Array | Uint16Array | Float32Array;
interface TypedPixelsTexture2DOptions extends PixelsTexture2DOptions {
    format?: PixelsTexture2DFormat;
}
interface PixelsTexture2DUpdateOptions {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    format?: PixelsTexture2DFormat;
}
interface TextureSamplingOptions {
    minFilter?: GPUFilterMode;
    magFilter?: GPUFilterMode;
    mipmapFilter?: GPUMipmapFilterMode;
    addressModeU?: GPUAddressMode;
    addressModeV?: GPUAddressMode;
    addressModeW?: GPUAddressMode;
    maxAnisotropy?: number;
}
function createTypedTexture2DFromPixels(engine: EngineContext, data: PixelsTexture2DData, width: number, height: number, options?: TypedPixelsTexture2DOptions): Texture2D;
function updateTypedTexture2DFromPixels(texture: Texture2D, data: PixelsTexture2DData, options?: PixelsTexture2DUpdateOptions): void;
function updateTexture2DFromPixels(texture: Texture2D, data: Uint8Array, x?: number, y?: number, width?: number, height?: number): void;
function updateTextureRegion(texture: Texture2D, data: ArrayBufferView, region: TextureRegion): void;
function updateDynamicTexture(texture: DynamicTexture2D, source: GPUCopyExternalImageSource, opts?: DynamicTextureUpdateOptions): void;
function updateHtmlTexture(texture: HtmlTexture2D, invertY?: boolean): void;
function requestHtmlTextureUpdate(texture: HtmlTexture2D): void;
function isTextureReady(texture: Texture2D | CubeTexture): boolean;
function updateTextureSampling(texture: Texture2D, options: TextureSamplingOptions, engine: EngineContext): void;
```

`createTypedTexture2DFromPixels` corresponds to lite-gl `createRawTexture` / `createFloatTexture`.
Pass `format` in `TypedPixelsTexture2DOptions`; `srgb` still selects the sRGB variant of RGBA8 and is
incompatible with other channel layouts. Use bytes for unorm, binary16 bit patterns in a
`Uint16Array` for half floats, and `Float32Array` for float32. Rows are packed in storage order,
with 1, 2, or 4 channels multiplied by the element byte size. `queue.writeTexture` does not
require padding to 256 bytes. The allocation has one mip; uploads do not generate or flip mips.
The region updater corresponds to lite-gl `updateRawTexture`; format is inferred from the
allocation unless explicitly checked by the caller, and cannot change. The typed updater takes the
original typed-upload facade. `createTexture2DFromPixels` and its positional
`updateTexture2DFromPixels(texture, data, x?, y?, width?, height?)` remain the lightweight
RGBA8 path; neither imports format dispatch or typed-upload validation. The low-level
`updateTextureRegion` remains available for padded input rows. The recovery seam snapshots the
original byte layout and patches only affected rows before replay on the replacement device.

Float32 textures require WebGPU `float32-filterable` for linear sampling or anisotropy. Without it,
use a custom binding with `sampleType: "unfilterable-float"` and a non-filtering sampler, or `textureLoad`.
The built-in material texture slots expect filterable bindings; choose half float for those slots
when the feature is not available.

`isTextureReady` matches lite-gl `isTextureReady`: a URL loader returns a handle only after its
promise resolves, HTML texture handles remain unready until their first upload, and releasing
the last texture reference makes the handle unready. Replace lite-gl `disposeTexture` with
`releaseTexture` in Lite. Dedicated disposers, such as `disposePrefilteredCubeTexture`, also make
the destroyed facade report not ready. The check covers facade lifetime, not device loss or GPU completion.

`updateTextureSampling` combines lite-gl `updateTextureSamplingMode` and `updateTextureWrapMode`.
`TextureSamplingOptions` accepts `minFilter`, `magFilter`, `mipmapFilter`, `addressModeU/V/W`,
and `maxAnisotropy`. Pass the owning engine, which allows the opt-in helper to look up that
device's pooled sampler without maintaining a reverse index for every texture. Omitted fields
keep their current values. The texture's pooled sampler is
replaced without re-uploading pixels or creating mips. The operation affects that facade only,
not independent clones or other textures sharing the same pooled sampler. WebGPU bind groups
are immutable and have no reverse map to their texture references. New groups and existing groups
already invalidated for another reason read the replacement automatically. For a cached group:

- Effects: call `setEffectTexture(effect, binding, texture)` even if that binding already uses the
  same facade. Both direct effect renderers and effect tasks rebuild the group on the next draw.
- Shader materials: call `setShaderTexture(material, name, texture)` for each affected slot.
  The setter detects the new sampler and marks affected groups for refresh on their next draw,
  without a full material build.
- Other scene materials: call `rebuildMaterial(scene, material)` and await it if asynchronous.
  Repeat per owning scene. For custom bindings or explicit samplers, rebuild the binding or change
  its explicit sampler; setting a facade sampler does not override an explicitly selected sampler.

On device replacement, replaceable render-target facades and clones retain their own pooled
sampler settings, even if the reuse cache was cleared. Other recovered textures restore
their creation-time settings.

Automatic invalidation for arbitrary cached groups would require tracking consumers at bind time
or checking versions during draws, imposing work on applications that never change sampling.
Device recovery of a previously captured texture restores the original sampling options
unless the application reapplies the changes.

### Imports

Imports `Engine` from the engine module (to access `GPUDevice` internally), plus `acquireTexture`/`getOrCreateSampler` from the resource pool.

---

## Internal Architecture

### Default Option Values

| Option         | Default    | Type             |
| -------------- | ---------- | ---------------- |
| `mipMaps`      | `true`     | `boolean`        |
| `addressModeU` | `'repeat'` | `GPUAddressMode` |
| `addressModeV` | `'repeat'` | `GPUAddressMode` |
| `minFilter`    | `'linear'` | `GPUFilterMode`  |
| `magFilter`    | `'linear'` | `GPUFilterMode`  |
| `invertY`      | `true`     | `boolean`        |
| `srgb`         | `false`    | `boolean`        |

### Texture Creation Parameters

```typescript
device.createTexture({
    size: { width, height }, // from ImageBitmap dimensions
    format: srgb ? "rgba8unorm-srgb" : "rgba8unorm",
    mipLevelCount: mipMaps ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
});
```

**Mip level formula:** `Math.floor(Math.log2(Math.max(width, height))) + 1`

Example: 512×256 image → `Math.floor(log2(512)) + 1 = 9 + 1 = 10` mip levels.

### Image Upload

```typescript
device.queue.copyExternalImageToTexture({ source: imageBitmap, flipY: invertY }, { texture }, { width, height });
```

### Decoded External-Image Upload

`createTexture2DFromExternalImage` reads intrinsic dimensions without requiring
DOM constructors:

1. `displayWidth` / `displayHeight` for `VideoFrame`
2. `videoWidth` / `videoHeight` for video elements
3. `naturalWidth` / `naturalHeight` for image elements
4. `width` / `height` for `ImageBitmap`, `ImageData`, and canvas sources

The first complete, positive integer pair wins. A source with no supported size
pair throws `TypeError` before any GPU allocation.

When `maxDimension` is smaller than the source's larger dimension, the helper
creates a temporary resized `ImageBitmap`:

```typescript
const scale = maxDimension / Math.max(sourceWidth, sourceHeight);
const width = sourceWidth >= sourceHeight ? maxDimension : Math.max(1, Math.round(sourceWidth * scale));
const height = sourceHeight >= sourceWidth ? maxDimension : Math.max(1, Math.round(sourceHeight * scale));
const resized = await createImageBitmap(source, {
    resizeWidth: width,
    resizeHeight: height,
    resizeQuality: "high",
    premultiplyAlpha: premultiplyAlpha ? "premultiply" : "none",
    colorSpaceConversion: "none",
});
```

The temporary bitmap is always closed after upload or failure. The original
source is never closed. Without downscaling, the original source is copied
directly, avoiding an intermediate allocation unless opt-in device-lost
recovery is active. Recovery retains a factory-owned `ImageBitmap` copy so the
caller remains free to close its source immediately. The immutable copy is
created before upload and is used for both the initial upload and any recovery,
so mutable canvases and videos cannot replay a later frame. It is closed when
the texture's final ownership reference is released. This works in workers
because `ImageBitmap`, `ImageData`, `OffscreenCanvas`, `VideoFrame`, and
`createImageBitmap` do not require the document DOM.

The texture factory contains no recovery-specific branches, metadata encoding,
or ownership rules. It makes one opaque optional capture call after upload.
The recovery enabler installs that seam and owns copying, metadata capture,
tracking, rebuilding, and release through its own opaque pool hook. Consumers
that do not enable recovery retain none of that implementation.

The destination texture and sampler match `loadTexture2D`: RGBA8 linear or
sRGB format, optional full mip chain, caller-selected filtering/addressing,
explicit `invertY` (default `true`), and explicit premultiplied-alpha handling.
The mipmap module is resolved before opening nested WebGPU `validation` and
`out-of-memory` error scopes. Allocation, upload, mip generation, and sampler
creation then run synchronously inside those scopes, preventing concurrent
calls from interleaving the device-global scope stack. Synchronous platform
exceptions reject unchanged; scoped GPU errors reject with the GPU error as
their cause. The destination is destroyed on either path and no fallback
texture is returned.

#### Minimal Usage

```typescript
import { createTexture2DFromExternalImage, releaseTexture } from "@babylonjs/lite";

const bitmap = await createImageBitmap(blob);
const texture = await createTexture2DFromExternalImage(engine, bitmap, {
    maxDimension: 2048,
    invertY: true,
    srgb: true,
});
bitmap.close(); // source remains caller-owned

material.diffuseTexture = texture;
// After removing it from every material:
releaseTexture(texture);
```

#### Migration from a Custom Image Loader

```typescript
// Before: application code decoded, resized, and uploaded a private texture.
const image = await decodeApplicationImage(imageUrl);
const texture = await createTexture2DFromExternalImage(engine, image, {
    maxDimension: maxTextureSize,
    invertY: true,
    srgb: true,
});

// Keep one Texture2D per independently-owned image. Do not replace this with
// loadTexture2D(imageUrl), whose URL cache intentionally shares.
material.diffuseTexture = texture;

// During teardown, after material references are removed:
releaseTexture(texture);
image.close();
```

### Sampler Configuration

```typescript
device.createSampler({
    addressModeU, // default: 'repeat'
    addressModeV, // default: 'repeat'
    minFilter: opts.minFilter ?? "linear",
    magFilter: opts.magFilter ?? "linear",
    mipmapFilter: mipMaps ? "linear" : "nearest",
    maxAnisotropy: 4,
});
```

### Internal Mipmap Generator

```typescript
async function generateMipmaps(device: GPUDevice, texture: GPUTexture, _width: number, _height: number, mipLevelCount: number): Promise<void>;
```

**Algorithm:**

1. Create an inline WGSL shader module with:
    - **Vertex shader:** Generates a fullscreen triangle from 3 hardcoded vertices
    - **Fragment shader:** Samples source mip level and returns color
2. Create a linear sampler for downsampling
3. Create a render pipeline
4. For each mip level from 1 to `mipLevelCount - 1`:
   a. Create a texture view of the previous level (source)
   b. Create a texture view of the current level (destination)
   c. Create a bind group binding source view + sampler
   d. Begin a render pass targeting the destination view
   e. Draw 3 vertices (fullscreen triangle)
5. Submit the command buffer

**Inline mipmap shader (embedded in function body):**

```wgsl
// Vertex: fullscreen triangle
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  var pos = array<vec2<f32>, 3>(
    vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0)
  );
  return vec4(pos[i], 0.0, 1.0);
}

// Fragment: sample previous mip level
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;

@fragment fn fs(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  return textureSample(src, samp, pos.xy / vec2<f32>(textureDimensions(src)));
}
```

---

## Pipeline Configuration

This module does not create a main rendering pipeline. It only creates a temporary pipeline for mipmap generation:

**Mipmap Generation Pipeline:**

- Vertex: no vertex buffers (fullscreen triangle from vertex_index)
- Fragment: samples source texture, writes to destination mip level
- Color target: `rgba8unorm` (same as texture format)
- No depth/stencil
- Topology: `triangle-list`

---

## Shader Logic

No standalone shader files. The mipmap generation shader is embedded inline (see Internal Architecture above).

**Mipmap downsampling formula:**
Each mip level is generated by rendering a fullscreen triangle that samples the previous level with a linear sampler, producing a 2× downscaled result via hardware bilinear filtering.

---

## State Machine / Lifecycle

```
loadTexture2D(engine, url, opts)
  │
  ├─ 1. Parse options (apply defaults)
  ├─ 2. Fetch image: fetch(url) → blob → createImageBitmap
  ├─ 3. Calculate mip level count from image dimensions
  ├─ 4. Create GPUTexture (rgba8unorm, with mip levels)
  ├─ 5. Upload image data: copyExternalImageToTexture (with flipY)
  ├─ 6. If mipMaps: await generateMipmaps(device, texture, w, h, levels)
  │     ├─ Create shader module (inline WGSL)
  │     ├─ Create sampler (linear)
  │     ├─ Create render pipeline
  │     ├─ For each level 1..N-1:
  │     │   ├─ Create source view (level-1)
  │     │   ├─ Create dest view (level)
  │     │   ├─ Create bind group
  │     │   ├─ Render pass: draw fullscreen triangle
  │     │   └─ End pass
  │     └─ Submit command buffer
  ├─ 7. Create GPUSampler (with anisotropy, mipmap filter)
  └─ 8. Return { texture, view: texture.createView(), sampler, width, height }
```

```
createTexture2DFromExternalImage(engine, source, opts)
  │
  ├─ 1. Validate source dimensions and maxDimension
  ├─ 2. If required, resize to a temporary ImageBitmap (aspect ratio preserved)
  ├─ 3. Create a new GPUTexture (never cached)
  ├─ 4. Upload with explicit flipY / premultipliedAlpha
  ├─ 5. Generate mipmaps when enabled
  ├─ 6. Create/reuse the configured sampler
  ├─ 7. If recovery is active, retain a factory-owned decoded image and settings
  ├─ 8. Acquire one caller-owned resource-pool reference
  ├─ 9. Close any non-retained temporary resized bitmap
  └─ 10. Return a normal Texture2D
```

**Ownership:** `createTexture2DFromExternalImage` acquires one caller-owned
reference. Material bindings acquire and release their own references. The
factory's caller must call `releaseTexture(texture)` after the texture is
detached from all materials. The factory never owns or closes the supplied
source. If device-lost recovery is active, the factory owns a separate retained
bitmap and closes it when the final texture reference is released.

---

## Babylon.js Equivalence Map

| Babylon Lite                                             | Babylon.js                                                 |
| -------------------------------------------------------- | ---------------------------------------------------------- |
| `loadTexture2D(engine, url, opts)`                       | `new Texture(url, scene, ...options)`                      |
| `createTexture2DFromExternalImage(engine, source, opts)` | `new Texture(null, scene)` + private external-image upload |
| `Texture2D` interface                                    | `Texture` class (internal GPU texture + sampler)           |
| `Texture2DOptions.mipMaps`                               | `Texture.noMipmap` (inverted: `mipMaps = !noMipmap`)       |
| `Texture2DOptions.addressModeU`                          | `Texture.wrapU` (enum values differ)                       |
| `Texture2DOptions.addressModeV`                          | `Texture.wrapV`                                            |
| `Texture2DOptions.invertY`                               | `Texture.invertY` (default true in both)                   |
| `maxAnisotropy: 4`                                       | `Texture.anisotropicFilteringLevel` (default 4)            |
| `format: 'rgba8unorm'`                                   | Standard RGBA format for loaded images                     |
| `generateMipmaps()` (render-based)                       | `Engine.generateMipmaps()` (may use compute or render)     |
| `releaseTexture(texture)`                                | `Texture.dispose()` for explicit cleanup                   |

---

## Dependencies

- `texture/compressed-formats.ts` — GL internal format → WebGPU format map (imported only by ktx-loader)
- `resource/gpu-pool.ts` — `acquireTexture`, `getOrCreateSampler`
- WebGPU API types (GPUDevice, GPUTexture, GPUSampler, etc.)
- Platform APIs: `fetch`, `createImageBitmap`; decoded-image creation and resizing remain worker-compatible and do not require `document`

---

## KTX1 Compressed Texture Loading

### Supported Formats

| Format Family   | GL Hex Range  | WebGPU Format     | Device Feature             |
| --------------- | ------------- | ----------------- | -------------------------- |
| BC / S3TC / DXT | 0x83F0–0x8E8D | bc1..bc7          | `texture-compression-bc`   |
| ETC2 / EAC      | 0x9270–0x9279 | etc2/eac          | `texture-compression-etc2` |
| ASTC 4×4–12×12  | 0x93B0–0x93DD | astc-NxM          | `texture-compression-astc` |
| PVRTC           | —             | _(not in WebGPU)_ | —                          |

### KTX1 Binary Format (64-byte header)

```
Offset  Size  Field
 0      12    Magic: «KTX 11»\r\n\x1A\n
12       4    endianness (0x04030201 = little-endian)
16       4    glType (0 = compressed)
24       4    glFormat (0 = compressed)
28       4    glInternalFormat → lookup in compressed-formats.ts
36       4    pixelWidth
40       4    pixelHeight
56       4    numberOfMipmapLevels
60       4    bytesOfKeyValueData
```

After header + key/value metadata, mip levels are stored largest-first:

- `uint32 imageSize` + `imageData[imageSize]` + padding to 4-byte alignment

### `loadKtxTexture2D` Flow

```
loadKtxTexture2D(engine, "grid.png", ["-astc.ktx", "-dxt.ktx", "-etc2.ktx"])
  ├─ For each suffix: check device.features.has(requiredFeature)
  ├─ For each supported suffix (try all, not just first):
  │   ├─ Rewrite URL: "grid.png" → "grid-dxt.ktx"
  │   ├─ fetch → ArrayBuffer → parseKtx1 → uploadCompressed
  │   └─ On success: return Texture2D
  │   └─ On failure: warn, try next suffix
  └─ Fallback: loadTexture2D(engine, "grid.png")
```

### Tree-Shaking

`loadKtxTexture2D` lives in `ktx-loader.ts` which statically imports `compressed-formats.ts`.
If a scene never imports `loadKtxTexture2D`, both modules are fully tree-shaken to 0 bytes.
`loadTexture2D` is NOT modified — zero bleed into non-KTX scenes.

---

## KTX2 / `KHR_texture_basisu` Loading

KTX2 support is intentionally **not** a public direct texture API today. It is scoped to glTF assets that declare `KHR_texture_basisu`, keeping the decoder glue and texture upload path out of every non-KTX2 scene.

### Runtime Flow

```
loadGltf(engine, url)
  ├─ sees extensionsUsed includes KHR_texture_basisu
  ├─ dynamic import("./gltf-ext-basisu.js")
  ├─ gltf-ext-basisu strips KTX2 textureInfos from core material parsing
  ├─ fetch image.uri or bufferView bytes for the referenced KTX2 image
  ├─ dynamic decoder script: https://cdn.babylonjs.com/v9.32.1/babylon.ktx2Decoder.js
  ├─ decoder.decode(..., { forceRGBA: true }) returns mip levels
  └─ uploadKtx2Texture2D() creates Texture2D with full mip chain
```

The lazy default decoder is pinned to a verified CDN release so its embedded transcoder URLs resolve to the same published JS/WASM asset set. The moving unversioned script can reference assets that are not yet available. `setKtx2DecoderUrl()` still overrides the script and optional transcoder URLs for both main-thread and worker decoding.

### Upload Rules

- Color textures use `rgba8unorm-srgb`; normal/ORM textures use linear formats.
- The decoder path currently forces RGBA output for visual parity with Babylon.js FlightHelmetKTX.
- The uploaded texture preserves the decoder-provided mip chain; no extra `generateMipmaps()` call is needed.
- Samplers use repeat addressing, linear min/mag filtering, linear mip filtering when mips exist, and anisotropy 4 for mipmapped textures.
- `decodeKtx2ImageBitmapFromBuffer()` decodes mip0 to `ImageBitmap` only when the extension must compose a split metallic-roughness + occlusion ORM texture.

### Opt-in Worker Decoding

```typescript
export interface Ktx2WorkerDecodingOptions {
    workerCount?: number; // default: hardwareConcurrency - 1, clamped to [1, 4]
}
export function enableKtx2WorkerDecoding(options?: Ktx2WorkerDecodingOptions): void;
```

By default the decoder script runs on the main thread, so each KTX2 transcode blocks the page for its full duration.
`enableKtx2WorkerDecoding()` (`src/texture/ktx2-worker-decoder.ts`) installs, through the internal
`_setKtx2DecoderSource` seam of `ktx2-loader.ts`, a decoder backed by a pool of dedicated workers:

- Each worker is started from a blob URL holding `_ktx2WorkerMain`. It receives `{ t: 0, url, wasmUrls }`, calls
  `importScripts(url)`, sets `MSCTranscoder.UseFromWorkerThread` and `WASMMemoryManager.LoadBinariesFromCurrentThread`,
  applies the `setKtx2DecoderUrl` transcoder overrides and replies `{ t: 0 }` (or `{ t: 0, e }`). URLs are resolved
  against `document.baseURI` in a page or the calling worker's `globalThis.location.href`, because a nested blob worker
  has no usable base URL.
- `decode(data, caps, options)` posts a **copy** of `data` (transferred) to the least-busy worker as
  `{ t: 1, id, data, caps, options }`; the caller's bytes are never detached. The worker replies `{ t: 1, id, d }` and
  transfers every mip buffer back; a mip that is a view into a larger or already-transferred buffer is copied first.
- A worker that errors before acknowledging initialisation is terminated and excluded while surviving workers continue.
  A worker that crashes after start-up rejects its in-flight jobs and leaves the pool. If `Worker` is unavailable, or
  no worker can initialise the decoder, the mode uninstalls itself (one `console.warn`) and `loadKtx2Decoder` returns the
  main-thread decoder.

Uploads, output formats and every public loader are unchanged; only where `decode` runs differs.

### Tree-Shaking

`ktx2-loader.ts` is imported only by `loader-gltf/gltf-ext-basisu.ts`, which itself is dynamic-imported only when the asset declares `KHR_texture_basisu`. This keeps KTX2 decoder code, CDN script setup, and ORM composition out of existing KTX1, Basis `.basis`, and plain image scenes.

---

## Test Specification

1. **Mip level count** — 1024×1024: 11 levels. 512×256: 10 levels. 1×1: 1 level.
2. **Default options** — Verify all defaults are applied when `opts = {}`.
3. **No mipmap mode** — With `mipMaps: false`: mipLevelCount = 1, mipmapFilter = `'nearest'`.
4. **Sampler configuration** — Verify `maxAnisotropy = 4`, address modes match options.
5. **InvertY** — Default true; image should be flipped vertically during upload.
6. **Texture format** — Always `rgba8unorm`.
7. **Texture usage flags** — Must include TEXTURE_BINDING, COPY_DST, and RENDER_ATTACHMENT.
8. **Return shape** — Must contain `texture`, `view`, `sampler`, `width`, `height`.
9. **KTX2 glTF path** — Scene 112 loads FlightHelmetKTX via `KHR_texture_basisu`, stays below its bundle ceiling, and does not increase runtime-loaded JS for existing scenes.
   9b. **KTX2 worker decoding** (`tests/lite/unit/ktx2-worker-decoder.test.ts`) — the real worker source runs in a VM realm behind a message bridge with transfer semantics: decoder/transcoder URLs resolved from either a page or an HTTP(S) caller worker (while preserving absolute URLs), caller bytes intact, shared/sub-view mips returned intact, least-busy dispatch, pre-init errors terminate and exclude only the failed worker, decode errors and post-start crashes are rejected, and the main-thread decoder is used when no worker initialises or `Worker` is missing.
10. **Independent decoded images** — Two calls with one source create different GPU textures and each takes one ownership reference.
11. **External-image sizing** — Recognize bitmap/data/canvas, image, video, and VideoFrame dimension shapes; reject unsupported or zero-sized sources before allocation.
12. **Aspect-preserving downscale** — Clamp only when the larger dimension exceeds `maxDimension`, preserve orientation/aspect ratio, and never upscale.
13. **External-image ownership** — Close temporary resized bitmaps on success and failure; never close the caller's source.
14. **External-image failures** — Propagate resize/decode and upload failures and destroy partially-created GPU textures; never return a fallback.
15. **External-image tree shaking** — A consumer that imports another root API retains no `createTexture2DFromExternalImage` implementation code.
16. **Concurrent external-image uploads** — Concurrent mipmapped calls keep validation and out-of-memory errors associated with the invocation that issued them.
17. **External-image recovery** — Opt-in device-lost recovery uses one factory-owned immutable image for both initial upload and replay, restores upload and sampler settings, and releases the retained image with the texture.
18. **Recovery isolation** — External-image consumers that do not enable device-lost recovery retain no capture, recovery-source encoding, or retained-image release implementation.

---

## File Manifest

| File                                    | Role                                                                                                              |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `src/texture/texture-2d.ts`             | Image loading, GPU texture creation, mipmap generation, sampler creation                                          |
| `src/texture/external-image-texture.ts` | Fresh external-image upload, source sizing, optional aspect-preserving downscaling, and explicit caller ownership |
| `src/texture/ktx-loader.ts`             | KTX1 parser, compressed texture upload, suffix selection, fallback to loadTexture2D                               |
| `src/texture/ktx2-loader.ts`            | Internal KTX2/BasisU decoder bridge and Texture2D upload for glTF `KHR_texture_basisu`                            |
| `src/texture/ktx2-worker-decoder.ts`    | Opt-in `enableKtx2WorkerDecoding`: KTX2 decoder in a pool of Web Workers, main-thread fallback                    |
| `src/texture/compressed-formats.ts`     | GL `glInternalFormat` → `{ gpuFormat, feature, blockW, blockH, blockBytes }` lookup table (lazy-init)             |
| `src/texture/solid-texture.ts`          | Procedural 1×1 solid color texture                                                                                |
| `src/texture/generate-mipmaps.ts`       | GPU mipmap generation via render passes, including encoder-local recording                                        |
| `src/texture/mip-count.ts`              | Shared biased mip-count helper used by frame-graph transmission                                                   |
