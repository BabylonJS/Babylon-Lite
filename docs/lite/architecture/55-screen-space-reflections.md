# Module: Screen-Space Reflection Tracing

> Package path: `packages/babylon-lite/src/post-process/screen-space-reflections.ts`

## Purpose

Provide an opt-in, bounded, reverse-Z Hi-Z tracer for screen-space reflections on
mirror and rough surfaces. It produces **incident linear-HDR radiance and hit
confidence**, pre-filtered by each surface's GGX lobe, not a composited scene
image. It is deliberately independent of
Babylon.js's SSR implementation.

**The task does not change the rendered image.** Its output is a reflection buffer
that must be composited into the frame, and only the material that shaded a pixel
knows how much environment specular it already added there. The engine provides that
composition **for PBR materials only** (`createScreenSpaceReflectionCompositeTask`, see
"PBR material composition"): it replaces each material's environment specular by the
reflections. **Standard and Node materials have no engine composite**: the application
writes its own composite pass, following "Composition with other materials". There is
deliberately no generic composite task: outside the material, the environment
reflection a material added cannot be separated from its color, so a generic pass
could only add the reflections on top, which counts that environment reflection
twice wherever the material has one, a condition the task cannot check.

SSR intentionally does not reproduce Babylon.js's SSR pixels: this is an exception to
the pixel-parity rule limited to SSR, not to ordinary material rendering or other parity
requirements. Its numerical behavior is validated by focused WebGPU shader tests
instead of Spector.GPU captures.

