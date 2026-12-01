# Module: Volumetric Fog Dust Motes

> Package path: `packages/babylon-lite/src/volumetric-fog/volumetric-fog-dust.ts`
>
> Related: [volumetric fog](56-volumetric-fog.md) (integrated volume, transfer lookup), [linear scene tasks](59-linear-scene-tasks.md) (where the task runs).

## Purpose

Light shafts in dusty air show individual specks that glint while they drift.
The fog volume cannot show them: a froxel is several centimetres wide at best, so
density noise (for example through `densitySource`) produces soft wisps, not
grains. `createVolumetricFogDustTask` draws procedural dust motes as tiny
camera-facing sprites, lit by the fog itself:

- a mote scatters the light that the fog scatters where it floats: its radiance is
  `intensity × L × T`, where `L` is the radiance the fog scatters toward the camera
  per unit extinction at the mote, and `T` the fog's transmittance between the
  camera and the mote. Along a camera ray, the fog's integrated in-scattering `S`
  and transmittance `T` satisfy `dS = −L dT`, so `L` is read from the integrated
  volume itself. Motes are therefore bright in sunlit shafts, coloured in cookie
  patches, faint or absent in shadow depending on the remaining scattered light,
  and stronger toward the sun when the fog is forward-scattering. `L` is per
  unit extinction: increasing density alone does not make
  each mote brighter, only dimmer behind more fog;
- everything the fog integrates is included without any knowledge of it: sun,
  shadows, cookies, fog lights, ambient, shadow-control styling, medium terms,
  density sources;
- positions are procedural (a hash of the mote index, a drift and a per-mote
  wandering), wrapped in a box centred on the camera. There is no persistent
  per-mote simulation state or CPU work per mote; the GPU builds a transient
  list of visible instances each frame.

The fog does not know about the dust: the module reads the fog's integrated
volume and parameters exactly like transparent surfaces do
(`enableVolumetricFogTransparency`), and the fog core imports nothing from it.

## Public API Surface

```ts
/** Options for `createVolumetricFogDustTask`; every option is also an editable task field. */
export interface VolumetricFogDustOptions {
    /** Task name. Default `"volumetric-fog-dust"`. */
    name?: string;
    /** Number of motes, an integer in [0, 16777216]. Default 16384. */
    count?: number;
    /** Half-extent of the camera-centred box the motes wrap around in, metres. Default 8. */
    radius?: number;
    /** Mean mote diameter, metres; each mote varies between half and one and a half times it. Default 0.003. */
    size?: number;
    /** Mote radiance relative to the light the fog scatters toward the camera per unit extinction at the mote: 1 scatters
     *  like the medium itself. Default 8: dust grains scatter far more strongly forward than fine haze. */
    intensity?: number;
    /** Mean drift velocity, metres per second. Default [0.008, 0.004, 0.004]. */
    drift?: readonly [number, number, number];
    /** Amplitude of each mote's wandering, metres. Default 0.05. */
    turbulence?: number;
    /** Share of each mote's light concentrated into short flashes, in [0, 1]; the mean brightness is unchanged.
     *  0 is a steady glow; 1 makes motes flash, up to about 7 times their mean, 0.5 to 2 times a second. Default 0.6. */
    twinkle?: number;
    /** Multiplier applied to elapsed time. Default 1. */
    timeScale?: number;
}

/** Procedural dust motes lit by a volumetric fog; draws into the fog's scene target. */
export interface VolumetricFogDustTask extends Task {
    readonly fog: VolumetricFog;
    /** The fog's scene colour target, which the task adds the motes to (depth-tested, read-only depth). */
    readonly outputTexture: RenderTarget;
    count: number;
    radius: number;
    size: number;
    intensity: number;
    drift: readonly [number, number, number];
    turbulence: number;
    twinkle: number;
    timeScale: number;
    /** Animation time, seconds. Advanced by `timeScale ×` the frame delta (at most 0.1 s) on each execution. */
    time: number;
}

/**
 * Create a task that draws procedural dust motes lit by the fog: each mote scatters the light the fog scatters at its position.
 * Insert it after the fog has run: between `afterOpaqueTask` and `transparentTask` of `splitLinearSceneTasks`,
 * or after the scene task when the scene is not split (the motes are then drawn over transparent surfaces).
 */
export function createVolumetricFogDustTask(fog: VolumetricFog, options?: VolumetricFogDustOptions): VolumetricFogDustTask;
```

