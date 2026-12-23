# Module: Shadow Generator

> Package path: `packages/babylon-lite/src/shadow/`

## Purpose

Implements two shadow mapping techniques for different light types:

1. **Exponential Shadow Mapping (ESM)** with two-pass Gaussian blur for **directional lights** — produces a blurred shadow texture that the main material pass samples. Pipeline per-frame: (1) render shadow casters from the light's perspective into an ESM depth texture, (2) horizontal Gaussian blur, (3) vertical Gaussian blur.

2. **Percentage Closer Filtering (PCF)** for **spot and directional lights** — renders casters into a depth-only texture; the main-pass fragment shader samples with a hardware comparison sampler (5×5 bilinear PCF). No blur passes needed — saves 2 draw calls and 2 GPU textures vs ESM.

Point lights use the opt-in omnidirectional PCF generator (six cube faces in a depth array, `_shadowType: "omni"`), documented in [Point Light Shadows](62-point-light-shadows.md), and directional cascades are in [Cascaded Shadow Maps](17-cascaded-shadow.md).

Both generators return the same `ShadowGenerator` interface, so the downstream render pipeline is shadow-technique-agnostic. Caster meshes are registered as scene-owned `ShadowTask` inputs, not stored on `ShadowGenerator`. Shadow maps are scheduled by the scene's frame graph: shadow scenes opt into the internal `ShadowTask` by calling `registerSceneWithShadowSupport()`, so ordinary `registerScene()` bundles do not retain shadow scheduling code. PCF and ESM casters use per-source-material Standard/PBR/Node shadow material views, preserving material/mesh vertex features.

### Babylon.js Configuration Equivalence

**ESM generator** matches:

- `useBlurExponentialShadowMap = true`, `useKernelBlur = true`, `blurKernel = 64`
- `mapSize = 1024`, `depthScale = 50`, `bias = 0.00005`

**PCF generator** matches:

- `usePercentageCloserFiltering = true` (SM_PCF / shadow5 quality)
- `mapSize = 512`, `bias = 0.00005`

---

## Public API Surface

### Opt-in PCF receiver-plane depth correction

```typescript
export function enablePcfReceiverPlaneBias(generator: ShadowGenerator): void;
```

Install on a PCF generator before scene registration. Default PCF, ESM and CSM
behavior remain unchanged. Reject a different technique or a generator whose
shadow task has already been prepared. Repeated installation of this same
receiver variant is idempotent.

A wide PCF filter must not compare all neighboring shadow texels against the
centre fragment's depth on a sloped receiver. That creates repeated false
self-shadow bands; a larger constant caster bias only masks them by moving
the whole shadow. The optional receiver evaluates the local receiver plane
at every existing PCF sample without changing geometry, maps or filter size.

Compute `dpdx`/`dpdy` of `(shadowUv.x, shadowUv.y, lightNdcDepth)` before any
shadow-frustum early return. Solve the 2x2 UV derivative system for the depth
gradient in shadow-UV coordinates; a singular system uses zero gradient.
Evaluate the plane at each optimized tap and find the minimum plane depth
at that bilinear lookup's actual four neighboring texel centres. Subtract
`1e-6` for float32 roundoff. Precompute the three U and V contributions independently,
then combine one of each at every tap. Do not apply a blanket whole-texel
depth offset: using the actual fractional texel positions avoids excessive
edge bias and contact-shadow detachment. Keep the existing nine comparisons,
tent weights, darkness and map bindings.

Bound the shadow-reducing part of this local plane extrapolation. A grazing
receiver can have an arbitrarily large depth gradient even when its UV
Jacobian passes the determinant epsilon; an unrestricted comparison reference
then passes through genuine nearer occluders and creates light leaks. Use
the five-texel tent's radius of two as the normalized-depth bias budget:

```wgsl
let depthRef=clipSpace.z-1e-6;
let minimumReceiverDepth=clamp(depthRef-2.0*invMapSz,0.0,1.0);
// At each existing tap:
let reference=clamp(receiverBase+receiverU[column]+receiverV[row],minimumReceiverDepth,1.0);
```

This is a receiver-bias clamp, not a larger constant caster bias, a world-space
distance or a depth-format quantization step. The budget decreases with map
resolution. Moderate slopes retain the full plane correction; extreme grazing
slopes conservatively retain occlusion rather than forcing every self comparison
to pass. Positive depth adjustments remain unchanged because they do not erase
occluders. Compute the lower bound once per fragment and keep the same nine
hardware comparisons, without additional textures, passes or receiver uniforms.

The enabler owns the corrected algorithm and its complete WGSL, projection
included, because the derivatives must precede the shadow-frustum early return;
the shared PCF helper and projection stay unchanged. On first use it installs
module-local nullable seams: the shared fallback builder and the Node emitter
resolve a slot's algorithm from its generator's `@internal` `_receiverAlgorithm`,
and Standard and PBR append a variant-key suffix so corrected and ordinary
pipelines never share their per-device caches (PBR geometry views cache per view
and need no key). Bundles that never call the enabler tree-shake the installers,
so the seams fold away without adding receiver-correction code. Slots carry
their generator (`gen`) for this lookup; the `ShadowAlgorithm` type must not leak
into public light-layout declarations. The default helper emits no gradient code.
Volumetric PCF sampling remains its own unchanged single comparison.

Verify an actual sloped planar depth map at subtexel positions: the plane is
fully lit with correction while a genuine closer occluder remains shadowed.
Also check singular gradients, shadow-frustum edges, grazing and curved receivers
behind a genuinely nearer blocker, default-variant/cache isolation and the
actual Sponza cloth at the same camera. Reproduce the reported Arcade column
view as well as the original cloth view: the bright shaft streak must disappear
without reintroducing cloth bands. In the actual column view, compare physical-HDR
pixels with correction off, bounded correction on and an unbounded negative control;
the last must reproduce the original leak in the same measured region. Do not remove the
normal map, disable shadow receiving or increase constant bias to disguise
the artifact.

### Runtime enablement (`shadow-enabled.ts`)

```typescript
export function setShadowGeneratorEnabled(generator: ShadowGenerator, enabled: boolean): void;
```

Runtime enablement preserves the generator attachment and every receiver bind group. Disabling
writes effective darkness `1` to the existing receiver UBO, returns fully lit before texture
sampling, and skips shadow-map rendering. Re-enabling restores the configured darkness and resumes
the existing generator before the scene pass. The feature state is installed only when this setter
is imported and called.

### Readiness (`shadow-ready.ts`)

```typescript
export function isShadowGeneratorReady(shadowGenerator: ShadowGenerator): boolean;
export function whenShadowGeneratorReady(shadowGenerator: ShadowGenerator): Promise<void>;
```

The helpers are for runtime caster updates. They do **not** replace awaiting
`registerSceneWithShadowSupport()`: in the setup order above, the first caster list is supplied before
the shadow task is installed, so nothing is parked yet and both helpers report ready although the list
has not been prepared. Registration prepares it.

```typescript
setShadowTaskCasterMeshes(light.shadowGenerator, casters);
await registerSceneWithShadowSupport(scene); // prepares the initial casters

// Later, at runtime (e.g. a new model):
setShadowTaskCasterMeshes(light.shadowGenerator, modelMeshes);
await whenShadowGeneratorReady(light.shadowGenerator); // or poll isShadowGeneratorReady() per frame
requestRender();
```

Supplying a caster set (at registration or through `setShadowTaskCasterMeshes()`) parks it in
`_preloadPending` while the no-colour material views of its caster families are imported, and the
shadow task skips a parked generator, so its map is not rendered meanwhile.

Each preparation is identified by a promise unique to it, `_preloadReady`
(`Promise.resolve(_preloadShadowTask(casters)).then()`), not by the caster array: an application may
re-supply the same array after changing a caster's material, and the family import may be a cached
promise shared by two preparations. `preloadShadowTaskInput` lifts the park only while its own promise
is still `_preloadReady`, so an older load of the same array cannot clear a newer park.

`isShadowGeneratorReady()` is `!_preloadPending`; an on-demand renderer can skip frames while it is
`false` instead of showing receivers with a stale or empty map. `whenShadowGeneratorReady()` races the
active preparation against the next preparation change, so a waiter follows a replacement at once
instead of waiting for the obsolete import. The change signal is a callback slot
(`_onPreloadChange`) that only the waiters install; the scheduler calls it when it starts a new
preparation. The race is created once per preparation and shared by all waiters (`_preloadWait`, keyed
by the `_preloadReady` it covers and dropped by the change signal), so repeated calls after a failure
with an unchanged caster set reuse it instead of adding reactions to the pending signal. The promise
rejects only with the failure of the active preparation; a superseded one's failure is ignored, and
the generator stays not ready after a failure. A generator without a pending set is ready. Both
functions live in their own module, so applications that don't import them carry only the scheduler's
token and the optional callback call.

