# Module: Neural texture glTF integration and comparison demo

> Package path: `packages/babylon-lite/src/loader-gltf/`

## Purpose

Load the experimental `BABYLON_materials_neural_texture` material extension
without loading its decoder for ordinary assets. The codec mathematics are
specified independently by the NeuralGLTFCLI format specification:
https://github.com/CedricGuillemet/NeuralGLTFCLI/blob/main/docs/BABYLON_materials_neural_texture.md.
The source feature is BabylonJS/Babylon.js#19187; no Babylon.js engine
implementation is copied.

## Public API Surface

```typescript
function setGltfNeuralTextureOptions(engine: EngineContext, options: NeuralTextureOptions): void;
```

`loadGltf(engine, source)` discovers the extension automatically through the
existing content-triggered feature registry. No explicit registration or
changed loader signature is required. The setter configures subsequent neural
material loads on that engine, not other engines or already-started loads.
Options are copied when set. The default is load-time decompression.
All exports use the package's single root entry point.

## Internal Architecture

`gltf-ext-neural-texture.ts` implements `GltfFeature`. A `preParse` hook validates
each material's extension and saves a per-material record containing its
definition, document and binary chunk. Only recognized, supported definitions
have their replaced texture slots removed. Unknown codecs or versions retain
their original glTF fallback slots and emit a diagnostic. Removing the replaced
slots before material/image assembly avoids fetching and uploading placeholder
textures, including KTX2 fallbacks. Other slots and their factors are preserved.

The `preMesh` hook stores the document's resolved base URL in those records.
`applyMaterial` resolves the weight buffer view relative to the binary chunk's
own byte offset, decodes the latent images with the loader's existing
linear-data image resolver, and delegates to `createNeuralTextures`.
The backend returns partial PBR properties. The adapter restores RGB factors,
normal scale, metallic/roughness factors and occlusion strength from the original
material declarations. The adapter validates authored specular RGB, glossiness
and occlusion strength in the unit interval before stripping their slots.
Variant materials pass through the same hook. The lazy variants feature leases
textures from enabled plugins before a variant builds a renderable, without
requiring the ordinary PBR plugin bridge to handle unprepared materials.

The setter lives in `gltf-neural-texture-options.ts`, which has no runtime
imports. It installs an engine-local document initializer that closes over a
copy of the options. `loadGltf` snapshots that initializer before fetching and
calls it on the fresh document. A lazily allocated WeakMap associates those
options with the document. All materials (including variants) in that load use
the same settings even if another load starts on the same engine. Importing and
calling the setter does not load the decoder.

## Pipeline Configuration

The adapter owns no GPU pipelines. The decoder owns the compute bake or optional
PBR fragment implementation. Decoded textures enter the ordinary PBR assembly
path, retaining glTF alpha mode and material factors.
The decoder checks device sampled-texture and sampler limits before allocating
textures. Runtime materials also check the actual composed fragment-stage
bindings, including scene lighting and shadows, before creating a bind-group
layout. This second check accounts for features unavailable at load time.

The demo has one scene, explicit reference/test render lists, two surface-sized
color/depth targets, and a fullscreen comparison pass. All scene and GPU work
uses the public root API. Reference and test use the same camera and environment.
Both render tasks use four-sample MSAA and depth24plus-stencil8, matching the
source playground, and resolve into single-sample, surface-sized texture targets
for sampling and readback.

## Shader Logic

The demo's comparison shader either presents the test image, splits reference
and test at the center, or highlights normalized maximum RGB error in red over
a darkened test image. Its normalization is the 99.9th percentile of per-pixel
maximum-channel differences, with a floor of 0.01. Readback statistics report
MAE and PSNR over the full image and over non-background pixels, matching the
linked playground's definitions.

The shader decodes only one mip when the trilinear fraction is zero. Neural
spec-gloss converts sampled RGB to linear before applying the same per-material
factor uniform as KTX2 spec-gloss. Runtime occlusion reads the current
material strength from its uniform so `KHR_animation_pointer` can update it
without recompilation; the shader applies the strength only once.

## State Machine / Lifecycle

The extension's records belong to one parsed glTF document. Latent bitmaps close
after backend upload, including partial image-loading failures. Weight views are
bounded by the declared glTF buffer view and binary chunk.

When device-loss recovery is enabled before loading, live latent/weight and
placeholder textures record their recoverable sources. Baked outputs register
generators that collect requested slots before starting a shared per-material
re-decode and bake. The recovery pass requests its live sources synchronously,
including sources reached only through texture clones. The bake starts in the
next microtask and regenerates only those slots, subject to the device's
storage-texture binding limit. Wrappers sharing a source adopt the same
replacement texture while keeping their identities. Runtime bindings
resolve their current GPU handles instead of capturing the original views or
samplers.

Demo updates are serialized and coalesced. Each rebuild snapshots the requested
asset, mode, comparison flag and runtime options. Superseded loads are not
published; a temporary texture lease allows unused loads to release their GPU
resources even if they never render. View and comparison presentation changes
reuse the scene where possible. The panel reports load and first-render time;
failures are visible and logged.
Comparison statistics run after submitted frames and when camera input settles,
not every frame. Resize updates the sampled target bindings.

## Babylon.js Equivalence Map

The demo uses the assets, close-up viewpoints, environment, panel fields and
comparison modes from playground `PV2IKD#7`. Original and KTX2 modes load the same
public GLBs; neural modes load the corresponding `_neural.glb` assets.
Lite is WebGPU-only; no WebGL fallback or Babylon.js dependency is introduced.

