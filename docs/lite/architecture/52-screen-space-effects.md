# Module: Screen-Space Effects

> Package path: `packages/babylon-lite/src/post-process/screen-space-*`

## Purpose

Provide opt-in screen-space ambient occlusion, contact shadows, and one-bounce screen-space global illumination for WebGPU scenes that already render color and depth into a single-sample offscreen target. Volumetric-fog scenes can use `splitLinearSceneTasks` and `createMsaaResolveTask` ([Linear Scene Tasks](59-linear-scene-tasks.md)) to obtain single-sample inputs in linear HDR and apply illumination before fog.

The implementation shares depth reconstruction, normal reconstruction, temporal reprojection, depth rejection, and neighborhood clamping. Contact shadows and GI also share dual-surface ray intersection. Applications pay no runtime bytes unless they import one of the public task factories.

The effects are frame-graph tasks. They own every intermediate render target and GPU resource, expose their effect buffer and composited output as managed `RenderTarget` values, and never expose raw WebGPU handles.

## Public API Surface

```ts
export interface ScreenSpaceContactShadowsPostProcessTaskConfig {
    name?: string;
    sourceTexture: RenderTarget;
    depthTexture?: RenderTarget;
    camera: Camera;
    lightDirection: Vec3;
    targetTexture?: RenderTarget | null;
    resolutionScale?: number;
    intensity?: number;
    tint?: readonly [number, number, number];
    stepCount?: number;
    maxDistance?: number;
    thickness?: number;
    bias?: number;
    normalBias?: number;
    temporalWeight?: number;
    temporalSamples?: number;
    spatialRadius?: number;
    resetVersion?: number;
    composition?: "none" | "multiply";
}

export interface ScreenSpaceContactShadowsPostProcessTask extends Task {
    readonly name: string;
    readonly sourceTexture: RenderTarget;
    readonly depthTexture: RenderTarget;
    readonly targetTexture: RenderTarget | null;
    outputTexture: RenderTarget;
    readonly shadowTexture: RenderTarget;
    enabled: boolean;
    intensity: number;
    tint: readonly [number, number, number];
    stepCount: number;
    maxDistance: number;
    thickness: number;
    bias: number;
    normalBias: number;
    temporalWeight: number;
    spatialRadius: number;
    resetVersion: number;
    readonly lightDirection: Vec3;
}

export function createScreenSpaceContactShadowsPostProcessTask(
    config: ScreenSpaceContactShadowsPostProcessTaskConfig,
    engine: EngineContext,
    scene?: SceneContext
): ScreenSpaceContactShadowsPostProcessTask;

export interface ScreenSpaceGlobalIlluminationPostProcessTaskConfig {
    name?: string;
    sourceTexture: RenderTarget;
    depthTexture?: RenderTarget;
    camera: Camera;
    targetTexture?: RenderTarget | null;
    resolutionScale?: number;
    intensity?: number;
    stepCount?: number;
    rayCount?: number;
    rayLength?: number;
    thickness?: number;
    bias?: number;
    fadeStart?: number;
    fadeEnd?: number;
    edgeFade?: number;
    temporalWeight?: number;
    temporalSamples?: number;
    resetVersion?: number;
    composition?: "none" | "additive" | "color-bleed" | "accumulate";
    /** Diffuse albedo of the receivers (e.g. a geometry-renderer ALBEDO attachment); multiplies the bounce in the additive and accumulate compositions. */
    albedoTexture?: RenderTarget;
    colorBleedGain?: number;
    colorBleedMax?: number;
}

export interface ScreenSpaceGlobalIlluminationPostProcessTask extends Task {
    readonly name: string;
    readonly sourceTexture: RenderTarget;
    readonly depthTexture: RenderTarget;
    readonly targetTexture: RenderTarget | null;
    outputTexture: RenderTarget;
    readonly illuminationTexture: RenderTarget;
    enabled: boolean;
    intensity: number;
    stepCount: number;
    rayCount: number;
    rayLength: number;
    thickness: number;
    bias: number;
    fadeStart: number;
    fadeEnd: number;
    edgeFade: number;
    temporalWeight: number;
    colorBleedGain: number;
    colorBleedMax: number;
    resetVersion: number;
}

export function createScreenSpaceGlobalIlluminationPostProcessTask(
    config: ScreenSpaceGlobalIlluminationPostProcessTaskConfig,
    engine: EngineContext,
    scene?: SceneContext
): ScreenSpaceGlobalIlluminationPostProcessTask;

export interface ScreenSpaceAmbientOcclusionPostProcessTaskConfig {
    name?: string;
    sourceTexture: RenderTarget;
    depthTexture?: RenderTarget;
    camera: Camera;
    targetTexture?: RenderTarget | null;
    resolutionScale?: number;
    intensity?: number;
    radius?: number;
    bias?: number;
    power?: number;
    sliceCount?: number;
    stepCount?: number;
    fadeStart?: number;
    fadeEnd?: number;
    temporalWeight?: number;
    temporalSamples?: number;
    resetVersion?: number;
    composition?: "none" | "multiply";
}

export interface ScreenSpaceAmbientOcclusionPostProcessTask extends Task {
    readonly name: string;
    readonly sourceTexture: RenderTarget;
    readonly depthTexture: RenderTarget;
    readonly targetTexture: RenderTarget | null;
    outputTexture: RenderTarget;
    /** Temporally resolved occlusion amount (`rg16float`: occlusion in `.r`, view distance in `.g`). */
    readonly occlusionTexture: RenderTarget;
    enabled: boolean;
    intensity: number;
    radius: number;
    bias: number;
    power: number;
    sliceCount: number;
    stepCount: number;
    fadeStart: number;
    fadeEnd: number;
    temporalWeight: number;
    resetVersion: number;
}

export function createScreenSpaceAmbientOcclusionPostProcessTask(
    config: ScreenSpaceAmbientOcclusionPostProcessTaskConfig,
    engine: EngineContext,
    scene?: SceneContext
): ScreenSpaceAmbientOcclusionPostProcessTask;
```