Device-lost recovery (`shadow-recovery.ts`) keeps the generator parked while it rebuilds the GPU
resources, then clears the park and immediately re-supplies the registered casters
(`_preloadRegisteredShadowCasters`). That starts a real new preparation on the replacement device, and
the scheduler wakes the waiters onto it: they report success only once its views are imported. Only a
generator without registered casters, which has nothing left to prepare, wakes its waiters directly.

**Caster readiness is not a GPU recovery signal.** Recovery hands over the waiters that are still
pending when it re-supplies the caster list, but a preparation started before the device loss can
finish before that hand-over and resolve its waiters while recovery is still running. An on-demand
renderer therefore waits for GPU recovery through the `onRecovered` option of
`enableDeviceLostSceneRecovery()`, and uses `isShadowGeneratorReady()` / `whenShadowGeneratorReady()`
only for caster preparation, before it requests a frame.

Scene recovery supports only directional ESM and CSM generators: every shadow generator of the
recovered scene must be one of them, otherwise recovery fails (see
[Device-Lost Recovery](50-device-lost-recovery.md), "Scene"). The example uses the generator it
created, not the optional `light.shadowGenerator`, and keeps three rules:

- A newer device loss makes a pending redraw obsolete: `onLost` advances a recovery generation, and the
  redraw checks it both before it is queued and when the queued frame is submitted.
- A failed caster preparation rejects after `onRecovered` returned, so `onRecoveryFailed` does not see
  it: the example reports it and leaves the redraw unscheduled.
- Readiness is awaited only after `onRecovered`, never instead of it.

```typescript
const shadowGenerator = createEsmDirectionalShadowGenerator(engine, light);
light.shadowGenerator = shadowGenerator;
setShadowTaskCasterMeshes(shadowGenerator, casters);
await registerSceneWithShadowSupport(scene);

let recovery = 0; // advanced by every device loss

// The application's on-demand redraw: submits a frame only if no newer loss happened meanwhile.
function requestRender(isCurrent: () => boolean): void {
    requestAnimationFrame(() => {
        if (isCurrent()) {
            renderFrame(engine, 0);
        }
    });
}

enableDeviceLostSceneRecovery(engine, {
    onLost: () => {
        recovery++;
    },
    onRecovered: () => {
        const current = recovery;
        const isCurrent = (): boolean => current === recovery;
        // GPU resources are rebuilt; the registered casters are being prepared again.
        whenShadowGeneratorReady(shadowGenerator)
            .then(() => {
                if (isCurrent()) {
                    requestRender(isCurrent);
                }
            })
            .catch((error: unknown) => {
                // Caster preparation failed on the replacement device; the shadow map stays unrendered.
                console.error(error);
            });
    },
});
```

### Shared Base (`shadow-base.ts`)

```typescript
/** Write shadow generator state into a Float32Array(24) for UBO upload.
 *  Layout: [_lightMatrix(16), _depthValues.x, _depthValues.y, 0, 0, _shadowsInfo(4)] */
export function writeShadowUboFields(out: Float32Array, sg: { _lightMatrix: Float32Array; _depthValues: Float32Array; _shadowsInfo: Float32Array }): void;

export function buildLightViewMatrix(dirX: number, dirY: number, dirZ: number, px: number, py: number, pz: number): Float32Array;
export function multiply4x4(a: Float32Array, b: Float32Array): Float32Array;
export function createShadowParamsUBO(engine: EngineContextInternal, bias: number, depthScale: number): GPUBuffer;
export function createSharedShadowUBO(
    engine: EngineContextInternal,
    _lightMatrix: Float32Array,
    _depthValues: Float32Array,
    _shadowsInfo: Float32Array
): { ubo: GPUBuffer; data: Float32Array };
```

### ShadowTask Inputs (`frame-graph/shadow-inputs.ts`)

```typescript
export interface ShadowTaskInputs {
    readonly casterMeshes: readonly Mesh[];
}

export function setShadowTaskCasterMeshes(shadowGenerator: ShadowGenerator, casterMeshes: readonly Mesh[]): void;

export function setShadowCasterMaxCascade(mesh: Mesh, maxCascade: number): void;
```

Caster meshes are task inputs. Scene setup creates the filter-specific `ShadowGenerator`, assigns it to the light, calls `setShadowTaskCasterMeshes()` to provide the caster list, then calls `registerSceneWithShadowSupport()` instead of `registerScene()` to install the scene-owned shadow task.

`setShadowCasterMaxCascade()` is CSM-specific: it limits a caster to layers `0..maxCascade`, accepts a non-negative integer or `Infinity`, and is applied when a new caster-array instance is supplied. ESM and single-map PCF ignore it.

### Common ShadowGenerator Interface (`shadow-generator.ts`)

```typescript
export interface ShadowGenerator {
    /** Shadow technique: 'esm' (exponential) or 'pcf' (percentage closer filtering). */
    _shadowType: "esm" | "pcf";
    /** The light that owns this shadow generator. */
    _light: LightBase;
    _depthTexture: GPUTexture; // Receiver-facing map: ESM final blurred rgba16float, PCF depth32float
    _depthSampler: GPUSampler; // Receiver-facing sampler: ESM linear sampler, PCF comparison sampler
    _lightMatrix: Float32Array; // 16-element light view-projection
    _shadowsInfo: Float32Array; // ESM: [darkness, 0, depthScale, frustumEdgeFalloff]
    // PCF: [darkness, mapSize, 1/mapSize, 0]
    _depthValues: Float32Array; // Directional PCF/ESM: [0, 1]; spot PCF: [0, far]
    _shadowParamsUBO: GPUBuffer; // Shared shadow parameters UBO
    _shadowUBO: GPUBuffer; // Receiver-side shadow info UBO
    _config: ShadowGeneratorRuntimeConfig; // minimal normalized fields read by shadow task hooks
    /** Monotonically increasing version — bumped each time _lightMatrix changes.
     *  Consumers compare against a stashed version to skip redundant UBO uploads. */
    _version: number;
}
```

### ESM Factory Function (`esm-directional-shadow-generator.ts`)

```typescript
export interface EsmDirectionalShadowGeneratorConfig {
    mapSize?: number; // Default: 1024
    depthScale?: number; // Default: 50
    bias?: number; // Default: 0.00005
    blurScale?: number; // Default: 2
    darkness?: number; // Default: 0
    frustumEdgeFalloff?: number; // Default: 0
    orthoMinZ?: number; // Default: 1  — ortho projection near Z
    orthoMaxZ?: number; // Default: 10000 — ortho projection far Z
    forceRefreshEveryFrame?: boolean; // Default: false — regenerate every frame for GPU-driven/deforming casters
}

export function createEsmDirectionalShadowGenerator(engine: Engine, light: DirectionalLight, cfg?: EsmDirectionalShadowGeneratorConfig): ShadowGenerator;
```

### PCF Spot Factory Function (`pcf-spotlight-shadow-generator.ts`)

```typescript
export interface PcfSpotlightShadowGeneratorConfig {
    mapSize?: number; // Default: 512
    bias?: number; // Default: 0.00005
    darkness?: number; // Default: 0
    normalBias?: number; // Default: 0
    near?: number; // Default: 1 (camera near)
    far?: number; // Default: light.range or 10000
    forceRefreshEveryFrame?: boolean; // Default: false — regenerate every frame for GPU-driven/deforming casters
}

export function createPcfSpotlightShadowGenerator(engine: Engine, light: SpotLight, cfg?: PcfSpotlightShadowGeneratorConfig): ShadowGenerator;
```

### PCF Directional Factory Function (`pcf-directional-shadow-generator.ts`)

```typescript
export interface PcfDirectionalShadowGeneratorConfig {
    mapSize?: number; // Default: 1024
    bias?: number; // Default: 0.00005
    darkness?: number; // Default: 0
    normalBias?: number; // Default: 0
    orthoMinZ?: number; // Default: 1
    orthoMaxZ?: number; // Default: 10000
    forceRefreshEveryFrame?: boolean; // Default: false — regenerate every frame for GPU-driven/deforming casters
}

export function createPcfDirectionalShadowGenerator(engine: Engine, light: DirectionalLight, cfg?: PcfDirectionalShadowGeneratorConfig): ShadowGenerator;
```

### Imports (ESM generator)

```typescript
import type { DirectionalLight } from "../light/directional-light.js";
import type { Engine, EngineInternal } from "../engine/engine.js";
import { getOrCreateSampler } from "../resource/gpu-pool.js";
import { createSharedShadowUBO, createShadowParamsUBO } from "./shadow-base.js";
import blurVertSrc from "../../shaders/shadow-blur.vertex.wgsl?raw";
import blurFragSrc from "../../shaders/shadow-blur.fragment.wgsl?raw";
```

### Imports (PCF generator)

```typescript
import type { SpotLight } from "../light/spot-light.js";
import type { Engine, EngineInternal } from "../engine/engine.js";
import type { ShadowGenerator } from "./shadow-generator.js";
import { createSharedShadowUBO, createShadowParamsUBO } from "./shadow-base.js";
import { ensurePcfShadowTaskState, preloadPcfShadowTaskState, renderPcfShadowMap } from "./pcf-shadow-task-hooks.js";
```

