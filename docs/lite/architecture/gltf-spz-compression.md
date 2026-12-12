# glTF SPZ-compressed Gaussian splats

## Purpose

Load the draft `KHR_gaussian_splatting_compression_spz_2` extension and its
`KHR_gaussian_splatting_compression_spz` alias, nested under a primitive's
`KHR_gaussian_splatting.extensions`. This is explicitly enabled, unlike the
uncompressed Gaussian-splat extension, so existing scenes pay no dispatch bytes.

## Public API surface

```ts
interface GltfSpzCompressionOptions {
    spzLibraryUrl?: string | undefined;
}
function enableGltfSpzCompression(options?: GltfSpzCompressionOptions): void;
```

Export both from the root `babylon-lite` entry. Call the enabler before
`loadGltf(engine, source)`; normal `addToScene(scene, container)` attaches the
splats. Repeated calls update decoder options without registering twice.

```ts
enableGltfSpzCompression();
const container = await loadGltf(engine, url);
addToScene(scene, container);
```

Gzip SPZ V2/V3 uses Lite's existing JavaScript decoder without fetching a codec.
V4 uses a lazily imported adapter for Adobe's SPZ WASM module, defaulting
to `https://unpkg.com/@adobe/spz@0.2.2/dist/spz.js`. An explicit
`{ spzLibraryUrl: undefined }` disables this path; a URL overrides it.
Codec fetch/decode failures reject the load, never fall back silently.
Antialiased training selects an opt-in compensated reconstruction fragment.

## Internal architecture

An internal `_prependEnabledGltfFeature(gate, feature)` installs the feature
before content-triggered features, without changing the existing registration
function or the core loader. Its implementation tree-shakes away when unused.

The feature's `preParse` walks primitive arrays, validates POINTS mode (or the
omitted mode accepted by Babylon.js), resolves the nested extension's bufferView,
and removes compressed primitives before the uncompressed GS feature runs.
Read bufferView bytes relative to the active binary DataView, including its
byteOffset. External glTF buffers have already been merged and their offsets
rewritten by the core JSON-asset resolver. Reject missing/out-of-range views,
nonintegral offsets/lengths and truncated SPZ streams.

Keep prepared data in a per-enabler WeakMap keyed by the load's JSON object.
Capture mesh and primitive indices before removal. Decode only meshes reachable
from the selected glTF scene, but strip compressed primitives from every scene
so inactive scene data is not passed to later feature hooks. `applyAsset` walks
the selected scene nodes in the existing `_nodeMap`, attaching one instance per
reachable referencing node. Unreferenced meshes are not attached. Mixed
triangle/uncompressed/compressed assets retain their other primitives and hooks.

The returned fragment contributes `_sceneSetup` and `_gaussianSplats`.
`_sceneSetup` appends one `attachSpzSplat` promise per instance and registers
a deferred scene builder that awaits all pending attachments before scene
registration completes. The promise resolves after the new mesh has its node
parent and local Y reflection; callers can await `mesh.firstSortReady` before
marking the canvas ready. Hidden node visibility is inherited by late splat
children. Each scene insertion tracks its own attachment promises; the deferred
builder waits for them, but asset-container removal ends that wait so the
remaining scene registers without the discarded asset, while failures of live
attachments still fail registration. Removal also cancels pending attachments
(checked before any draw or pick source is published; a cancelled mesh is
disposed immediately) and detaches completed splats from their parents, picking
registration and GPU resources. Detached GPU resources are fenced and retired
immediately in a batch of their own (`retireGpuResourcesNow`), so an idle engine
that never renders again still releases them while other teardown queued for the
next submit keeps waiting; engine teardown and device-lost recovery can still
claim that batch before its fence resolves. `attachSpzSplat` (in the feature-owned `gltf-spz-attach.ts`) wraps the
shared attachment, owns the exact renderable and disposer it registered, gates
the draw on inherited node visibility and provides the idempotent detach, keeping
SPZ-specific visibility and cleanup logic out of shared Gaussian-splat code. Existing asset fragment
composition preserves other setup callbacks.