### Requirements and errors

- Creation throws an `Error` when the fog is disposed, and a `RangeError` for an
  invalid option.
- `record()` throws an `Error` unless the task follows the stage that produces
  fog transfer: the after-opaque task in a split graph, otherwise the scene
  render task.
- `execute()` validates the editable fields and throws a `RangeError` for an
  invalid value: `count` must be an integer in [0, 16777216]; `radius` and `size`
  finite and positive; `intensity`, `turbulence`, `timeScale` finite and
  nonnegative; `twinkle` in [0, 1]; `drift` and `time` finite.

### Behaviour

- `execute()` returns 0 without GPU work unless `didLinearOpaquePhaseRun`
  succeeds and the fog published local transfer in the current command encoder
  (`localTransferEnabled` and `transferEncoder` match the current frame). A
  converged volume is valid when the fog reuses and composites it in that frame;
  a disabled/disposed fog or a far-field-only transfer is not. Zero `count`
  or `intensity` also skips GPU work. Time still advances on these early returns,
  but not while `executionEnabled` is false.
- The motes never write depth: the transparent surfaces drawn after them are not
  affected, and the scene depth is still valid for them.
- A mote is additive: it does not occlude what is behind it. Its light is already
  attenuated by the fog in front of it.
- The compute pass examines every candidate once and samples lighting only
  for surviving candidates; the draw covers only lit visible motes. Candidate
  count drives compute work, and the number and screen coverage of listed
  motes drive drawing. With the local church asset installed, hold the camera
  and other effects fixed and vary **Motes** while observing the **Dust motes**
  row and frame total in the [GPU timing panel](56-volumetric-fog.md#gpu-timing).

## Internal Architecture

When enabled for a frame with valid local fog transfer, the task encodes two passes:

1. **Cull** (compute, one invocation per mote): position, culling, lighting and
   twinkle, evaluated once. A visible, lit mote is appended to a compact list
   (`atomicAdd` on the instance count of the indirect draw arguments).
2. **Draw** (render): `drawIndirect` of a 4-vertex quad per listed mote. The
   vertex stage only unpacks the entry; the fragment stage evaluates the
   Gaussian.

This division avoids repeating the hash, culling and fog lookups at each
of the four vertices, and avoids vertex invocations for culled motes.

### Creation

1. Reject a disposed fog; validate the options with the same rules as `execute()`.
2. Capture `task = fog._task`, its engine and scene. `outputTexture = task._config.rt`.
3. Build the cull shader source once (it depends only on installation-time fog
   state). The transfer lookup is selected exactly like transparent surfaces do:
   `profile = fog.rayDistanceSampling ? { compositeSampling: rayDistanceQuadraticSamplingWgsl(), compositeBody: rayDistanceCompositeBodyWgsl() } : null`,
   `sampling = fog.temporalReprojection && !profile ? volumetricFogCubicSamplingWgsl() : null`,
   `fogTransferLookupWgsl(fog.depthMapping, sampling, profile, null)`. With no far
   field, `fogTransferAtDepth` returns the stored transfer with RGB multiplied by
   `fogParams.radiance.x`, the inverse storage scale.

### Record

- Check that `renderTask._afterOpaqueTask ?? renderTask` exists in the graph
  and precedes the dust task. Add dust after that producer and before sorted
  transparencies in a split graph.
- On a new device: create the 64-byte uniform buffer, the 16-byte indirect
  arguments buffer (`INDIRECT | STORAGE | COPY_DST`, initialised to
  `[4, 0, 0, 0]`), both bind group layouts, the `cull` and `clampCount` compute
  pipelines (one module) and the draw module.

### Execute

```text
validate fields; advance time by min(engine._currentDelta, 100) × 0.001 × timeScale
drift offset (CPU, double): offset[i] = (offset[i] + drift[i] × dt) mod (2 × radius)
return 0 if no current local transfer, opaque did not run, count = 0 or intensity = 0
draw pipeline for task._targetSignature (colour and depth formats, compare, sample count)
visible list: capacity = min(ceil(count / 65536) × 65536, maxStorageBufferBindingSize / 16, maxBufferSize / 16)
              recreated (and both bind groups dropped) when the capacity changes
cull bind group: rebuilt when fog._gpu, the scene task's _sceneUBO or the list changes
upload uniforms (16 words)
encoder.clearBuffer(drawArgs, 4, 4)                       // instance count = 0
compute pass: cull, dispatch (min(G, 1024), ceil(G / 1024)) with G = ceil(count / 64)
              when capacity < count: clampCount, dispatch 1  // instance count = min(count, capacity)
render pass: colour = rt._colorView (load, store), depth = (cfg.depth ?? cfg.rt)._depthView, depthReadOnly (+ stencilReadOnly for a stencil format)
             draw bind group; drawIndirect(drawArgs, 0) → 1
```

`dt` is the clamped, scaled frame delta in seconds. The drift is accumulated on
the CPU in double precision and wrapped, so the uploaded offset stays small. The
cull pass binds the scene task's own scene UBO, so the motes use the same
view-projection and eye as the opaque pass. Reject candidates outside clip
depth or the padded viewport. Use radial distance or axial clip W for
perspective sampling, and reverse-Z view depth for orthographic sampling.
The two lighting probes stay in the mote's fog column; the shared transfer
lookup applies the installed depth mapping and camera-far cutoff.

### Dispose

Destroy the uniform, indirect and visible-list buffers and drop the pipelines
and bind groups. The fog and its targets belong to the fog.

## Pipeline Configuration

| Item                  | Value                                                                                                                                                                                                             |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cull layout (compute) | 0 scene UBO (`SceneUniforms`), 1 dust uniforms, 2 `FogParams`, 3 integrated `texture_3d<f32>` (float), 4 filtering sampler, 5 indirect arguments (`storage`, atomics), 6 visible list (`storage`, `array<vec4u>`) |
| Cull pipelines        | `cull` (`@workgroup_size(64)`, 2D dispatch, rows of 65,536 motes) and `clampCount` (`@workgroup_size(1)`)                                                                                                         |
| Draw layout           | 0 visible list (`read-only-storage`, `VERTEX`), 1 dust uniforms (`VERTEX`)                                                                                                                                        |
| Vertex                | 4 vertices per instance, `triangle-strip`, `drawIndirect`, no vertex buffers                                                                                                                                      |
| Colour target         | the target signature's colour format; blend colour `one + one`, alpha `zero + one` (keeps the target's alpha)                                                                                                     |
| Depth                 | the signature's depth format and compare (reverse-Z `greater-equal` by default), `depthWriteEnabled: false`                                                                                                       |
| Multisample           | the signature's sample count                                                                                                                                                                                      |