---

## Internal Architecture

### Shadow Base Shared Infrastructure (`shadow-base.ts`)

Shadow generators share math and UBO packing helpers only. Caster ownership lives in `ShadowTaskInputs`:

- **`setShadowTaskCasterMeshes()`** — registers the caster mesh list for a generator in lazy task-owned input state.
- **`setShadowCasterMaxCascade()`** — stores a lazy per-mesh CSM cascade cap; `Infinity` clears it.
- **`writeShadowUboFields()`** — packs a `ShadowGenerator`'s light matrix (16 floats), depth values (2 floats + 2 padding), and shadowsInfo (4 floats) into a 24-float array for downstream UBO upload.
- **`buildLightViewMatrix()` / `multiply4x4()`** — shared light-space matrix math for ESM and PCF task paths.
- **`createShadowParamsUBO()` / `createSharedShadowUBO()`** — shared GPU buffer setup for generator-owned receiver resources.

### Standard/PBR Receiver Code Generation

Standard and PBR prepare receiver code at their existing asynchronous material-build boundaries, then retain a scene-local synchronous fragment factory for pipeline composition and later per-mesh rebuilds:

1. The immutable scene shadow slots are classified before composition.
2. If every slot is CSM, only the registered CSM receiver factory is used and the fallback loader is not called, so CSM-only scenes load no fallback code.
3. If CSM is mixed with ESM/PCF slots, the dynamically imported `shadow-fragment-mixed.ts` prepares the fallback for the ESM/PCF slots and composes it with the CSM receiver. Both receivers already suffix every name with `_<lightIndex>` and write `shadowFactors[lightIndex]`, so their code is concatenated as is; the bindings are reordered into light-slot order, the order `createMaterialShadowBindings()` binds the generators in. Scenes without a mix never import this module.
4. Otherwise the dynamically imported `shadow-fragment-builder.ts` uses `shadow-algorithms.ts` to load only the algorithms present in the slots:
    - ESM-only: builder + `shadow-fragment-esm.ts`
    - PCF-only: builder + `shadow-fragment-pcf.ts`
    - mixed ESM+PCF: builder + both algorithm modules
5. Standard stores the prepared factory in its immutable `StandardShadowContext`; PBR passes its prepared closure into `createPbrComposer`. Synchronous material swaps, geometry views, and pipeline-cache misses therefore never import code.
6. Both families fold `shadowVariantKey()` (the ordered slot indices and algorithms, e.g. `0e,1c,2p`) into their device-wide bindings cache key for shadow receivers, so scenes with different group-2 layouts on one device never share a layout.

`shadow-fragment-builder.ts` prepares one-pass Standard/PBR assembly through the shared `shadow-algorithms.ts` loader. Each algorithm module supplies one readonly descriptor containing its immutable texture/sampler binding types plus only two methods: its sampling expression and its WGSL helper body. The builder owns all common binding/emission scaffolding, avoiding mutable append adapters and duplicated descriptor construction. The immutable binding-type objects are reused across slots. For each slot the builder appends varyings, algorithm-specific texture/sampler bindings, the shared shadow-info UBO binding, vertex calculations, sampling calls, and helpers. The immutable `shadowInfo_NUniforms` declaration string is created once per slot and reused in both vertex and fragment helper lists. Returned binding/varying order and emitted WGSL remain byte-identical to the previous three-pass generator.

`shadow-fragment-core.ts` remains the synchronous combined internal compatibility entry and deliberately imports both fallback algorithms. Material wrappers use the prepared loader instead, so the legacy entry cannot pull unused PCF into ESM scenes, unused ESM into PCF scenes, or either fallback into CSM-only scenes. PBR continues remapping the shared builder's `AD` fragment slot to `AS`; Standard retains `AD`.

PCF code generation shares the offset-vector formula between the two axes and generates the nine
tap statements in row-major order (row outer, column inner, each `0..2`). These loops run only
while preparing shader source: the emitted GPU shader remains fully unrolled, byte-identical to
the captured reference, with unchanged multiplication and accumulation order.

`shadow-algorithms.ts` supplies the identical clip-space conversion, UV conversion, and
outside-frustum rejection to both ESM and PCF helpers. The same preparation and sampling
implementations serve Node receivers without importing Standard/PBR fragment assembly.

Node parsing awaits `prepareNodeShadowEmitter` before pipeline compilation. Its scene-local
synchronous emitter retains only the requested algorithms, preserves group-1 bindings,
deduplicated varyings, Node world-position injection, and the `_sf` dispatcher. Shared helper
generation preserves all shader tokens and arithmetic; only Node's former indentation changes.
`node-shadow.ts` is a combined synchronous compatibility entry, not a parser dependency.
Node emission assembles declarations, varying membership, bindings, and dispatch in one pass,
reusing each light's generated shadow-info symbol.

Opt-in techniques whose receiver ships with their generator (point-light `"omni"` slots) reuse the receiver override
seams described under _Opt-in PCF receiver-plane depth correction_: the generator owns its algorithm as
`_receiverAlgorithm`, and its factory installs the same generic resolver, `slot.gen?._receiverAlgorithm`, into
`shadow-fragment-builder.ts` (`_installShadowReceiverAlgorithm`) and `node-shadow-emitter.ts`
(`_installNodeShadowReceiverAlgorithm`). The Node emitter's group-1 layout entry takes the algorithm's optional
`viewDimension` (`(receiverAlgorithm && algorithm.viewDimension) || "2d"`), which folds to `"2d"` with the seam. A point-light
slot's own variant-key letter (`o`) keeps its layouts and pipelines apart, so no key suffix is installed. See
[Point Light Shadows](62-point-light-shadows.md).

### ESM Generator — GPU Textures

| Label              | Size                | Format         | Usage                                |
| ------------------ | ------------------- | -------------- | ------------------------------------ |
| `shadow-esm`       | mapSize × mapSize   | `rgba16float`  | RENDER_ATTACHMENT \| TEXTURE_BINDING |
| `shadow-depth-buf` | mapSize × mapSize   | `depth32float` | RENDER_ATTACHMENT                    |
| `shadow-blur-h`    | blurSize × blurSize | `rgba16float`  | RENDER_ATTACHMENT \| TEXTURE_BINDING |
| `shadow-blur-v`    | blurSize × blurSize | `rgba16float`  | RENDER_ATTACHMENT \| TEXTURE_BINDING |

Where `blurSize = mapSize / blurScale` (default: 1024 / 2 = 512).

### PCF Generator — GPU Textures

| Label              | Size              | Format         | Usage                                |
| ------------------ | ----------------- | -------------- | ------------------------------------ |
| `shadow-pcf-depth` | mapSize × mapSize | `depth32float` | RENDER_ATTACHMENT \| TEXTURE_BINDING |

No color attachments, no blur textures. The depth texture is directly sampled in the main pass with a comparison sampler.

### Uniform Buffers (ESM)

#### Scene UBO (depthSceneUBO) — 64 bytes

| Offset | Size | Content                                    |
| ------ | ---- | ------------------------------------------ |
| 0      | 64B  | Light view-projection matrix (mat4x4<f32>) |

#### Shadow Params UBO (shadowParamsUBO) — 32 bytes

| Offset (bytes) | Float32 Index | Content                                  |
| -------------- | ------------- | ---------------------------------------- |
| 0              | [0]           | bias (default: 0.00005)                  |
| 4              | [1]           | _(unused)_                               |
| 8              | [2]           | depthScale (default: 50)                 |
| 12             | [3]           | _(unused)_                               |
| 16             | [4]           | depthMinZ = 0 (WebGPU directional light) |
| 20             | [5]           | depthMinZ + depthMaxZ = 1                |
| 24             | [6]           | _(unused)_                               |
| 28             | [7]           | _(unused)_                               |

#### Per-Caster Mesh UBO — 64 bytes

| Offset | Size | Content                    |
| ------ | ---- | -------------------------- |
| 0      | 64B  | World matrix (mat4x4<f32>) |

#### Blur H UBO — 16 bytes

| Offset | Content                               |
| ------ | ------------------------------------- |
| 0–7    | `delta = (1.0 / blurSize, 0)` as vec2 |
| 8–15   | padding (0, 0)                        |

#### Blur V UBO — 16 bytes

| Offset | Content                               |
| ------ | ------------------------------------- |
| 0–7    | `delta = (0, 1.0 / blurSize)` as vec2 |
| 8–15   | padding (0, 0)                        |

### Uniform Buffers (PCF)

#### Scene UBO (depthSceneUBO) — 64 bytes

Same as ESM: light view-projection matrix.

#### Shadow Params UBO — 32 bytes