The mutable fields are sampled immediately before each frame is encoded. Applications can tune or toggle the effects without rebuilding the frame graph. Incrementing `resetVersion` invalidates history and restarts the bounded temporal sample window.

The composite target must differ from `sourceTexture`; sampling and rendering the same texture in one WebGPU pass is invalid. Callers use two render targets when chaining effects.

The `"accumulate"` composition requires `targetTexture` and adds the bounce onto its existing content instead of rewriting `sourceTexture` into it. The target may be multisampled. In a [split linear HDR scene](59-linear-scene-tasks.md), order GI after the opaque scene's single-sample resolve and before fog and transparents; the HDR scene target receives the bounce. GI itself does not track whether the opaque task executed.

The ambient-occlusion task reads scene depth directly and reconstructs normals from the closest valid depth neighbours. It needs no application-managed normal prepass or mesh-registration list. Its texture stores `0` for unoccluded pixels and `1` for full occlusion, so the temporal owner's zero-clear identity is correct.

### Defaults and clamps

| Setting                     | Contact shadows | Global illumination |                        Clamp |
| --------------------------- | --------------: | ------------------: | ---------------------------: |
| `resolutionScale`           |             `1` |               `0.5` |                  `[0.25, 1]` |
| `intensity`                 |           `0.6` |                 `1` |                     `[0, 4]` |
| `stepCount`                 |             `8` |                 `8` |            integer `[1, 64]` |
| `maxDistance` / `rayLength` |           `0.3` |                 `2` |              `[0.001, 1000]` |
| `thickness`                 |          `0.35` |              `0.45` |              `[0.001, 1000]` |
| `bias`                      |          `0.03` |              `0.05` |                   `[0, 100]` |
| `normalBias`                |         `0.035` |                 n/a |               `[0.001, 100]` |
| `temporalWeight`            |        `1 / 32` |            `1 / 64` |                     `[0, 1]` |
| `temporalSamples`           |            `32` |                `64` |           integer `[1, 256]` |
| `spatialRadius`             |           `1.5` |                 n/a |                     `[0, 4]` |
| `rayCount`                  |             n/a |                 `1` |             integer `[1, 8]` |
| `fadeStart`                 |             n/a |                `20` |                `[0, 100000]` |
| `fadeEnd`                   |             n/a |                `60` | at least `fadeStart + 0.001` |
| `edgeFade`                  |             n/a |               `0.1` |               `[0.001, 0.5]` |
| `colorBleedGain`            |             n/a |                 `1` |                    `[0, 16]` |
| `colorBleedMax`             |             n/a |              `0.45` |                     `[0, 1]` |