The ordinary `KHR_gaussian_splatting` feature tracks readiness per insertion.
This applies to mixed and ordinary-only glTF assets, even when the app never
calls `enableGltfSpzCompression()`. When `registerScene` builds the scene, it
propagates the original attachment failure for an insertion that is still live.
Removing that container ends its readiness wait, so a pending or already failed
attachment from that insertion no longer blocks registration. If registration
has already drained its builders, any subsequently failed attachment is
reported independently on a scene frame, including an insertion during later
preloads. Manually driven frames throw the original error for the caller to
catch; the automatic render loop logs it without interrupting rendering. An
insertion removed before delivery is ignored. A previously built but
unregistered scene uses the cancellable registration wait again. This does not
change the ordinary attachment's existing scene ownership. Manually stepping a
detached scene does not consume an error owed to its next registration. If the
insertion has no queued registration builder, a manual step reports the error
even after the scene has been unregistered.

## Decoder layouts and coordinate math

Reuse `parseSpz` from `load-spz.ts`; standalone `loadSPZ` remains unchanged.
Gzip decompression is streaming and capped at 128 MiB. V2/V3 parsing operates on
the supplied byte view (including nonzero byte offsets) without copying its
payload. Validate the decompressed 16-byte header before allocating output:
magic NGSP, version 2/3, reserved zero, nonzero count, SH degree 0..4 and
sufficient body bytes. Body bytes per point are
`9 + 1 + 3 + 3 + (version === 2 ? 3 : 4) + 3 * ((degree + 1)^2 - 1)`.

Packed output is 32 bytes per splat: float32 XYZ, float32 linear scales,
uint8 RGBA, uint8 quaternion WXYZ encoded as `127.5 * (q + 1)`.
SH is a flat per-splat RGB coefficient array, excluding DC.

The JavaScript parser produces RUB coordinates. Rotate to glTF LUF by negating
position X/Z and quaternion X/Z (encoded byte becomes `255 - byte`).
For SH coefficient index `k` excluding DC, let
`l = floor(sqrt(k + 1))` and `m = k + 1 - l*l - l`. Negate coefficients with
even `l` and negative `m`, or odd `l` and nonnegative `m`. SPZ SH byte negation is
`min(255, 256 - byte)`; this is deliberately not the quaternion encoding.

The V4 WASM adapter requests `CoordinateSystem.LUF` directly. Pack positions,
exponentiated log scales, `255 * (0.5 + C0 * dc)`, sigmoid opacity,
reordered WXYZ quaternion and `128 * (sh + 1)`, rounding/clamping as Babylon.js.
It does not apply the RUB-to-LUF conversion a second time.
V4 byte 15 is a stream count, not V2/V3's zero-reserved byte. Before loading the
codec, validate the 32-byte header, stream count, table-of-contents bounds,
per-stream compressed and expected expanded sizes, and aggregate payload limits.

`buildSplatGeometry` reflects Y in positions/covariances; set the attached mesh's
local `scaling.y = -1` to undo that reflection. Parenting to the original glTF
node preserves its complete animated transform and the core loader's root
handedness conversion in both builds, with no second handedness-specific branch.
SH evaluation already compensates the geometry's Y reflection.

## Pipeline configuration and shader logic

No new GPU layouts. Reuse the shared splat attachment and existing DC/SH pipelines,
worker sorting, alpha blending, resource ownership and disposal.
Degree-zero data never fetches the SH shader module. Gzip data never fetches WASM.

The decoder carries `trainedWithAntialiasing` on its internal parsed-data shape.
When true, pass `gsSpzCompensationFragment` as the fourth argument to attachment.
The public `GsFragmentSlot` union and `fragmentSlots` API remain unchanged.
SPZ compensation uses one internal vertex injection point (`_vertexSlots`),
`GS_VERTEX_KERNEL`, placed immediately before the shared 0.3 dilation in the DC,
SH and picking shaders.

The sampled `color` is mutable in both DC and SH shaders. The compensation
fragment records `detOriginal = C00*C11-C01*C01` and `detBlurred` with a 0.1
kernel, multiplies `color.a` by `sqrt(max(0, detOriginal/detBlurred))`, then
pre-subtracts 0.2 from the diagonal so the shared 0.3 dilation nets to 0.1, matching
Babylon.js's COMPENSATION variant. Ordinary shaders retain kernel 0.3 and
contain no compensation math. The internal vertex slots and their referenced
local identifiers survive production minification; the existing shared mangling
table normalizes the injected code. GPU picking builds a matching variant;
its pipeline cache keys are computed once at attachment, and unmodified clouds
keep the constant `basic`/`detailed` keys, so the pick-draw cache hit path does
not allocate. Public fragment slot types remain
backward-compatible.