| Offset (bytes) | Float32 Index | Content                                          |
| -------------- | ------------- | ------------------------------------------------ |
| 0              | [0]           | bias (default: 0.00005)                          |
| 4              | [1]           | _(unused)_                                       |
| 8              | [2]           | 1 / mapSize (texel size, reuses depthScale slot) |
| 12             | [3]           | _(unused)_                                       |
| 16             | [4]           | depthMinZ = 0                                    |
| 20             | [5]           | depthMinZ + depthMaxZ = 1                        |
| 24             | [6]           | _(unused)_                                       |
| 28             | [7]           | _(unused)_                                       |

### shadowsInfo Layout Differences

| Field Index | ESM                | PCF         |
| ----------- | ------------------ | ----------- |
| [0]         | darkness           | darkness    |
| [1]         | 0 (unused)         | mapSize     |
| [2]         | depthScale         | 1 / mapSize |
| [3]         | frustumEdgeFalloff | 0 (unused)  |

### Light View-Projection Matrix Computation

#### Directional shadows: matrix computation (orthographic)

```typescript
function _computeDirectionalLightMatrix(light: DirectionalLight, casterMeshes: Mesh[], orthoMinZ: number, orthoMaxZ: number): { viewProj: Float32Array; near: number; far: number };
```

**Algorithm:**

1. Transform the local direction by the light world matrix and normalize it: `dir = normalize(light.worldMatrix * vec4(light.direction, 0))`
2. Choose up vector: `(0, 1, 0)` unless `|dirY| > 0.99`, then `(0, 0, 1)`
3. Build orthonormal basis:
    - `right = normalize(cross(up, dir))`
    - `up' = cross(dir, right)`
4. Build view matrix (column-major, forward = dir):
    ```
    V = | rx  ux  dirX  0 |
        | ry  uy  dirY  0 |
        | rz  uz  dirZ  0 |
        | -dot(r,P) -dot(u,P) -dot(dir,P) 1 |
    ```
    Where `P = light.worldMatrix[12..14]`
5. Transform all 8 corners of each ordinary caster's geometry-local AABB (`mesh.boundMin`/`boundMax`, default unit cube) through `worldMatrix` then through `view` to compute X/Y bounds in light space. For thin instances, first union the prototype corners transformed by `worldMatrix × instanceMatrix` into a world AABB, then transform that box through `view`. Do not include an uninstanced prototype or parked (zero linear transform) instances. Clamp the active count to the matrix slab length; an empty instance set contributes nothing.
6. Expand bounds by 10% (`shadowOrthoScale = 0.1`): `lMinX -= (lMaxX - lMinX) * 0.1` etc.
7. Z bounds from `orthoMinZ`/`orthoMaxZ` (camera near/far)
8. Build orthographic projection (column-major, WebGPU z=[0,1]):
    ```
    P[0]  = 2 / (lMaxX - lMinX)
    P[5]  = 2 / (lMaxY - lMinY)
    P[10] = 1 / (far - near)
    P[12] = -(lMaxX + lMinX) / (lMaxX - lMinX)
    P[13] = -(lMaxY + lMinY) / (lMaxY - lMinY)
    P[14] = -near / (far - near)
    P[15] = 1
    ```
9. Multiply: `viewProj = proj * view` (standard 4×4 multiply)

Directional ESM and PCF share `computeDirectionalLightMatrix()` in `shadow/shadow-base.ts`. Their asynchronous caster preload calls `preloadDirectionalShadowBounds(casterMeshes)`, which imports `shadow/thin-instance-shadow-bounds.ts` only when a thin-instanced caster is present. CSM imports that same helper directly instead of maintaining a separate implementation.

Before a directional refit, `prepareDirectionalShadowBounds(generator, casterMeshes)` also detects an ordinary registered caster converted to thin instancing, even when the caster-array identity is unchanged. If its helper is not ready, `_preloadRegisteredShadowCasters(generator)` in `frame-graph/shadow-inputs.ts` re-supplies the source caster set from its registration map, never a deformation wrapper's substitute list. Material-family holds use that same owner helper. This prevents a second morph/skeleton bounds application and keeps the source-list/pending checks in one place. The existing shadow-task preloader parks the generator, reports failed imports, and resumes only after a successful preload. PCF's matrix callback may return `null` to defer that refit; ESM similarly returns before fitting. Neither path advances its dirty-tracking versions or overwrites the previous shadow map while waiting. Static frames do not perform an additional caster scan.

Directional fitting projects the local box intervals through the composed affine light-view/world transform, which is exactly equivalent to taking the extrema of all eight transformed corners but avoids repeated corner transforms. Each projection row is fit with double-precision scalar extrema and written directly by scaling/translating the light view into its F32 output. This needs neither a bounds scratch allocation nor a sparse 4x4 projection allocation/multiplication. The common `getShadowLightView(light, offX, offY, offZ)` owns the node-to-world direction and floating-origin conversion for directional and spot fits. The shared `multiply4x4()` wrapper uses the existing allocation-free `multiplyMat4IntoBuffer()` kernel instead of retaining a second multiplication implementation. Private cache members follow the shadow subsystem's existing internal `_` field convention.

Generator-owned `_lightMatrix` and fitted `_viewProj` values are single packed F32 matrices, not arbitrary matrix slabs. Their copies use native `TypedArray.set()` directly. ESM's compare-and-copy helper updates the matrix only when a component differs, before bumping the generator version; UBO packing retains explicit zero initialization of the padding fields.

`preloadPcfShadowTaskState(casterMeshes, loads = [])` appends material-family imports to an owned preload batch and awaits that batch. Directional PCF supplies `[preloadDirectionalShadowBounds(casterMeshes)]` as the batch so bounds and materials still load in parallel without a nested `Promise.all` or an extra async wrapper. Spot PCF and CSM keep the default empty batch.

ESM kernel preparation selects the nearest paired-tap kernel directly: for `v = round(max(requested, 1))`, use `max(floor(v / 4) * 4 + 1, 3)`. This is the same `4k+1` selection as the former five-candidate search (ties prefer the smaller kernel), without allocating or scanning a candidate array. Gaussian weights and bilinear tap pairing are unchanged.

`getShadowCasterWorldBounds(mesh)` returns a cached `{ min: [x,y,z], max: [x,y,z] }` world AABB for an ordinary or thin-instanced caster, or `null` when no active instance contributes. CSM uses this for all casters, eliminating its separate ordinary-box corner loop and avoiding repeated transforms during camera-only refits. Its lazy `WeakMap<Mesh, ...>` cache is keyed by instance version, matrix array identity, clamped active count, mesh world-matrix version, and all six geometry-bound coordinates. The instance path computes affine center/radius extrema, preserving signed scales and shears without visiting eight corners. Stable entries reuse their output storage. This CPU-only cache holds no device resources.

The lazy directional adapter `getDirectionalShadowCaster(mesh)` returns ordinary meshes unchanged. For thin instances it reuses a cached plain bounds view whose `boundMin`/`boundMax` alias the cached world extrema and whose `worldMatrix` is identity; empty instance sets return `null`. The adapter and its identity matrix live only in the lazy feature module, not the always-loaded fitter. The fitter consumes this same matrix/bounds protocol for both cases; its caller's preload gate guarantees readiness. `getThinInstanceWorldBounds(mesh)` remains the internal bounds-only query, returning `undefined` for an ordinary mesh. Floating-origin subtraction happens after world-bound computation, exactly once, in the shared directional fit.

`Mesh.boundMin`/`boundMax` always enclose the prototype geometry before either transform, including when a consumer supplies conservative custom bounds for deformation. They must not be replaced with an aggregate instance box: precise picking, culling and physics need the prototype box. Shadow fitting derives aggregate bounds without mutating these fields. No additional public bounding-box fields or projection settings are required.

#### Spot PCF: `_computeSpotLightMatrix` (perspective)

```typescript
function _computeSpotLightMatrix(light: SpotLight, near: number, far: number): { viewProj: Float32Array; near: number; far: number };
```

**Algorithm:**

1. Transform the local direction by the light world matrix and normalize it: `dir = normalize(light.worldMatrix * vec4(light.direction, 0))`
2. Choose up vector: `(0, 1, 0)` unless `|dirY| > 0.99`, then `(0, 0, 1)`
3. Build orthonormal basis (same as ESM): `right = cross(up, dir)`, `up' = cross(dir, right)`
4. Build view matrix (column-major) from `light.worldMatrix[12..14]`
5. Build **perspective** projection (column-major, WebGPU z=[0,1]):
    - FOV = `light.angle` (full cone angle in radians)
    - Aspect = 1:1 (square shadow map)
    ```
    f = 1 / tan(FOV * 0.5)
    P[0]  = f          // aspect = 1
    P[5]  = f
    P[10] = far / (far - near)
    P[11] = 1          // perspective divide
    P[14] = -(far * near) / (far - near)
    ```
6. Multiply: `viewProj = proj * view`

The spot matrix helper is exported as internal `_computeSpotLightMatrix()` from `shadow/pcf-spotlight-shadow-generator.ts`.

---

## Pipeline Configuration

### ESM Shadow Depth Pipeline

**Vertex buffers:**

| Slot | Stride | Attribute | Location | Format    |
| ---- | ------ | --------- | -------- | --------- |
| 0    | 12B    | position  | 0        | float32x3 |