The default contact tint is `[0.35, 0.38, 0.48]`. The default compositions are `"multiply"` for contact shadows and ambient occlusion, and `"additive"` for global illumination.

### Ambient-occlusion defaults and clamps

| Setting           | Default |                             Clamp |
| ----------------- | ------: | --------------------------------: |
| `resolutionScale` |   `0.5` |                       `[0.25, 1]` |
| `intensity`       |     `1` |                          `[0, 4]` |
| `radius`          |   `0.5` |          `[0.01, 20]` scene units |
| `bias`            |  `0.05` | `[0, 0.99]` cosine horizon cutoff |
| `power`           |   `1.5` |                        `[0.1, 8]` |
| `sliceCount`      |     `3` |                  integer `[1, 8]` |
| `stepCount`       |     `4` |                  integer `[1, 8]` |
| `fadeStart`       |    `20` |         `[0, 100000]` scene units |
| `fadeEnd`         |    `60` |      at least `fadeStart + 0.001` |
| `temporalWeight`  |  `1/32` |                          `[0, 1]` |
| `temporalSamples` |    `64` |                integer `[1, 256]` |

The default composition is `"multiply"`. The producer and temporal history store raw occlusion; `intensity` is applied by the composite. With `composition: "none"`, callers can compose the raw `occlusionTexture` themselves.

## Internal Architecture

### Shared shader owner

`screen-space-raymarch-wgsl.ts` owns WGSL functions shared by the screen-space effects:

- reverse-Z depth load and clear-depth rejection;
- world-position reconstruction from inverse view-projection;
- projection from world position to texture UV;
- closest-neighbor depth normal reconstruction;
- manually bilinear continuous depth;
- dual-surface intersection requiring the ray to be behind both discrete and continuous depth while inside the configured thickness slab;
- decorrelated screen-space hash noise and wrapped phase rotation.

The source is a pure string factory. It performs no module-level allocation and has no side effects.

Depth normals cross the screen-right and screen-down world-position derivatives `pH` and `pV` (with the operands swapped for right-handed scenes). The world-up fallback is reserved for angular degeneracy: `dot(n,n) <= 1e-12 * dot(pH,pH) * dot(pV,pV)`, where `n` is their cross product. This compares squared sine rather than absolute world-space pixel area, preserving valid planar normals as the camera approaches a surface or depth resolution increases; zero-length or collinear derivatives still take the fallback.

### Ambient-occlusion producer and blur

The depth-horizon producer uses scene depth as both receiver and occluder data. It reconstructs the receiver position and closest-neighbour geometric normal, transforms both to view space, then samples `sliceCount` azimuthal directions. The world-space radius is converted independently along U and V to preserve its extent across aspect ratios. Each direction marches `stepCount` taps in both directions and keeps the largest normalized positive cosine between the receiver normal and a sample direction, weighted by `1 - (distance / radius)^2`. Spatially offset per-pixel hashes rotate the slices and jitter the taps. Both hashes share the same additive temporal phase, so their difference modulo one stays fixed for each pixel; they are not temporally independent. Taps closer than one depth texel to the receiver are skipped to avoid repeatedly sampling the center depth at distant radii.

World-space `radius` is converted to UV distance by unprojecting one depth texel at the receiver depth, so the projection does not require a camera-specific FOV formula. Cleared depth produces zero occlusion. The producer fades occlusion between `fadeStart` and `fadeEnd`, then writes raw occlusion to `r8unorm`.

Horizontal and vertical bilateral blur passes denoise the low-slice estimate. Spatial weights decrease with tap distance; depth weights compare reconstructed view distances to prevent bleeding across silhouettes. The shared scalar temporal owner accumulates blurred occlusion through camera reprojection and clamps accepted history to the current raw neighborhood.

### Shared temporal owner

`screen-space-temporal.ts` creates the two internal passes used after each producer:

1. **Resolve:** reconstruct the current world position, select the contact-shadow tap from a depth-validated temporal disk when resolving scalar data, reproject through the previous view-projection, reject off-screen or depth-mismatched history, clamp accepted history to the current 3x3 neighborhood, and blend the current estimate.
2. **History copy:** copy the resolved stable target into the history target used by the next frame.

Scalar history uses `rg16float`: effect value in `.r`, current view distance in `.g`.
Color history uses `rgba16float`: indirect color in `.rgb`, current view distance in `.a`.

The scalar resolve first applies a depth-aware 3x3 filter so the initial frame does not expose the producer's raw sampling pattern. Contact shadows then rotate that filtered tap continuously through a disk of `spatialRadius` effect pixels; ambient occlusion sets this radius to zero because its producer already applies bilateral filtering. Taps are accepted only when their reconstructed view distance is within the same 4% threshold as temporal history, preventing silhouettes from bleeding.

The temporal state owns two independent counters:

- **Accumulation count** controls `max(configuredWeight, 1 / accumulatedSamples)` and clamps at `temporalSamples`, preserving animated sources and runtime parameter changes even when `temporalWeight` is zero. It resets only after first allocation, target reallocation, disabled-to-enabled transition, singular inverse matrix, or `resetVersion` change. Camera motion does not reset it.
- **Phase index** rotates the producer sample continuously. History invalidation restarts it at zero; camera motion retains valid reprojected history and keeps advancing the sequence.

The task stores both the previous view-projection and previous view matrices. A current world position is transformed by the previous view matrix to obtain its expected previous view distance and by the previous view-projection to obtain its history UV. History is rejected when:

```text
abs(expectedPreviousViewDistance - storedPreviousViewDistance)
    / max(expectedPreviousViewDistance, 0.001) > 0.04
```

This relative comparison remains meaningful with half-float history at near and far distances.

Camera motion does not discard valid history. World-space reprojection retains matching surfaces. A first frame, target reallocation, singular inverse matrix, disabled-to-enabled transition, or explicit reset uses current-frame weight `1`.

### Reset matrix

| Event                                |  Invalidate history | Restart phase sequence |
| ------------------------------------ | ------------------: | ---------------------: |
| First allocation                     |                 yes |                    yes |
| Owned-target reallocation            |                 yes |                    yes |
| Source/depth texture identity change |                 yes |                    yes |
| Camera movement                      |                  no |                     no |
| `resetVersion` change                |                 yes |                    yes |
| Disabled → enabled                   |                 yes |                    yes |
| Enabled → disabled                   | write identity once |                     no |
| Unrelated frame-graph rebuild        |                  no |                     no |

### Task ownership

Each public task is one frame-graph node whose `record` and `execute` functions orchestrate internal producer, temporal resolve, copy, and optional composite passes. The public graph therefore orders one object while the task retains strict ownership of all targets.

The producer target and temporal targets derive their dimensions from the source render target multiplied by `resolutionScale`, clamped to `[0.25, 1]`. They are rebuilt only when those dimensions change.

Producer and temporal shaders carry separate effect-buffer and source-depth dimensions. Every effect texel is converted to UV before loading the corresponding full-resolution depth texel, so half-resolution GI covers the complete frame rather than the upper-left depth quadrant.

The implementation uses dedicated pipelines rather than `createPostProcessTask`, because it must bind the depth attachment through a depth-only view as `texture_depth_2d`. `depthTexture` means the supplied render target's depth attachment; when omitted, the task reads `sourceTexture`'s depth attachment. Creation fails if that attachment is absent or multisampled.

At execute time, the task compares source color and depth `GPUTexture` identities with those used by its bind groups. A same-sized device-recovery or owner rebuild therefore rebuilds the affected bind groups instead of retaining destroyed texture references.

In `"additive"` and `"accumulate"` composition the GI output must not alias
the sampled `albedoTexture`: neither the target wrapper nor its color texture
or view may be shared. The task checks an explicit target on creation and
checks the live attachments when recording and when their identities change.

No general render task, camera, material, or scene module imports these features. Root-index re-exports remain tree-shakable.

## Pipeline Configuration

### Contact shadows