Allocating an `rgba16float` render target does **not** make the PBR color output
linear: PBR applies image processing in its shader. Callers must provide a genuinely
linear source. For PBR materials the opt-in composite (see "PBR material
composition") does both: a geometry pass that lists
`createEnvironmentSpecularTextureDescription()` writes the linear PBR color and each
material's environment-specular share, and `createScreenSpaceReflectionCompositeTask`
replaces that environment specular by the reflections where they hit. Other material
families (Standard, Node) have no such integration: the application composites them
itself (see "Composition with other materials").
The source holds whatever radiance the caller wants reflected. Alpha-blended
surfaces write no depth, so no ray can hit them: when their color is in the source,
it is reflected where a ray hits the surface behind them, as in Babylon.js, which
reflects its final image. To keep them out of reflections, draw them after the pass
that feeds SSR, testing the same depth, like HDRP, whose color pyramid precedes its
transparents (the Hill Valley demo does this). To keep them in, let the geometry
renderer draw them into its real-color output (parity scene 369): they write neither
depth nor any geometry output, so the normals and reflectivity keep describing the
depth surfaces. Babylon.js's PREPASS convention, which Lite followed until then,
blends their data over the surface behind them where their alpha exceeds 0.4 while
keeping that surface's depth; the tracer, which intersects each depth texel's plane
along its normal, then tested the wrong plane there. Hill Valley's power lines
(horizontal quads, their wires drawn by the opacity texture) gave the sky's depth
their downward normal, which broke their reflection into dashes. Either way their
reflection is misplaced: the ray passes them and reflects the wire drawn over the sky
it hits.
Rough reflections are a deterministic single-frame approximation of the GGX lobe
(see "Rough reflections"), not stochastic sampling with temporal accumulation
(an opt-in stochastic variant was evaluated and removed; see "Rough reflections").
Where confidence is missing, an optional prefiltered environment cube fills in, so
the output is the complete specular reflection of every reflective pixel.

Its inputs are separate, reusable frame-graph products: the reverse-Z depth pyramid
(`createDepthPyramid` + `createDepthPyramidTask`), and the source's mip chain
(`createMipMappedRenderTarget` + `createGenerateMipMapsTask` with `filter: tentMipmapFilter`).
SSR builds neither.

## Public API Surface

```ts
export type ScreenSpaceReflectionEnvironment = CubeTexture | EnvironmentTextures;

export interface ScreenSpaceReflectionTaskConfig {
    name?: string;
    sourceTexture: RenderTarget;
    depthPyramid: DepthPyramid;
    normalTexture: RenderTarget;
    reflectivityTexture: RenderTarget;
    camera: Camera;
    maxDistance?: number;
    maxSteps?: number;
    thickness?: number;
    bias?: number;
    edgeFade?: number;
    maxRoughness?: number;
    roughnessFadeStart?: number;
    minReflectance?: number; // default 0: every reflective pixel is traced
    roughnessBlur?: number;
    environment?: ScreenSpaceReflectionEnvironment | null;
    environmentIntensity?: number;
    environmentRotationY?: number;
}

export interface ScreenSpaceReflectionTask extends Task {
    readonly sourceTexture: RenderTarget;
    readonly depthPyramid: DepthPyramid;
    readonly normalTexture: RenderTarget;
    readonly reflectivityTexture: RenderTarget;
    readonly camera: Camera;
    readonly outputTexture: RenderTarget;
    enabled: boolean;
    maxDistance: number;
    maxSteps: number;
    thickness: number;
    bias: number;
    edgeFade: number;
    maxRoughness: number;
    roughnessFadeStart: number;
    minReflectance: number;
    roughnessBlur: number;
    environment: ScreenSpaceReflectionEnvironment | null;
    environmentIntensity: number;
    environmentRotationY: number;
}

export function createScreenSpaceReflectionTask(config: ScreenSpaceReflectionTaskConfig, engine: EngineContext, scene?: SceneContext): ScreenSpaceReflectionTask;

// post-process/screen-space-reflections-reduced-resolution.ts (opt-in)
export interface ScreenSpaceReflectionReducedResolutionSettings {
    enabled: boolean; // mutable; false traces every pixel again
    scale: 0.5 | 0.25; // mutable; default 0.5 (one ray per 2×2 pixels), 0.25 one per 4×4 (rough reflections)
}
export function enableScreenSpaceReflectionReducedResolution(task: ScreenSpaceReflectionTask): ScreenSpaceReflectionReducedResolutionSettings;

// post-process/screen-space-reflection-composite.ts (opt-in, PBR materials only;
// Standard and Node materials: application composite, see "Composition with other materials")
export function createEnvironmentSpecularTextureDescription(): GeometryRendererTextureDescription; // { type: 12 }
export interface ScreenSpaceReflectionCompositeTaskConfig {
    name?: string;
    reflections: ScreenSpaceReflectionTask;
    specularTexture: RenderTarget; // the geometry pass's geometryEnvironmentSpecularTexture
    colorTexture?: RenderTarget; // its linear real color; default reflections.sourceTexture
    strength?: number; // share of the environment specular replaced; default 1
}
export interface ScreenSpaceReflectionCompositeTask extends Task {
    readonly reflections: ScreenSpaceReflectionTask;
    readonly specularTexture: RenderTarget;
    readonly colorTexture: RenderTarget;
    readonly outputTexture: RenderTarget; // linear HDR rgba16float, the color's size
    strength: number; // mutable, finite and nonnegative
}
export function createScreenSpaceReflectionCompositeTask(
    config: ScreenSpaceReflectionCompositeTaskConfig,
    engine: EngineContext,
    scene?: SceneContext
): ScreenSpaceReflectionCompositeTask;

// texture/prefilter-cube-texture.ts
export interface PrefilterCubeTextureOptions {
    gammaSpace?: boolean; // default true: 8-bit faces decoded with gamma 2.2 before filtering
}
export function prefilterCubeTexture(cube: CubeTexture, options?: PrefilterCubeTextureOptions): CubeTexture;
export function disposePrefilteredCubeTexture(cube: CubeTexture): void; // destroys a prefilterCubeTexture result

// frame-graph/depth-pyramid.ts (additions; DepthPyramidTaskOptions.source keeps its Texture2D contract)
export interface DepthPyramidTaskOptions {
    name?: string; // default "depth-pyramid"
    pyramid: DepthPyramid;
    source: () => Texture2D | null;
}
export interface DepthPyramidRenderTargetTaskOptions {
    name?: string; // default "depth-pyramid"
    pyramid: DepthPyramid;
    source: () => RenderTarget | null; // single-sample depth attachment; the pyramid follows the target's size
}
export function createDepthPyramidTask(engine: EngineContext, scene: SceneContext, opts: DepthPyramidTaskOptions | DepthPyramidRenderTargetTaskOptions): Task;
```

The factories and types are exported from the single root package entry point.
There is no module-level registration or allocation, and no general renderer,
material, or scene module imports the feature. SSR imports only the types of its
inputs: the depth pyramid, mip generation and cube prefiltering stay out of a
bundle that does not create them.

A typical graph, after a geometry pass that writes the linear source, its depth,
`VIEW_NORMAL` and `REFLECTIVITY`:

```ts
const depthPyramid = createDepthPyramid(engine, { width: 1, height: 1, reduce: "nearestFarthest" });
addTask(scene, createDepthPyramidTask(engine, scene, { name: "depth-pyramid", pyramid: depthPyramid, source: () => geometry.geometryDepthTexture }));
// radiance = createMipMappedRenderTarget({ format: "rgba16float", samples: 1, size: engine }), written by an earlier pass
addTask(scene, createGenerateMipMapsTask({ name: "color-mips", targetTexture: radiance, filter: tentMipmapFilter }, engine, scene));
const ssr = createScreenSpaceReflectionTask(
    { sourceTexture: radiance, depthPyramid, normalTexture, reflectivityTexture, camera, environment: prefilterCubeTexture(await loadCubeTexture(engine, url)) },
    engine,
    scene
);
addTask(scene, ssr);
```

With PBR materials, the same graph composites the reflections into the materials
(the geometry pass's `targetTexture` is the mipmapped linear `radiance`):

```ts
const geometry = createGeometryRendererTask(
    {
        textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }, { type: GeometryTextureType.REFLECTIVITY }, createEnvironmentSpecularTextureDescription()],
        targetTexture: radiance, // written linear: before exposure, tone mapping and fog
        targetTextureClearColor: linearClearColor,
    },
    engine,
    scene
);
// ... depth pyramid, mips and ssr as above, without an environment: misses keep each material's IBL ...
const composite = createScreenSpaceReflectionCompositeTask({ reflections: ssr, specularTexture: geometry.geometryEnvironmentSpecularTexture! }, engine, scene);
addTask(scene, composite);
// composite.outputTexture is linear HDR: apply image processing (e.g. createImageProcessingTask) to display it.
```

With Standard or Node materials the engine graph ends at `ssr`: until the application
adds its own composite pass reading `ssr.outputTexture` (see "Composition with other
materials"), the reflections are computed but never shown.

`createDepthPyramidTask` accepts an engine-owned render target as `source`: it reads its depth
attachment through a cached `depth-only` view (rebuilt when the attachment texture
changes) and resizes the pyramid to the target before building it, so the pyramid
follows canvas resizes. A `Texture2D` source keeps the previous contract (the
caller resizes the pyramid) and throws when its size differs from the pyramid's. A
render target without a depth attachment, or with a multisampled one, throws. The
pyramid rebuilds its pipelines, sampler and texture when the engine's device is replaced
(device-lost recovery): `build` and `resize` compare the live device, and the new
texture is a new `texture` wrapper, so consumers such as SSR rebind. `width` and
`height` report the source size the pyramid is built for, and `source` the depth
texture its last `build` read. A render-target source is passed through
`DepthPyramidRenderTargetTaskOptions`; `DepthPyramidTaskOptions.source` keeps its
`Texture2D` contract, so code reading it is unaffected.

### Input contract

All inputs describe the **same current frame**, full viewport, camera, and pixel
grid. Color/normal/reflectivity attachments and the depth behind the pyramid must
be single-sample. Inputs, the pyramid and the environment belong to their producers
and are never disposed by SSR.

| Input                 | Format / contents                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `sourceTexture`       | `rgba16float` or `rgba32float`, linear scene radiance before exposure, tone mapping, gamma, or contrast; optional mips   |
| `depthPyramid`        | `nearestFarthest` (`rg32float`) pyramid of the reverse-Z depth (far/background clear `0`), rebuilt this frame before SSR |
| `normalTexture`       | `rgba16float` or `rgba32float`, signed normalized **view-space shading normal** in RGB, geometry validity A              |
| `reflectivityTexture` | `rgba8unorm`, `rgba16float`, or `rgba32float`, linear F0 in RGB, perceptual smoothness `1 - roughness` in A              |
| `environment`         | Optional GGX-prefiltered radiance cube; `EnvironmentTextures` (e.g. `loadEnvironment`) or `prefilterCubeTexture` output  |

The normal and reflectivity contracts match the geometry renderer's
`VIEW_NORMAL` and PBR `REFLECTIVITY` outputs, and must describe the surfaces in the
depth pyramid (see the alpha-blended surfaces above). Normals include normal mapping;
depth-derived geometric normals are not a replacement for that material input.
Dielectrics with nonzero F0 participate: this is not a metals-only effect.

`VIEW_NORMAL` uses Babylon.js's view-space handedness. In right-handed builds it
is therefore `diag(1, 1, -1)` times Lite's internal view normal. Lite's projection
and internal view space are always left-handed (+Z forward), so the tracer
negates the input normal's Z component only in right-handed builds; all ray,
projection, and orthographic calculations remain in that internal space.

A source without mips is read with `textureLoad` only (the hit texel), so
`rgba32float` needs no `float32-filterable` feature; it is bound as
`unfilterable-float` with a nearest sampler. A source with a mip chain must have a
filterable format (`float32-filterable` for `rgba32float`); it is bound as `float`
with a trilinear sampler, and rough hits read it with `textureSampleLevel` at an
explicit LOD. The task keeps one trace layout per kind and switches when the
source's mip count changes. Refresh the mips after the source is drawn each frame;
SSR does not check that they are current.

The pyramid's `source` (the depth its build read this frame) is the full-resolution
depth for the tracer, the receiver filter and the upsample; its levels, which start at
half resolution, are the tracer's coarser mips. Its format is checked when recording
(`rg32float`, i.e. `nearestFarthest`); its source size must equal the inputs' when
SSR executes, after a render-target-driven pyramid task has resized it.

Inputs must be allocated by preceding frame-graph tasks before `record()`.
Non-full camera viewports, mismatched dimensions, missing attachments, and
unsupported formats fail explicitly. First-stage transparency/layered-depth
support is not provided.

### Defaults and validation

| Setting                |                  Default | Accepted range                        |
| ---------------------- | -----------------------: | ------------------------------------- |
| `maxDistance`          |                    `100` | finite, strictly positive             |
| `maxSteps`             |                    `128` | integer `[1, 512]`                    |
| `thickness`            |                    `0.1` | finite, strictly positive, view units |
| `bias`                 |                      `0` | finite, nonnegative, view units       |
| `edgeFade`             |                   `0.05` | `[0, 0.5]`; `0` disables fading       |
| `maxRoughness`         |                    `0.6` | `[0, 1]`                              |
| `roughnessFadeStart`   | `min(0.4, maxRoughness)` | `[0, maxRoughness]`                   |
| `minReflectance`       |                      `0` | `[0, 1]`; `0` traces every pixel      |
| `roughnessBlur`        |                      `1` | `[0, 16]`; `0` keeps mirror rays      |
| `environment`          |                   `null` | see the input contract; mutable       |
| `environmentIntensity` |                      `1` | finite, nonnegative                   |
| `environmentRotationY` |                      `0` | finite, radians around world Y        |

Invalid numbers, including NaN, infinity, values that overflow float32, and
positive distances that underflow to float32 zero, throw; they are not silently
clamped. Mutable controls are validated at their per-frame CPU boundary.
`maxRoughness`/`roughnessFadeStart` fade confidence to zero for surfaces too rough
for screen-space reflections (Unreal also defaults to 0.6); `roughnessBlur` scales
the GGX lobe that blurs rough reflections and selects the environment's LOD. `1`
approximates the lobe; `0` traces mirror reflections at every roughness, reads the
sharp environment mip and skips the receiver filter. Surfaces the roughness fade
fully hides are not traced; with an environment they reflect it alone.
`minReflectance` is a performance setting: pixels whose specular reflectance at
their view angle (Schlick's Fresnel of the maximum F0 channel) stays below it are not
traced either, and their confidence fades in up to twice it, so no seam appears where
the view angle crosses it. Dielectrics (F0 0.04) seen at moderate angles reflect too
little for the trace to matter: 0.05 skips 26% of the chess demo's tracing at
1920×1080, at the price of the board's faint reflections of the pieces near the
camera (they keep the IBL).

## Internal Architecture

The task owns one `rgba16float` output target, its cached pipelines/bind groups,
a reusable uniform upload array and, without an environment, a 1×1 empty cube that
keeps the bind group layout valid. While rough reflections are blurred it also
owns, at output resolution, the trace's premultiplied radiance and confidence
(`rgba16float`) and spread (`rgba16float`: traced mask, mask × σ along, mask × σ
across), both with full mip chains downsampled together by binomial mip blits
(`prepareTentMipmapPair`: one pass per level writes both chains as two render targets), and a
per-pixel lobe target (`rgba16float`: σ along and
across the screen-space ray, ray direction). The filter resources are created on
the first blurred frame and never for `roughnessBlur: 0`. It owns neither the depth
pyramid nor the source mips. The pyramid comes from the depth-pyramid generator in
`nearestFarthest` mode: an `rg32float` chain whose R keeps the nearest surface
(reverse-Z `max`) and G the farthest non-background surface (`min` over depths
`> 0`; `0` when a tile holds only cleared background, so the sky never blocks
skipping). Its full-resolution level would only duplicate the depth in both channels,
so it starts at half resolution: its first pass reduces the depth itself, and the
tracer reads level 0 from the depth (`texture_depth_2d`, 4 bytes per texel) and level
`k > 0` from pyramid level `k − 1`. This removed the full-resolution copy pass and
halved the bytes of every full-resolution depth read (the pyramid's cost went from
0.040 to 0.023 ms at 1920×1080). The tracer loads both levels every iteration and
selects one: a branch on the level made the trace 6–10% slower, issuing the two
loads one after the other in warps whose rays sit at different levels.

The output target is a stable managed `RenderTarget` object at the inputs' size;
attachment identities can change on resize or recovery. The trace, its filter
targets and the receiver filter run at the traced size: the inputs' size, or
`ceil(size / 2)` (`ceil(size / 4)` at a quarter) with reduced resolution (below), where
the `dimensions` uniform's output width/height hold the traced size and each traced
texel reads the input pixel `floor((texel + 0.5) · input / traced)`. Reduced resolution
is an opt-in module (`enableScreenSpaceReflectionReducedResolution`) that installs an internal adapter
(`task._resolution`): it owns the reduced `rgba16float` target the final trace or
filter pass writes, and the upsample's shader, pipeline and bind group; the task
keeps only the hook, so bundles that do not import it carry none of its code.

Uniform layout, 72 floats / 288 bytes:

| Float offset | WGSL member     | Contents                                                                                                                                                   |
| -----------: | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
|          `0` | `projection`    | Current view-to-clip matrix, `mat4x4f`                                                                                                                     |
|         `16` | `invProjection` | Current inverse projection, `mat4x4f`                                                                                                                      |
|         `32` | `view`          | Camera view matrix; its transposed rotation turns view directions to world                                                                                 |
|         `48` | `dimensions`    | Input width/height, output width/height                                                                                                                    |
|         `52` | `trace`         | Max distance, max steps, thickness, normal bias                                                                                                            |
|         `56` | `options`       | Edge fade, maximum roughness, roughness fade start, orthographic                                                                                           |
|         `60` | `blur`          | Roughness blur, max source LOD (`min(mips − 1, 8)`, 0 without mips), receiver σ cap (half the output height, px), coarsest level of the trace's mip chains |
|         `64` | `environment`   | LOD scale, LOD offset, intensity (0 without environment), rotation Y                                                                                       |
|         `68` | `reflectance`   | Minimum reflectance (`minReflectance`), three unused floats                                                                                                |

Trace bindings: uniform buffer at 0, Hi-Z pyramid at 1, view normals at 2, reflectivity at
3 (`textureLoad`), the source at 4 with its sampler at 5 (see the input contract),
the environment cube at 6 and its sampler at 7, and the pyramid's source depth at 8. The
receiver filter binds the uniforms, the source depth at 1, normals, the lobe target and the
reflectivity (`textureLoad`), the trace radiance at 3 and spread at 8 (filterable, all
mips) with a trilinear sampler at 9, and the environment cube and sampler at 6 and 7.

## Pipeline Configuration

Producers, before SSR in the same frame: the depth pyramid task (reductions)
and, when the source has mips, the mip generation task.

1. With `roughnessBlur: 0` (or `maxRoughness: 0`), render a fullscreen triangle
   into the SSR output, one bounded ray per output texel, resolving the
   environment fallback in the same pass.
2. Otherwise, trace into the radiance, lobe and spread targets (three color
   attachments), blit the mip chains of the radiance and the spread (one pass per
   level, `log2(max(width, height))` each), then filter into the output, resolving
   the environment fallback in that pass.
3. With half resolution, both write the reduced target instead, and one
   full-resolution pass upsamples it into the output.

No depth attachment, blending, MSAA, atomics, subgroups, or ray lists.

RGB is the reflected radiance **premultiplied by confidence**, pre-filtered by the
surface's GGX lobe on rough surfaces, plus the environment radiance weighted by
`1 − confidence`; A is confidence, fractional where the receiver filter mixes hits
and misses. Without an environment RGB is the premultiplied hit radiance alone. RGB
is not multiplied by F0, Fresnel, or a BRDF response, so an HDRP-style integration
adds `rgb · FGD` to the lit color and a lerp-style one computes
`color · (1 − a·F) + rgb·F`. Reflective surfaces that are not traced (rougher than
`maxRoughness`, faded out) get the environment with confidence 0. Pixels without a
reflective surface (no depth, invalid normal, zero F0) and a disabled task produce
`(0, 0, 0, 0)`.

## Shader Logic

### Coordinates and ray construction

Use top-left texture coordinates, consistently with existing post-processes:

```text
ndc = (2*u - 1, 1 - 2*v, depth, 1)
view = (invProjection * ndc).xyz / (invProjection * ndc).w
uv = (0.5 + 0.5*clip.x/clip.w, 0.5 - 0.5*clip.y/clip.w)
```

Skip clear depth, invalid/zero normals, zero F0, and surfaces outside the
configured roughness cutoff. Normalize the shading normal. Perspective incident
direction is `normalize(viewPosition)`; orthographic incident direction is
`(0, 0, 1)` in Lite's internal left-handed view space, in both builds. Reflect that direction about the
shading normal. Bias the view-space origin along the normal by `bias`, 0 by
default: the traversal never hits the receiver's own texel or its eight neighbours,
so no offset is needed against self-intersection, and any offset raises the mirror
by about that distance. A 0.01 offset (the former default) put Hill Valley's car
reflection about 2 pixels above the exact planar mirror in a 1304-pixel-tall view
(the car is about 6 units away), while distant facades did not move; without it the reflection
is within 0.1 pixel of the mirror, like Babylon.js's. `bias` remains for surfaces whose shading normals
disagree with the depth buffer.

Build the finite segment from biased origin to
`origin + reflectedDirection * maxDistance`. Clip in homogeneous space against
WebGPU's six frustum planes:

```text
x + w >= 0, w - x >= 0, y + w >= 0, w - y >= 0,
z >= 0, w - z >= 0
```

Intersect each linear plane-distance constraint with the segment parameter
interval. Reject an empty interval or degenerate/nonpositive homogeneous W.
Project the clipped endpoints to UV/depth. Their difference is the screen-space
ray direction; do **not** divide by its Z component. This supports constant-depth
and near-horizontal rays without NaNs.

### Conservative Hi-Z traversal

Use a screen-space parameter `t` in `[0, 1]`. Start just beyond the initial pixel
boundary to avoid immediately reflecting the receiver. Bound all traversal by
`maxSteps` and the clipped segment end. Rays shorter than one screen pixel miss.

For mip `m`, use `scale = 2^m`. The pyramid's mip 0 matches the inputs (validated at
execution), so a level's size is `max(baseDimensions >> m, 1)`, computed with shifts
rather than `textureDimensions` in the loop. Map the current base-level texel
coordinate to `min(baseCoord >> m, mipDimensions - 1)`.

**Odd-size mip cells are not uniform UV subdivisions.** The existing reduction
folds an extra odd row/column into the last cell. Lower boundaries are
`cell * scale / baseDimensions`; the upper boundary of the last cell is exactly
`1`. Other upper boundaries are `(cell + 1) * scale / baseDimensions`.
Using `floor(uv * mipDimensions)` instead can skip real geometry.

Compute the next XY cell-boundary parameter, ignoring axes with zero ray
direction: the ray's reciprocal screen direction (0 on axes with
`|direction| <= 1e-20`) and the reach scale below are computed once per ray, and a
level's texel size is `2^m / baseDimensions`. On a clear tile, or while wholly in front of its nearest depth,
advance to a safe boundary and ascend. Use a conservative depth roundoff margin of
`4e-7 * max(abs(rayDepth), abs(tileDepth))` when proving that the ray is in front of
a tile. For rays going away from the camera, intersect the nearest-depth plane before
advancing past it. When the ray is behind the nearest depth, also skip the tile
(advance and ascend) if the ray's view depth over the whole tile segment,
`min(view(t).z, view(min(exitT, 1)).z)`, exceeds `reach(farthestViewZ)`, where
`reach(z) = z + thickness + 15 * footprint(z)` is the early-exit bound of the texel
test below. `reach` grows with `z`, so the farthest texel bounds the whole tile:
no texel in it can be hit. Otherwise descend.

At mip 0, run the texel hit test below over the ray's parameter interval
`[t, min(exitT, 1)]` inside the texel. A failed texel always advances to the next
texel. If the ray's NDC depth at the texel exit is behind (less than) the texel depth
and its view depth there is within `reach(texelViewZ)`, stay at mip 0: every coarser
cell containing this texel would report a possible hit too, so re-testing it only
doubles the cost of grazing behind surfaces. Otherwise ascend.

**Ascent hysteresis.** After any descent (behind a tile, or onto a tile's
nearest-depth plane), the next advance stays at its level instead of ascending.
That avoids re-testing the coarser tile that was just found "behind". Along a
receding surface such as a floor, plain Hi-Z alternates "advance at k / fail at
k+1 / descend", two iterations per step. Ordinary advances ascend one level.

Measured on a mirror-floor test scene (1280×720, RTX 5070 Ti), the farthest-depth skip
and the hysteresis produce bit-identical output at 512 steps for 13% less GPU time.
At 128 steps, rays converge within the budget: relative L1 error against the exact
mirror image drops from 11.45% to 10.28% for 9% more time.

Every XY advance includes a small positive parameter epsilon
`max(1e-6, 1e-4 / screenRayPixelLength)` to cross boundaries monotonically.
Never sample outside the viewport or outside the texture's mip range.

### Hit validation and confidence

Candidates are mip-0 texels with non-clear depth. View-space ray points come from
the precomputed homogeneous ray
`view(t) = (H0 + t*Hd).xyz / (H0 + t*Hd).w`, with
`H0 = invProjection * (2*origin.x - 1, 1 - 2*origin.y, origin.z, 1)` and
`Hd = invProjection * (2*dir.x, -2*dir.y, dir.z, 0)`: one matrix product per ray, not
per step.

- Skip texels less than two pixels from the receiver in both screen axes.
- Early exit without texture reads when
  `entry.z - centerViewZ > thickness + 15 * footprint`, where `centerViewZ` is the
  view depth of the texel center and
  `footprint = max(2 / (W * P00), 2 / (H * P11)) * (P23 * centerViewZ + P33)` is the
  texel's view-space size (column-major projection `P`). Planes are used only when
  `|n·sight| >= 0.05`, so a texel's plane deviates from its center depth by at most
  `20 * 0.71` footprints inside the texel; the ray cannot hit it.
- Reject normals with no geometry validity or zero length.
- Float32 roundoff tolerance `r = min(thickness * 0.01, 1e-5 * max(abs(centerViewZ), 1))`:
  a ray within `r` in front of a surface counts as reaching it, so constant-depth rays
  do not disappear because projection/reconstruction changed the last depth bit.
- **Texel plane.** Each texel is the plane through its center view position `S` with
  the normalized shading normal `n`. `sight = normalize(entry)` in perspective,
  `(0, 0, 1)` in orthographic; `facing = n·sight`.
    - `facing < -0.05` (camera-facing): `s0 = n·(entry - S)`. If `s0 > r`, hit iff
      `n·(view(t1) - S) <= r`: a front-to-back crossing inside the texel footprint.
      Otherwise the ray is behind the plane by `s0 / facing` along the camera ray;
      hit iff that is `<= thickness` and `n·reflected < 0`.
    - Otherwise (edge-on or back-facing shading normal): require `n·reflected < 0` and
      use the constant-depth step. Behind at entry (`entry.z >= stepSurface.z - r`): hit iff
      the view distance from the entry to the step surface at the same screen position
      is `<= thickness`. In front: hit iff the exit NDC depth is `<= depth`.
- **Hit point.** A front-to-back crossing hits where the ray crosses the texel's
  plane, `t = t0 + (t1 − t0)·u0/(u0 − u1)` with `u = s·w` (the plane distance `s` times the
  ray's homogeneous `w`, which is linear in the screen-space parameter while `s` alone is
  not under perspective), rather than at the texel entry `t0`. The
  hit distance sizes the rough lobe; taken at the entry it is quantized per texel, and
  the receiver filter turned those steps into bands between neighbouring rows.

A constant-depth step makes rays enter steep texels already behind the center
depth. That produced alternating accepted/rejected rows (hatching) on surfaces
seen at grazing angles. The plane removes it, and also keeps a planar receiver
from occluding its own grazing rays.

Hits are **binary**. Confidence is the screen fade
`smoothstep(0, edgeFade, distanceToNearestScreenEdge)` at the hit texel center (or
`1` when disabled) times the roughness fade from `1` to `0` over
`[roughnessFadeStart, maxRoughness]`; equal endpoints define a hard cutoff. Against
the exact mirror ground truth, an earlier `(1 - smoothstep(0, thickness, d))^2`
thickness falloff removed ~5% of valid reflection energy and is gone. Only accepted
hits load source radiance, at the hit texel (or, for rough hits, from the source
mips around it).

### Rough reflections

Rough surfaces trace the same mirror ray; only the radiance returned for it is
filtered. GGX microfacet slopes follow a bivariate Student-t (ν = 2): reflected
directions deviate from the mirror direction with the radial CDF `r²/(4α² + r²)`
(`α` = perceptual roughness², small angles) in the plane of incidence, a lobe with
a median of `2α` and heavy tails. Across the plane of incidence the spread is
`N·V` times narrower (clamped to `≥ 0.1`): tilting the microfacet normal sideways
turns the reflection by only `N·V` as much. At the hit distance `d` a lobe of
angular `σ` therefore covers an ellipse of `σ·d` by `σ·(N·V)·d`. It is sharp near
contact, wide far away, and streaked along the view direction at grazing angles,
like GGX. All angles scale with `roughnessBlur`.

With a mipmapped source, the lobe is two Gaussians fitted to GGX's quantiles
(5–95%): a **core** of `σ = 1.22α` holding 61% of the energy and a **tail** of
`σ = 3.58α` (CDF error 45× lower than a single Gaussian). Without mips, a single
Gaussian of `σ = 1.7α`, which matches the median, goes to the receiver filter.

- **Source mips (at the hit).** Mips downsampled by the binomial `[1 3 3 1] / 8`
  (`createGenerateMipMapsTask` with `tentMipmapFilter`) and read trilinearly blur by
  about `σ = 0.62·2^lod` source pixels, so a footprint of `σ` pixels (projected at the
  hit depth) is read at `lod = log2(1.6σ)`. Box mips (the default kernel) blur by
  `0.5·2^lod`, so they under-blur by about 20% and shimmer under camera motion (see
  "Temporal stability"), capped at `min(mips − 1, 8)`; at `lod ≤ 0`
  the exact hit texel is loaded. The core is read at an isotropic `0.7` of its
  narrow axis (`σ·(N·V)·d`), which also blurs reflections on receivers too small or
  curved for the receiver filter. The tail, which that filter does not carry, is
  read at its full narrow axis (`4.19×` the core read). The hit radiance is
  `0.61·core + 0.39·tail`: one more trilinear read per hit.
- **Receiver filter (at the receiver).** Each traced pixel stores the core's
  remaining `σ` along and across its screen-space ray (all of it without mips),
  projected at its virtual image depth (`receiverZ + d`) and capped at half the
  output height. Far hits on grazing receivers need hundreds of pixels: at roughness
  0.5 the core alone spreads by ~0.3 rad, about 250 px along the ray at 1280×720.
  A single pass covers that ellipse at a cost independent of `σ`.
  On a planar receiver, neighbouring receivers see neighbouring points of the virtual
  image: a neighbour's reflection reaches this pixel when the angle between their
  reflected rays falls within the lobe. That angle grows with the screen distance and
  shrinks with the neighbour's hit distance, so every neighbour spreads by its **own**
  footprint (a scatter-as-gather, like depth-of-field gathers). Far hits blur widely,
  near ones stay sharp, and a reflected silhouette blends from both sides: blur grows
  with the distance between the receiver and what it reflects. Gathering with the
  receiver's σ instead kept reflected silhouettes crisp inside and added a wide glow
  outside, with no growth with distance.
  The trace radiance (premultiplied by confidence) and its spread (traced mask, mask ×
  σ along, mask × σ across) have binomial mip chains, downsampled together
  (`prepareTentMipmapPair`), read
  trilinearly (a level blurs by `σ ≈ 0.62·2^lod` pixels, `lod = log2(1.6σ)`); a
  footprint's mip means give its traced coverage and mean
  lobe. The gather reaches the footprints of the neighbours that reach the receiver,
  never its own: the larger of a coarse mean σ (read at the level of 1/8 of the σ
  cap) and the mean read at a level twice that coarse mean. Up to 13 taps along the
  ray, one every 2 pixels up to `±2·reach` (spaced `reach/3` beyond 6 per side,
  none below half a pixel), carry the along share; the outermost pair is weighted by
  the fractional tap count, so taps fade in as the reach grows. The centre tap reads
  the mips at the receiver's across σ, the others at least at the tap spacing and the
  across reach, so the taps leave no gaps. The previous reach, `max(own σ, mean read
at twice the own σ)` with `⌈reach⌉` taps per side, stepped wherever the own σ
  jumps: a ray that misses stores the lobe of the distance it travelled (to
  `maxDistance` or the frustum), unrelated to the hits next to it, so the tap layout
  changed abruptly along the reflection of an object's top edge, drawing hard
  horizontal lines and blocks across rough floors (most visible with a small
  `roughnessBlur`, where reaches fall between 0.5 and 6 pixels). A tap weighs its footprint's normalized Gaussian,
  `exp(−½·(offset/σ_along)²) / (σ_along·max(σ_across, tap blur))`, where `1/σ²` is the
  solid-angle density (a near hit covers more of the lobe per pixel), times the
  receiver's plane (its pixel within 1% of the receiver's view distance) and normal
  (`(n·n')^8`) similarity, checked at the tap's texel with the receiver's normal. Both
  the filtered radiance and the denominator carry the footprint's traced coverage (a
  normalized convolution): untraced pixels neither receive nor contribute, while misses
  count with zero confidence and soften hit/miss boundaries. Every weight varies
  continuously from one receiver to the next. Taps past the screen edge clamp to it,
  since dropping them, weighting partly traced footprints as fully traced ones, or
  switching a bicubic reconstruction's grid at integer levels each stepped the
  weights between neighbouring rows (banding). Coarse mips may mix a neighbouring
  traced surface into the footprint, a mild bleed limited to large footprints; mean
  plane tests read from the mips instead reject curved receivers (a mean `n·p`) or
  partly covered footprints (a mean depth, whose centroid leaves the footprint
  centre), and left patches on Hill Valley's road.