**Bind group layouts:**

Group 0 — `shadow-depth-scene`:

| Binding | Visibility | Type    | Content                          |
| ------- | ---------- | ------- | -------------------------------- |
| 0       | VERTEX     | uniform | Light view-projection (64 bytes) |

Group 1 — `shadow-depth-mesh`:

| Binding | Visibility      | Type    | Content                  |
| ------- | --------------- | ------- | ------------------------ |
| 0       | VERTEX          | uniform | World matrix (64 bytes)  |
| 1       | VERTEX+FRAGMENT | uniform | Shadow params (32 bytes) |

**Pipeline state:**

- Primitive: `triangle-list`, cull: `back`, front: `ccw`
- Depth/stencil: `depth32float`, write: `true`, compare: `less-equal`
- Color target: `rgba16float` (1 target)
- No multisample

### ESM Blur Pipeline

**Vertex buffers:** None (fullscreen triangle from vertex_index)

**Bind group layout** — `shadow-blur`:

| Binding | Visibility      | Type    | Content                  |
| ------- | --------------- | ------- | ------------------------ |
| 0       | VERTEX+FRAGMENT | uniform | BlurParams (16 bytes)    |
| 1       | FRAGMENT        | texture | Source texture (float)   |
| 2       | FRAGMENT        | sampler | Linear filtering sampler |

**Pipeline state:**

- Primitive: `triangle-list`, cull: `none`
- No depth/stencil
- Color target: `rgba16float` (1 target)

**Blur sampler:**

- `minFilter: 'linear'`, `magFilter: 'linear'`
- `addressModeU: 'clamp-to-edge'`, `addressModeV: 'clamp-to-edge'`

The final vertical blur target is stored as `ShadowGenerator._depthTexture`; receivers bind `sg._depthTexture` and `sg._depthSampler` directly, the same as PCF.

### PCF Shadow Depth Pipeline

PCF depth rendering uses the regular material renderable path with a pass-specific no-color shadow material view. The active material family (Standard, PBR, or Node) supplies vertex buffers, mesh bind groups, and the pipeline; the view only changes render feature bits to select a variant whose fragment stage writes no color.

**Standalone caster materials.** Standard/PBR no-color and ESM view factories compute and cache the source material's
render features when `_renderFeatures` is absent, using the same family-specific detector as the regular renderable
builder. Detection runs before applying the view's pass-specific feature mask. This preserves alpha testing,
base-color factors, textures, culling and registered extension detection (including PBR plugin preparation) even when
the source has never been assigned to a mesh. Existing cached features are reused without modification; pass flags
belong only to the view. Optional features must still be enabled through their normal public enablers before creating
the view. `setShadowCasterMaterial()` remains family-independent and is honoured by PCF, CSM and ESM alike: each resolves the
caster's terminal material and snapshots its generation and render features (ESM keeps them as a flat per-caster signature); the ESM task
is rebuilt (the old one retired behind the frame fence) when an override is re-pointed, cleared or rebuilt, or a caster's
material is replaced. A terminal whose ESM view factory is not imported yet parks the generator, as for a new caster array.
`rebuildMaterial()` on a material no scene mesh uses (a standalone override) advances its `_csmGen`, since no mesh rebuild
does, so the views built from the features it just dropped are rebuilt. A PBR override casts through the visible material's
group composer, so `setShadowCasterMaterial()` registers a PBR scene hook (`pbr-caster-ext-hook.ts`) that asks the group build
to load the shared `pbr-template-ext` when an override uses UV transforms or UV2; scenes that never call it pay nothing.

### Soft Transparent Shadows

`setPbrSoftTransparentShadow(material)`, `setStandardSoftTransparentShadow(material)` and
`setNodeSoftTransparentShadow(material)` are the Lite counterparts of Babylon.js `ShadowGenerator.enableSoftTransparentShadow`,
one opt-in setter per material family so each bundles only what it uses. None needs a second caster material, so textures,
uniforms and bind groups are shared with the visible material, and the material's colour pass keeps its normal shader. All three
append the same dither (`material/soft-transparent-shadow-dither.ts`) to the fragment of the caster views
(`createXxxNoColorMaterialView` and `createXxxEsmShadowMaterialView`) only:

- **PBR**: `fragments/soft-transparent-shadow-fragment.ts` is a PBR extension. `detect` sets the extension-local material bit
  `1 << 2` (free in the material bank: `PBR_HAS_ENV` uses it only in `sceneFeatures`); `frag` emits into the `AT` slot only when
  that bit is set **and** the variant is a caster view (`PBR2_NO_COLOR_OUTPUT` or `PBR2_ESM_SHADOW_OUTPUT`). Coverage is
  `alpha * material.materialAlpha`, the value the alpha test already reads (base-colour texture and factor alpha times the
  material alpha).
- **Standard**: `fragments/std-soft-transparent-shadow-fragment.ts` is a Standard extension gated on the caster-view bits
  (`NO_COLOR_OUTPUT | ESM_SHADOW_OUTPUT`), since all 32 Standard feature bits are taken. It reads `_softTransparentShadow` from the
  view's source and emits into the `AT` slot, after the opacity-texture extension. Coverage is the fragment `alpha` (material
  alpha times any opacity texture), times the diffuse texture alpha (`_ds.a`) when there is one, as in Babylon.js. The setter
  also installs a `_stdMaterialVariantKey` resolver so opted-in and ordinary
  casters never share a shader; resolvers accumulate, so material plugins still compose.
- **Node**: the setter defines an accessor on the material's `_fragmentBody` that returns the body followed by the dither when
  the receiver (the material view) carries `NODE_NO_COLOR_OUTPUT` or `NODE_ESM_SHADOW_OUTPUT`, and the plain body otherwise.
  Coverage is the alpha the graph wrote to `_NME_FRAG_OUTPUT_`. The always-loaded Node pipeline needs no hook.
- The fragment discards when the 8x8 Bayer threshold `bayer(floor(position.xy % 8)) / 64` is not below the coverage. Each coordinate
  bit pair contributes one base-4 digit of the 2x2 Bayer matrix `(2y + x + 1) % 4`, the finest pair being the most significant
  digit.
- Every filter then averages the dithered map over its footprint (PCF 5x5 taps, CSM the same, ESM the kernel blur), turning the pattern
  into partial shadowing without temporal accumulation. The map stays valid while nothing moves, so the shadow-map caches
  are unaffected.

For ESM the filtered
coverage is multiplied by `exp(depthScale * receiverDepthGap)` before it is clamped, so the default `depthScale` of 50
saturates partial coverage into a full shadow; lower `depthScale` (the lab scene uses `1`) to see it.

**Pipeline state:**

- Primitive/culling/vertex layout: inherited from the Standard/PBR material pipeline
- Depth/stencil: `depth32float`, write: `true`, compare: `less-equal`
- Bias handling: `ShadowTask` bakes Babylon-style clip-space linear bias (`bias * 0.5` for WebGPU half-Z depth) into the shadow pass view-projection matrix. PCF does **not** use WebGPU pipeline `depthBias` / `depthBiasSlopeScale`.
- **No color targets** (depth-only pass)
- **Fragment stage retained when needed** with a void entry point so material `discard` / alpha-test logic updates the depth attachment without writing color
- No multisample

**Incremental PCF casters.** The task, target, shadow camera and UBOs survive caster-set and material changes.
The state caches no-colour views and keeps persistent snapshots of the actual queued meshes separately from
`_casterMeshes`, which deformable-caster wrappers temporarily replace with the application's source array.
Each caster record stores its receive material, terminal material and renderable generation (a null entry
represents a held or materialless caster). A single cache keyed by terminal material stores each no-colour view
with its generation and captured features. Override chains sharing a terminal therefore need neither duplicate
cache entries nor separate chain pruning. Records change only when their caster is queued, so a joining caster
shares a still-current view without requeueing its peers or rebuilding parallel arrays.
One stable compaction drops removed/changed packets and reselects draw batches once. Packet resources retire
behind the frame fence. Added/changed casters are queued without binding, then `_recordedVersion = -1` makes
the scheduler resolve and bind the complete change once. `_lastCasterVersion = -1` forces the map to redraw;
task bundle/version caches are invalidated only when membership changes. Reordering/re-supplying identical
members keeps packets and bundles. Stale terminal views are invalidated before any new view is built, and
cached terminals no live packet reaches are pruned. A replaced generator depth texture or map size still retires the whole
task behind the frame fence and creates a new target.