| Pass               | Target            | Format        | Sampling                          |
| ------------------ | ----------------- | ------------- | --------------------------------- |
| Producer           | raw contact       | `r8unorm`     | nearest depth                     |
| Temporal resolve   | stable contact    | `rg16float`   | nearest raw/depth, linear history |
| History copy       | contact history   | `rg16float`   | nearest                           |
| Optional composite | configured target | source format | linear source/contact             |

The producer runs at full resolution by default.

### Global illumination

| Pass               | Target               | Format        | Sampling                          |
| ------------------ | -------------------- | ------------- | --------------------------------- |
| Producer           | raw illumination     | `rgba16float` | nearest depth, linear scene color |
| Temporal resolve   | stable illumination  | `rgba16float` | nearest depth, linear raw/history |
| History copy       | illumination history | `rgba16float` | nearest                           |
| Optional composite | configured target    | source format | linear source/illumination        |

The producer runs at half linear resolution by default.

### Ambient occlusion

| Pass               | Target            | Format        | Sampling                         |
| ------------------ | ----------------- | ------------- | -------------------------------- |
| AO depth producer  | raw occlusion     | `r8unorm`     | nearest scene depth              |
| Horizontal blur    | temporary AO      | `r8unorm`     | nearest raw AO and scene depth   |
| Vertical blur      | blurred AO        | `r8unorm`     | nearest temporary AO and depth   |
| Temporal resolve   | stable occlusion  | `rg16float`   | nearest AO/depth, linear history |
| History copy       | occlusion history | `rg16float`   | nearest                          |
| Optional composite | configured target | source format | linear source/occlusion          |

The producer and blur targets run at `resolutionScale`; the default half-resolution path shades one quarter of the full-resolution pixels.

Ambient occlusion currently requires a fullscreen camera viewport: omit `camera.viewport` or use `{ x: 0, y: 0, width: 1, height: 1 }`. The factory, `record`, and `execute` reject any other viewport with a descriptive error, including in-place viewport mutations after creation and while the effect is disabled. This restriction keeps reconstruction and temporal reprojection in the same full-target coordinate system until sub-viewports are supported.

The global-illumination temporal resolve applies a fused five-tap cross filter to the current raw estimate. Neighbor weights combine a fixed spatial weight with relative view-depth agreement. This removes independent pixel noise without allocating another target or pass.

## Shader Logic

### Contact-shadow producer

1. Load receiver depth. Cleared depth returns zero occlusion.
2. Reconstruct receiver world position and depth-derived world normal.
3. Offset the ray origin along the normal by `bias`.
4. March toward `-lightDirection` for `stepCount` intervals spanning `maxDistance`.
5. Project each ray point and stop outside the screen.
6. Evaluate the shared dual-surface intersection.
7. Reject continuation of the receiver surface with a tangent-plane clearance test.
8. Weight the accepted hit by march distance, penetration confidence, and tangent-plane clearance.
9. Store occlusion in `[0, 1]`.

The multiply composite is:

```wgsl
let amount = shadow * intensity;
result.rgb = source.rgb * mix(vec3f(1), tint, amount);
```

### Ambient-occlusion producer

1. Map the effect pixel to an integer scene-depth coordinate and load its depth. Cleared depth returns zero occlusion.
2. Reconstruct world position at that depth texel's center UV (not the unsnapped effect UV) and transform it into view space. Compute `fade = 1 - smoothstep(fadeStart, fadeEnd, abs(viewPos.z))` immediately; if zero, return zero before reconstructing the normal or marching. Otherwise reconstruct the closest-neighbour world normal and transform it into view space. Orient it toward the viewer using the vector between unprojected reverse-Z depths `0.5` and `1` at the same depth UV, transformed as a direction into view space. This ray points toward the perspective eye or along the parallel orthographic viewing direction, including off-center orthographic volumes; the depths avoid unprojecting an infinite far plane.
3. Unproject offsets of one depth texel from the snapped receiver UV at the receiver depth to convert the world-space radius into a screen-space march radius.
4. Convert the radius to a UV vector using independent horizontal/vertical world-units-per-UV scales. For each rotated and step-jittered slice and both directions, reconstruct each loaded sample at its own depth texel's center UV. Retain the largest normalized positive normal/sample cosine above `bias`, attenuated by `1 - (distance / radius)^2`; average those directional occlusion estimates. Snapping both receiver and sample positions keeps a sloping plane coplanar at reduced effect resolutions instead of generating false horizons.
5. Shape the average occlusion with `pow(averageOcclusion, power)` and multiply by the previously computed fade, preserving the smooth transition interval.
6. Apply horizontal and vertical depth-aware bilateral blur, then temporal reprojection, rejection, and neighborhood clamp.