Untraced pixels keep a negative lobe and resolve to the environment alone.
Rays that miss store the lobe of the distance they travelled.

The receiver's fades (roughness between `roughnessFadeStart` and `maxRoughness`, and
the `minReflectance` fade, both in `ssrTraceFade`) are applied once, at the pixel that
resolves: the trace returns the hit's own confidence (edge fade included) and the
fade separately; the mirror path multiplies them, while the blurred path writes the
hits' unfaded radiance and confidence, which the filter blends over neighbours with
other fades before scaling the result by this pixel's fade. A pixel halfway through
the roughness fade among mirrors therefore keeps half its confidence, and a mirror
among faded neighbours keeps all of it, at any resolution.

The earlier filter, two separable passes of 13 full-resolution taps capped at
`max(4, 2% of the output height)` pixels, under-blurred far reflections on rough
grazing receivers by up to ~18×: at roughness 0.5 the reflection kept the structure
of the mirror image (the sky and the white building behind the DeLorean in Hill
Valley), which a GGX lobe that wide averages away. The mip filter costs the same.

**Evaluated and removed: stochastic GGX rays.** An opt-in variant traced rays
importance-sampled from each pixel's GGX lobe (visible normals, one or two per pixel,
interleaved 3×3 strata), reused its `(2r + 1)²` neighbourhood's samples with a
BRDF/density ratio estimator (Stachowiak 2015) and read each hit at its
filtered-importance-sampling footprint, without history: FidelityFX SSSR without its
temporal stages. Occlusion then follows every sampled direction, which converges to a
more accurate rough reflection. Without temporal accumulation, however, its noise
stayed clearly visible even with two rays per pixel and 7×7 reuse, where the cost rose
several-fold; one ray with 5×5 reuse already took 1.1–2.35 ms on Hill Valley against
about 1.05 ms, as rough rays diverge. Making it usable needs a temporal pipeline
(motion vectors, reprojected history, a denoiser), with its ghosting and motion noise.