Uniforms (`array` of four `vec4f`):

| Field    | x                  | y                  | z                  | w                 |
| -------- | ------------------ | ------------------ | ------------------ | ----------------- |
| `motion` | drift offset x (m) | drift offset y (m) | drift offset z (m) | time (s)          |
| `mote`   | radius (m)         | size (m)           | intensity          | twinkle           |
| `shape`  | turbulence (m)     | unused             | unused             | unused            |
| `draw`   | count (`u32` bits) | unused             | 1 / target width   | 1 / target height |

Visible-list entry (16 bytes, `vec4u`):

| Word | Content                                                               |
| ---- | --------------------------------------------------------------------- |
| x    | `pack2x16unorm(ndc.xy / 2.04 + 0.5)`: NDC position over [-1.02, 1.02] |
| y    | NDC depth, `f32` bits                                                 |
| z    | `pack4x8unorm(colour / peak)`: chromaticity                           |
| w    | `pack2x16float(footprint diameter in pixels, min(peak, 65504))`       |

`peak = max(colour.r, colour.g, colour.b)`. The 16-bit position error is
1.6 × 10⁻⁵ in NDC (about 0.01 pixel at 1300 pixels); 8-bit chromaticity is
far below what a few-pixel mote can show.

## Shader Logic

Cull stage, per mote `i < count` (`i = id.x + 65536 × id.y`):