The multiply composite is:

```wgsl
let amount = clamp(occlusion * intensity, 0.0, 1.0);
result.rgb = source.rgb * (1.0 - amount);
```

### Global-illumination producer

1. Load receiver depth and reconstruct receiver world position and normal.
2. Generate `rayCount` independently seeded cosine-weighted hemisphere directions from pixel noise and temporal phase.
3. March each ray over `rayLength` with the shared dual-surface intersection.
4. On each hit, sample the already-lit `sourceTexture` at the hit UV.
5. Apply receiver-distance and screen-border fades.
6. Store the average indirect color; misses contribute zero.

The additive composite adds `illumination * albedo * intensity`, where `albedo` is the `albedoTexture` sample, or 1 without it. The producer's value is the cosine-weighted average of the radiance seen by the rays, that is the incident irradiance divided by pi. Multiplying it by the receiver's diffuse albedo gives the reflected radiance of a Lambertian receiver, so `intensity = 1` is the physical value. Without `albedoTexture` every receiver behaves as a white surface: dark stone receives as much bounce as plaster.

The optional `color-bleed` composite normalizes illumination by luminance and multiplies source chroma toward that hue:

```wgsl
let luminance = dot(illumination, vec3f(0.2126, 0.7152, 0.0722));
let amount = min(intensity * min(luminance * colorBleedGain, 1), colorBleedMax);
result.rgb = source.rgb * mix(vec3f(1), illumination / max(luminance, 1e-4), amount);
```

The `accumulate` composite renders `illumination * albedo * intensity` into
`targetTexture` using load and additive RGB blending (`src + dst`). It leaves
alpha untouched via the write mask. It samples illumination and, when provided,
the separate receiver albedo. When disabled, it skips the accumulate pass.

`composition: "none"` skips the composite pass and sets `outputTexture` to the stable effect target. This supports application-owned composition without paying for an unused pass. Disabling either effect clears its stable and history targets to zero once; zero means no contact occlusion and no indirect illumination.

### Coordinate convention

The fullscreen UV is storage-oriented with `(0, 0)` at the top-left. Reconstruction and reprojection use:

```wgsl
let ndc = vec3f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth);
let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
```

No render-target-specific Y flip is applied.

## State Machine / Lifecycle

### Creation

- Validate source/depth sample counts are `1`.
- Clamp numeric settings to safe ranges.
- Allocate only plain task state; GPU targets are deferred to `record`.

### Record

- Resolve source dimensions.
- Allocate or resize owned targets only when their resolved dimensions changed.
- Build pipelines and bind groups against live target views.
- Reset temporal accumulation only when allocation or source/depth texture identity actually changed.

### Execute

- Read mutable settings.
- Compute current inverse view-projection and view matrix.
- Detect camera, source-version, and size changes.
- Upload producer and temporal uniforms.
- Run producer, temporal resolve, history copy, and optional composite.
- Save the current view-projection for the next frame.

When `enabled` is false, the producer is skipped. A configured composite copies the source unchanged; `"accumulate"` skips its draw and leaves the target untouched. The stable effect output clears to zero on the disable transition. Temporal history is invalidated so re-enabling starts from the current frame.

### Dispose

- Destroy every owned target, uniform buffer, and pipeline reference.
- Never destroy caller-owned source, depth, or target textures.

## Dependencies

- `camera/camera.ts` for view and projection matrices.
- `math/invert-mat4.ts`.
- `engine/render-target.ts`.
- `frame-graph/task.ts`.
- `resource/samplers.ts`.
- `engine/gpu-flags.ts`.