The single SPZ vertex marker and its preserved identifiers are the only shared
cost. Against the master manifest, measured runtime deltas are +43 bytes for
DC-only Gaussian-splat scenes (120, 121, 125, 126, 226), +104 bytes for scene 122
and +182 bytes for scene 123 (SH chunk); non-splat scenes are unchanged. Existing
scene ceilings remain unchanged. Scenes 375/376 measure 73.6/73.7 KiB against
their 75 KiB ceilings.

## Lifecycle and dependencies

The enabler owns registration and options. The WeakMap is created only when
enabled, and does not retain completed JSON loads. Prepared CPU data remains
reachable through the asset's setup closure. Attached meshes use normal scene
disposal for GPU textures and sort workers. No module-level allocations,
registration, global mutation or GPU handles in the public API.

Dependencies: feature hooks/protocol, existing SPZ decoder, splat attachment,
and the optional WASM adapter. The core loader and automatic feature table
remain unchanged, as does the uncompressed GS conversion path.

## Babylon.js equivalence map

BabylonJS/Babylon.js#19106 supplies the nested extension aliases, SPZ-to-LUF
conversion and decoder semantics. Do not copy upstream implementation.
Scenes 375/376 load the exact horned-lizard GLB added by BabylonJS/Assets#160.
The BJS oracle selects its JavaScript decoder, matching Lite's V2/V3 path.
Scene 376 imports the source scene with the existing right-handed build shim.

## Test specification

Focused unit tests cover both aliases, V2/V3 quaternions, degree 0..4 SH sign
changes, bounded gzip expansion, nonzero byte and bufferView offsets,
truncation/invalid mode/views, mixed primitives, selected-scene decode,
duplicate enabler calls, multiple nodes and concurrent loads. Mock only GPU
attachment; use real gzip and parser bytes. Check compensated dispatch for
V2/V3 and V4, preserving alpha/SH bytes while setting the flag. Cover V4
preflight, optional codec retry and dispatch, and LUF cloud packing without a
network dependency. Verify deferred attachment, hidden-parent visibility, and
cleanup of both pending and completed SPZ splats. Exercise ordinary attachment
errors in a mixed asset through `addToScene`, `removeFromScene`, and
`registerScene`, including removal before and during registration.
For ordinary-only assets added after registration, check that live attachment
failures report independently without stopping automatic rendering or replacing
other runtime-build errors, and failures after removal do not report. Verify
that re-registration awaits attachments added while the scene was detached,
including after a detached manual step, and failures added during a gated
registration preload reach the next registered frame.
Build tests prove the enabler and codec disappear from unrelated root imports.

Capture initial BJS goldens/thumbnails for scenes 375/376, then compare both dev
and production Lite output against them. Existing goldens remain immutable.
An antialiased variant only changes SPZ's training flag, recompresses the same
upstream splats and rebuilds the GLB byte lengths. Both engines consume identical
variant bytes through a test route. Its initial golden lives in the scene's
`antialiased/` subdirectory as `babylon-ref-golden.png`; no oracle runs in tests.
Their user-approved MAD ceiling is 0.6 (measured 0.324/0.312 on a local GPU and
0.546 under CI SwiftShader, whose uniform rounding drift is ≤5 per channel);
the decoded reference asset matches Babylon.js across all 25,159,456 row bytes
and 35,380,485 SH bytes. Existing renderer precision/sorting remains unchanged.
Measure scenes 1, 123, 127 and 226 before/after, requiring unchanged non-GS bytes
and bounding the approved GS hook overhead; only the new scenes receive initial
size ceilings.

## File manifest

- `packages/babylon-lite/src/loader-gltf/gltf-feature-spz-compression.ts`
- `packages/babylon-lite/src/loader-gltf/gltf-spz-decode.ts`
- `packages/babylon-lite/src/loader-gltf/gltf-spz-wasm.ts`
- `packages/babylon-lite/src/loader-gltf/gltf-spz-compensation.ts`
- Internal decoder exports in `loader-splat/load-spz.ts`
- Opt-in hook in `loader-gltf/gltf-feature-hooks.ts` and root API exports
- Internal SPZ vertex hooks in the existing GS shaders and shader minifier
- Focused unit/build tests and scenes 375/376 with config, parity and images