```text
r0, r1, r2 = random4(3i), random4(3i + 1), random4(3i + 2)   // PCG-style hash, 24-bit uniform floats
B = 2 × radius
wander = turbulence × (sin(t ω + 2π r2.xyz) + 0.5 sin(2.3 t ω + 2π r2.zxy)),  ω = mix(0.2, 0.6, r1.xyz) rad/s
offset = (fract((r0.xyz × B + driftOffset + wander − eye) / B + 0.5) − 0.5) × B   // wrapped around eye = scene.vEyePosition
fade   = 1 − smoothstep(0.75, 1, max(|offset|) / radius)
clip   = scene.viewProjection × (eye + offset, 1)
cull when fade = 0, clip.w ≤ 0, clip.z ∉ [0, clip.w] or |clip.xy| > 1.02 clip.w
pixel = (clip.xy / clip.w × (0.5, −0.5) + 0.5) × screen;  coord = clamp(ivec(pixel))
d = |offset| for radial perspective, clip.w for axial perspective, reconstructed view Z for orthographic
s = clamp(viewVolumeDepthToSlice(d, near, fogFar, slices), 0, slices)
d− = viewVolumeSliceToDepth(max(s − 1, 0)),  d+ = viewVolumeSliceToDepth(min(s + 1, slices))
viewZ± = d± × rayView.z for radial perspective, d± otherwise
(S±, T±) = fogTransferAtDepth(coord, reverseZ(viewZ±, cameraNear, cameraFar))
cull when T− − T+ < 1e-6                                       // no fog: nothing to light the mote
L = max(S+ − S−, 0) / (T− − T+)                                // radiance per unit extinction
scattered = L × mix(T−, T+, clamp((d − d−) / max(d+ − d−, 1e-4), 0, 1))
c       = 0.5 + 0.5 sin(t × mix(3, 12, r1.w) + 2π r0.w)  // 0.5 to 1.9 flashes per second
twinkle = 1 − w + 7.145 w c¹⁶                            // mean 1 (E[c¹⁶] = C(32,16)/2³² = 0.13995)
pixels    = size × mix(0.5, 1.5, r2.w) × proj[5] × 0.5 × screen.y / clip.w   // projected diameter
footprint = max(pixels, 3)
colour    = scattered × intensity × fade × twinkle × 4.038 × (pixels / footprint)²
cull when max(colour) < 1e-5
index = atomicAdd(instanceCount, 1); if index < capacity: list[index] = pack(clip.xyz / clip.w, colour, footprint)
```

`clampCount` runs only when the list is smaller than `count` (device limits):
`instanceCount = min(instanceCount, capacity)`, so the draw never reads past the
list. Motes beyond the capacity are dropped in no particular order.

Draw stage, per listed mote and quad corner `k` (`k & 1`, `k >> 1` give the
corner in [-1, 1]²): `position = (ndc.xy + corner × footprint / (width, height), ndc.z, 1)`;
the fragment outputs `colour × exp(−4 |corner|²)`, alpha 0.

`twinkle` (`w`) only redistributes each mote's light in time: tumbling flakes
send light toward the camera in brief flashes as they catch it. `c¹⁶` stays
above half its peak for about 13 % of a period (roughly 70 to 270 ms), and the
normalization keeps the mean at 1, so `intensity` alone sets the mean
brightness. At `w = 1` a mote is dark between flashes and peaks at about 7
times its mean.

The Gaussian conserves the mote's flux: a disc of `pixels` diameter at radiance
`L` holds `π/4 × pixels² × L` (in pixels²). The Gaussian `exp(−4 |corner|²)`
integrates to 0.778 over the corner square [-1, 1]², whose area is
`footprint²` pixels², so it holds `0.778 / 4 × footprint² × peak`. Equal flux
gives `peak = 4.038 × L × (pixels / footprint)²`. Motes smaller than 3 pixels
keep a 3-pixel footprint and dim with their area, so distant motes fade out
instead of aliasing.