**Caster material changes.** The PCF state snapshots each caster's terminal material, its `_csmGen` and its
`_renderFeatures`, and the caster's `_renderableGen`. A new caster array, a switched or re-pointed caster material, a
rebuilt one, a terminal material whose render features were recomputed, or a caster whose own renderable was rebuilt
makes the next ensure requeue only the affected casters. The features matter when the
terminal material is rebuilt only through meshes outside the caster set, for example an override that is also the
material of a mesh that casts no shadow: that rebuild moves only that mesh's generation, while the caster's view still
holds the features it was built from (alpha testing, culling). Features that were dropped and not recomputed yet do not
count, as for the CSM: a view built then would read none of them. A caster whose view cannot be built yet is left out of that task with a null caster snapshot,
using the same `holdShadowCaster` check as the CSM reconcile: the no-colour view factory of its family is not imported
(the registered set is re-supplied, so the generator is parked once while it imports), or the material it casts through
itself has no completed group build in this scene. While the held casters stay held, an ensure returns the existing task;
once a hold lifts, or the change is reverted, the next ensure queues the caster into the same task. This applies to the first
build too, since a caster can switch family while the registration preload imports.

### PCF Main-Pass Integration

Standard, PBR, and Node shadow receivers use asynchronously prepared sampling algorithms. Node retains its own group-1 binding and dispatcher assembly. There is no generator-side PCF shader registration path; the generator only exposes receiver-facing texture/sampler/UBO resources.

**Receiver bind group entries for main pass:**

| Binding | Type                 | Content                                                |
| ------- | -------------------- | ------------------------------------------------------ |
| 0       | `texture_depth_2d`   | Shadow depth texture                                   |
| 1       | `sampler_comparison` | Comparison sampler (compare: `less`, linear filtering) |

**Receiver shader fragments:**

- **Declarations:** `@group(2) @binding(0) var shadowTex: texture_depth_2d; @group(2) @binding(1) var shadowCompSampler: sampler_comparison;`
- **Function:** `computeShadowWithPCF(posFromLight, depthMetric, darkness, mapSize, invMapSize) → f32`
- **Call site:** `shadow = computeShadowWithPCF(input.vPositionFromLight, input.vDepthMetric, shadowInfo.shadowsInfo.x, shadowInfo.shadowsInfo.y, shadowInfo.shadowsInfo.z);`

---

## Shader Logic

### ESM Material Shadow View Vertex Path

```wgsl
struct SceneUniforms { viewProjection: mat4x4<f32> };            // @group(0) @binding(0)
struct MeshUniforms  { world: mat4x4<f32> };                     // @group(1) @binding(0)
struct ShadowParams  {
  biasAndScale: vec4<f32>,  // x=bias, y=unused, z=depthScale, w=unused
  depthValues: vec4<f32>,   // Directional x=0,y=1; spot PCF receiver x=0,y=far
};                                                                // @group(1) @binding(1)

struct VertexOutput {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) vDepthMetricSM: f32,
};

@vertex fn main(@location(0) position: vec3<f32>) -> VertexOutput {
  worldPos = mesh.world * vec4(position, 1.0)
  clipPos  = scene.viewProjection * worldPos
  vDepthMetricSM = (clipPos.z + depthValues.x) / depthValues.y + bias
}
```

**Depth metric formula:**

```
vDepthMetricSM = (clipPos.z + 0) / 1 + 0.00005
               = clipPos.z + bias
```

For WebGPU directional lights, `depthValues = (0, 1)`. For spot PCF receiver sampling, `depthValues = (0, far)`, matching Babylon.js `SpotLight.getDepthMinZ()/getDepthMaxZ()` in WebGPU half-Z mode.

### ESM Material Shadow View Fragment Output

For a dithered caster with roughly constant depth over the filter footprint, the blurred texel contains
coverage times the exponential depth encoding; discarded samples contribute zero. The receiver multiplies
that coverage by the exponential of the caster–receiver depth gap and clamps the result. A large depth
scale can therefore turn partial coverage into a fully dark shadow. Lab scene 366 uses a depth scale of
`1` in both engines to show the coverage without changing the engine default.

The caster material's normal fragment logic runs first, including alpha test, `DiscardBlock`, and clip-plane discard. Like the no-color view, the ESM shadow view drops the shading-only normal-map and spec-gloss features and refraction (see [06-pbr-material.md](06-pbr-material.md#material-views-and-rebuild)). The ESM shadow view then replaces the final color output with the fixed ESM encoding:

```wgsl
@fragment fn main(@location(0) vDepthMetricSM: f32) -> @location(0) vec4<f32> {
  depthSM = clamp(exp(-min(87.0, depthScale * vDepthMetricSM)), 0.0, 1.0)
  return vec4(depthSM, 1.0, 1.0, 1.0)
}
```

**ESM encoding formula:**

```
output.r = clamp(exp(-min(87.0, 50.0 * depth)), 0, 1)
```

The `min(87.0, ...)` prevents float overflow in `exp()`. The result is stored in the red channel. Closer fragments (depth ≈ 0) produce values near 1.0; farther fragments produce values near 0.0.

### Shadow Depth Vertex Shader — PCF

PCF no longer owns a custom position-only depth vertex shader. `ShadowTask` renders casters through Standard/PBR/Node no-color shadow material views, so the normal material vertex path handles mesh features such as morph targets, skeletons, thin instances, UV-dependent alpha tests, and future material vertex extensions. No-color shadow variants emit a void fragment stage when discard logic is required; no color attachment or dummy texture is bound. Bias is baked into the task scene UBO's light-space view-projection matrix; PCF does not use WebGPU pipeline depth-bias state.

### PCF Sampling Function (injected into main pass fragment shader)

```wgsl
fn computeShadowWithPCF(
  posFromLight: vec4<f32>,
  depthMetric: f32,
  darkness: f32,
  mapSize: f32,
  invMapSize: f32,
) -> f32 {
  // Project to shadow UV
  let clipSpace = posFromLight.xyz / posFromLight.w;
  let uv = vec2(0.5 * clipSpace.x + 0.5, 0.5 - 0.5 * clipSpace.y);
  if (uv out of [0,1]) { return 1.0; }  // outside shadow map → fully lit

  let depthRef = clamp(clipSpace.z, 0.0, 1.0);

  // 5×5 optimised bilinear PCF (9 taps via 3×3 grid with fractional offsets)
  var tc = uv * mapSize + 0.5;
  let st = fract(tc);
  let base = (floor(tc) - 0.5) * invMapSize;

  // Bilinear weights from sub-texel position
  let uvw0 = 4.0 - 3.0 * st;
  let uvw1 = vec2(7.0);
  let uvw2 = 1.0 + 3.0 * st;

  // Optimised sample offsets (3 per axis)
  let u = vec3((3.0 - 2.0*st.x)/uvw0.x - 2.0, (3.0+st.x)/uvw1.x, st.x/uvw2.x + 2.0) * invMapSize;
  let v = vec3((3.0 - 2.0*st.y)/uvw0.y - 2.0, (3.0+st.y)/uvw1.y, st.y/uvw2.y + 2.0) * invMapSize;

  // 9 comparison samples (3×3 grid), weight sum = 144
  var sh = 0.0;
  for each (ui, vi) in 3×3 grid:
    sh += uvw_u * uvw_v * textureSampleCompareLevel(shadowTex, shadowCompSampler, base + vec2(u[ui], v[vi]), depthRef);
  sh /= 144.0;

  return mix(darkness, 1.0, sh);
}
```

### Shadow Blur Vertex Shader (`shadow-blur.vertex.wgsl`)

```wgsl
struct BlurParams {
  delta: vec2<f32>,   // texel step direction
  _pad: vec2<f32>,
};                    // @group(0) @binding(0)

@vertex fn main(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  // Fullscreen triangle (oversized, clipped by rasterizer)
  positions = [(-1, -1), (3, -1), (-1, 3)]
  clipPos = vec4(positions[vertexIndex], 0, 1)
  sampleCenter = p * vec2(0.5, -0.5) + 0.5   // clip → UV
}
```

### Shadow Blur Fragment Shader (`shadow-blur.fragment.wgsl`)

Implements a 33-tap Gaussian blur matching Babylon's `kernelBlur` post-process with `blurKernel = 64`.

**Tap structure:** 26 bilinear taps + 7 dependent taps = 33 total.

**Bilinear tap offsets (26 values, symmetric pairs):**

```
±31.43122487, ±29.43554136, ±27.43986765, ±25.44420309,
±23.44854704, ±21.45289886, ±19.45725789, ±17.46162348,
±15.46599496, ±13.47037167, ±11.47475294, ±9.4791381,
±7.48352647
```

**Bilinear tap weights (26 values, symmetric pairs):**

```
0.00096573, 0.00096573, 0.00164886, 0.00164886,
0.0027182,  0.0027182,  0.00432655, 0.00432655,
0.00664916, 0.00664916, 0.00986638, 0.00986638,
0.01413558, 0.01413558, 0.01955395, 0.01955395,
0.02611683, 0.02611683, 0.03367998, 0.03367998,
0.04193613, 0.04193613, 0.05041622, 0.05041622,
0.05852177, 0.05852177
```

**Dependent tap offsets (7 values, symmetric pairs + center):**

```
-5.48791739, 5.48791739, -3.49231018, 3.49231018,
-1.49670415, 1.49670415, 0.0
```

**Dependent tap weights (7 values):**