### Temporal stability

The tracer keeps no history, so a static camera renders the same frame every time.
Under camera motion, two things change from frame to frame that should not:

- **Box mips.** A 2×2 box level keeps a hard edge within one texel; read between
  texels, the bilinear result shows the level's grid (staircases along hit/miss and
  silhouette edges, 16–128 px wide at the LODs rough reflections read), and content
  moving by a pixel changes coarse texels abruptly. A rough reflection therefore
  "swam" and flickered while the camera turned or moved, although mirror
  reflections, which read no mips, did not. Both pyramids contribute: the source
  mips read at the hit, and the trace's radiance and spread read by the receiver
  filter. Both now use the binomial `[1 3 3 1] / 8` downsampling (four bilinear taps
  per texel), which attenuates what a level cannot hold before decimating.
- **Unstable hits.** Hit/miss decisions flip between neighbouring rays as they move
  by a sub-pixel amount (combs under objects, missing rows on the far skybox). A
  mirror shows them as pixel noise; the receiver filter averages them, so their
  residue is low-frequency. Without temporal accumulation they remain.

Measured on Hill Valley with the camera turning about its position (yaw only, through
the demo's "Camera yaw" slider), so an ideal renderer's frames are exact homographies
of each other, reflections included: after stabilizing each frame's neighbours onto it,
the second temporal difference of 32×32 block means on reflective pixels,
`|v(i) − (v(i−1) + v(i+1)) / 2|` (8-bit levels), isolates flicker from the slow, nearly
linear changes of screen-space limits. At 1° per frame (about 15 px), composite: no SSR
0.123 (resampling floor); mirror 0.322; material roughness 0.345 with box mips, 0.209
binomial; uniform roughness 0.15, 0.275 → 0.227. Reflection buffer alone: material
roughness 0.899 → 0.490 (binomial trace mips only: 0.586), roughness 0.15 0.771 →
0.615. A fixed tap count instead of `ceil(reach)` changed nothing. Binomial generation
costs 0.002 ms more for the source mips at 1280×720; the trace and filter times stay
within run-to-run noise (≤ 0.01 ms).

### Reduced resolution

`enableScreenSpaceReflectionReducedResolution(task)` traces one ray per 2×2 input
pixels (per 4×4 at `scale` 0.25) and runs the receiver filter, its mip chains and its
σ cap (half the traced height) at that size. A full-resolution pass then upsamples the reduced target: a
reflective pixel blends the four reduced texels around it with their bilinear weights,
keeping those whose input pixel lies on its plane (within 1% of its view distance) and
whose normal agrees with its own (`(n·n')^8`), so reflections neither leak across
silhouettes nor onto other surfaces. The plane is the depth buffer's: on each axis the
neighbour nearer in depth gives a tangent, so it does not span a silhouette; shading
normals bent by normal maps, or the analytic test planes, would reject texels of the
same surface. Where no texel passes (curved surfaces seen at grazing angles leave the
tangent plane within a texel), the texels facing the same way blend by their normal
similarity alone; a pixel no texel represents (a reflective feature thinner than a
texel between them) gets the environment with confidence 0, and non-reflective pixels
zero, as at full resolution. Each pixel gets its own trace fade (`ssrTraceFade`: the
roughness fade, times the `minReflectance` fade) in place of its texels'. A pixel the
full-resolution tracer would skip (weight 0) gets the environment alone with
confidence 0 whatever its neighbours hit, and texels traced from such pixels, which
hold only their environment, do not count for their neighbours. Every reduced texel
holds its traced pixel's own faded value (the trace's in the mirror path; the filter's,
which blends unfaded neighbours and applies that pixel's fade, in the blurred path), so
`hit·c·f + env·(1 − c·f)` with that pixel's fade `f` and a confidence `c ≤ 1`. Where the fades differ
(this pixel's below 1, or any texel's), each texel has the
pixel's environment (standing for its neighbours' on the same surface) removed, the
fade-weighted sums give the unfaded premultiplied hit and confidence (capped at 1), and the pixel's
own fade is applied as the tracer would: a uniform surface is not faded twice, and a
pixel at roughness 0.59 among mirrors keeps the small confidence of its fade instead of
theirs. Unfaded texels around an unfaded pixel blend as they are, with no environment
lookup. The returned settings are mutable: `enabled = false`
traces every pixel again and releases the reduced target, and a new `scale`
reallocates it (any other value than 0.5 or 0.25 throws).