`L = ΔS / ΔT` is exact for a constant `L` across the span, and otherwise an
extinction-weighted average of the radiance over it. It includes everything the
fog integrates (phase function, ambient, shadow-control styling, medium terms),
so the motes need no knowledge of the fog's lighting.

The two samples use the same pixel ray. Radial lookup converts distance to
axial Z before encoding reverse-Z device depth. Radial storage retains optical
depth rather than encoding transmittance directly in FP16, which helps
preserve small differences that can quantize away in thin axial fog.

## State Machine / Lifecycle

```text
createVolumetricFogDustTask       validated options, cull shader source
addTaskAfter/addTaskBefore        place after the fog's phase (after-opaque task, or the scene task)
registerScene / record            order check, device resources
frame                             time advance → uniforms → reset count → cull (compute) → drawIndirect
count changes                     visible list resized in steps of 65,536 motes
fog GPU state / scene UBO change  cull bind group rebuilt on the next execution
device lost / resize              re-recorded; draw pipeline follows the target signature
dispose                           buffers destroyed
```

## Dependencies

- `volumetric-fog/volumetric-fog-wgsl.ts` (`fogParamsStructWgsl`,
  `fogRayViewWgsl`, `fogTransferLookupWgsl`) and
  `volumetric-fog/volumetric-fog-sampling-wgsl.ts` (sampling variants);
- `shader/scene-uniforms.ts` (`SCENE_UBO_WGSL`), `engine/gpu-flags.ts`,
  `engine/render-target.ts` (`REVERSE_DEPTH_COMPARE`), `shader/wgsl.ts`.

Nothing imports this module except `index.ts`: scenes without dust carry none of
its code, and the fog core is unchanged.

## Test Specification

`tests/lite/unit/volumetric-fog-dust.test.ts`, with a plain fog object and a fake
device:

- defaults and option validation; a disposed fog is rejected;
- `record()` rejects a task that does not follow the fog transfer producer;
- `execute()` does no GPU work for a disabled fog, a disabled render task,
  missing fog GPU state, zero count or zero intensity;
- one frame resets the instance count, dispatches the cull over rows of 1024
  workgroups, and draws indirectly from the arguments buffer, with read-only
  depth (stencil read-only for a stencil format) and load/store colour; the cull
  bind group holds the scene task's scene UBO and the fog's volume;
- large counts span several dispatch rows;
- the visible list holds every mote, rounded up to 65,536, shrinks with the
  count, respects the device limits, and the clamp pass runs only when the list
  is smaller than the count;
- uniforms hold the wrapped drift offset, time, radius, size, intensity, twinkle,
  turbulence, count and inverse target size; time advances by the clamped,
  scaled delta;
- the cull bind group is rebuilt when `fog._gpu` or the scene UBO changes, not
  otherwise;
- invalid editable values throw a `RangeError` at execution; disposal destroys
  every buffer;
- the cull shader declares the transfer lookup for both sampling profiles, the
  radiance per unit extinction, the append and the flux constant; the draw shader
  reads the list.

With the [local church asset](56-volumetric-fog.md#stained-glass-church)
installed, the church demo is a manual visual check for drifting motes
that take the cookie colors and attenuate with the fog in front. The asset
is not required by the unit tests.

## File Manifest

- `packages/babylon-lite/src/volumetric-fog/volumetric-fog-dust.ts`
- `packages/babylon-lite/src/index.ts`: exports `createVolumetricFogDustTask`,
  `VolumetricFogDustOptions`, `VolumetricFogDustTask`.
- `tests/lite/unit/volumetric-fog-dust.test.ts`
- `lab/lite/src/demos/fog/church-scene.ts`, `fog-dust.ts`, `fog-demo-panels.ts`,
  `fog-demo-gpu-timings.ts`: motes in the church demo.