```
0.06558884, 0.06558884, 0.0709754, 0.0709754,
0.07415683, 0.07415683, 0.0374872
```

**Fragment algorithm:**

```wgsl
@fragment fn main(@location(0) sampleCenter: vec2<f32>) -> @location(0) vec4<f32> {
  var blend = vec4(0.0);

  // 26 bilinear taps
  for (i in 0..26) {
    coord = sampleCenter + params.delta * OFFSETS[i]
    blend += textureSample(srcTex, srcSampler, coord) * WEIGHTS[i]
  }

  // 7 dependent taps
  for (i in 0..7) {
    coord = sampleCenter + params.delta * DEP_OFFSETS[i]
    blend += textureSample(srcTex, srcSampler, coord) * DEP_WEIGHTS[i]
  }

  return blend;
}
```

---

## State Machine / Lifecycle

### Frame-Graph Scheduling

`registerSceneWithShadowSupport(scene)` installs an internal frame-graph `ShadowTask` before the default swapchain scene render task. Shadow textures are owned by each `ShadowGenerator`; shadow rendering is owned by `ShadowTask`. On every frame, `ShadowTask.execute()` reads `engine._currentEncoder`, loops `scene.lights`, and renders each light's shadow generator. The returned draw counts are summed by `FrameGraph.execute()` together with the scene render task.

ESM generators expose their depth/blur resources to `ShadowTask`. Caster meshes are registered as `ShadowTask` inputs. During `record()`, PCF creates a depth-only `RenderTask` over the generator's depth texture; ESM creates an ESM color+depth `RenderTask` over its task resources. Both paths create one shadow material view per unique caster material.

Each generator state owns an aggregate `_recordedVersion`. `ShadowTask` snapshots `scene._renderableVersion` before recording and publishes that snapshot only after every inner pass records successfully. A partial cascade failure therefore leaves the old value intact for retry, and a scene mutation during recording leaves a deliberately stale snapshot that forces the next frame to record again. Shadow camera facades similarly carry their installed cache version themselves, so PCF, ESM, and CSM updates advance `camera.worldMatrixVersion` directly instead of maintaining a second counter in task state.

The ESM horizontal and vertical blur passes share one internal recording helper. Each still
creates the current target view, clears to transparent black, stores the result, binds the same
blur pipeline and its axis-specific bind group, and draws three vertices. Horizontal output
feeds vertical input; the reported draw count remains the caster count plus two.

### ESM Initialization (once)

1. Create shadow params UBO (bias, depthScale, depthValues)
2. Create 4 GPU textures: ESM target, depth buffer, blur-H target, blur-V target
3. Create blur pipeline, blur UBOs, and blur bind groups
4. Create shared receiver shadow UBO
5. Store ESM-only task resources via the internal resource map
6. Return `ShadowGenerator` with `_shadowType: 'esm'`

Scene setup separately registers caster meshes as `ShadowTask` inputs via `setShadowTaskCasterMeshes()`.

### PCF Initialization

1. Create single depth-only texture (`depth32float`, RENDER_ATTACHMENT + TEXTURE_BINDING)
2. Create comparison sampler (`compare: 'less'`, linear filtering)
3. Create shadow params UBO (bias, texel size, depthValues)
4. Register caster meshes as `ShadowTask` inputs; the task wraps the generator's depth texture in a depth-only render target
5. Return `ShadowGenerator` with `shadowType: 'pcf'`

### Per-Frame Rendering — ESM (`ShadowTask`)

```
Recompute light matrix → update shared receiver shadow UBO if dirty

Pass 1: Shadow Depth
  ├─ Clear esmTexture to (0,0,0,0), depthBuf to 1.0
  ├─ Build/record a material-view RenderTask from ShadowTask caster inputs
  └─ Draw each caster through the material renderable path

Pass 2: Blur Horizontal
  ├─ Clear blurTexH to (0,0,0,0)
  ├─ Set blurPipeline
  ├─ Set group(0) = blurHBG (delta=(1/blurSize, 0), source=esmTexture)
  └─ draw(3)  // fullscreen triangle

Pass 3: Blur Vertical
  ├─ Clear blurTexV to (0,0,0,0)
  ├─ Set blurPipeline
  ├─ Set group(0) = blurVBG (delta=(0, 1/blurSize), source=blurTexH)
  └─ draw(3)  // fullscreen triangle

Returns: casters.length + 2  (depth draws + 2 blur passes)
```

### Per-Frame Rendering — PCF (`ShadowTask`)

```
ShadowTask.record()
  ├─ Create one Standard/PBR/Node no-color shadow MaterialView per unique caster material
  ├─ Create a depth-only RenderTask targeting the generator's depth texture
  └─ Add each caster mesh to the task with its no-color shadow material view

ShadowTask.execute()
  ├─ Recompute spot or directional light matrix if the light/caster state is dirty
  ├─ Update the shared receiver shadow UBO
  └─ Execute the depth-only RenderTask

Pass 1: Shadow Depth (single pass, depth-only)
  ├─ colorAttachments: []  (no color output)
  ├─ Clear depthTexture to 1.0
  ├─ Set group(0) = task scene UBO (biased light viewProjection)
  └─ Draw each caster through the material renderable path

Returns: casters.length  (depth draws only — no blur passes)
```

## Babylon.js Equivalence Map

| Babylon Lite                                                                                      | Babylon.js                                                              |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `createEsmDirectionalShadowGenerator()`                                                           | `new ShadowGenerator(mapSize, light)` with directional ESM config       |
| `createPcfSpotlightShadowGenerator()`                                                             | `new ShadowGenerator(mapSize, light)` with spotlight PCF config         |
| `createPcfDirectionalShadowGenerator()`                                                           | `new ShadowGenerator(mapSize, light)` with directional PCF config       |
| `ShadowGenerator._shadowType === 'esm'`                                                           | `ShadowGenerator.useBlurExponentialShadowMap = true`                    |
| `ShadowGenerator._shadowType === 'pcf'`                                                           | `ShadowGenerator.usePercentageCloserFiltering = true`                   |
| `EsmDirectionalShadowGeneratorConfig.mapSize`                                                     | `ShadowGenerator.mapSize`                                               |
| `EsmDirectionalShadowGeneratorConfig.depthScale`                                                  | `ShadowGenerator.depthScale`                                            |
| `EsmDirectionalShadowGeneratorConfig.bias`                                                        | `ShadowGenerator.bias`                                                  |
| `EsmDirectionalShadowGeneratorConfig.blurScale`                                                   | `ShadowGenerator.blurScale`                                             |
| `EsmDirectionalShadowGeneratorConfig.darkness`                                                    | `ShadowGenerator.darkness`                                              |
| `EsmDirectionalShadowGeneratorConfig.frustumEdgeFalloff`                                          | `ShadowGenerator.frustumEdgeFalloff`                                    |
| `EsmDirectionalShadowGeneratorConfig.forceRefreshEveryFrame`                                      | Force shadow-map rendering for dynamic/deforming casters                |
| `PcfSpotlightShadowGeneratorConfig.normalBias` / `PcfDirectionalShadowGeneratorConfig.normalBias` | `ShadowGenerator.normalBias`                                            |
| ESM encoding (`exp(-depthScale*d)`)                                                               | `ShadowGenerator.useBlurExponentialShadowMap = true`                    |
| 33-tap Gaussian blur (kernel=64)                                                                  | `ShadowGenerator.useKernelBlur = true; .blurKernel = 64`                |
| PCF 5×5 bilinear (9 optimised taps)                                                               | `ShadowGenerator.filteringQuality = SM_PCF`                             |
| `_computeDirectionalLightMatrix()`                                                                | `DirectionalLight._setDefaultAutoExtendShadowProjectionMatrix()`        |
| `_computeSpotLightMatrix()`                                                                       | `SpotLight._setDefaultShadowProjectionMatrix()`                         |
| `shadowOrthoScale = 0.1` (expand)                                                                 | `DirectionalLight.shadowOrthoScale = 0.1`                               |
| Directional `depthValues = [0, 1]`                                                                | `DirectionalLight.getDepthMinZ()=0`, `getDepthMaxZ()=1` (WebGPU half-Z) |
| Spot PCF `depthValues = [0, far]`                                                                 | `SpotLight.getDepthMinZ()=0`, `getDepthMaxZ()=far` (WebGPU half-Z)      |
| `setShadowTaskCasterMeshes()`                                                                     | `ShadowGenerator.addShadowCaster(mesh)` render-list input equivalent    |
| `ShadowTask.execute()`                                                                            | Scene/frame orchestration before receiver rendering                     |
| ESM `ShadowGenerator._depthTexture`                                                               | `ShadowGenerator.getShadowMap()` (after blur passes)                    |
| `_lightMatrix`                                                                                    | `ShadowGenerator.getTransformMatrix()`                                  |
| `writeShadowUboFields()`                                                                          | Internal UBO packing in Babylon's shadow system                         |
| `ShadowGenerator._version`                                                                        | No direct equivalent — Lite uses version for dirty tracking             |

---