Measured on an RTX 5070 Ti at 1280×720 with alternating builds, the whole SSR cost
(depth pyramid, source mips, trace, receiver filter with its mips, upsample), full →
half → quarter: Hill Valley's material roughness 0.542 → 0.274 → 0.172 ms, uniform
roughness 0.5 0.556 → 0.280 → 0.189 ms, mirror preset 0.389 → 0.194 → 0.126 ms, the
showcase 0.507 → 0.286 → 0.204 ms, the chess demo 0.696 → 0.333 → 0.199 ms. A quarter
traces a quarter of half's rays but its trace only runs 2.3 times faster (neighbouring
rays diverge more), and the depth pyramid, source mips and full-resolution upsample keep
their cost, so it saves about a third of the half-resolution total. On the mirror test
scene, relative L1 against the exact mirror image is 9.4% at full resolution, 11.5% at
half and 13.7% at a quarter; block-averaged (8×8) rough reflections change by less than
0.5 percentage point at either scale. Rough reflections are therefore
unchanged down to a quarter; mirror reflections lose detail finer than two pixels at
half (wheel spokes) and four at a quarter (the power lines' reflections break up), and
thin features of the hit/miss pattern alias, e.g. the one-pixel ring of misses along
the showcase torus's inner silhouette becomes dotted. A quarter therefore suits scenes
whose reflective surfaces are rough.

### Environment fallback

Where confidence is missing, the final pass of either path (the unblurred trace,
or the receiver filter) adds the environment:
`rgb = hit·confidence + env·(1 − confidence)`. For a reflective pixel (depth > 0,
valid normal, max(F0) > 0) it looks up the dominant direction of the GGX lobe
rather than the mirror direction `R` (reflection of the view ray, or `(0, 0, 1)` in
orthographic, about the shading normal): rough lobes weighted by `cos θ` peak off
`R`, toward the normal. As HDRP reads its sky and reflection probes (Frostbite's fit
with HDRP's tuning), with `a = 1 − α`:
`D = lerp(lerp(N, R, (√a + α)·saturate(a² + a·(N·V)²)), R, smoothstep(0, 1, α²))`,
which is `R` at roughness 0. On the Hill Valley road at roughness 0.5 this reads the
sky well above the horizon instead of near it. It turns `D` to world space with
the transposed view rotation (`(vec4(D, 0) · view).xyz`; in right-handed builds the
view matrix already holds the Z mirror), rotates it around Y by
`environmentRotationY` and, like the PBR IBL lookup, negates Z in right-handed
builds. It reads the cube at
`lod = clamp(log2(cubeSize · α) · lodGenerationScale + lodGenerationOffset, 0, mips − 1)`
with `α = min(roughness² · roughnessBlur, 1)`, times `environmentIntensity`. A
`CubeTexture` uses scale 0.8 and offset 0. Without an environment the task binds a
1×1 empty cube and uploads intensity 0, which skips the lookup (one uniform branch).

The environment is not mixed toward irradiance as Babylon.js's PBR does with
`alphaG` (SSR has no spherical harmonics); the composition owns that choice.

### Prefiltered environment cube

`prefilterCubeTexture(cube, { gammaSpace })` convolves a mipmapped
`CubeTexture` (e.g. `loadCubeTexture`) with the GGX lobe into a new linear
`rgba16float` cube of the same face size and a full mip chain, queued on the device
at once (one compute dispatch per mip, 8×8 workgroups). Mip `m` holds
`α = min(2^(m/0.8) / size, 1)`, Babylon.js's LOD mapping, so the lookup above reads
the right lobe. Mip 0 is a copy: `copyTextureToTexture` (bit-exact) when the source
is linear (`gammaSpace: false`), has the output's `rgba16float` format and
`COPY_SRC` usage, otherwise a decoding dispatch at α = 0. Each texel addresses its
direction in the WebGPU cube-face convention, so any cube the hardware samples
correctly is prefiltered correctly, every mip in the same orientation as mip 0. It
importance-samples the GGX lobe with `N = V = R` over Hammersley points
(`φ = 2πi/N`, `ξ = reverseBits(i)·2⁻³²`) and reads the source mip whose texel solid
angle matches each sample's share of the lobe (filtered importance sampling:
`lod = clamp(0.5·log2(1 / (N·pdf·Ω_texel)) + 1, 0, sourceMips − 1)`). `N` is 512,
or 1024 for a source without mips, whose sparse samples all read mip 0. With
`gammaSpace` (default true: 8-bit image faces) each sample is decoded with gamma 2.2
before it is accumulated; the source's own mips (generated by `loadCubeTexture` in
`rgba8unorm`) and the hardware's (tri)linear filtering still average encoded values,
as Babylon.js does with gamma cubes (see "Known limitations"). The output has `TEXTURE_BINDING | STORAGE_BINDING | COPY_DST`
usage, plus `COPY_SRC` once `_enablePrefilteredCubeCopySource()` (called by
`enablePbrLocalCubemap`) lets local probe arrays copy environments. The result is a
`CubeTexture` that the caller owns and releases with `disposePrefilteredCubeTexture`
once nothing renders with it (never a cached `loadCubeTexture` result); the source may
be destroyed once the call returns. Device-loss recovery does not rebuild it (no
recovery path rebuilds a `CubeTexture`): after a device replacement, prefilter the
cube again on the new device and assign it before SSR renders. An `EnvironmentTextures`
from `loadEnvironment` is recovered in place by scene recovery, and SSR rebinds it.
`PREFILTER_LOD_GENERATION_SCALE` (0.8) is the matching LOD scale. The HDR
loader prefilters its equirectangular cube with it (`prefilterHdrCubemap`).

When the output carries the environment, the material composition must **replace**
the material's environment specular with it (weighted by the material's specular
response, applied exactly once) rather than add both; without it, the composition
must blend environment specular and SSR specular by confidence. Either way,
preserve diffuse/direct lighting. Do not add this output to final scene color
unweighted. The PBR composite below does exactly this; for Standard and Node
materials, see "Composition with other materials".

### PBR material composition

`post-process/screen-space-reflection-composite.ts` (opt-in) integrates the
reflections into PBR materials in linear HDR, in one extra full-screen pass and one
extra 4-byte geometry output, the way a deferred renderer splits its environment
specular (Godot writes a separate specular buffer for SSR; here only its share is
stored).

