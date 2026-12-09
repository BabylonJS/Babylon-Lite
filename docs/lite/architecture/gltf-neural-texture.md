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
function setGltfNeuralTextureOptions(
    engine: EngineContext,
    options: NeuralTextureOptions
): void;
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
material declarations. Variant materials pass through the same feature hook.

The setter installs an engine-local document initializer that closes over a copy
of the options. `loadGltf` snapshots that initializer before fetching and calls
it on the fresh document. The extension associates the copy with that document
in a lazily allocated WeakMap. All materials (including variants) in that load
use the same settings even if another load starts on the same engine. The core
loader only sees the optional initializer; the decoder remains content-triggered.

## Pipeline Configuration

The adapter owns no GPU pipelines. The decoder owns the compute bake or optional
PBR fragment implementation. Decoded textures enter the ordinary PBR assembly
path, retaining glTF alpha mode and material factors.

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

## State Machine / Lifecycle

The extension's records belong to one parsed glTF document. Latent bitmaps close
after backend upload, including partial image-loading failures. Weight views are
bounded by the declared glTF buffer view and binary chunk.

Demo updates are serialized and coalesced. Asset/mode/runtime-option changes
dispose the previous scene and its render resources before rebuilding. View and
comparison presentation changes reuse the scene. The panel reports load,
first-render timing; failures are visible and logged.
Comparison statistics run after submitted frames and when camera input settles,
not every frame. Resize updates the sampled target bindings.

## Babylon.js Equivalence Map

The demo uses the assets, close-up viewpoints, environment, panel fields and
comparison modes from playground `PV2IKD#7`. Original and KTX2 modes load the same
public GLBs; neural modes load the corresponding `_neural.glb` assets.
Lite is WebGPU-only; no WebGL fallback or Babylon.js dependency is introduced.

The original KTX2 comparison assets include specular-glossiness materials with
no PNG fallback. `gltf-ext-basisu.ts` therefore also strips
`KHR_materials_pbrSpecularGlossiness.diffuseTexture` and
`specularGlossinessTexture` during `preMesh`, before the specular-glossiness hook
attempts ordinary image decoding. `gltf-ext-spec-gloss.ts` detects the stripped
slots and lazily imports `gltf-ext-spec-gloss-ktx2.ts`, which uploads them through
the already-loaded basisu uploader, preserving their sRGB RGB channels, linear
alpha, and diffuse factor. For a KTX2 specular-glossiness sample, the loader
also supplies a per-material vec4 of specular RGB and glossiness factors. The
lazy spec-gloss PBR fragment multiplies the sampled linear RGB and alpha by
that vec4 before computing F0 and roughness. Its uniform defaults to ones for
other materials, including neural materials whose decoder applies the factors.
Plain KTX2 and plain spec-gloss scenes never fetch the KTX2 helper.

## Dependencies

Existing glTF image resolution, `GltfFeature`, the neural backend, and public
Lite scene/render-target/effect/readback APIs. No additional npm dependency.

## Test Specification

- Unknown codec/version leaves fallback slots untouched.
- Supported replacements strip only their declared slots.
- Weight slicing respects nonzero binary offsets and rejects out-of-range data.
- Material factors and normal/occlusion controls survive replacement.
- Overlapping URL loads on one engine retain the options in effect at invocation.
- KTX2 spec-gloss factors reach the shader before F0 and roughness calculation.
- Real assets render in bake/runtime modes and all panel controls remain usable.
- Non-neural assets do not fetch neural decoder/shader chunks.
- Run all bundle and parity suites locally for this requested port, without
  changing ceilings or existing reference images.

## File Manifest

- `packages/babylon-lite/src/loader-gltf/gltf-ext-neural-texture.ts`
- `packages/babylon-lite/src/loader-gltf/gltf-feature-registry.ts`
- `packages/babylon-lite/src/loader-gltf/gltf-ext-basisu.ts`
- `packages/babylon-lite/src/loader-gltf/gltf-ext-spec-gloss.ts`
- `packages/babylon-lite/src/loader-gltf/gltf-ext-spec-gloss-ktx2.ts`
- `packages/babylon-lite/src/material/pbr/fragments/pbr-spec-gloss-wgsl.ts`
- `packages/babylon-lite/src/index.ts`
- `lab/lite/demo-neural-texture.html`
- `lab/lite/src/demos/neural-texture.ts`
- `lab/lite/src/demos/neural-texture-assets.ts`
- `lab/lite/src/demos/neural-texture-comparison.ts`
- `tests/lite/unit/gltf-neural-texture.test.ts`
- `tests/lite/integration/neural-texture-demo.spec.ts`
- `demos-config.json` (gallery thumbnail pinned to the BabylonJS/Assets revision)