## Dependencies

### shadow-base.ts

- `../mesh/mesh.js` — `Mesh`, `MeshInternal` interfaces

### esm-directional-shadow-generator.ts (ESM)

- `../light/directional-light.js` — `DirectionalLight` interface
- `../engine/engine.js` — `Engine`, `EngineInternal`
- `./shadow-base.js` — shared shadow params and receiver UBO helpers
- `../../shaders/shadow-blur.vertex.wgsl` — blur vertex shader (raw import)

### pcf-spotlight-shadow-generator.ts (PCF)

- `../light/spot-light.js` — `SpotLight` interface
- `../engine/engine.js` — `Engine`, `EngineInternal`
- `./shadow-base.js` — shared light matrix, matrix multiply, shadow UBO/params helpers
- `./shadow-generator.js` — `ShadowGenerator` type
- `./pcf-shadow-task-hooks.js` — shared PCF task preload/state/render helpers

### pcf-directional-shadow-generator.ts (Directional PCF)

- `../light/directional-light.js` — `DirectionalLight` interface
- `../mesh/mesh.js` — `Mesh` interface for caster AABB fitting
- `../engine/engine.js` — `Engine`, `EngineInternal`
- `./shadow-base.js` — shared light matrix, matrix multiply, shadow UBO/params helpers
- `./shadow-generator.js` — `ShadowGenerator` type
- `./pcf-shadow-task-hooks.js` — shared PCF task preload/state/render helpers and PCF task state types

### pcf-shadow-task-hooks.ts

- `../frame-graph/render-task.js` — internal material-view render task used for PCF depth passes
- `./shadow-base.js` — shared caster-version, camera, render-target, and receiver UBO helpers
- `./shadow-generator.js` — `ShadowGenerator` and task-state contracts

### frame-graph/shadow-task.ts

- `../engine/engine.js` — `EngineContext`, `EngineContextInternal`
- `../scene/scene-core.js` — `SceneContext`, `SceneContextInternal`
- `./task.js` — `Task`
- `./shadow-inputs.js` — task-owned caster mesh input accessors

---

## Test Specification

1. **ESM light matrix computation** — Given a directional light at direction `(-1, -3, 2)` with caster meshes, verify the computed view-projection matrix produces correct NDC coordinates for known world points.
2. **ESM encoding** — For depth value 0.5 and depthScale 50: `exp(-min(87, 50 * 0.5)) = exp(-25) ≈ 1.389e-11 ≈ 0` (clamped). For depth 0.01: `exp(-0.5) ≈ 0.6065`.
3. **Blur weight normalization** — Sum of all 33 weights (26 bilinear + 7 dependent) should equal ≈ 1.0.
4. **ESM render pass count** — `ShadowTask` should encode exactly 3 ESM render passes; return value = `casters.length + 2`.
5. **PCF render pass count** — `ShadowTask` should execute exactly 1 depth-only render task per dirty PCF shadow map; return value = `casters.length`.
6. **Texture dimensions** — ESM with `mapSize=1024, blurScale=2`: ESM is 1024², blur textures are 512². PCF with `mapSize=512`: depth texture is 512².
7. **UBO sizes** — Scene: 64B, shadow params: 32B, mesh: 64B, blur: 16B.
8. **ESM default config** — Verify: `mapSize=1024, depthScale=50, bias=0.00005, blurScale=2, darkness=0, frustumEdgeFalloff=0, orthoMinZ=1, orthoMaxZ=10000, forceRefreshEveryFrame=false`.
9. **PCF default config** — Verify: `mapSize=512, bias=0.00005, darkness=0, normalBias=0, near=1, far=10000 or light.range, forceRefreshEveryFrame=false`.
10. **PCF spot light matrix** — Verify perspective projection uses `light.angle` as FOV, 1:1 aspect, correct near/far.
11. **PCF shadowsInfo packing** — `[darkness, mapSize, 1/mapSize, 0]`.
12. **Caster dirty tracking** — After mutating a mesh's worldMatrixVersion, `ShadowTask` detects the task-owned caster input versions and re-executes the material-view render task. `setMeshVisible`/`setSubtreeVisible` bump the node's `_visVersion` when its flag changes, which the caster version sum includes, so hiding or re-showing a caster redraws a cached map; a bare `mesh.visible` write does not.
    12b. **Forced refresh** — With `forceRefreshEveryFrame=true`, `ShadowTask` re-executes the PCF material-view render task even if light and caster world matrix versions are unchanged, covering morph targets and other GPU-driven deformations.
13. **writeShadowUboFields** — Output Float32Array(24) matches expected layout: [lightMatrix×16, depthValues.x, depthValues.y, 0, 0, shadowsInfo×4].
14. **Receiver output stability** — Empty, ESM-only, PCF-only, mixed, and non-contiguous Standard/PBR slot lists reproduce byte-exact fragment objects, including binding order and PBR `AD` → `AS` remapping.
15. **Receiver feature isolation** — Built Standard/PBR wrappers have no static fallback-core or algorithm import; ESM and PCF helper modules contain only their own WGSL codegen.
16. **Prepared algorithm guard** — An ESM-only prepared factory rejects PCF slots and a PCF-only factory rejects ESM slots rather than silently emitting an invalid receiver.
17. **CSM slot forwarding** — A list containing CSM forwards only CSM light indices to the registered receiver factory.
18. **Mixed CSM + ESM/PCF receivers** — Standard and PBR receivers built with the real CSM receivers declare every shadow light's group-2 resources in light-slot order, matching the bind group, and sample each light with its own algorithm.
19. **Shadow layout cache key** — A PCF-only and a CSM+PCF PBR scene built on one device get separate group-2 layouts (3 and 6 entries).

---

## File Manifest

| File                                                     | Role                                                                                                                                                                       |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shadow/shadow-base.ts`                              | Shared shadow math, params UBO, receiver UBO, and `writeShadowUboFields()` helpers                                                                                         |
| `src/shadow/shadow-generator.ts`                         | Shared `ShadowGenerator` contract                                                                                                                                          |
| `src/shadow/esm-directional-shadow-generator.ts`         | Directional ESM generator — shadow params UBO, ESM/depth/blur textures, blur pipeline, receiver UBO, task resource accessors, and directional AABB-fit matrix helper       |
| `src/shadow/pcf-spotlight-shadow-generator.ts`           | Spot PCF shadow generator — factory function, spot light matrix helper, depth texture/comparison sampler ownership, and spot receiver depth values                         |
| `src/shadow/pcf-directional-shadow-generator.ts`         | Directional PCF shadow generator — factory function, directional AABB-fit matrix helper, depth texture/comparison sampler ownership, and directional receiver depth values |
| `src/frame-graph/shadow-inputs.ts`                       | Public caster-mesh input registration for shadow tasks                                                                                                                     |
| `src/frame-graph/shadow-task.ts`                         | Internal frame-graph task that schedules shadows before receiver rendering and renders PCF/ESM casters via Standard/PBR/Node shadow material views                         |
| `src/shadow/pcf-shadow-task-hooks.ts`                    | Shared PCF preload/state/render hooks used by spot and directional PCF generators                                                                                          |
| `src/shader/fragments/shadow-fragment-core.ts`           | Combined synchronous compatibility entry for direct internal callers                                                                                                       |
| `src/shader/fragments/shadow-algorithms.ts`              | Shared algorithm preparation, descriptor types, and projection source for all material families                                                                            |
| `src/shader/fragments/shadow-fragment-builder.ts`        | Algorithm-neutral one-pass Standard/PBR receiver fragment assembly                                                                                                         |
| `src/shader/fragments/shadow-fragment-esm.ts`            | ESM-only receiver bindings, sampling call, and WGSL helpers                                                                                                                |
| `src/shader/fragments/shadow-fragment-pcf.ts`            | PCF-only receiver bindings, sampling call, and WGSL helpers                                                                                                                |
| `src/shader/fragments/shadow-fragment-mixed.ts`          | Mixed CSM + ESM/PCF receiver composition in light-slot binding order                                                                                                       |
| `src/material/node/node-shadow-emitter.ts`               | Prepared Node group-1 declarations, varyings, bindings, and shadow-factor dispatch                                                                                         |
| `src/material/node/node-shadow.ts`                       | Combined synchronous Node compatibility entry                                                                                                                              |
| `src/material/standard/fragments/std-shadow-fragment.ts` | Standard receiver preparation, CSM/mixed dispatch, scene-local caching, and fragment ID                                                                                    |
| `src/material/pbr/fragments/pbr-shadow-fragment.ts`      | PBR receiver preparation, CSM/mixed dispatch, fragment ID, and `AD` → `AS` remapping                                                                                       |
| `shaders/shadow-blur.vertex.wgsl`                        | Blur vertex shader: fullscreen triangle generation + UV computation                                                                                                        |

The spot matrix helper lives in `shadow/pcf-spotlight-shadow-generator.ts`. Point-light shadow files are listed in [Point Light Shadows](62-point-light-shadows.md#file-manifest).