The effects do not depend on the geometry renderer, transmission, depth pyramid, shadows, or materials. `albedoTexture` is an ordinary render target; the geometry renderer's `ALBEDO` attachment (PBR `surfaceAlbedo`, after the metallic split) is one way to produce it.

Camera-only reprojection cannot preserve history for independently moving objects. Depth rejection and neighborhood clamping limit trails but do not replace motion vectors. A future optional velocity input can use `GeometryTextureType.LINEAR_VELOCITY` without changing the default dependency-free path.

## Test Specification

### Unit tests

- reverse-Z reconstruction maps known near/far depths correctly;
- dual-surface intersection requires both depth estimates and obeys bias/thickness;
- tangent-plane clearance rejects a smooth self-intersection and accepts separate geometry;
- temporal blend follows the running-mean ramp and configured floor;
- accumulation reset and phase restart follow the reset matrix above;
- reprojection compares history against previous-camera view distance;
- UV → world → UV round-trips with the documented top-left convention;
- depth-normal shader contracts require a scale-relative angular degeneracy guard, not an absolute cross-product threshold that replaces valid close-camera normals with world-up;
- public factories clamp invalid resolution, step, and temporal settings;
- generated WGSL contains the scalar/color history layouts and the dual-surface/tangent-plane contracts;
- the additive composite multiplies by `albedoTexture` when supplied, and the `accumulate` composite requires a target, loads it, blends additively without changing alpha, and binds only the albedo as an extra texture.
- Ambient-occlusion defaults, depth-only requirements, target alias rejection, disabled identity, depth-binding replacement, target resizing, and default multiply composition are covered by unit/mock lifecycle tests.
- AO rejects non-fullscreen camera viewports at creation, record, and execute, including later in-place mutations and disabled execution.
- A numerical sloping-plane regression checks nearest-depth texel-center reconstruction at quarter, half, and full resolution; paired shader-contract assertions tie both receiver and march reconstruction to those coordinates.
- Numerical projection-ray regressions cover perspective and off-center orthographic normal orientation, a sloped receiver, and foreground occlusion. Shader contracts bind the orientation to the unprojected ray, not the camera-origin vector.
- Fade contracts require the zero-fade exit before normal reconstruction and horizon sampling, while retaining the smoothstep multiplier for the transition interval.
- AO WGSL assertions check source contracts only; aspect-ratio consistency, jitter quality, silhouette halos, blur quality, and moving-object trails require WebGPU rendering.

### Demo validation

`demo-screen-space-effects` loads the locally stored Cornell Box GLB from `zuuhr/GlobalIlumination-BabylonJS` into an offscreen color/depth target. Buttons independently toggle contact shadows, ambient occlusion, global illumination, and auto-orbit. Contact shadows feed GI, then AO multiplies the combined color into the screen target so added indirect light is also occluded. The initial camera looks into the open box; auto-orbit is opt-in so the temporally accumulated effects can converge from a stable view.

The demo must:

- reach `canvas.dataset.ready = "true"`;
- emit no WebGPU validation errors;
- show non-zero contact, occlusion, and illumination buffers;
- remain interactive while toggling each effect and auto-orbit;
- have a generated demo bundle manifest and 1280x720 JPG thumbnail.

### Bundle validation

- A targeted demo build records the feature cost.
- Representative non-feature scene byte counts must not grow relative to the current master baseline.
- No bundle ceiling is changed.

## File Manifest

```text
packages/babylon-lite/src/post-process/screen-space-raymarch-wgsl.ts
packages/babylon-lite/src/post-process/screen-space-temporal.ts
packages/babylon-lite/src/post-process/screen-space-contact-shadows.ts
packages/babylon-lite/src/post-process/screen-space-ambient-occlusion.ts
packages/babylon-lite/src/post-process/screen-space-global-illumination.ts
packages/babylon-lite/src/index.ts
tests/lite/unit/screen-space-effects.test.ts
lab/lite/src/demos/screen-space-effects.ts
lab/lite/demo-screen-space-effects.html
lab/public/screen-space-effects/cornellBox.glb
lab/public/thumbnails/demo-screen-space-effects.jpg
lab/public/bundle/demos-manifest.json
demos-config.json
scripts/bundle-demos-core.ts
docs/lite/architecture/52-screen-space-effects.md
```