**Geometry output.** `createEnvironmentSpecularTextureDescription()` installs geometry
texture type 12 (`EnvironmentSpecular`, `rgba8unorm`, cleared to zero) and returns
its description, so a geometry renderer created afterwards lists it and exposes
`geometryEnvironmentSpecularTexture`. The descriptor, the composer writer and a PBR
extension are installed only by that call: ordinary geometry bundles carry none of
them, and the material composers dispatch every installed typed output (mesh
blending's tag, this one) through one internal `_geometryOutputWriters` table. A pass
requesting it is PBR-only (Standard and Node composers throw); per material, its PBR
shader:

- keeps the real color **linear**: the color before image processing (fog,
  exposure, tone mapping, gamma, contrast) is captured at the `NI` slot and restored
  after it (`BC`); the capture's fragment id sorts last so every other contribution
  to those slots (lightmaps, unlit, linear transmission guards) comes first;
- writes `rgb = saturate(finalRadianceScaled / color)`, the share of that color which
  is the environment specular it added (an 8-bit ratio: `share · color` recovers it
  to half a step of the color, wherever the color itself is), and
  `a = seo · eho`, the specular and horizon occlusion the material applied to it.
  Sheen's albedo scaling multiplies both. Without IBL the share is 0 with `a = 1`.
  Clearcoat (whose block-scoped conservation rescales the base layer), lightmapped,
  unlit and skybox materials write zero: they keep their IBL and get no reflection.
  Shadow catchers (shadow-only) write zero too and emit no capture or restore: they
  set their tint after image processing, which a restore would overwrite.

**Composite.** `createScreenSpaceReflectionCompositeTask` reads the linear color
(the reflections' `sourceTexture` by default), the share, the reflections' normal
and reflectivity inputs and their output, and writes a linear `rgba16float` target
of the color's size:

```text
E      = share.rgb · color                 // the material's environment specular
W      = FGD(F0, N·V, roughness) · share.a  // its specular response to incident radiance
k      = reflection.a, or 1 when the reflections carry an environment (and are enabled)
s      = strength                           // 1 by default
result = max(color − s·k·E + s·W · reflection.rgb, 0)
```

for every receiver the tracer considers (valid, nonzero `VIEW_NORMAL`, nonzero F0); the others
keep their color. Eligibility is explicit rather than read from the reflection's
value, so a valid receiver whose environment fallback is black there loses its
environment specular, as the fallback says.

`strength` blends the replacement: 0 keeps the materials' IBL exactly, 1 replaces
their environment specular wherever the reflections are confident (values above 1
exaggerate it). It is validated when the task executes.

`FGD` is Karis' split-sum fit with the PBR energy compensation
`1 + F0·(1/(A + B) − 1)` (`getEnergyConservationFactor`), F90 = 1. Without an
environment on the reflections (recommended with IBL materials), `reflection.rgb` is
the premultiplied hit radiance: confident hits replace the material's own specular
reflection, and misses keep it exactly (irradiance mix, intensity, rotation,
occlusions), so a reflection-free pixel is bit-identical to the linear color. With
one, its fallback replaces the material's environment specular everywhere it
reflects. Pixels with a zero share alpha, a zero strength, or (without an environment)
a zero confidence keep their color without reading the normal and reflectivity. The
pass reads up to 5 textures per pixel; the view direction comes from the
camera's inverse projection (uploaded when the projection changes), the normal
from `VIEW_NORMAL` (Z mirrored in right-handed builds, like the tracer).

The output must then be tone-mapped for display (`createImageProcessingTask`, or an
application pass applying the scene's image processing, as the chess demo does).
Measured on the chess demo at 1280×720 (RTX 5070 Ti): the composite takes 0.010 ms;
the geometry pass with the extra output 0.10 ms.

Limitations: material fog is not applied to the linear color (as with linear
transmission); transmissive materials render opaque in the geometry pass (it drops
refraction); clearcoat surfaces keep their IBL; the specular response is analytic
(the materials read the BRDF LUT); `F90` other than 1 (`KHR_materials_specular`) is
ignored in `W`; alpha-blended meshes drawn into the geometry pass's real color are
treated as part of the surface behind them, so draw them after the composite.

### Composition with other materials

Standard and Node materials have no engine composite, so an application using SSR with
them must write the composite pass itself (a fullscreen post-process, e.g.
`createCustomPostProcessTask`, after `ssr`). Lite cannot provide a correct generic one:

- A Standard material's environment reflection (`setStandardReflectionTexture` /
  `setStandardReflectionCubeTexture`, scaled by `reflectionLevel`) is added to its
  lit color inside the shader, and no geometry output carries it; a Node material
  computes whatever its graph does. Outside the material that term cannot be
  separated from the color, so a composite can neither replace it (what the PBR
  composite does) nor even know it exists.
- Adding the reflections on top of the color is therefore correct only when the
  material adds no environment reflection. Where it does, the environment is counted
  twice. A generic task would be right only under a condition it cannot check, so
  Lite leaves the pass to the application, which knows its materials.

What an application composite must do to be correct (the Hill Valley demo,
`HILL_VALLEY_WGSL` in `lab/lite/src/demos/screen-space-reflections.ts`, is a complete
reference):

1. **No environment reflection in the materials** of reflective surfaces: do not set
   a reflection texture on them. To keep an environment, give it to the task instead
   (`environment`, a `prefilterCubeTexture` result): misses and fading hits then fall
   back to it, so the output is the complete specular reflection of every reflective
   pixel, as in HDRP. Without an environment, the output is premultiplied by
   confidence and surfaces reflect only what is on screen.
2. **Feed the tracer and composite in linear space.** Standard (and lit PBR) colors are
   display-referred: decode them (gamma 2.2) into the linear mipmapped source the tracer
   requires (the demo's `linearize` pass), and decode the frame before adding the
   reflections, then re-encode.
3. **Weight the reflections by the specular response.** Per pixel, read `REFLECTIVITY`
   (`rgb` = F0, `a` = 1 − roughness) and `VIEW_NORMAL`, keep pixels whose F0 is not
   reflective (the demo uses Babylon.js's threshold, max(F0) ≤ 0.04) unchanged, and
   otherwise output
   `color + strength · FGD(F0, N·V, roughness) · reflection.rgb`, where `FGD` is the
   split-sum fit with energy compensation given in "PBR material composition" (the
   demo's `SSR_FGD_WGSL`). Do not add `reflection.rgb` unweighted.
4. **Draw alpha-blended meshes after the composite**, testing the opaque depth, so they
   are neither reflected at the wrong place nor covered by reflections.

This is an approximation that stays correct in the sense above (each reflection counted
once), but it is not an energy-conserving material model: Standard's Blinn-Phong
specular highlights are kept, the reflection is weighted as a GGX material would weight
it, and the diffuse is not reduced by the Fresnel term, so strongly reflective
surfaces get slightly brighter (Babylon.js's combine,
`color·(1 − F0) + reflection·Fresnel·F0`, darkens them instead). Pixels of a material
that must keep its own reflection texture have to be left unchanged by the composite
(the application knows which ones, e.g. from its own mask); otherwise their
environment is counted twice.

### Performance notes

Measured on an RTX 5070 Ti at 1280×720 with alternating builds (5 rounds, medians):
the tracer loop derives level sizes and cells with shifts (no `textureDimensions` or
integer division per iteration) and multiplies by the ray's reciprocal screen
direction and a per-ray reach scale, and the blurred path downsamples its two chains
in one pass per level (10 passes instead of 20 at 1280×720). `ssr-trace` dropped by
14% on Hill Valley's mirror preset (0.408 → 0.350 ms at 64 steps), 11–13% on a
rough-floor test scene (0.471–0.485 → 0.420–0.422 ms at 144 steps) and about 13% with Hill
Valley's material roughness. In the blurred path the trace pass takes about 0.42 ms,
the receiver filter 0.09 ms and the mip chains 0.05 ms; the depth pyramid
(`depth-pyramid`, 11 render passes) 0.035 ms (0.025 ms in 10 passes since it starts at half
resolution) and the source mips 0.025 ms.

Evaluated and not kept: workgroup shared memory for the cube prefilter (tabulating
each mip's GGX samples once per workgroup) left its 6–15 ms one-time cost unchanged,
bound by its scattered cube reads; a compute pyramid build would need several dispatches
to stay exact on odd sizes (an odd level's extra texel can belong to the neighbouring
workgroup's tile) for at most 0.02 ms; the binomial mips cannot chain levels in
workgroup memory (each level's 4×4 footprint compounds tile halos); skipping the
environment fallback for full-confidence hits, and reading a filter tap's normal only
on the receiver's plane, measured no gain.

A second pass profiled every render pass with timestamps (1920×1080, alternating
builds). At half resolution the trace takes about 60% of the SSR cost; the filter, the
upsample, the pyramid, the source mips and the filter's mips the rest. Its cost follows
`maxSteps` almost linearly (Hill Valley at full resolution: 0.18 / 0.27 / 0.49 / 0.82 /
1.28 ms at 8 / 16 / 32 / 64 / 128 steps): rays average 36 iterations at 64 steps, 60%
of them at mips 3 and above, where coarse cells hold surfaces at many depths and the ray
must descend between them; 21% of the rays use the whole budget (rays along walls seen
at grazing angles, under the car, through foliage), and warps run 80% efficient (each
waits for its slowest ray). Kept: the pyramid starting at half resolution with the depth
as level 0 (see Internal Architecture: the pyramid 0.040 → 0.023 ms, the filter and the
upsample 5–8% faster), reflectivity-first rejection of non-reflective pixels in the
trace, the environment lookup and the upsample, a quarter resolution and
`minReflectance`. The quality of `maxSteps` at half resolution on the mirror test scene
(relative L1 against the exact mirror image): 32 steps 24.7%, 64 steps 14.9%, 128 steps
11.7%, 512 steps 11.5%: the default 128 is nearly converged for mirrors. Rough
reflections (roughness 0.3, 8×8 block averages) stop changing from 64 steps on (about
a third cheaper).

Evaluated and not kept in that pass: comparing the reach of the far-skip and the walk
behind surfaces in NDC depth (two divisions instead of three per iteration) made the
trace 8–9% slower; a minimum traversal level (testing one depth texel per 2×2 or 4×4
cell instead of descending to mip 0, a larger step in Hi-Z terms) was 9–17% slower, its
per-cell plane tests costing more than the iterations it saves; loading the child cell
with each coarse one, so an ambiguous cell resolves its child in the same iteration,
removed iterations but cost as much per traversal; dropping the hit shading after the
loop only saved its own work (8%), so register pressure does not bound the loop; a
receiver filter with at most 4 taps per side was 24% faster but lost accuracy on wide
rough reflections (roughness 0.5).

### Known limitations

- Coarse Hi-Z cells bound texel-center depths, not the texel planes the mip-0 test
  intersects. A ray in front of every center of a cell skips it even where a steep
  texel's plane comes nearer than its center. Where the surface continues, the ray
  enters a texel already behind the plane and hits within `thickness`, a fraction of
  a texel later; where it does not (a sloped feature one texel wide, a silhouette
  texel), that texel's plane crossing is missed. Bounding the planes conservatively
  would need each texel's plane extent (its normal) in the pyramid, and would descend
  far more often, for sub-texel features.
- `loadCubeTexture` builds `rgba8unorm` mips from gamma-encoded values and the
  prefilter decodes after each (tri)linear sample, as Babylon.js does with gamma cubes:
  at large roughness, high-contrast skies lose some energy (an equal black/white mix
  reads 0.22 instead of 0.5 in linear light). Decoding into a linear intermediate with
  its own mips would fix it at the cost of one more cube.
- The receiver filter tests the plane and normal of each tap's texel only; the mip
  footprint it reads can mix adjoining traced surfaces at coarse levels.
- The GGX tail is read at its full width at the hit, and the receiver filter adds the
  core's residual blur to the whole mixture: the tail widens by about 3%.
- The environment fallback is evaluated for every reflective pixel, including
  full-confidence hits; skipping it there measured no gain (the cube read is cheap).
- Reduced resolution aliases hit/miss details thinner than two pixels (four at a
  quarter; see "Reduced resolution"); there is no temporal accumulation to resolve them.
  A pixel whose plane none of its four reduced texels lies on takes the reflection of
  the texels facing the same way, which may belong to a parallel surface at another
  depth (a step edge thinner than a texel).
- The geometry renderer gates `VIEW_NORMAL` and `REFLECTIVITY` writes at `alpha > 0.4`
  (Babylon.js's prepass convention): alpha-tested pixels that survive a lower
  `alphaCutoff` write depth and color but no valid normal, so they neither receive
  nor (as hits) reflect with full validity.

## State Machine / Lifecycle

- Factory: validate descriptors/settings, allocate no GPU resources.
- `record`: validate live producer attachments and the pyramid format, build/cache
  pipelines and uniforms, create/resize the owned output.
- `execute`: revalidate mutable settings/live attachments and, while enabled, the
  pyramid size, resolve current camera projection and view, refresh bindings only when texture,
  view or sampler identities change (inputs, pyramid, environment), upload the
  existing uniform array, encode the trace and filter work.
- Same-size source/normal/reflectivity replacement, a new pyramid texture, or a new
  environment: rebuild the affected cached bindings, even without a resize. A
  change of the source's mip count switches the trace layout and pipelines.
- Resize: update output dimensions; keep the managed output object stable.
- Device replacement: dispose owned state and rebuild it on the new device. A
  `CubeTexture` environment is borrowed: the caller replaces it (see "Prefiltered
  environment cube").
- Disabled: clear the output once on transition/reallocation, neither check nor bind
  the pyramid (its producer may be disabled too, leaving it stale or never built),
  release the receiver filter's targets and perform no ray tracing. The pyramid and
  mip tasks are the caller's to disable.
- Blur: the first frame with `roughnessBlur > 0` and `maxRoughness > 0` creates
  the receiver-filter pipelines and targets; resizes recreate the targets, and a frame
  that does not blur (or a disabled one) releases them, keeping the pipelines (the two
  mip chains and the lobe are the largest SSR allocation, about 58 MiB at 1920×1080).
  Mirror-only frames skip the mip blits and the filter pass. A blurred frame records
  the trace (three render targets), one mip blit per level for both chains, and the
  filter: `2 + levels − 1` passes.
- Reduced resolution: the first reduced frame allocates the reduced target (and the
  upsample pipeline); resizes and `scale` changes reallocate it, `enabled = false`
  releases it, and a reduced frame records one more pass. Device replacement and disposal release it
  with the task's other state.
- Disposal: release owned output, filter targets, the reduced target, empty cube and
  uniform buffer once; never destroy borrowed inputs, the pyramid or the environment.
  Recording/executing a disposed task throws.

No reflection history is retained in this stage, so there is no stale-history
failure on camera motion or animated input.

## Babylon.js Equivalence Map

Input `VIEW_NORMAL` and PBR `REFLECTIVITY` semantics remain compatible. Tracing
and output are intentionally different: Lite uses Hi-Z, exposes incident HDR
radiance/confidence, and does not reproduce Babylon's DDA stride, blur, or
final-color blend.

The implementation is an independent WGSL formulation informed by Godot 4.7's
Hi-Z traversal and the MIT-licensed FidelityFX SDK 1.1.4 SSSR kernels. It does not
copy Babylon.js, Unity, or Unreal code.

## Dependencies

Existing camera projection/view/inverse math, managed render targets, GPU flag
constants, samplers, `supportsMipmapFormat`, and WGSL source tagging; the
`DepthPyramid`, `EnvironmentTextures` and `CubeTexture` types only. The caller
composes the depth-pyramid task, the mip generation task and the cube prefilter.
The tracer has no dependency on existing GI/contact temporal filtering, material
feature registries, or renderer-wide SSR state; the opt-in PBR composite registers a
PBR extension and a geometry-output writer when
`createEnvironmentSpecularTextureDescription` runs.

## Test Specification

Focused unit tests cover defaults/invalid settings, format and size contracts,
viewport restrictions, the pyramid's format (at recording) and size (at
execution), a mipmapped source that the device cannot filter, the trace layout of
plain and mipmapped sources with the capped LOD, resource ownership (the pyramid and
environment are never disposed), re-recording, resize, identity replacement
(source, normals, reflectivity, pyramid), disabled output (cleared without a built or
current pyramid, also across a resize), disposal, device
replacement, the pass count with and without roughness blur (trace, mip blits,
filter), the absence of filter resources for mirror-only settings and their release
when frames stop blurring or tracing (reallocated at a new traced size), the filter's mip
chains (radiance and spread `rgba16float`, lobe without mips) and its σ
cap, the uniform layout (view matrix, source LOD, environment block), and the
environment bindings: the empty cube with intensity 0,
an `EnvironmentTextures` mapping, a `CubeTexture` with scale 0.8, and swaps without
recompiling, `minReflectance` (uploaded, range-checked, and the trace's confidence fade
in the shader), and the binomial mip blit of the trace's chains. Reduced-resolution tests
cover the full-resolution output and the reduced target across resizes, the traced
dimensions, σ cap and chain levels in the uniforms, the upsample pass into the output,
toggling `enabled` (which releases the reduced target), a quarter `scale` (traced
dimensions and a new reduced target; other values throw), and the upsample shader's
contract (non-reflective zero, the four texels traced from `ssrInputCoord`, plane and
normal weights, the normal-only and environment fallbacks, the environment alone for
pixels the tracer would skip, and taps traced from such pixels ignored). Shader-contract tests pin the LOD mapping (`log2(1.6σ)` for binomial mips), the two-lobe mix, the
single-Gaussian fallback without mips, the hit point at the texel-plane crossing, the
receiver filter (each footprint's own normalized Gaussian, the neighbourhood reach
independent of the receiver's own lobe, the outermost taps fading in with the
fractional tap count,
tap blur at least the spacing, taps clamped at the screen edge, normalization by the
traced coverage), the
dominant direction of the environment lookup, and the environment resolve of both
final passes. `depth-pyramid.test.ts` covers the task's name and render-target source
(depth-only view cached by attachment view, selected array layer and mip, resize,
missing attachment), and the `nearestFarthest`
pyramid's half-size levels, its first pass reducing the source depth (odd rows and
columns folded), and its `source`. The right-handed pair test
checks that only the normal load and the cube direction's Z differ between builds,
in the tracer and in the PBR composite. PBR composite unit tests cover the opt-in
installation (no descriptor, writer or extension before
`createEnvironmentSpecularTextureDescription`; idempotent; Standard and Node writers
throw), the extension's gating (geometry passes requesting the output only), its
share for IBL, sheen albedo scaling, no IBL and the excluded material kinds (a shadow
catcher emits no capture or restore), and the
order of a composed PBR geometry shader: lit color, capture, image processing,
restore, then the writes.

A separately selected, non-visual WebGPU test exercises the actual task and
generated shaders on analytic synthetic inputs, with the depth pyramid built by
`createDepthPyramidTask` from the source render target. Cover perspective and
orthographic projection, known planar intersections, misses/backfaces, HDR
preservation, roughness rejection, horizontal rays, step exhaustion,
non-power-of-two dimensions/edge cells, a steep plane entered behind its
texel center (full-confidence plane crossing), and a wall reached behind a long
near occluder within a step budget that a texel-by-texel walk would exhaust
(hierarchical farthest-depth skip). For rough receivers, a wall of alternating
one-pixel color stripes returns an exact stripe when the lobe is narrower than a
pixel, `roughnessBlur` is 0, or the source has no mips, and a mix of both stripes at
roughness 0.35 with a mipmapped source (64 columns: the standard mip chain takes
one bilinear tap per texel, which aliases one-pixel stripes on odd-sized levels).
With a uniform environment cube, misses, rays shorter than a pixel and untraced
rough surfaces return the environment with confidence 0, hits the exact hit
radiance with confidence 1, and non-reflective pixels zero, in both resolve paths.
At half resolution a receiver's hit (both ray directions), the environment fallback
and non-reflective pixels survive the upsample, and so does the hit at a quarter; a
receiver rougher than `maxRoughness` among mirror neighbours gets the environment alone
(or zero without one), and one halfway through the roughness fade half its hit's
confidence, with and without the roughness blur, at full and half resolution alike; a
mirror among faded neighbours keeps confidence 1 with the blur. A
receiver whose reflectance stays above twice `minReflectance` keeps its exact hit; one
below it is not traced.
A linear `rgba16float` cube without mips run through `prefilterCubeTexture` keeps mip 0
bit-exact (copy) and every face centre of a filtered mip dominated by its own face's
colour (orientation). The PBR composite runs on uploaded one-pixel inputs against an
analytic expectation: a half-confident reflection replaces half the environment
specular, an environment-carrying one all of it (a black fallback too), and a zero
reflection without an environment, an invalid, zero-normal or zero-F0 receiver, a disabled task, a
zero strength or a zero share alpha keep the color. Read numeric GPU output; do not use
screenshots, goldens, or performance measurements.

Parity scenes 369 (`scene369-ssr-hillvalley`) and 370 (its right-handed twin) render
Hill Valley with Playground #PIZ1GK#1116's camera and mirror reflections (512 steps,
`maxDistance` 1000, thickness 0.1, `edgeFade` 0, `roughnessBlur` 0, the
`prefilterCubeTexture` sky cube as fallback) and composite them additively:
`gamma(linear(color) + reflection · F_Schlick(N·V, F0))` where F0 exceeds
`reflectivityThreshold` 0.04. The geometry renderer draws every mesh into the color
it reflects; the alpha-blended ones write neither depth nor normals. The composite reads `VIEW_NORMAL` in Babylon.js's view
space, whose forward Z is the sign of `getViewMatrix`'s determinant (−1 in right-handed
builds). The Babylon.js references run `SSRRenderingPipeline` with the same settings,
`useFresnel`, no roughness jitter or blur, no automatic thickness, no screen-border,
distance or iteration attenuation, and the unblurred pass's combine made additive
(`colorMultiplier` 1); alpha-blended Standard materials write no depth there, as in
Lite. Its march takes one-pixel steps along each ray's major screen axis, so the
references raise `maxSteps` from 1000 to 4096: rays crossing a canvas taller or wider
than 1000 pixels (the golden's 1280×720 is unaffected) otherwise fall back to the sky,
dropping e.g. the right building's reflection at the bottom of a portrait view. Lite on
a GPU matches the goldens within MAD 0.82 (1.38 under SwiftShader, the remaining
differences being Babylon.js's dithered linear march and SwiftShader's rasterization
of the aliased base image); without reflections the MAD is 16.

Focused build tests ensure the root export is reachable while an ordinary
PBR/geometry consumer retains no SSR shader, factory or cube prefilter, that SSR
alone pulls in neither the depth pyramid nor the prefilter, and that the prefilter
alone pulls in no SSR, and that the reduced-resolution upsample stays out of a bundle that
does not import `enableScreenSpaceReflectionReducedResolution`, and the PBR composite and
its geometry output out of one that does not import them. Unrelated scene bundles must
not grow versus master.

### Diagnostic demo

`demo-screen-space-reflections` renders scene color, depth, `VIEW_NORMAL`, and
PBR `REFLECTIVITY` in one geometry pass, then traces SSR. The scene select offers the
lit showcase (a polished metallic floor), a glTF chess set composited by the engine
and Hill Valley (both below). Only the chess scene uses the engine composite
(`createScreenSpaceReflectionCompositeTask`). The showcase (PBR materials) uses a demo
composite, because it also draws the diagnostic views below; Hill Valley (Standard
materials) uses an application composite, as "Composition with other materials"
requires. Showcase views: SSR composite, ground-truth composite, error classification,
absolute error ×4, raw reflection buffer (`rgb`, premultiplied), aligned ground-truth
mirror buffer, hit confidence, reflective mask, and the scene without SSR. A camera
select applies presets (front, grazing, side, high). A "Resolution" select traces at
half resolution by default (`enableScreenSpaceReflectionReducedResolution`; "Full" or
`&half=0` traces every pixel, "Quarter" one ray per 4×4 pixels;
`&resolution=full|half|quarter`), and a "Min reflectance" slider sets `minReflectance`
(`&minReflectance=`), in every scene. The composite writes an 8-bit frame that `fxaa`
copies to the canvas, through a WGSL port of Babylon.js's `FxaaPostProcess` while the
"FXAA" checkbox is on (by default; `&fxaa=0` turns it off) and the view is a final
frame (SSR or ground-truth composite, scene without SSR). Final frames are also
dithered by ±1 LSB (triangular, two interleaved gradient noises) before the 8-bit frame
quantizes them ("Dither", on by default, `&dither=0`): rough reflections are smooth
gradients, which 8 bits otherwise show as bands one level apart, moving with the floor
roughness.
Task names carry the `ssr-` prefix only for the reflections' own work: `ssr-trace`
(the task: trace, receiver filter and upsample) and `ssr-composite`, the pass that
adds the reflection to the frame (in the showcase and Hill Valley scenes, a
demo post-process that also draws the diagnostic views; in the chess scene, the engine
composite). Their inputs and the frame's other passes (`geometry`, `depth-pyramid`,
`linearize`, `color-mips`, `roughness-override`, `ground-truth`, `transparent`,
`display`, `fxaa`) do not. The "GPU timings" panel averages each task over 250 ms and
ends with two sums: `ssr-*`, the reflections' own tasks, and `total`, the frame.

After the geometry pass, the demo adds `depth-pyramid` (`createDepthPyramidTask` on the
geometry depth target), `linearize`, and `color-mips`
(`createGenerateMipMapsTask` with `tentMipmapFilter`) before `ssr-trace`. The lit PBR color is
display-referred, so `linearize` decodes it (gamma 2.2) into a mipmapped linear
`rgba16float` target (`createMipMappedRenderTarget`), the source the tracer
requires. Blurring gamma-encoded radiance would darken rough reflections. The
"SSR enabled" checkbox also gates the three input tasks (`executionEnabled`), so a
frame without SSR pays for none of them. Composites decode the base
color, add `FGD(F0, N·V, roughness) * rgb` (SSR) or
`FGD * w * decode(mirror)` (ground truth, `w` = the tracer's roughness fade), and
re-encode. `FGD` is the split-sum specular albedo (Karis's analytic fit of HDRP's
preintegrated table) with HDRP's energy compensation `1 + F0·(1/(A + B) − 1)`,
the weight HDRP's Lit applies to SSR. These are visualizations of the signal, not
the linear-HDR material integration specified above. The showcase has no
environment map, avoiding an environment-specular double count. A "Roughness
blur" slider drives `roughnessBlur`, and the floor roughness goes up to 0.6. The
showcase opens with a rough floor (0.365) and 144 steps. The
mirror ground truth is exact only for a floor roughness of 0.

Ground truth: the floor is the plane `y = 0`, nothing lies below it, and it is
the only reflective surface, so the exact mirror image is every other mesh
rendered by an explicit render task (`autoMirror: false`) from an arc-rotate
camera with `beta' = π − beta` and the target's `y` negated. That camera keeps
the original right vector and depth, so the reflection at pixel `(x, y)` is the
mirror render at `(x, H − 1 − y)`. The task runs only while a ground-truth view
is selected. Classification: correct when
`lum|R_ssr − R_gt| ≤ 0.1·lum(R_gt) + 0.002`, missing when the tracer returns less
than 10% of a visible reflection, false when it reflects where the mirror is
black, wrong otherwise.

The demo shows the remaining depth-buffer thickness tradeoff directly. A ray
passing behind a silhouette is accepted within `thickness`. Lowering it loses
reflections of surfaces hidden from the camera (e.g. the underside of a sphere);
raising it extends reflections slightly past thin silhouettes.

`?scene=chess` loads the Khronos glTF sample "A Beautiful Game" (ASWF, CC BY 4.0;
KTX2 ETC1S + Draco, about 12 MB from the Khronos repository) under
`environmentSpecular.env` IBL, ACES with exposure 1.6 and the environment loader's
contrast 1.2, seen low across the varnished board (roughness about 0.27, pieces
0.1–0.4 from their ORM textures). It is the PBR composite end to end: the geometry
pass lists `createEnvironmentSpecularTextureDescription()` and writes the linear color
into a mipmapped target that `depth-pyramid`, `color-mips` (binomial) and `ssr-trace`
(no environment, 128 steps, scene-relative distance and thickness, half resolution by
default) consume, then `ssr-composite` (its "Composite strength" slider drives the
composite's `strength`) and `display`, which
applies the scene's image processing (exposure, ACES, gamma, contrast) and the dither
into the frame FXAA reads. Views: composite, the linear color without SSR (it matches
the same geometry pass's in-shader image processing within one 8-bit step), the
reflection buffer and the confidence. The glass pawn tops render opaque: the
geometry pass drops transmission.

### Hill Valley scene

`?scene=hillvalley` loads Hill Valley (Standard materials) with the camera of
Babylon.js Playground #PIZ1GK#1116 and traces it (`maxRoughness` 1, thickness 0.1,
64 steps, `maxDistance` 100). Its application composite follows "Composition with
other materials": pixels with max(F0) ≤ 0.04 (Babylon.js's reflectivity threshold)
keep their color; otherwise `color + ssr.rgb · FGD(F0, N·V, roughness)`, in linear
space, where the tracer has already blended the hit into the environment by
confidence (HDRP's Lit integrates SSR the same way). Babylon.js's own combine,
`color·(1 − F0) + reflection·Fresnel·F0`, darkens strongly reflective surfaces such as
the tires instead. The environment is the scene's `cubmap_hhv`, loaded with
`loadCubeTexture` and passed through `prefilterCubeTexture` to the task's
`environment`; no material carries a reflection texture. The tracer reads opaque
radiance only: the geometry task renders the opaque meshes, and the alpha-blended ones
(the power lines are quads with an opacity texture) are drawn over the composite,
testing the opaque depth. `&roughness=r` gives every reflective surface roughness r (a
small pass rewrites the reflectivity alpha read by the tracer and the composite), and
`?preset=mirror` roughness 0. Views: composite, reflection buffer (hits only: the view
sets `environmentIntensity` 0), confidence, reflective mask, scene without SSR, and the
fallback environment on reflective pixels (the view sets a `maxDistance` shorter than a
pixel, so every pixel falls back, and `roughnessBlur` 0 for the sharp mip that shows
the cube orientation). The `fxaa` task always runs: it is also the copy of the 8-bit
frame to the canvas, a pass-through while FXAA is off. The demo aligns the free
camera's yaw/pitch state with the Playground heading after placing it (the loader
derives that state from the file's camera, so a first drag would otherwise snap to
another view). It walks at a ninth of the free camera's default speed, Shift doubles
it while held, and C moves down (Space up): the demo intercepts Shift, which the
engine's free controls bind to down, and forwards C as their PageDown. A "Camera yaw"
slider turns the camera about world Y through its position by an offset from that
heading, and "Auto rotate" sweeps it by ±20° over 12 s, to judge temporal stability.

## File Manifest

- `packages/babylon-lite/src/post-process/screen-space-reflections.ts`
- `packages/babylon-lite/src/post-process/screen-space-reflection-wgsl.ts`
- `packages/babylon-lite/src/post-process/screen-space-reflections-reduced-resolution.ts` (`enableScreenSpaceReflectionReducedResolution`)
- `packages/babylon-lite/src/post-process/screen-space-reflection-composite.ts` (`createEnvironmentSpecularTextureDescription`, `createScreenSpaceReflectionCompositeTask`)
- `packages/babylon-lite/src/frame-graph/geometry-types.ts` (`_geometryOutputWriters`, the typed-output dispatch of the PBR, Standard and Node geometry composers)
- `packages/babylon-lite/src/texture/prefilter-cube-texture.ts` (`prefilterCubeTexture`)
- `packages/babylon-lite/src/texture/tent-mipmaps.ts` (`prepareTentMipmaps`, `prepareTentMipmapPair`, `tentMipmapFilter`) and the `filter` option of
  `packages/babylon-lite/src/frame-graph/generate-mipmaps-task.ts`
- `packages/babylon-lite/src/frame-graph/depth-pyramid.ts` (`nearestFarthest` mode from half resolution, `source`, `width`/`height`; task name and render-target source)
- `scripts/lite-error-plugin.ts` (the SSR files and `depth-pyramid.ts` form their own opt-in error-code tier, so their
  errors never renumber the core codes of bundles that do not import them)
- Root exports in `packages/babylon-lite/src/index.ts`
- `tests/lite/unit/screen-space-reflections.test.ts`
- `tests/lite/unit/right-handed-pairs.test.ts` (SSR normal and environment handedness pair)
- `tests/lite/unit/depth-pyramid.test.ts` (`nearestFarthest` mode, render-target source)
- `tests/lite/build/screen-space-reflections-webgpu.test.ts`
- `tests/lite/build/fixtures/screen-space-reflections-webgpu.ts`
- `tests/lite/build/screen-space-reflections-treeshake.test.ts`
- `lab/lite/demo-screen-space-reflections.html`
- `lab/lite/src/demos/screen-space-reflections.ts`
- `demos-config.json` entry `screen-space-reflections` (its gallery JPEG is hosted in BabylonJS/Assets,
  `textures/lite/demo-screen-space-reflections.jpg`, through an immutable commit URL in `thumbnailUrl`)
- `tests/lite/unit/frame-graph-texture-tasks.test.ts` (binomial `filter` of the mip task)
- Parity scenes 369/370: `lab/lite/{scene,babylon-ref-scene,bundle-scene}{369,370}.html`,
  `lab/lite/src/{lite,bjs}/scene{369,370}.ts`, `tests/lite/parity/scenes/scene369-ssr-hillvalley.spec.ts`,
  `tests/lite/parity/scenes/scene370-rh-ssr-hillvalley.spec.ts`, `reference/lite/scene{369-ssr-hillvalley,370-rh-ssr-hillvalley}/babylon-ref-golden.png`,
  `scene-config.json` entries 369 and 370 (their gallery JPEGs are hosted in BabylonJS/Assets,
  `textures/lite/scene{369,370}.jpg`, through immutable commit URLs in `thumbnailUrl`; only the parity-reference PNGs
  live in this repository)