Specular-glossiness takes precedence over metallic-roughness. Its `preParse`
hook drops the inactive metallic-roughness texture infos before material
assembly. The active diffuse and specular-glossiness infos remain visible for
UV discovery. Only documents declaring both spec-gloss and BasisU load the
mixed feature. That feature selects compression per slot; its shared BasisU
upload promise is keyed by texture index and color space. With recovery enabled,
that upload registers a generated source which retranscodes the retained KTX2
bytes against the replacement device's compression capabilities. Each compressed
slot gets a wrapper with its authored UV set and transform. RGB samples are
linearized by the sRGB sampler; alpha stays linear. When an unbaked mixed or
neural sample needs non-identity factors, a lazy PBR contribution multiplies
the sample by a per-material vec4 before computing F0 and roughness. The
ordinary spec-gloss shader has no factor uniform. Without a specular-glossiness
texture, the material applies roughness as `1 - glossinessFactor` (default
glossiness 1), independent of the AO sample's green channel. Ordinary KTX2
and spec-gloss scenes never fetch the mixed-workflow helper.
Factor-only spec-gloss materials that use a raster occlusion image as ORM import
`uploadSpecGlossOcclusion(ctx, image, texInfo)` on demand. It copies the decoded
bitmap into a temporary linear RGBA8 texture without premultiplying, reads the
packed pixels in row batches bounded by `maxBufferSize`, and destroys the
temporary texture. It preserves red even at zero alpha, sets green to 255,
blue to 0 and alpha to 255, then uses the
regular mipmapped upload with the occlusion texture's authored sampler and UV
transform. Compressed AO instead keeps the KTX2 texture in the ORM slot, with
its original mip chain, straight red samples, sampler and UVs. Original and
variant materials reuse its upload promise. A lazy shader contribution takes
roughness directly from the material uniform, not ORM green, unless another
feature has supplied a spec-gloss texture (including a neural decoder slot).
AO red is kept unweighted in the
texture: non-default strengths opt in to the same `mix(1, red, strength)`
shader uniform as `KHR_animation_pointer`, including when the initial strength
is zero. Ordinary metal-rough materials keep their existing AO path.
The raster upload retains the generated bitmap for device-loss recovery
when enabled; otherwise the helper closes it. When an ordinary spec-gloss texture
supplies roughness, the loader samples AO directly without the repacking helper.
A neural replacement can instead restore the spec-gloss slot after conventional
AO has been repacked. In either decode mode, spec-gloss owns F0 and roughness;
the reflectance fragment can mix conventional AO with its strength (including an
animated strength) but does not insert a metallic-workflow F0 block.

Runtime neural shaders validate the complete fragment layout against their
device limits in the neural contribution. When parallax is active, neural
sampling uses the derivative-displaced surface UV in either registration order.

## Dependencies

Existing glTF image resolution, `GltfFeature`, the neural backend, and public
Lite scene/render-target/effect/readback APIs. No additional npm dependency.

## Test Specification

- Unknown codec/version leaves fallback slots untouched.
- Supported replacements strip only their declared slots.
- Weight slicing respects nonzero binary offsets and rejects out-of-range data.
- Material factors and normal/occlusion controls survive replacement.
- Overlapping URL loads on one engine retain the options in effect at invocation.
- KTX2 spec-gloss factors reach the shader before F0 and roughness calculation;
  overlapping requests share an upload without sharing slot UV metadata.
- Factor-only spec-gloss roughness remains unchanged by the green channel of an
  occlusion-only texture. Repacked AO retains red for transparent PNG texels
  across staging-buffer batches. Compressed AO retains straight red and
  distinct authored mip levels after KTX2 transcoding and GPU upload. The
  readback test generates a synthetic two-level UASTC KTX2 in memory, using
  distinct straight RGBA colors with nonzero red at zero alpha.
  Both paths preserve authored UV offsets and samplers on variant materials.
- Textured spec-gloss preserves the same AO sampling without repacking.
- Baked and runtime neural spec-gloss preserve decoded F0 with conventional
  fractional or animated AO strength.
- Variant switches preserve live decoder textures. Both decode modes restore
  the rendered material after device loss and reject unsupported GPU limits.
  Baked outputs share one latent preparation, including a slot requested only
  through cloned wrappers, without allocating unrequested outputs.
- Real assets render in bake/runtime modes and all panel controls remain usable.
- Non-neural assets do not fetch neural decoder/shader chunks.
- Check affected bundle ceilings without changing ceilings or existing
  reference images.

## File Manifest

- `packages/babylon-lite/src/loader-gltf/gltf-ext-neural-texture.ts`
- `packages/babylon-lite/src/loader-gltf/gltf-neural-texture-options.ts`
- `packages/babylon-lite/src/loader-gltf/gltf-feature-registry.ts`
- `packages/babylon-lite/src/loader-gltf/gltf-ext-basisu.ts`
- `packages/babylon-lite/src/loader-gltf/gltf-ext-spec-gloss.ts`
- `packages/babylon-lite/src/loader-gltf/gltf-ext-spec-gloss-ktx2.ts`
- `packages/babylon-lite/src/loader-gltf/gltf-spec-gloss-occlusion.ts`
- `packages/babylon-lite/src/material/pbr/fragments/pbr-spec-gloss-wgsl.ts`
- `packages/babylon-lite/src/index.ts`
- `lab/lite/demo-neural-texture.html`
- `lab/lite/src/demos/neural-texture.ts`
- `lab/lite/src/demos/neural-texture-assets.ts`
- `lab/lite/src/demos/neural-texture-comparison.ts`
- `tests/lite/unit/gltf-neural-texture.test.ts`
- `tests/lite/integration/neural-texture.spec.ts`
- `tests/lite/integration/neural-texture-demo.spec.ts`
- `demos-config.json` (gallery thumbnail pinned to the BabylonJS/Assets revision)
