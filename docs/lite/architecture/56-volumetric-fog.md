# Module: Volumetric Fog

> Package paths: `packages/babylon-lite/src/volumetric-fog/`, `packages/babylon-lite/src/frame-graph/linear-scene-color.ts`
>
> References: [Unity Adam volumetric fog, pinned implementation](https://github.com/Unity-Technologies/VolumetricLighting/tree/b5b07133382bab5d7b959612ddec9c76a00f8bfe/Assets/VolumetricFog), [Wronski, SIGGRAPH 2014](https://bartwronski.com/wp-content/uploads/2014/08/bwronski_volumetric_fog_siggraph2014.pdf), [Hillaire, SIGGRAPH 2015](https://advances.realtimerendering.com/s2015/index.html), [view-volume foundation](55-view-volume-foundation.md).

## Purpose

### Independent bounded media, one integration per view

`createFogVolume(options)` returns a pure `SceneNode`-based `FogVolume`, without
a scene reference or GPU resources. `enableVolumetricFogVolumes(fog, volumes)`
selects a fixed list before registration. Volumes remain independent data
objects; one existing `VolumetricFog` owns the shared grid, lighting, temporal
filter, integration and opaque/transparent transfer. No independent-integrator
image blending is introduced.

Shapes are `box`, `ellipsoid`, `custom` and `global`. Box/ellipsoid `size` is
the full local extent, centred at the node origin. Custom sources require
local `bounds: { min: [x,y,z], max: [x,y,z] }`; sampling is clipped to those
bounds. Global media are explicitly unbounded. Node TRS/parenting supplies
the transform. `space: "camera"` interprets that transform relative to the
current view; `"world"` is the default. Built-in `edgeFade` is an inward
fraction of the normalized shape radius in [0,1].

Each volume owns `enabled`, `density`, `maxDensity`, RGB `albedo`, `height`
and `heightFalloff`. The optional density source returns a nonnegative density
multiplier in volume-local coordinates. Height falloff is also local:
`density * exp(clamp(-heightFalloff * (localY-height), -80, 80))`, clamped to
that volume's `maxDensity`. The default maximum is `density`. Anisotropy and
incident-light selection remain integration-wide, as in the existing renderer.

Volume mode requires legacy `fog.density === 0`, neutral integration-wide
albedo `[1,1,1]`, and no other density source:
represent any global medium as an explicit global volume. The sum of enabled
volume maxima must fit the caller's `fog.maxDensity` safety ceiling. Per-volume
scattering coefficients (extinction times albedo) and extinction are summed
before lighting/integration; colours are not averaged without density weighting.
The enabler selects [phase-weighted coefficients](#scattering-phase-and-lighting-coefficients).
The scalar sampler caches the
density-weighted tint in WGSL invocation-private state; the prepared lighting
function consumes it after sampling. This retains a single density evaluation
and keeps mixed-medium implementation out of the legacy fog core. Unit
integration albedo is a conservative bound for all supported volume albedos.
Select ordinary/clustered lights before enabling volumes. Without explicit
lighting, the enabler retains the legacy sun/multiplier or ambient-only case.

Custom source descriptors declare a WGSL `shader`, unique `functionName` with
signature `(localPosition:vec3f, uniformOffset:u32)->f32`, optional
`uniformFloatCount` (multiple of four), `validate` and `writeUniforms`.
`fogVolumeUniform(offset)` reads one packed vec4 from the library-owned binding 2. Identical shader modules are emitted once; incompatible declarations of
the same sampling name fail. Shader/layout/list topology is fixed at installation;
uniform values, transforms and medium properties remain live.

**Density masks, distance fades and blend modes** follow HDRP's Local Volumetric
Fog. `densityMask: { texture, tiling?, offset? }` multiplies a volume's density by
the red channel of a Lite `Texture3D` (never a raw `GPUTexture`, GUIDANCE §4d),
sampled trilinearly with the fog's own repeat sampler; the handle's sampler is
ignored. Bounded shapes map their local bounds to one repetition times
`tiling`. Global volumes use `localPosition * tiling`. `offset` is in
repetitions; animate it to scroll the mask. Like density-source uniforms, mask
changes retain density-preserving history. Up to four distinct textures per
selection bind at group 0, bindings 64 (repeat sampler) to 68, through the
generic density-source `_layoutEntries`/`_bindGroupEntries` seam. The texture
handle identity is fixed at selection; `tiling` and `offset` remain live.
Masked volumes reject device-loss recovery before rebinding: recreate the
masks and fog on the replacement device rather than reusing old-device views.
`createFogVolumeDensityTexture` uploads r8unorm data as a ref-counted `Texture3D`
(release it with `releaseTexture`; `createTexture3DFromPixels` handles also work), and
`createFogVolumeNoiseData` generates tileable fractal value noise.
`distanceFade: [start, end]` fades the volume out with camera distance.
`blendMode` combines the volume with the media selected before it:

- `additive` (default): extinction and density-weighted albedo add.
- `multiply`: the earlier extinction and albedo are multiplied by the volume's.
- `overwrite`: the volume replaces them.
- `min` / `max`: per-property minimum or maximum.

Non-additive volumes blend toward the earlier media by their edge and distance
fades, so borders stay soft. They remain active at zero density: multiplying by
zero clears fog. The injection still clamps the final extinction to
`fog.maxDensity`.

Before fog work, the enabler validates inputs, derives conservative world
bounds, rejects volumes outside the camera frustum/range, and packs only
relevant volumes. Projected conservative bounds reject unrelated froxels
before shape/noise evaluation. Bounds include the full custom support; custom
shaders cannot contribute outside them. Camera matrices and all scratch arrays
are reused. Culling/packing is cached for the current command encoder so
transparent draws do not repeat it.

If no enabled volume is relevant, local density injection and its history resolve
are skipped. Without independent emission there is no local transfer to integrate
or sample; analytic far-field composition, if applicable, is separate.
The user's `fog.enabled` is not overwritten. Re-entry invalidates history.
Optical/transform changes invalidate history; procedural density changes retain
density-preserving history when all media share an albedo, otherwise reset it.
Camera-relative motion and phase-weighted anisotropic camera changes also reset
history conservatively. GPU resources remain owned/disposed by the existing fog.

The numbered Sponza integration scene (Scene 350) uses this API for its global
medium and bounded procedural floor bank in the authored Arcade setup. Focused unit and WebGPU fixtures
cover shapes, overlap, culling, temporal re-entry and camera-relative media;
no new pixel oracle, golden or numbered scene is introduced.

Scene 371 also provides an authored
`?fogVolume=volumes` showcase, without adding a numbered scene or changing its
default cloud/cube setups. A lazy lab helper installs four world-space
media: an orange oriented box, a cyan sphere, a green elongated ellipsoid and
a pink torus supplied by a bounded custom SDF. All use the public volume API
and the same directional lighting/integration. The torus lies in local XY;
its major/minor radii are 1.2/0.45 metres, with an inward 0.12 m soft edge and
local bounds `[-1.65,-1.65,-0.45]` to `[1.65,1.65,0.45]`.
An optional global height layer and an optional camera-local box can be
enabled independently without rebuilding. They are initially off so the
four spatial silhouettes remain clear. A visible colour legend identifies
the media. The showcase camera frames all four with the surface cubes behind
them. Four narrow, neutral
posts stand in front of the shapes, on the upstream side of the sun direction.
Each is 0.55 m wide/deep and 5 m high, grounded at Y=0, with its XZ position
offset by `-4 * sun.direction.xz` from its medium's centre. They join the
ordinary shadow caster list, so their projected shadows cut through the fog.
The existing volumetric-shadow toggle isolates that effect without changing
surface shadows, density or the volume silhouettes. Posts are showcase-only;
cloud/cube geometry is unchanged. In this mode only, the directional
shadow camera sits upstream at `-12 * sun.direction`, keeping every post
inside its positive near/far range without underflowing the FP16 exponential
shadow values. PCF fits the showcase casters. Live mode
switches preserve the user's pose and all existing shadow/grid settings.
Animation controls remain cloud-only; the showcase is static. Its explicit
`density` query sets the four shapes' density and proportionally scales the
optional media, including zero for an empty-medium check. The legacy fog
density stays zero in this mode.
The helper is loaded only for this mode, so
ordinary cloud/cube runs do not fetch volume integration code.
The Scene 371 bundle ceiling is 150 KB.

Analytic surface sun attenuation models the global height medium, not arbitrary
independently coloured volumes. Scene 350 uses explicit volumes. Enabling
analytic surface sun transport with the volume medium source is rejected rather
than silently using zero legacy density.

The public entry points are `createFogVolume(options: FogVolumeOptions): FogVolume`
and `enableVolumetricFogVolumes(fog: VolumetricFog, volumes: readonly FogVolume[]): void`.
The existing `VolumetricFog` is the integration state; a second integration for
the same default task is still rejected. For example:

```typescript
const fog = enableVolumetricFog(scene, engine, { density: 0, maxDensity: 1 });
const bank = createFogVolume({
    shape: "box",
    size: [10, 2, 8],
    density: 0.3,
    albedo: [0.8, 0.9, 1],
    edgeFade: 0.2,
});
bank.position.set(0, 1, 0);
const cloud = createFogVolume({
    shape: "ellipsoid",
    size: [4, 3, 4],
    density: 0.2,
    albedo: [1, 0.8, 0.6],
});
cloud.position.set(2, 3, 5);
enableVolumetricFogVolumes(fog, [bank, cloud]);
```

Equal ellipsoid diameters give a sphere. Full `FogVolumeOptions` also accepts
`name`, `enabled`, `space`, `maxDensity`, `height`, `heightFalloff`, `bounds`
and `densitySource`, with the types/constraints above. Returned volumes inherit
ordinary node position, quaternion/Euler rotation, scaling and parenting.

Binding 2 uses one header vec4 (active count, camera position) followed by twelve vec4s per
installation-time volume capacity. Active records are compacted each frame:
three inverse-transform rows; density/max/fade/shape; albedo/height;
local bounds centre/height falloff; local half extent/source ID;
XY froxel min/max; source-uniform offset/Z froxel min/max/padding;
mask tiling/slot; mask offset; fade start/end/enabled and blend mode.
Shape IDs are box=0, ellipsoid=1, custom=2, global=3. Custom uniform vec4s
follow the fixed record capacity; offsets do not change during compaction.
Projection bounds expand by one froxel. Near-camera/behind-plane crossings
retain full XY coverage instead of dividing by nonpositive homogeneous W.
Only current-encoder/current-GPU-state preparation is cached, so a recorded
resize/device replacement cannot reuse stale bounds or uniforms.

Volumetric fog is opt-in, WebGPU-only participating-media fog. Unlike Babylon Lite's analytic `scene.fog`, density varies in three dimensions and incoming light scatters toward the viewer. The core follows [Wronski's slide 24](https://bartwronski.com/wp-content/uploads/2014/08/bwronski_volumetric_fog_siggraph2014.pdf#page=24): evaluate density and lighting at frustum-aligned froxels, integrate depth columns, then apply on screen. One compute pass fuses density and lighting into one injection volume, then a column scan writes a second volume. The core supplies homogeneous/height density and ambient plus one directional light, optionally attenuated by its existing ESM, PCF or CSM shadow generator at the lighting sample. An installation-time temporal option adds jittered sub-froxel sampling, world-space history reprojection and profile-owned history filtering before integration. Scene 371 supplies its bounded, animated cloud density model through the generic density-source seam. A separate material-owned enabler supports sorted alpha-blended PBR surfaces.

Fog and AVBOIT have separate grids and integration passes. They share the view-volume math, optical transfer, linear scene color and render-phase ownership. In particular, AVBOIT must not change the stable Z mapping of fog's grid or re-use its history.

The numbered visual fixture is Scene 371 (`lab/lite/scene371.html`). It shows a bright, billowing fog bank above a dark floor, with an irregular upper silhouette and fine-scale internal density changes; the cubes remain legible above the layer. The default view looks down on the bank from `(0,6,-8)` towards `(0,1.2,6)`, above the cubes, so the bank's billowing top, its gaps onto the floor and the cubes' shadowed fog read together. `?shadowProbe=1` keeps its own elevated inspection pose. Viewers can left-drag to orbit, right-drag to pan, scroll/pinch to zoom and click **Reset view**; these pointer controls install no keyboard bindings. **Base extinction remains constant** while temporally continuous world-anchored noise changes the bank's upper silhouette and internal density in place: the lab shader has no wind advection, so the cloud cannot slide sideways. `?seekTime=N` freezes the noise at N seconds for deterministic tests without disabling manual camera movement; the animation button reads **Animation frozen** in this mode. `?density=0` still yields the unfogged image. The debug-only `?transmission` and `?recovery` branches load their exported enablers from separate lazy lab helpers: default viewing never fetches those unrelated runtimes. It is Lite-native, so it skips Babylon.js screenshot parity; the WebGPU plumbing spec checks the actual shaders, image and device recovery instead.

Scene 371 exposes **Volumetric shadows**, **Pause animation / Resume animation**,
**3D texture size** and **Shadows** controls. The `shapeToggle` action label
describes the available action rather than using `aria-pressed`. The
volumetric-shadow button changes `fog.shadowsEnabled` in place and updates
`?fogShadows=off`; ordinary surface shadows remain enabled. Pausing freezes
the cloud clock, not the camera or base extinction. Resuming continues from
the frozen phase. `?seekTime=N` takes precedence, disables the button and
displays **Animation frozen**. `?animate=off` persists the pause; `?scroll=off`
is accepted as an alias and a button change uses `animate`.

The texture selector sizes the froxel textures, not the procedural noise.
Each texture is `ceil(canvasWidth/tileSize) × ceil(canvasHeight/tileSize) × depthSlices`.
The URL preset keys and their nominal tile/slice sizes are `low` (16/64, the
default for every shape), `standard` (8/80), `depth` (8/160), `depth320`
(8/320, explicit inspection) and `fine` (4/80). The gallery doubles the XY
tile size as needed for the viewport and keeps the selected slice count.
The cap is 80 MiB of logical texels per grid (32 bytes per froxel with temporal
history, 16 without), allowing up to 240 MiB when a committed grid, a
candidate and its resized grid overlap. This is not a GPU memory budget
for MSAA, shadow maps or other scene resources.

The **Fog volume** selector switches between the default `?fogVolume=cloud` and a static `?fogVolume=cube` model in place, preserving other query options, camera and cloud state without document reload. Cube mode has uniform extinction inside a world-space cube centered at `(0,6,4)` with side length `14`, and zero extinction outside it. Its bounds `(-7,-1,-3)` through `(7,13,11)` contain all three boxes and the surrounding space where their volumetric shadows appear. It has no noise, animation or density-source uniform; only the generic fog engine performs lighting, temporal resolve and integration. Cube mode defaults to extinction `0.015` and fog-only sun radiance scale `10` (cloud mode remains `0.28` and `30`) so the geometry stays legible through the complete volume; an explicit `?density=` overrides either default. The cloud animation control is hidden in cube mode, while fog/shadow toggles, shadow filtering, texture resolution and camera controls remain available. Switching back restores the preserved cloud animation setting.

The shadow selector sets `?shadow=esm|pcf|csm` and switches the renderer in
place. ESM is the default and uses a 512² map with separable blur; PCF surface
receivers use the directional 5×5 comparison filter on the ordinary
caster-fitted map; CSM uses three stabilized 512² cascades with blended
splits. Fog uses one hardware-bilinear depth comparison per sampled PCF/CSM
layer. Separate lazy lab helpers keep unselected generators out of the fetched
runtime. The three boxes cast shadows, the ground receives them, and fog
samples the same map. Temporal reprojection defaults on at history weight
`0.98`; `?temporal=off` selects non-temporal rendering. Device-loss testing
supports ESM, not PCF/CSM; no temporal history survives device loss.
Invalid selector values fail explicitly. Resizing uses the same grid budget
and updates the displayed volume dimensions. `?baseline=1` hides fog controls
but keeps the directional shadow selector.

## Public API Surface

### Opt-in ordinary multi-light scattering

```typescript
type VolumetricFogLightSource = DirectionalLight | PointLight | SpotLight | HemisphericLight;
interface VolumetricFogLight {
    readonly light: VolumetricFogLightSource;
    radianceScale?: number; // Mutable nonnegative fog-only multiplier; default 1.
    readonly shadows?: boolean; // Default: reuse an attached supported generator.
    readonly falloff?: "standard" | "physical"; // Default standard.
}
function enableVolumetricFogLights(fog: VolumetricFog, lights: readonly VolumetricFogLight[]): void;
```

Install before scene registration. The complete explicit list replaces the
legacy `sun` lighting selection, without adding that sun twice. Unselected
scene lights do not illuminate the medium. All selected lights must belong to
the fog's scene; reject duplicates, empty lists, invalid/mutated topology and
unsupported types, including clustered containers (which use a separate enabler).
Light transforms/colour/intensity/range/cone and `radianceScale` remain live.
The entry multipliers replace `sunRadianceScale` for this explicit selection.
Mesh-specific inclusion/exclusion masks do not apply to a medium without a mesh.
Specular colours are not an incoming-radiance model and are not used.

```typescript
const fog = enableVolumetricFog(scene, engine, { density: 0.02, maxDensity: 0.02 });
enableVolumetricFogLights(fog, [
    { light: sun }, // Reuses its attached compatible map, if present.
    { light: point, radianceScale: 0.5 },
    { light: spot, shadows: true }, // Attach its shadow generator first.
    { light: hemisphere },
]);
await registerSceneWithShadowSupport(scene);
```

The extension owns its light packing, type-specialized incident-radiance WGSL,
validation, GPU uniform buffer and shadow metadata behind its enabler. The core
only carries a generic optional lighting extension. No new light modules,
buffers or shadow bindings are used by the existing single-sun path. Evaluate
all selected sources in one injection dispatch, not one full-grid pass per
light. Selected type/shadow topology is fixed at installation. Device limits
are checked before allocating layouts; never silently truncate sources.

When the scene has light cookies (`enableLightCookie`, see
[58-light-cookies.md](58-light-cookies.md)) at preparation:

- every directional, point and spot source multiplies its radiance by
  `lightCookieFog(...)`, evaluated at the lighting position;
- the cookie bindings use the fixed range `LIGHT_COOKIE_FOG_BINDING` (80);
- each source's otherwise unused `position.w` carries the light's light-UBO
  index;
- changed cookie data re-injects the volume, and added, removed or re-copied
  cookies also restart the temporal history;
- a new cookie texture-array generation rebuilds the fog GPU state.

With shadow controls, phase-free styling multiplies its unshadowed reference by
the same cookie tint at the froxel centre. Only geometry shadows are then styled,
never the coloured filtering.

Points and spots evaluate incoming direction at the jittered lighting position.
Standard falloff matches the ordinary light convention: linear distance/range,
with spot cutoff and cosine raised to the light's exponent. Physical falloff
uses the existing PBR inverse-square floor `1e-7` and exponential spot lobe;
as in that PBR mode, range is not a finite cutoff. The mode is explicit because
surface falloff is material-owned, while a fog has no PBR material.
No surface-normal cosine factor belongs in volumetric scattering.

Directional/point/spot sources each use Cornette-Shanks at their own incoming
direction evaluated at the stable froxel centre, with the stable camera ray.
Only lighting attenuation/shadow lookup uses the jittered importance sample;
do not jitter the phase itself. Hemispheric lights define a distant linear sky/ground radiance
distribution, convolved with that same normalized phase. Its first angular
moment is `3*g*(4+g*g)/(5*(2+g*g))`: use the sky/ground mean plus their half
difference times this moment and the dot of the hemisphere axis with the
camera-to-scene ray. For direct lights use the direction towards the light
dotted with that same camera-to-scene ray (equivalently travel direction dotted
with the direction towards the camera). At zero anisotropy the result is the mean,
independent of view direction. This is not a surface-normal lighting formula.

Use the [installed coefficient mode](#scattering-phase-and-lighting-coefficients)
for injection and integration. The sole selected directional source owns the
`fog.sun` alias; it cannot be replaced independently. In phase-free mode,
direction edits blend through reprojection instead of discarding history every
frame of a sun animation. Changes to its packed radiance/colour, or to medium
and shadow inputs tracked by the provider, can still reset history.

Phase-weighted history is invalidated on tracked lighting, medium or shadow
changes, including anisotropy changes. With nonzero anisotropy it also resets
on camera translation or a change to the forward direction of an orthographic
camera: the stored angular mixture is no longer valid. Perspective rotation
at a fixed origin can reproject history. Extinction filtering follows the
sampling profile, not the lighting provider.

Reuse attached compatible directional ESM/PCF/CSM or spot ESM/PCF maps, with
distinct typed suffix/binding metadata per source. Never create a shadow map
implicitly. Reject point/hemispheric shadows and incompatible generator ownership.
The global `fog.shadowsEnabled` gate still disables all participating shadows.
The separate atmospheric **surface** sun-attenuation extension retains its
documented sole-scene-sun restriction: it scales total direct surface lighting
and cannot yet be combined with a multi-light scene. Reject unsupported
combinations explicitly rather than attenuating unrelated surface lights.

Bound the sum of incoming radiances, including hemispheric sky/ground maxima,
before FP16 storage normalization. Physical point/spot bounds include the
inverse-square floor. Preserve extinction units, radiance decoding and history
scale conversion. Free extension resources on disposal/device replacement and
rebind them on grid rebuilds. Test additive coloured sources, exclusion of
unselected lights, world transforms, attenuation/cones, hemispheric phase
moments, dynamic parameters/history invalidation, shadow combinations,
transparent shared transfer, FP16 extremes, lifetime guards and default-path
isolation with scoped CPU and WebGPU fixtures only.

### Opt-in artistic directional shadow controls

```typescript
interface VolumetricFogShadowControls {
    shadowDarkening: number; // Mutable [0, 1], default 0.
    shadowHardness: number; // Mutable [0, 1], default 0.
    shadowedRayIntensity: number; // Mutable [0, 1], default 1.
}
function enableVolumetricFogShadowControls(fog: VolumetricFog, options?: Partial<VolumetricFogShadowControls>): VolumetricFogShadowControls;
```

This explicitly nonphysical, fog-only extension targets one directional sun.
Install once before registration, with an attached ESM/PCF/CSM generator and
explicit caster list. Other **surface** lights remain allowed and unchanged.
Reject another fog-light selection, clustered fog lighting or analytic surface
sun attenuation rather than silently shadowing unrelated incident sources.
Keep the existing `fog.sunRadianceScale` and `fog.ambientRadiance` controls live.
Unenabled scenes retain their existing shaders, bindings and phase-free history.

Reuse the ordinary selected-light implementation for the sole sun's validation,
world direction, fog-only gain, HDR bounds, device lifetime and angular phase.
Select it **without** its built-in shadow receiver; the extension owns the one
receiver instead, so there is no duplicate shadow-map lookup or geometry pass.

**History mode.** Keep the sole sun's **phase-free** history by default, exactly
like the legacy sun path: injected history stores only shadowed direct
scattering, while phase and ambient are evaluated during integration. This
history survives continuous camera translation and shadow-generator version
changes. Applying ambient darkening at integration avoids losing the jitter
accumulation on translation in anisotropic media or on a camera-dependent CSM
refresh.

`requirePhaseWeighted()` remains available for fog volumes, whose per-volume
tint needs phase-weighted coefficients. It switches before registration only,
calls the base provider's switch, and restores that mode's documented resets:
anisotropic translation, shadow-map version and ambient-darkening changes.

Let `v` be the existing map visibility, including cascade blending/falloff, and
`h = mix(v, smoothstep(0.35, 0.65, v), shadowHardness)`. Phase-free injection
uses `D*h`, with unshadowed direct incident radiance `D`. Integration reconstructs the
displayed visibility `vh` from that history (below) and uses
`coefficient = cell.rgb*phase + sigma*albedo*A*mix(1, vh, shadowDarkening)`.
Phase-weighted injection instead uses incident radiance
`D*phase*h + A*mix(1, h, shadowDarkening)` before applying the scattering
coefficient; integration uses `cell.rgb` directly. At neutral settings the
reconstructed incident radiance is `D*phase*v + A`; visibility zero/one is
preserved. When volumetric shadows are disabled or the sun contributes no
radiance, use `h=1` and skip visibility reconstruction. These controls never
change extinction, integrated transmittance, surface lighting, surface shadow
filtering or the shadow map. Both multipliers stay in [0,1], so unshadowed HDR
bounds hold.

The extension decorates the existing lighting provider, not emitted shader text.
Its prepared shader calls that provider's named incident-light function and
applies the mode's factors above. Binding 3 remains the selected-light UBO;
binding 4 is a 32-byte control UBO
`FogShadowRayControls{controls:(darkening, hardness, shadowsActive,
shadowedRayIntensity), reference:(unshadowed sun RGB, 0)}`, and bindings 5-7
are the shared shadow texture, sampler and receiver UBO. `reference` is
`sun.diffuse * sun.intensity * fog.sunRadianceScale * fog._radianceScale`, the
exact storage-unit radiance the selected-light provider injects. Check combined
device limits. Destroy only extension-owned buffers on disposal/device
replacement, never the generator's resources. Stable values do not upload
again. Changes to values consumed by history (hardness, shadow activity, and
phase-weighted darkening) reset history; integration-only values (ray
intensity, phase-free darkening, reference) never do, so sliders stay clean;
sun radiance changes already reset through the selected-light provider.
Validate finite unit-interval controls and unchanged sun/generator ownership on
the ordinary validation path.

**Accumulated shadowed-ray intensity.** Local ambient darkening alone does not
remove the foreground scattering accumulated before a shadowed part of a ray.
`shadowedRayIntensity` therefore controls the **stored prefix radiance**, not
only the local incident light. One is neutral; zero can suppress an entirely
shadowed ray. Fully illuminated rays remain exactly unchanged.

The extension owns an axial/radial integration variant, using the existing
optical-transfer and radial encoding helpers. Each nonempty cell needs a
visibility `v` (skipped when ray intensity is neutral and, in phase-free mode,
ambient darkening is zero, or volumetric shadows are off).
Accumulate two reference weights with the same incoming transmittance and the
same stable homogeneous-medium integral: source `(sigmaT*(1-v), sigmaT, 0)`.
Their prefix sums `(Ws,W)` measure shadowed/total scattering probability,
independently of medium albedo or phase. Empty prefixes have unit gain.
For nonempty prefixes use `V=clamp(1-Ws/W,0,1)`,
`gain=mix(shadowedRayIntensity,1,pow(V,1+7*shadowHardness))`.
Multiply the stored prefix RGB by this gain, but never feed the styled RGB back
into the physical accumulator: no compounding with slice count. Preserve both
physical transmittance and radial optical-depth encoding exactly. Radial center
weights use the partial center travel; advance boundary weights only after
storing that center. Axial output uses full boundary weights. Colored independent
volumes, perspective/orthographic cameras, temporal input and sorted transparent
consumers all share the resulting transfer.

Two opaque prepared-lighting hooks create/bind the feature's integration
pipeline. Its group 0 remains the ordinary `(params,injected,integrated)` layout,
so existing temporal ping-pong groups do not change. Group 1 contains the shared
control UBO at binding 0 and, in phase-weighted mode only, the same shadow
receiver at bindings 1-3. Shadow receiver preparation accepts a generic group
number, defaulting to zero. No new pass, shadow map, 3D texture or persistent
medium state is introduced. The neutral default retains the previous transfer;
scenes not enabling the shadow-control extension keep their previous
integration shaders and resources.

**Where `v` comes from (phase-free, the default).** Reconstruct it from the
temporally resolved injection instead of reading the shadow map again:
`v = clamp(sum(cell.rgb) / (cell.a * dot(albedo, reference)), 0, 1)` (unit when
the denominator is zero). Phase-free history stores exactly
`sigma*albedo*reference*h(v)`, so this ratio is the jittered, sub-froxel,
temporally accumulated visibility that is actually displayed, already including
the hardness remap. Ray-distance history rescales RGB with current density, so
the ratio stays a visibility. History reconstruction uses no extra shadow reads
and keeps shaft contrast coherent with the temporally filtered lighting, rather
than amplifying spatial aliasing from independent integration-time samples.
Fog volumes multiply a per-volume tint into phase-weighted history, so the
ratio is unavailable there; that mode samples the shadow footprint instead.

**Phase-weighted footprint path (fog volumes).** Band-limit visibility **before**
the nonlinear contrast curve.
Use tensor-product two-point Gauss quadrature over the cell: four XY sub-rays
at offsets `(+/-1/(2*sqrt(3)), +/-1/(2*sqrt(3)))` in froxel units, and two
depth samples at the same offsets inside the near/far cell interval. Reconstruct
the four exact perspective directions or orthographic origins once per column,
then average eight native shadow visibilities per nonempty cell. Do not mix
unrelated surface colors, reduce contrast, jitter an unaccumulated mask or add
a final scene blur. Neutral intensity and disabled shadows skip sub-ray setup
and receiver reads. Constant lit/shadow coverage and physical transmittance
remain unchanged. Focused GPU tests include an occluder crossing the interior of
a froxel and small camera offsets.

The [Pine Forest demo](#pine-forest) exposes a **Shadowed shafts** slider
(0 dark, 1 unchanged) and Natural/Marked presets. Its camera pose
(`FOREST_CAMERA`) is independent of the fog's world-space base height
(`FOG_BASE_HEIGHT`).

Focused tests cover neutral/lit/shadowed endpoints, partial visibility, disabled
shadows, unchanged extinction/transmittance, invalid parameters, phase-free
history retained through translation and CSM refreshes, the opt-in
phase-weighted resets, integration-time ambient darkening, gain changes, device
replacement, ownership and zero retention in unused builds.

### Opt-in integration-time medium terms

```typescript
interface VolumetricFogField {
    readonly shader: string;
    readonly uniformFloatCount?: number; // multiple of four, read as <name>Uniforms[i] (vec4f)
    validate?(): void;
    writeUniforms?(data: Float32Array): void;
}
// fn fogColorAt(worldPosition:vec3f)->vec3f, clamped to [0, 1]; uniforms: fogColorUniforms.
enableVolumetricFogColorField(fog, field);
// fn fogEmissionAt(worldPosition:vec3f, extinction:f32)->vec3f, radiance per world unit, >= 0; uniforms: fogEmissionUniforms.
enableVolumetricFogEmissionField(fog, field);
// Scene-environment radiance convolved with the fog phase; editable intensity (default 1).
const ambient = enableVolumetricFogEnvironmentAmbient(fog, { intensity });
```

Three opt-in terms change the medium after temporal history, while each froxel
column is integrated. They do not change the meaning of either history mode
or of history-derived shadow visibility. Uniform updates do not directly
request a history reset; the [FP16 storage-scale rules](#dense-physical-lighting-and-internal-radiance-units)
still apply. The terms compose with each other and with both sampling modes.

- **Colour field.** A linear RGB colour at every point multiplies the fog albedo wherever light scatters: sun, ambient, selected and clustered lights, and the environment ambient. It is a spatially varying single-scattering albedo with scalar extinction, the HDRP local-fog and Unreal volumetric-fog model. Transmittance, and therefore how much of the background shows through, is unchanged. Wavelength-dependent (chromatic) extinction would require RGB optical depth through injection, temporal history, integration, composition and transparent materials; it is not part of this feature. Empty froxels skip the evaluation.
- **Environment ambient.** The scene environment's pre-scaled irradiance harmonics (irradiance / PI) become phase-convolved radiance. Bands 0, 1 and 2 are scaled by `k_l / (1, 2/3, 1/4)`, where `k_l` are the zonal coefficients of the fog's normalized Cornette-Shanks phase: `k1 = 0.6 g (4 + g^2) / (2 + g^2)` and `k2 = (7 + 80 g^2 + 18 g^4) / (35 (2 + g^2))`, which match HDRP's phase zonal harmonics. At `g = 0` the fog phase is isotropic, so `k1 = k2 = 0`. The result is evaluated once per column along the world view ray, rotated by the scene environment rotation like PBR irradiance, clamped to be non-negative, multiplied by the scattering albedo and added like the uniform ambient. It is unshadowed, except by the shadow-ray ambient darkening. It adds to `ambientRadiance`, and without a loaded environment it contributes nothing. Its per-channel bound joins the ambient when choosing the FP16 storage scale of the integrated volume.
- **Emission field.** Radiance emitted per world unit along the view ray is added to every froxel's source term, including empty froxels, and attenuated by the fog in front of it like in-scattered light. It needs no light, ignores shadows and phase, and is not tinted by the colour field. The froxel's filtered extinction is passed in so that `colour * extinction` glows only where fog exists. Users keep the integrated radiance (emission times path length) within half-float storage.

Per froxel, the integration computes:

```text
coefficient  = in-scattering (+ extinction * albedo * environmentAmbient(ray) [* ambientShadow])
coefficient *= colour(position)                      // non-empty froxels only
coefficient += emission(position, extinction)        // storage units, after the colour
```

Fields are evaluated at the unjittered froxel centre, reconstructed for perspective and orthographic cameras and for radial slice distances. Detail finer than a froxel is not resolved. Emission and the environment ambient are physical radiance; the generated code divides by the inverse storage scale in `fogParams.radiance.x`.

Install terms before registration and after any fog-light selection: lights, shadow controls or clustered lights. Without a selection, the first term selects the fog sun with its fog-only multiplier, as fog volumes do. The first term decorates the installed lighting; later terms join it, so all terms share one bind group with one uniform binding per uniform-backed term. That group follows the integration's own groups: group 1 after the core integrations, group 2 after the shadow-controls group. Every lighting operation is forwarded, including `requirePhaseWeighted` (fog volumes) and `append` (clustered lights). A repeated term kind, late installation or a malformed field fails without a partial selection. During preparation each term's WGSL is compiled on its own, so errors are reported before the frame graph records. The shader text and uniform size are fixed after installation. Helper functions of user fields share one shader module and must have distinct names.

**Seam.** The core integration generators take an optional medium with three parts: functions and bindings, a per-column prologue, and per-cell statements that update a `var coefficient`. The shadow-ray integration passes its phase-free ambient darkening to the cell statements. With no medium, the generators emit no medium code or bindings. `PreparedVolumetricFogLighting.createIntegrationPipeline` receives the medium so that a custom integration can append it.

Environment ambient and independent fog volumes cannot be installed together,
in either order. If preparation fails, a later preload can retry on the same
device: the failed pending injection is cleared, and each required medium
uniform buffer is ensured individually, including buffers not reached by the
failed attempt.

**Change detection.** Uploads happen only when a uniform value changes. The
decorated `beginFrame` reports such a change, so a reused static volume is
updated (see [static-volume reuse](#static-volume-reuse)). Environment changes,
intensity and anisotropy edits are uploads too.

**Cost.** Environment ambient is evaluated per column, while colour and emission
fields add work per evaluated froxel. Procedural field complexity therefore
matters when the volume is recomputed. To compare field costs, hold the camera
and froxel grid fixed, keep the sun animating, and compare the volume row in the
[demo GPU timing panel](#gpu-timing). Once an unchanged volume converges, its
cost is the composite only. Scenes that do not opt in fetch no medium modules.

### Opt-in analytic far field

```typescript
interface VolumetricFogFarField {
    maxOpacity: number; // [0, 1], default 1; 0 disables at run time
    skyDistance: number; // ray distance for cleared-depth pixels, default Infinity
}
const far = enableVolumetricFogFarField(fog, { maxOpacity, skyDistance });
```

The far field continues the global height fog analytically beyond `maxDistance`. It reaches every surface and, for cleared-depth sky pixels, `skyDistance`, like Unreal's exponential height fog beyond volumetric fog. In the shared transfer lookup, the volume's transfer `(R_v, T_v)` is composed with the far segment's `(R_f, T_f)`: `(R_v + T_v R_f, T_v T_f)`. Both the opaque composite and fogged transparent surfaces use it. Surfaces inside the volume are unchanged.

The segment starts where the volume ends: the axial far depth divided by the pixel's normalized view-ray Z, or the radial distance with ray-distance sampling. It ends at the surface distance. Its optical depth integrates `density * exp(-falloff * (y - height))` exactly, including the `maxDensity` cap: the ray is split at the height where the cap starts, with a midpoint form when the exponent's span is tiny. Because albedo and lighting are constant along the segment, in-scattering is exactly `albedo * incident * opacity`, where `opacity = min(1 - T_f, maxOpacity)`. Incident light is the fog sun times its fog multiplier and the phase toward the view ray, plus `ambientRadiance` and the mean of any environment ambient. It is unshadowed, ignores other lights, density sources and fog volumes, and uses physical units: no storage scale.

The enabler writes the far-field portion of the shared [`FogParams` buffer](#fused-density-and-lighting-injection). Install it before registration and before `enableVolumetricFogTransparency`, so that the transparent fragment captures the far-field lookup. Later installation fails explicitly. The far segment adds analytic evaluation to the transfer lookup, not another volume or pass. A shorter `maxDistance` with the far field keeps the same slice count closer to the camera.

### Opt-in fog self-shadowing

```typescript
interface VolumetricFogSelfShadowing {
    strength: number; // [0, 1], default 1; 0 skips the pass
}
const shadowing = enableVolumetricFogSelfShadowing(fog, { resolution, extent, surfaces, strength });
```

The medium shadows the fog sun. A sun-aligned `rgba16float` transmittance volume of `resolution`³ cells (default 64) covers a cube of `2 * extent` metres (default 40). The cube is centred on the camera and snapped to whole cells along each light axis, so camera motion does not shimmer it. A compute pass marches each light-space column from the upstream face and stores `exp(-opticalDepth)` at the cell centres. It evaluates exactly the injected medium: the global height fog, density sources, fog volumes and their masks, clamped to `maxDensity`. Fog volumes receive an all-ones froxel id, which samples them without froxel culling.

The pass is recorded right before injection, inside the static-volume reuse gate, so a static view reuses it. Strength edits report a change so that a reused volume is recomputed. Injection multiplies the sun's in-scattering by `fogLightTransmittance(position)` through the existing light-transport seam, in both the core and selected-light paths. Lookups fade to unshadowed over the outer 10% of the cube's lateral extent; upstream of the cube the sun is unattenuated, and downstream lookups use the last slice. Only media inside the cube cast shadows, and fog volumes outside the camera view are culled.

Phase-free shadow controls style rays from history visibility: the ratio of the history to the unshadowed reference. The self-shadow transmittance at the froxel centre scales that reference, so only geometry shadows are styled and the "marked" presets do not crush self-shadowed fog. The lookup is bound in the shadow-controls integration group.

With `surfaces`, a PBR lighting extension multiplies direct diffuse and specular by the same transmittance. Opaque draws read the previous map with its matching transform: after the march, the encoder copies the new transform into the separate surface uniform in command order. Surface strength is zero until that pair is ready; thereafter it can update independently before opaque draws, even on cached bundles. Disabled or disposed fog and empty density use neutral surface strength. The fog sun must be the only directional, point or spot light. Self-shadowing and analytic sun attenuation are mutually exclusive light transports. Install self-shadowing after any fog-light selection and fog volumes, and before registration. It is not combined with clustered lights.

The self-shadow pass evaluates the medium at light-space resolution. A procedural
density source or 3D mask also incurs its sampling cost there, not only in
camera-space injection.

### Opt-in Standard materials

```typescript
enableLinearStandardMaterials(scene); // before enableVolumetricFog / enableSceneTransmission and registration
```

Volumetric fog and transmission render into the shared linear scene color and present it with one image-processing pass: exposure, standard tone mapping, gamma 2.2 and contrast. Standard materials write display-space colour. The opt-in installs a scene-level Standard output fragment in the last `BA` slot, after Standard scene fog. It converts the final colour to the linear radiance that the present maps back to the same colour: inverse contrast (16-step bisection for contrast above 1), `pow(c, 2.2)`, inverse standard tone mapping and division by exposure. These are the same steps used for the linear clear colour.

The conversion runs only while the linear task executes. That task writes `toneMappingEnabled` as -1, or -2 when tone mapping is on, so other tasks emit the unchanged Standard output. `enableLinearStandardMaterials` installs a refresh via `_installLinearStandardMode`: for an opted-in scene, a change to `_stdLinearMode` invalidates the render task's cached scene UBO so the shader sees the new sentinel. Bundles without the Standard linear opt-in carry no refresh or cache invalidation for it. PBR's linear gate tests `w >= 0` and is unaffected. With fog, opaque and alpha-tested Standard meshes are composited by the existing post-opaque pass like PBR.

Fog's installation check and the shared linear material guard accept Standard materials once the scene opts in. Alpha-blended Standard renderables, particles, billboard sprites and Gaussian splats are not supported by this path.

### Opt-in clustered incident lighting

```typescript
interface VolumetricFogClusteredLightOptions {
    radianceScale?: number; // Mutable fog-only multiplier, default 1.
    readonly falloff?: "gltf" | "standard"; // Fixed, default surface-matching gltf.
}
enableVolumetricFogClusteredLights(fog, container, options?);
```

Attach the container through `addClusteredLightContainer(scene, container)` first.
Install any explicit ordinary selection before this enabler, then register the
scene. Without an explicit selection, preserve the legacy sun and its fog
multiplier; a sunless scene may use clustered lights alone. Reject installation
after preparation/registration, repeated installation, foreign/replaced
containers, changed capacities/tiling/falloff, invalid inputs and sole-sun
atmospheric surface attenuation. Mark mutable container lights dirty through
the existing `markClusteredLightContainerDirty` API. A zero multiplier disables
only their fog contribution, not their surface illumination.

The scene owns one shared cluster GPU state. Reuse its parameter buffer,
depth-slice intervals, tiled bit masks and point/spot data textures; do not
rebuild a light list per froxel or create another cluster set for fog. Refresh
for the fog task's actual camera and target dimensions (the existing state key
makes a matching surface refresh a no-op). Project the jittered lighting
position into the cluster grid using an extension-owned view matrix; derive
phase from the stable froxel centre and ray. Reuse conservative full-frustum
clusters, independent of opaque surface depths. Empty clusters return zero.

For glTF falloff, use the existing smooth finite-range inverse-square law and
smooth spot cone. Standard uses finite linear distance attenuation with the
same clustered spot cone. Point+spot containers retain their three-texel stride;
point-only containers retain the two-texel path. These lights are unshadowed;
ordinary selected shadow maps remain intact. Bounds include all enabled
clustered radiances and the glTF inverse-square floor before the single shared
FP16 normalization. Per-light inputs and bounds are scanned once per container
version; the live multiplier reuses those bounds. Standard falloff is useful for authored dense-media rigs
without an excessively pessimistic singular-point storage bound.

An additive-light seam belongs to the ordinary-light enabler, not the generic
renderer. It appends typed shader/binding metadata after ordinary shadow
bindings. The clustered consumer binds two uniforms and three sampled textures,
and owns only an 80-byte view/control uniform. It never disposes shared cluster
textures. Combined lighting stores phase-weighted coefficients: invalidate
history for actual light/multiplier/medium/shadow changes and anisotropic
camera translation, not for camera-dependent cluster sorting alone. Anisotropic
orthographic rotation also invalidates history because its parallel viewing
rays change direction even at a fixed camera position.

Clustered surface setup synchronizes material feature state from the scene at
build time, so reusing materials while replacing a clustered scene with a
non-clustered scene cannot retain disposed cluster resources. On device recovery
the clustered-light enabler's recovery hook rebuilds the shared cluster resources before material and task
preparation; the fog provider recreates its own control uniform on the
replacement device and invalidates its uploaded snapshot.

### Dense physical lighting and internal radiance units

Physical density, directional radiance, ambient radiance and display exposure
retain their public units. A bright physical sun combined with dense fog can
overflow half-float injection or the radial optical-transfer encoding even
when the final visible scattering is finite. Do not reduce physical light,
density or display exposure to make those intermediate textures fit.

Normalize only the fog textures' RGB storage with one positive power-of-two
scale, at most one. Bound injection by maximum density times albedo times
incoming light in the installed [coefficient mode](#scattering-phase-and-lighting-coefficients).
Bound axial integrated RGB by albedo times maximum incident radiance, and
radial encoded RGB by that value times maximum optical depth. Use the
existing exact-zero/Cornette-Shanks maximum phase bound. Choose the largest
power of two not exceeding `65504 / maximumStoredRgb` when that bound exceeds
65504; otherwise use one. The scalar is an internal unit conversion, never a
fitted brightness parameter or a public exposure control.

Density and optical depth are not scaled. Reject extinction above 65504,
radial optical depth above 65504, nonfinite bounds or an unrepresentable scale/inverse
explicitly. Apply the RGB unit scale to both directional and ambient inputs,
retain it through injection, temporal history and integration, then multiply
decoded RGB by its inverse at the shared opaque/transparent transfer lookup.
Transmittance and surface alpha remain unchanged. The shared
[`FogParams` buffer](#fused-density-and-lighting-injection) carries the
inverse storage scale in `radiance.x` and the current/previous scale ratio
in `radiance.y`.

Before history filtering, multiply historical RGB by the current/previous
storage-scale ratio; leave historical extinction unchanged. This allows
larger radiance bounds to change storage units without interpreting old
history in new units. When the storage scale increases, reset history:
otherwise previously representable bright history may overflow the new
units. Scale changes are power-of-two transitions, not continuous per-frame
resets. Reuse scalar state and the existing uniform upload; no additional
texture, pass, frame allocation or bind-group recreation is required.

Verify actual physical linear results against homogeneous-medium solutions
with bright directional/ambient lighting, temporal On/Off, changing storage
scale, axial/radial sampling and transparent surfaces. Preserve scale-one
behavior and diagnostics for genuinely unrepresentable density/depth.

### Opt-in height-atmosphere attenuation of the sun

`enableVolumetricFogSunAttenuation(fog): void`, exported from the package root,
enables the global height atmosphere's physical attenuation of the fog's
directional sun. Install before scene registration. The extension requires
the sun to be the scene's only light; environment IBL remains
independent. Validate that invariant rather than attenuating unrelated lights.
Keep this extension separate from ordinary fog and preserve existing
unattenuated behavior unless explicitly enabled.

Use the HDRP height law: global extinction is `sigma0` below base
height `b`, and `sigma0 * exp(-falloff * (y-b))` above it. To match it,
set the existing `maxDensity` cap to `sigma0`, which produces exactly
that density law without changing ordinary/custom density models.
For upward light cosine `mu = max(-sunTravel.y, 0.001)`, height scale
`H = 1/falloff`, optical depth to the sun at every shaded world position is
`sigma0/mu * (max(b-y,0) + H*exp(-max(y-b,0)/H))`.
Transmission is its negative exponential. Zero extinction transmits one;
positive extinction with zero falloff is an infinite homogeneous atmosphere
and transmits zero.

Evaluate this transmission at the actual lighting sample inside each froxel
and at each PBR surface fragment, not once at the camera. Multiply direct
diffuse and specular contributions only; do not dim IBL, emissive light or
the display exposure. Fog Off disables the atmospheric attenuation as well
as in-scattering, and direct fog disposal restores the unattenuated surface.

The enabler owns its WGSL, finite physical validation and surface uniform.
Inject its optional lighting-transport shader through a fog-owned seam.
Compose its PBR task extension with the existing transparent-transfer
extension in a shared fog-surface owner; shared PBR builders retain no
height-fog semantics. Opaque surfaces need only the atmosphere uniform,
while sorted alpha surfaces can compose both features. Update reusable
surface data before opaque drawing, not in the later fog phase; auxiliary
targets and disposed fog use an explicit disabled buffer. Preserve
generation caching, disposal, resize/device rebuild and scene isolation.

### World-volume visibility and the camera far plane

Scene 371's Cloud and Cube media have fixed world-space bounds. The fog range
determines which part the camera samples; it does not move or scale the medium,
change lighting/exposure or disable camera clipping.

An axial camera far plane is not a sphere of the same radius. The radial profile
supplies `farDepth(camera,targetWidth,targetHeight,maxDistance)`. For perspective
projection, obtain the effective-aspect projection scales and cap allocation at
`min(maxDistance, camera.farPlane*hypot(1,1/projectionX,1/projectionY))`.
For orthographic projection, retain `min(maxDistance,camera.farPlane)`. Core allocation, mutable-range refresh, readiness/range checks and FP16 conservative validation all use the same profile-owned depth limit; the axial and non-feature paths retain their existing semantics. No new texture, pass, parameter-buffer field or public GPU handle is introduced.

The radial profile also supplies its camera-far injection rejection: when the sample's **axial** view depth exceeds `fogParams.screen.z`, write zero injection and return before density/light evaluation. Clear-depth composite lookup uses the current ray's camera-far distance `screen.z/rayView.z`, clamped to the allocated radial range, rather than blindly reading the end of the sphere. Geometry continues to use reconstructed axial depth divided by the ray's Z component. This preserves off-axis media inside the far plane without rendering density behind it. Explicit smaller fog budgets remain valid and keep their intentional cutoff; do not reinterpret every `maxDistance` as camera-far coverage.

Scene 371 defaults to a full-camera range: a lazy lab helper computes the
installed sampler's camera-far bound and updates `fog.maxDistance` when camera
FOV, far plane or backing dimensions change. Zoom changes the world-to-grid
mapping, not the world density law or texture resolution. `?fogRange=legacy`
selects an explicit 35 m fog budget.

Validate visibility through zoom, partial far-plane intersection and complete clipping. A small off-axis medium centred at `(30,0,55)` is inside a far plane at `60` but outside a radius-60 sphere and must be visible; a medium beyond the plane at axial Z `65` must remain invisible. Exercise temporal/non-temporal, perspective/orthographic, resize/FOV/far-plane changes and smaller explicit budgets.

### Shared interactive quality and temporal controls

#### Camera inertia

The checked-by-default **Camera inertia** checkbox changes the existing ArcRotate input preference without recreating the scene, resetting fog history or changing the camera pose or cloud time. Unchecking clears all pending angular, radius and pan offsets and sets both `camera.inertia` and `camera.panningInertia` to zero. Rechecking restores the camera factory's original `0.9` coefficients without reviving discarded momentum. `?cameraInertia=off` persists through scene replacements and reload, including no-fog mode. Invalid non-off values fail before engine creation.

#### Temporal reprojection and history weight

The source and bundled Scene 371 pages expose **Temporal reprojection: On/Off** and an editable **History weight**. Ordinary weights are finite values in `[0,0.99]`, default to `0.98`, persist as `?historyWeight=N`, and update the active fog state directly without resetting history, rebuilding resources or navigating. Exact **`1`** is a demo-only reprojection-off selection, not a 100-percent history blend. It uses the same non-temporal pipeline as `?temporal=off`, with no history or lighting jitter. The library's `[0,0.99]` contract is unchanged; the unused runtime weight is `0`. Values strictly between `0.99` and `1` are rejected, not clamped.

At selection `1`, the weight editor remains enabled so choosing an ordinary weight re-enables reprojection. The temporal button shows **Off (weight 1)** and restores the last ordinary weight (default `0.98` on a fresh `?historyWeight=1` URL). Independently turning reprojection off with an ordinary weight disables weight editing and retains that preference. A live transition to `1` writes both `historyWeight=1` and `temporal=off`; direct `?historyWeight=1` URLs also select the non-temporal path. Invalid edits retain the last valid renderer setting, and invalid URL weights fail before engine creation.

Reprojection is fixed at fog installation, so toggling it uses the
[scene replacement path](#live-scene-controls-and-shadow-projection). The
candidate receives the latest mutable weight before its render loop starts.
Volume, resolution, shadow and sampling changes preserve the temporal choice
and weight. Weight zero still runs jittered temporal injection.

### Scattering phase and lighting coefficients

Both coordinate profiles use normalized Cornette–Shanks for nonzero
anisotropy, with a guarded denominator:

```text
d = max(1 + g*g - 2*g*cosTheta, 0.0001)
phase = 3*(1-g*g)*(1+cosTheta*cosTheta) / (8*pi*(2+g*g)*d*sqrt(d))
```

For `g = 0`, use the isotropic value `1/(4*pi)`. `cosTheta` is
`dot(lightTravelDirection, -cameraRay)`, or equivalently the dot product of
the direction toward the light and the outgoing camera ray into the scene.

Injection and any temporal history use the same coefficient mode. In both
modes A is extinction and RGB is in internal storage units. The installed
lighting provider selects the mode at shader preparation; without a provider
the core uses phase-free coefficients only with temporal reprojection.

| Mode           | When used                                                                                                                                                                                                                                                | Injected/history RGB                                                                                                                                                | Integration input                                                                                                                                                                                        |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase-free     | Core sun/ambient path with temporal reprojection; explicit sole directional source (including default shaft styling) unless an opt-in requires phase weighting. A sole selected directional source can also use this mode without temporal reprojection. | `sigmaT * albedo * directionalRadiance * visibility`, including any directional cookie or light transport but no phase or uniform ambient. With no sun RGB is zero. | `cell.rgb * phase + cell.a * albedo * ambientRadiance`, with shaft styling able to adjust ambient. Compute phase once per current stable column ray; phase and uniform ambient do not travel in history. |
| Phase-weighted | Core without temporal reprojection; selections combining incident directions or using a non-directional source, clustered contributions and fog volumes with per-volume tint.                                                                            | The complete in-scattering coefficient: scattering times the sum of phase-weighted direct contributions, convolved hemispheric contributions and uniform ambient.   | Use `cell.rgb` directly. Do not apply a second phase or add ambient again. Integration-time medium terms, when enabled, still apply.                                                                     |

Perspective uses the stable column's world direction when evaluating phase at
integration; orthographic projection uses the parallel camera direction.
Keeping the sole directional phase out of history prevents earlier viewing
angles from biasing current lighting. Multiple incoming directions cannot be
combined phase-free and reconstructed with one phase. The lighting mode is
independent of the sampling profile: axial history uses a neighborhood clamp,
while radial history preserves current extinction and rescales accepted RGB.
FP16 bounds cover the actual injected coefficient and decoded-light integration.

Tests independently integrate the normalized phase, check forward/backward angular response and the zero branch, and use temporal GPU renders to verify that changing camera angle updates phase immediately with unchanged homogeneous-medium history. Preserve isotropic physical output, no-sun ambient behavior, both projection kinds, existing shadow receivers and volume conventions. Scene 371 uses uniform ambient radiance `0.05` per channel; the library default remains `0.1`.

### Radial density and density-aware lighting history

The radial profile accumulates optical depth from current extinction on
the stable, unjittered density lattice rather than smoothing it across frames.
It rescales accepted lighting history to that extinction before blending:

```wgsl
if (current.a == 0.0 || history.a == 0.0) {
    history = current;
} else {
    history = vec4f(min(history.rgb * (current.a / history.a), vec3f(65504.0)), current.a);
}
resolved = mix(current, history, historyWeight);
```

The rescaling expresses the historical coefficient at current extinction.
Trilinear history interpolation stays density-weighted, so partially empty
history texels do not attenuate the lighting. The explicit FP16 bound prevents
overflow when current density increases. Empty current or history remains
current-only. Rescaling works for either coefficient mode without a second
density evaluation or extra resources, and without dividing out phase.

This policy belongs to the **radial temporal profile**, whose density lattice is stable. The axial path retains spatially staggered density supersampling and its neighborhood clamp. Non-temporal paths do not use history.

Focused GPU tests must prove exact current-alpha preservation and current-density-scaled RGB blending under valid high-weight history for perspective/orthographic projection, sharp density changes, homogeneous incident light, unequal lighting, empty current/history and FP16-boundary values. The previous-origin test measures transported RGB at its independently calculated history coordinate rather than expecting blended density.

### Live scene controls and shadow projection

Scene 371 owns one engine and canvas and preserves the camera pose, fog/shadow
gates, cloud time and animation preference, and unrelated query settings across
control changes. The cheap gates update the active fog immediately.
Resolution-only changes edit `fog.tileSize` and `fog.depthSlices` in place.
Volume shape, sampling profile, shadow technique and temporal mode build a
replacement scene on the same engine, with one build in flight and
latest-selection semantics.

The loop stops while validating a change. For replacement, the old scene is
unregistered (fog needs exclusive surface registration) but retained until the
candidate's first GPU frame passes validation. A successful change commits its
query values with `history.replaceState`. Superseded candidates are disposed;
a change rejected by validation restores the last committed renderer and controls and
displays an error. A live fog-grid allocation rejected by the core's own error scopes
keeps the previous GPU grid. Frame count, canvas dimensions, camera pose and cloud time
are exposed as diagnostic data attributes only with `?telemetry=1`.
Scene 350, Scene 371 and the demo release resources on `pagehide` and reload
the disposed document if the browser restores it from the back-forward cache.

Scene 371 uses the ordinary caster-fitted `512x512` PCF map, with the sun placed upstream of the casters so the fitted depth range starts before them.

The **Fog sampling** selector defaults to radial for Scene 371, in both source and bundled pages. `?sampling=axial|radial` selects the profile, and `?temporal=off` keeps the selected profile without temporal lighting jitter or history. This does not change the library's opt-in API. The fog-free baseline hides the sampling control and loads neither radial profile nor its temporal sampler.

```ts
export type VolumetricFogDepthMapping = { readonly kind: "linear" } | { readonly kind: "log"; readonly offset?: number } | { readonly kind: "power"; readonly exponent: number };

export interface VolumetricFogOptions {
    /** Fog extinction per world unit at `height`. Strictly nonnegative. */
    density: number;
    /** World-space height at which density equals `density`. */
    height?: number; // default 0
    /** Density multiplier per unit of height: exp(-heightFalloff * (worldY - height)). */
    heightFalloff?: number; // default 0; nonnegative
    /** Upper bound for local density (avoids numerical overflow below the height plane). */
    maxDensity?: number; // default 1; positive
    /** Per-channel single-scattering albedo, in [0,1]. */
    albedo?: readonly [number, number, number]; // default [1,1,1]
    /** Constant incoming ambient radiance in linear units. */
    ambientRadiance?: readonly [number, number, number]; // default [0.1,0.1,0.1]
    /** Directional light for homogeneous anisotropic inscattering. */
    sun?: DirectionalLight | null; // default null
    /** Fog-only multiplier for the sun's linear radiance. */
    sunRadianceScale?: number; // default 1; nonnegative
    /** Apply the sun's shadow map to directional in-scattering when available. */
    shadowsEnabled?: boolean; // default true
    /** HDRP Cornette-Shanks asymmetry; zero is isotropic, in [-0.95, 0.95]. */
    anisotropy?: number; // default 0
    /** Pixel width/height per froxel; default 16, positive integer. */
    tileSize?: number;
    /** Z slice count, default 64, positive integer. */
    depthSlices?: number;
    /** View distance at the last slice; default min(camera.farPlane, 100). */
    maxDistance?: number;
    /** Slice distribution; default {kind:"power",exponent:2}. Fixed at installation. */
    depthMapping?: VolumetricFogDepthMapping;
    /** Ray-distance shells, center-stored logarithmic transfer and quadratic XY reconstruction. Default false; fixed at installation. */
    rayDistanceSampling?: boolean;
    /** Optional spatial density model; without it, use homogeneous/height fog. */
    densitySource?: VolumetricFogDensitySource;
    /** Allocate and run jittered temporal reprojection. Fixed at installation; default false. */
    temporalReprojection?: boolean;
    /** Previous-frame contribution after validation/clamping, in [0, 0.99]. Default 0.9. */
    temporalHistoryWeight?: number;
}

export interface VolumetricFogDensitySource {
    /** WGSL defines fn fogDensityAt(worldPosition: vec3f) -> f32. */
    readonly shader: string;
    /** Optional binding 2 uniform size in floats, divisible by four. */
    readonly uniformFloatCount?: number;
    /** Validate caller-owned mutable inputs before an enabled frame. */
    validate?(): void;
    /** Fill every float of the reusable binding 2 uniform before an enabled frame. */
    writeUniforms?(data: Float32Array): void;
}

export interface VolumetricFog {
    /** Toggle integration and compositing without reallocating the grid. */
    enabled: boolean;
    density: number;
    height: number;
    heightFalloff: number;
    maxDensity: number;
    albedo: readonly [number, number, number];
    ambientRadiance: readonly [number, number, number];
    sun: DirectionalLight | null;
    /** Editable fog-only multiplier for the sun's linear radiance. */
    sunRadianceScale: number;
    /** Runtime volumetric-shadow toggle; does not affect ordinary surface receivers. */
    shadowsEnabled: boolean;
    anisotropy: number;
    /** Editable range in the installed coordinate, capped by the camera frustum's far extent. */
    maxDistance: number;
    /** Editable froxel resolution: a change requests a replacement grid and froxel volumes. */
    tileSize: number;
    depthSlices: number;
    readonly depthMapping: VolumetricFogDepthMapping;
    readonly rayDistanceSampling: boolean;
    readonly temporalReprojection: boolean;
    /** Mutable previous-frame contribution used when temporal reprojection is installed. */
    temporalHistoryWeight: number;
}

export function enableVolumetricFog(scene: SceneContext, engine: EngineContext, options: VolumetricFogOptions): VolumetricFog;
export function enableVolumetricFogTransparency(fog: VolumetricFog): void;
export function disposeVolumetricFog(fog: VolumetricFog): void;
```

The API supports full-viewport perspective and orthographic cameras on an unregistered scene's single default render task. Camera identity, projection, off-center orthographic bounds and near/far planes can change between frames without recreating the fog. Floating origin, analytic `scene.fog` and an enabled nonstandard tone mapper are not supported and fail explicitly. By default, **only opaque PBR renderables with the linear-output material variant are supported for the entire lifetime of a fog-owned HDR target**, including after fog is disabled or disposed. `enableVolumetricFogTransparency(fog)`, called before scene registration, explicitly adds ordinary sorted alpha-blended PBR surfaces. A separate [Standard opt-in](#opt-in-standard-materials) accepts opaque Standard materials. Node/Shader materials, hosted billboards/text and actual refractive/transmissive surfaces are rejected rather than silently changing their appearance. Supported surfaces keep linear HDR blending before the retained final image-processing pass, including with fog disabled or disposed. Material families are preflighted before retargeting; incompatible bindings and later material changes fail after binding refresh but before issuing a GPU draw.

Fog-owned HDR presentation cannot compose two SceneContexts registered on the same surface. Enabling fog with an already-registered scene fails before changing targets; a scene added to the surface later is rejected by the fog's own readiness check before its next fog pass, so the shared overlay path stays free of fog code. A transmission-only HDR base followed by an ordinary single-sample overlay remains supported: its final present writes the swapchain before the overlay loads it. Existing MSAA transmission-overlay limitations are unchanged.

Without `temporalReprojection`, camera changes or animated fog fields take effect in the next frame and no history is retained. With it enabled, the default axial injection uses eight centered, antipodally ordered Hammersley XY offsets, with a stable spatial phase per froxel column. Z remains at the fixed slice midpoint: jittering every slice's depth together creates coherent shadow/density flicker rather than the reference's XY supersampling. The opt-in radial profile uses the coherent seven-phase lighting sampler described below. A compute resolve reprojects the fixed logical froxel center through the previous view-projection, samples the previous resolved injection volume at fixed history coordinates, rejects out-of-grid history, filters it through the installed profile's policy, and blends it before depth integration. Axial history remains neighborhood-clamped; radial history rejects empty-density cells without clipping accepted lighting. Jitter changes only where injection samples; integration, history storage and composite reconstruction remain on the stable logical lattice. `temporalHistoryWeight` caps the accepted previous-frame contribution; the first samples use a running-mean ramp so an arbitrary first jitter phase does not dominate warmup. The first frame, a resized/rebuilt target, a fog disabled/re-enabled transition, or a discontinuous camera jump uses current data only and restarts phase zero. Continuous camera motion remains reprojected.

`density`, `height`, `heightFalloff`, `maxDensity`, `albedo`, `ambientRadiance`, `sun`, `sunRadianceScale`, `shadowsEnabled`, `anisotropy`, `maxDistance`, `temporalHistoryWeight`, `tileSize`, `depthSlices` and caller-owned density-source parameters may be changed directly. Changing the range updates slice bounds and uniforms without reallocating textures. `tileSize` and `depthSlices` must be positive safe integers. See [Grid](#grid) for live resolution changes. Shaders read the grid dimensions from `FogParams`, so the resolution does not change shader specialization.

The density source's WGSL and uniform size are fixed at installation; `depthMapping`, `rayDistanceSampling` and `temporalReprojection` are likewise fixed and readable on the returned state. Mapping options are validated, copied and frozen so caller mutation cannot desynchronize the passes. The same specialized mapping is used by injection, temporal reprojection, integration and depth lookup. A custom shader can call the core's `fogBaseExtinction()` and `fogBaseDensity(worldPosition)` (homogeneous/height fog), and must define `fogDensityAt(worldPosition)`; the core clamps the resulting extinction to `[0,maxDensity]` and multiplies it by `albedo` for per-channel scattering. If a source supplies uniforms, its WGSL owns the `@group(0) @binding(2)` declaration, `uniformFloatCount` is a nonnegative multiple of four, and `writeUniforms` fills every float each enabled frame. Registration awaits WGSL compilation and a pipeline whose declared binding-2 minimum size matches that uniform; malformed shaders or incompatible layouts reject registration before GPU fog state is published. Invalid non-finite, negative, incomplete or device-unsupported values also fail explicitly. Disposing fog frees its GPU state but does not make the same scene eligible for a second installation: the render task keeps its installed lifecycle wrappers and linear output path.

### Ray-distance sampling (opt-in)

The default keeps planar camera-Z slices, back-boundary integrated `(radiance, transmittance)` and the existing linear/cubic reconstruction. `rayDistanceSampling: true` instead lazy-loads `volumetric-fog-ray-distance.ts`; no scene bounds, cube equations, camera pose or reference-engine code lives in that module. It owns an opaque shader profile supplied to the generic fog shader builders and temporal extension.

For a perspective ray of unit view-space direction `d`, a mapped grid distance `r` corresponds to `viewZ = r*d.z` and world position `cameraPosition + r*worldRay`. Integration length is the difference between successive **ray distances**, without another division by `d.z`. Directional shadow receivers still receive the actual axial `viewZ`, so CSM selection remains in the shadow system's coordinate. Orthographic rays are parallel and have `d.z = 1`, retaining their existing off-center origins. The near/far grid surfaces are radial shells for perspective cameras; the same scalar grid mapping applies along parallel orthographic rays.

The logarithmic mapping accepts an optional finite, nonnegative `offset`. It encodes `log((depth+offset)/(near+offset)) / log((far+offset)/(near+offset))` and decodes `(near+offset)*((far+offset)/(near+offset))^s-offset`. Omitting the offset preserves the original logarithmic mapping. An offset of `999` with near `1` and far `13` reproduces HDRP's generalized-log curve with curvature `0.001`; this is not a library default.

Ray-distance integration accumulates exact homogeneous-segment radiance plus optical depth. For each slice, store the result at the **mapped slice center**, then advance the running prefix through the complete slice. Encode an integrated transfer `(L, tau)` as `(L*tau/(1-exp(-tau)), tau)`, taking the scale's limit `1` at zero optical depth. Decode after spatial/depth sampling as `(encodedRGB*(1-exp(-tau))/tau, exp(-tau))`. A small-optical-depth series avoids cancellation. This is logarithmic optical-transfer reconstruction, not interpolation of transmittance. The profile validates conservative FP16 optical-depth/log-radiance bounds and rejects unsupported ranges instead of silently overflowing.

The final lookup converts a real scene's axial depth to ray distance, applies the established half-voxel-diagonal lookup bias (`sqrt(3)/2` of a slice), and samples the center-stored volume. XY uses positive quadratic B-spline weights on the nearest three texels per axis, implemented with four bilinear reads. Z uses hardware linear interpolation at the encoded depth coordinate. Decode once after filtering and return physical radiance/transmittance to the unchanged composite blend. The same quadratic reconstruction is retained if temporal reprojection is enabled; the default axial temporal path keeps its existing cubic kernel.

Temporal reprojection reconstructs current logical centers in the installed
coordinate. In ray-distance mode, the previous coordinate is distance from the
**previous** camera origin for perspective projection, or previous axial
depth for orthographic projection. See [temporal reprojection](#temporal-reprojection)
for the separate history buffer. The sampling profile does not change `FogParams`
or the injection/history texture formats.

When `sun.shadowGenerator` exists at registration, supply its caster set with `setShadowTaskCasterMeshes` and use `registerSceneWithShadowSupport(scene)`. The shadow scheduler runs before opaque rendering and fog injection, so injection samples the current frame's map. Geometry visibility multiplies only the core directional term, never uniform ambient or extinction; see [fog shadow receivers](#lightweight-directional-shadow-receivers) for filtering. `shadowsEnabled` gates that visibility at runtime through the existing fog parameter buffer, so toggling it allocates no resources, recompiles no shader and does not disable surface shadows. The generator must belong to `sun`, and its identity/type is fixed once the fog injection pipeline is prepared. Detaching it or assigning an unshadowed sun disables volumetric shadow sampling; attaching a different generator while volumetric shadows are enabled fails explicitly instead of sampling stale resources. Device-loss behavior follows the generator: the current recovery path rebuilds ESM generators, while PCF/CSM recovery remains an explicit shadow-system limitation.

#### Radial temporal lighting samples

The ray-distance profile dynamically loads its lighting-sampling shader only
when temporal reprojection is installed. The generic injection composer accepts
the prepared shader setup without interpreting the profile's geometry. No
texture, uniform binding or public GPU handle is added.

Evaluate density at the stable logical froxel centre (`slice+0.5`) and
lighting on a separate jittered ray. All columns share the same seven-phase XY
sequence: centre, left/right, lower-left/upper-right, lower-right/upper-left.
The hexagon uses radius `2*r`, with `r = 0.5/(1+2*cos(15 degrees))`, and is
rotated 15 degrees. Z phases are `[7,3,11,5,9,1,13]/14`; a reset starts at
phase zero.

For perspective cameras, the jittered ray uses the stable centre ray's
tangent frame: world left is `normalize(cross(centerRay,cameraUp))`,
up is `cross(left,centerRay)` and the step size is
`2*viewRay.z^2/(projectionY*gridHeight)`. Normalize the offset ray.
For orthographic cameras, shift its XY origin, retaining parallel rays
and off-centre projection semantics.

Sample lighting and shadow visibility inside each full radial interval using
the homogeneous-medium transmittance PDF. Hash integer froxel XY with the
Jenkins integer mixer, take its low 23-bit fraction and add the current Z
phase modulo one. For fraction `u`, extinction `sigma` and length `d`,
the offset is `-log(1-u*(1-exp(-sigma*d)))/sigma`. Small-argument series
preserve the finite uniform limit; clamp roundoff to `[0,d]`. Homogeneous
segment integration already supplies the matching `opacity/sigma` weight,
so the source remains `sigmaS * incidentLighting(samplePosition)`. CSM receives
the sampled position's axial view Z. The temporal state owns the profile's
phase count, offsets and CPU diagnostic accessor.

### Reusing the feature

Import only from `babylon-lite` (workspace) or `@babylonjs/lite` (published package). No Scene 371 module, shader helper subpath, procedural noise, fixed cloud bounds, URL parsing or animation loop is required:

```ts
const fog = enableVolumetricFog(scene, engine, {
    density: 0.015,
    height: 12,
    heightFalloff: 0.08,
    albedo: [0.9, 0.95, 1],
    ambientRadiance: [0.2, 0.25, 0.3],
    sun: daylight,
    maxDistance: 500,
    depthMapping: { kind: "log" },
    tileSize: 16,
    depthSlices: 96,
    temporalReprojection: true,
    temporalHistoryWeight: 0.9,
});
await registerScene(scene);
fog.maxDistance = 250;
fog.enabled = false;
```

To produce light shafts from an existing directional shadow map:

```ts
daylight.shadowGenerator = createPcfDirectionalShadowGenerator(engine, daylight, { mapSize: 1024 });
setShadowTaskCasterMeshes(daylight.shadowGenerator, shadowCasters);
const fog = enableVolumetricFog(scene, engine, {
    density: 0.015,
    ambientRadiance: [0.05, 0.06, 0.08],
    sun: daylight,
});
await registerSceneWithShadowSupport(scene);
```

For bounded media, pass a density source with ordinary WGSL text. For example, a reusable sphere source can declare a binding-2 `vec4f` containing a world-space center and radius, then return `fogBaseDensity(p)` inside that sphere and zero outside it. The caller fills all four values through `writeUniforms`. The same seam supports arbitrary world-space shapes, multiple analytic regions or animated fields; the library owns reconstruction, lighting, integration, resizing and recovery regardless of the density model. A source is responsible for finite shader results and any medium-specific animation/validation.

## Internal Architecture

### Shared linear scene color

Fog owns `frame-graph/linear-scene-color.ts`; transmission by itself has its own retargeter and present and does not include fog's phase tracking or per-frame tone-mapper check. Both use `installLinearRenderTaskExecution` in `frame-graph/linear-render-task-execute.ts`:

1. Find the scene's default surface render task. Reject an unrecognized/custom task rather than retargeting a caller-owned RTT.
2. Replace the surface-targeted color buffer with an owned `rgba16float` offscreen target, preserving depth ownership and MSAA. The shared wrapper sets `_linearSceneColor`; during execution it temporarily inverse-processes the clear RGB and sets `toneMappingEnabled` to `-1`. The Standard opt-in supplies `-2` when tone mapping is enabled. The wrapper restores both scene values in `finally`. `ensureLinearRenderTask` checks `_linearSceneColor` before retargeting, and transmission retargets before taking ownership of the pass.
3. Transmission's refraction fragment supplies the linear PBR gate. Fog registers a lightweight fallback for scenes without that extension. Both use the same material variant bit and the same `IP_BEGIN`/`IP_END` slots; the fallback emits nothing once the refraction extension is registered. The bracket starts after `NI` and ends before `BC`, keeping material color calculation and geometry opacity outside the image-processing gate.
4. Fog's `trackLinearOpaquePhase` wraps the task once. It skips disabled tasks, runs `assertLinearImageProcessing` (standard tone mapping or disabled) before each enabled execution even when the fog phase is off, and records the command encoder in `_linearOpaqueEncoder` on completion. `didLinearOpaquePhaseRun` compares that encoder with the current one for split phases and dust.
5. Transmission alone appends `transmission-image-processing` unless one already exists, using the existing primary swapchain present. With fog installed, `ensureLinearScenePresent` keeps one present per owning render task, targets `scene.surface.scRT` (including auxiliary surfaces), and replaces a previous transmission present or a present with a different source or destination in place.

**Transmission coordination.** Fog installs the optional `transmissionLinearScene` resolver for its owning task only. Its `_installed` hook distinguishes the transmission executor from fog's own split pass, `_retarget` acquires the common linear target, `_present` acquires its present, and `_afterOpaque` runs the fog phase inside transmission's pass sequence. In either opt-in order the features share one HDR target and one present. See [post-processes](29-post-process.md) for present recording and resource lifetime.

The fog enabler marks existing PBR materials and, after HDR ownership commits, installs an opt-in scene material-change hook to mark meshes added or re-materialed later, before their PBR renderables are built. It remains installed after fog disposal because the linear target and final present remain active until scene disposal. The hook bumps a scene-local material revision; the fog-owned HDR task checks the transparent-binding count and caches compatible PBR renderables by renderable-array identity, published source version, material epoch and that revision. The fog's split pass validates this invariant **after automatic binding refresh but before beginning a GPU pass**, regardless of fog.enabled; inside transmission's split pass it runs with the after-opaque call. Active fog additionally validates its directly mutable medium/camera/light state each frame. There is no O(mesh count) scan in steady frames with unchanged renderables/materials. Refraction snapshot and mip generation stay in the transmission feature. Features not enabled load neither fog nor shared linear helpers.

### Render phases

The scene pass keeps the opaque bundle and direct draw semantics. A task-owned opt-in `afterOpaque` hook runs after opaque/direct bindings and before transparent bindings:

```text
shadow tasks -> opaque/direct draw -> end pass
    -> fog inject/integrate -> fog composite (color load + blend; depth sampled while unbound)
    -> image processing / present
```

Without the transparency enabler, fog-owned HDR still rejects all transparent bindings even when fog is disabled or disposed. With it, active fog resumes the scene pass only when transparent bindings exist, loading opaque depth/color and drawing the existing back-to-front list with per-fragment fog sampling before the final present. Opaque-only scenes do not acquire an empty resume pass. When fog is disabled/disposed, the installed split executor validates compatible linear PBR and draws the scene in one pass. Transmission's split-pass path invokes the same phase hook and shares HDR/presentation in either enable order, but actual refractive surfaces remain unsupported: applying view-ray fog again to an already-fogged refracted scene-color grab is not correct. Each new frame restores the task's initial depth-load policy (owned depth clears unless `depthClear` is false; eager external depth loads). The ordinary single-pass path for tasks without either opt-in feature remains unchanged.

With MSAA the composite samples `texture_depth_multisampled_2d` at `sample_index` and renders into the multisampled color target at the same sample count. For single-sample depth it samples `texture_depth_2d`. The composite has **no depth attachment**, so sampling the depth texture does not create a WebGPU attachment feedback loop.

### Grid

Use `createViewVolumeGrid` with defaults `tileSize=16`, `depthSlices=64`, `nearDepth=camera.nearPlane`, axial `farDepth=min(camera.farPlane,maxDistance)` and `depthMapping={kind:"power",exponent:2}`. The radial profile converts the camera's far extent into radial distance before applying the explicit budget, as specified above; each pixel is still clipped at its actual camera far plane. Users may select linear, logarithmic (Wronski slide 25's exponential boundary distribution), or any positive power exponent. The grid is frustum-aligned and stable with respect to translucent object occupancy.

The logical froxel `(x,y,z)` is at the screen-tile center and the midpoint in
mapped slice coordinates. For perspective projection, reconstruct a unit camera
ray and transform it by the camera's world orientation. An **axial** slice is
located at travel `viewZ / rayView.z` and has ray length
`deltaViewZ / abs(rayView.z)`. A **radial** slice is located at its mapped ray
distance and uses the difference of radial boundaries as its length. Its
corresponding axial depth is `rayDistance * rayView.z`.

For orthographic projection, recover the ray's view-space XY origin from `(ndc - projectionTranslation.xy) / projectionScale.xy`. Its direction is `(0,0,1)`; transform the origin and `(origin.xy,viewZ)` with camera world orientation/translation. Axial and radial distances agree for these parallel rays. Reverse-Z reconstruction is `far - deviceDepth*(far-near)` for orthographic cameras and `near*far/(near + deviceDepth*(far-near))` for perspective. These formulas use the camera far plane, not the capped fog range. Clear depth samples at the camera far distance along the ray, capped to the fog range.

GPU volume data:

| Resource            | Format                          | Content                                                                                                                              |
| ------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Injected            | `rgba16float` 3D storage/sample | Current scattering coefficient in the [installed lighting mode](#scattering-phase-and-lighting-coefficients) in RGB, extinction in A |
| Temporal A/B        | `rgba16float` 3D storage/sample | Optional ping-pong resolved injection history in the same coefficient mode                                                           |
| Integrated          | `rgba16float` 3D storage/sample | Axial: radiance/transmittance at the slice's far boundary. Radial: encoded radiance/optical depth at the slice center                |
| Parameters          | Persistent uniform buffer       | Camera/grid, medium/lighting, dispatch dimensions, projection, sampling phase                                                        |
| Temporal parameters | Persistent uniform buffer       | Previous VP/range/screen, history validity and blend weight                                                                          |

Budget the logical texels at 16 bytes per froxel for injection and integration, or 32 with the two temporal volumes. The grid must fit `min(512 MiB, 2 × device.limits.maxBufferSize)` and the device's 3D texture and dispatch limits. Live `tileSize`/`depthSlices` edits stage a candidate under validation and out-of-memory error scopes while the current grid keeps rendering. Once both scopes succeed, a later fog phase entry publishes the candidate before grid-dependent culling, resets history and releases the old state. Failed or stale candidates do not replace the live grid.

### Fused density and lighting injection

The density function of the per-froxel injection shader evaluates a height-varying medium at each froxel center:

```text
sigmaT = min(maxDensity, density * exp(clamp(-heightFalloff * (worldY - height), -80, 80)))
sigmaS = sigmaT * albedo
```

The shader retains separate `fogDensityAt(worldPosition)` and
`fogIncidentLighting(worldPosition, viewZ, worldRay)` functions. A caller-provided WGSL density model may replace the former while sharing the core's world-position reconstruction, camera-aligned grid, uniform base-density helper and clamping. The core allocates one extra binding-2 uniform only if that model requests it, reuses its staging array, and validates all written floats before GPU submission. Shader text and buffer size are fixed at installation; caller-owned `validate()` protects mutable model inputs. Asynchronous, device-scoped shader/pipeline validation runs before fog-volume allocation, not per frame; a failed preload can be retried on the same device and recovery prepares again on the replacement device. No cloud-shaped density law or animation code exists in the library.

The shared **`FogParams`** uniform is declared by `fogParamsStructWgsl` and sized
by `FOG_PARAMS_FLOAT_COUNT` in `volumetric-fog-wgsl.ts` (68 floats).
`writeFogParams` in `volumetric-fog.ts` packs the camera world transform, grid
and depth bounds, projection scale/translation and mode (perspective 0,
orthographic 1), frame dimensions and camera far plane, medium, lighting,
sampling phase and RGB storage controls. The reserved far-field vectors
`far`, `farSun` and `farSunDirection` hold ambient and opacity, sun radiance
and sky distance, and sun travel direction; the enabler controls them, and
zero opacity disables the contribution. The temporal-reprojection parameters
and custom density parameters have separate buffers. Axial temporal injection
selects one of eight XY offsets using the frame phase and column index;
[radial temporal sampling](#radial-temporal-lighting-samples) supplies its own
seven-phase XY/Z sequence.

For nonempty froxels, emit `(sigmaS * incidentLighting, sigmaT)` using the
[installed lighting mode](#scattering-phase-and-lighting-coefficients). Compute
uses the sun's world-transformed travel direction and its fog-only radiance
multiplier. Zero extinction writes zero and bypasses lighting. The core's
optional directional receiver binds the generator's map, sampler and receiver
UBO at bindings 3–5; unshadowed core fog does not fetch the receiver module.
Shadow visibility attenuates the directional term at the lighting sample.
ESM and PCF project that world-space position into the light map; CSM also
receives its **axial** view Z for cascade selection and blending.

### Lightweight directional shadow receivers

Fog reuses the sun generator's existing depth/moment texture, sampler and receiver uniform buffer. It creates no fog-only shadow map, caster render pass or shadow-filtering pass. Shadow-map resolution, caster membership, raster bias, projection, matrix updates, cascade splits and render-task ordering remain owned by the ordinary shadow generator. Only the fog injection shader's receiver filter differs from opaque material receivers.

- **PCF:** the lazy fog module owns its receiver rather than importing the surface 5×5 tent helper. Transform the world sample with `lightMatrix`, compute the existing `depthMetric`, and reuse `shadowProjectionCode()` for Y orientation and out-of-frustum identity. With the generator's linear comparison sampler, call `textureSampleCompareLevel(shadowTex, shadowComp, uv, clamp(clipSpace.z,0,1))` once. This is hardware-bilinear 2×2 PCF: four neighboring depth comparisons combined by one texture instruction. Apply the existing darkness control with `mix(darkness,1,visibility)`.
- **CSM:** keep the existing axial-view-Z cascade selection, next-cascade transition and radial edge falloff. Each `fogCsmSample` transforms into its selected layer and performs one `textureSampleCompareLevel` at the projected UV with the existing `clamp(clipSpace.z,0,0.99999994)`. Apply darkness and edge falloff unchanged. A transition samples two layers, so it costs two comparison lookups rather than eighteen; a single selected layer costs one rather than nine.
- **ESM:** retain the existing lazily imported receiver, one filtered moment lookup, exponential transfer and edge falloff unchanged.

The fog receiver remains installation-time specialized, with the same bindings 3-5, 96-byte PCF/ESM or 320-byte CSM uniform layouts and runtime `shadowsEnabled` gate. It adds no public option, GPU handle or per-frame CPU work. Surface PCF/CSM retain their 5×5 tent kernels; non-fog scenes fetch no fog receiver module. This follows HDRP's independent low-cost volumetric receiver policy without reproducing its single-component gather implementation quirk. Tighter fog shadow edges are intentional; geometric shadow coverage, extinction and unshadowed lighting are invariant.

### Scene 371 density model (lab only)

`lab/lite/src/shared/scene371-cloud-density.ts` supplies cloud-bank WGSL to the generic density-source seam. The fixed bank dimensions, footprint, noise scale and temporal speed are lab shader constants, **not library API or uniforms**. Only animation time varies: an independent binding-2 `vec4f` uniform holds it in X (four floats total), and the lab source rejects non-finite time before installation and every enabled frame. The core seam also accepts uniforms for other density models. Zero base extinction remains exactly zero even with noise.

Use deterministic continuous 3D value noise: hash the eight integer lattice corners with a u32 avalanche hash, and trilinearly interpolate them using cubic Hermite weights `f*f*(3-2*f)`. Compute a low-frequency sample on `(worldX, top, worldZ)` so the upper edge moves coherently in XZ, and a higher-frequency 3D sample at the actual froxel position to break up internal density and the lower edge. Sample at world-space positions without advection; the footprint stays fixed, so a bank never moves outside its declared bounds.

At fixed `phase = time * 0.5`, add a fourth **temporal lattice coordinate** to the corner hash. Evaluate the same spatial lattice twice with integer time seeds `floor(phase)` and `floor(phase)+1`, and interpolate with the cubic Hermite weight of `fract(phase)`. Time zero reproduces the original 3D hash exactly. This produces C1-continuous morphing at fixed spatial coordinates, **not** coordinate translation. No noise texture, per-frame pipeline rebuild or screen-space temporal accumulation is needed. Skip the noise work entirely for froxels outside the widest possible vertical extent **or** XZ ellipse. The NodeMaterial `CloudBlock`'s six-octave emitter is not used in this per-froxel compute pass.

```text
temporalNoise3(p, phase) = mix(noise3(p, floor(phase)),
                                noise3(p, floor(phase) + 1),
                                smoothstep(0, 1, fract(phase)))
coarse = temporalNoise3((worldX, top, worldZ) * noiseScale, time*0.5)
fine = temporalNoise3(worldPosition * noiseScale * 2.19 + fixedOffset, time*0.5)
localTop = top + edgeVariation * (2*coarse - 1)
localBottom = bottom + 0.2*edgeVariation * (2*fine - 1)
ellipse = length((worldPosition.xz - footprint.center) / footprint.radius)
rim = 1 - smoothstep(1 - footprint.feather, 1, ellipse)
upper = 1 - smoothstep(localTop - feather, localTop, worldY)
mask = smoothstep(localBottom, localBottom + feather, worldY) * upper * upper * rim
variation = mix(1, 2*smoothstep(0.35, 0.72, 0.65*coarse + 0.35*fine), densityVariation)
sigmaT = min(maxDensity, density * exp(clamp(-heightFalloff*(worldY-height), -80, 80)) * mask * variation)
```

Both height and footprint masks are in `[0,1]` and `variation` is nonnegative. Squaring `upper` preserves tenuous grey wisps ahead of the opaque body; the thresholded coarse/fine noise makes gaps and clumps, not just a small brightness modulation. Even if strongly displaced edges locally cross, the product cannot create density outside the bank's union or above `maxDensity`. The finite footprint stops the camera from sitting inside an infinite white sheet: foreground ground rays encounter no fog until they enter the bank. The default core density model has none of these cloud-specific branches.

### Front-to-back integration

One compute invocation scans all Z slices of an XY column. Read the current
or temporally resolved coefficient and extinction, apply the
[installed lighting mode](#scattering-phase-and-lighting-coefficients) and
any integration-time terms, then integrate the resulting source over the
traveled ray length with `integrateHomogeneousMedium`. Compose the segment
with the accumulated optical transfer.

The axial profile stores `(L.rgb, T)` at each slice's **far boundary** and
interpolates between adjacent boundaries. The previous boundary of the first
slice is the identity `(L=0,T=1)`, not the integrated first voxel.
The [radial profile](#ray-distance-sampling-opt-in) stores the encoded prefix
at each **slice center** and decodes after filtering. Both cap finite-volume
lookups to their mapped range; an enabled analytic far field can extend
the transfer beyond it.

### Temporal reprojection

Temporal resolve executes after injection and before integration.
`TemporalParams` in `volumetric-fog-temporal.ts` is separate from `FogParams`.
It packs the previous view-projection, depth/projection parameters, viewport
dimensions and history controls (112 bytes axial). The radial profile adds the
previous camera origin as a trailing `vec4f` (128 bytes total).

Axial injection displaces only the XY samples inside their cells; adjacent
columns select different phases and Z slice centers stay fixed. The eight-point
sequence has zero centroid and antipodal consecutive pairs. For every current cell:

1. Reconstruct the fixed current logical-froxel center in world space; injection alone uses the jittered point.
2. Transform that center by the previous view-projection. Recover previous axial view depth from reverse Z; for perspective radial sampling use distance from the previous camera origin instead.
3. Convert previous screen UV and the profile's depth coordinate into fixed history-volume coordinates.
4. Reject history if it is invalid, the previous clip W is nonpositive, XY falls outside the previous viewport, or the reconstructed depth falls outside the previous fog range.
5. The default axial path computes min/max over the current injection's clamped 3x3x3 neighborhood and clamps accepted history component-wise. The opt-in ray-distance profile instead rejects a zero-extinction current/history cell and otherwise rescales the accepted history to the current density without neighborhood clipping.
6. Resolve `mix(current, acceptedHistory, min(temporalHistoryWeight, frameCount/(frameCount+1)))` into the opposite history volume and integrate that resolved volume.

The destination becomes the next frame's history source; no copy pass is needed. A GPU rebuild, including device replacement, allocates empty history and starts current-only. No attempt is made to preserve temporal history across device loss.

Core single-sun light edits and shadow-map redraws do not by themselves invalidate
otherwise accepted history. Grid rebuilds, camera replacement or discontinuous
jumps, fog re-entry and shadow-gate changes invalidate history. For
phase-weighted anisotropic lighting, a changed orthographic forward direction
also invalidates it, even with no camera translation. The radial profile owns
the density-aware policy, and the axial builder owns neighborhood clipping.

Axial temporal compositing uses a nonnegative cubic B-spline reconstruction in XY to soften low-resolution shadow-grid seams. The four 1D basis weights for fractional texel coordinate `f` are `(1-f)^3/6`, `(3f^3-6f^2+4)/6`, `(-3f^3+3f^2+3f+1)/6`, and `f^3/6`. Pair adjacent weights to evaluate the separable 4×4 footprint with four filtered reads at one axial Z coordinate; hardware interpolates along Z. Radial compositing uses its quadratic reconstruction with or without temporal history. These filters reconstruct the fog transfer, not the opaque scene color.

### Static-volume reuse

Injection, temporal resolve and integration read only the camera, the grid, the medium, the lighting, the density-source uniforms and the sampled shadow maps — never the scene depth. While none of these changes, the integrated volume stays valid and those passes are skipped automatically; the composite still runs every frame because it reads the current opaque depth.

- **Change detection.** Each frame compares volume-affecting fog parameters
  and density-source uniforms with the inputs used for the stored volume;
  unchanged density uniforms are not uploaded. Lighting and light-transport
  providers can report changes independently. A pending history reset prevents
  reuse; a far-field-only edit does not invalidate local injection/history.
- **Shadow maps.** Sampled maps have a revision that combines generator
  version with map publications, including redraws with unchanged matrices and
  spotlight PCF refreshes that clear the map without draws. Fog compares it
  only for active sampled shadows. Observers track a replaced render callback
  and are released with the fog or its lighting provider.
- **When reuse starts.** Without temporal reprojection, injection is deterministic, so the volume is reused from the first unchanged frame. With temporal reprojection, the resolved history must first converge. Reuse starts after `max(phaseCount, ceil(ln(1/256) / ln(temporalHistoryWeight)))` unchanged frames: one full jitter cycle, and superseded history decayed below 1/256. That is 36 frames at weight 6/7 and 53 at the default 0.9. A weight of 0 accumulates nothing and keeps per-frame jitter, so it is never reused.
- **What freezes.** The last executed jitter phase and temporal state stay fixed
  while the volume is reused. A far-field-only edit uploads just the composite
  uniform suffix. When the local volume is absent and the far field still
  composites, changed base parameters can also be uploaded without compute work.

Continuously changing volume inputs, such as a time-driven density source or
an animated sun, keep the volume passes active.

### Post-opaque composite

At every covered output sample, reconstruct view-space Z from the opaque depth and look up `(L,T)` in the integrated volume. The axial path samples at `(slice - 0.5) / depthSlices`, blending from identity `(0,0,0,1)` to the first integrated boundary for `slice < 1`. The radial path shares the same camera-far cutoff for opaque, transparent and dust lookups, returns identity at or before the near plane and scales the encoded result up to the first slice center before decoding. Draw a fullscreen triangle into the existing scene color target with additive/attenuating blending:

```text
sourceRGB = L
sourceAlpha = T
blendRGB = sourceRGB + existingRGB * sourceAlpha
```

The corresponding `GPUBlendState` is `color: {srcFactor:"one",dstFactor:"src-alpha"}`; alpha preserves the existing destination alpha (`srcFactor:"zero",dstFactor:"one"`). The computed output is linear; image processing follows only once in a trailing task.

### Transparent surfaces

### Opt-in sorted PBR transparency

`enableVolumetricFogTransparency(fog)` preserves existing alpha modes, alpha
testing, textures, double-sided shading and resolved PBR opacity. It does not
convert blended assets to opaque/cutout or omit them. The enabler is idempotent for one live fog,
rejects disposed fog or a scene that has already registered, and adds no
transparency imports or behavior to callers that use only `enableVolumetricFog`.

The material-owned extension samples the **same** integrated optical transfer
as the opaque fullscreen pass, but at `input.clipPos.z`, the transparent
fragment's own hardware depth. Shared typed WGSL builders provide the fog
parameter struct, view-ray reconstruction, specialized depth mapping and
transfer lookup; do not parse shader text or duplicate a simplified lookup.
Axial non-temporal sampling remains trilinear, axial temporal uses its existing
cubic sampler, and radial sampling uses the same encoded/logarithmic transfer,
quadratic XY reconstruction and center-slice offset as opaque composition.
Perspective, off-center orthographic bounds, explicit range and camera far
clipping retain their existing meaning.

After surface lighting/linear-output handling, replace only RGB with
`L(z) + T(z) * C_surface`. Existing resolved alpha is unchanged: fog must not
turn a cutout into a translucent surface or multiply its opacity by volumetric
transmittance. Standard alpha blending then yields
`alpha*(L_front + T_front*C_surface) + (1-alpha)*C_fogged_background`,
which is the ordered medium/surface composition. Multiple transparent layers
use the existing back-to-front mesh ordering and opaque depth test, with no
transparent depth write. Intersecting meshes retain ordinary sorted-alpha
limitations; this is not an order-independent transparency implementation.

The PBR builder has one opt-in, scene/material-resolved task-extension seam.
It returns a `PbrExt` with a deferred draw adapter, not a fog reference
stored on materials. The adapter checks each contributor's resource-generation
token and builds a group when a token changes. It also supplies the matched
resource factory and draw operation that the dynamic PBR plugin decorator
uses to manage plugin texture lifetimes without branching on fog.
The extension ID participates in composition and pipeline-cache keys.
Its fragment depends on the composed base fragments
so its added material bindings follow the existing ones in a deterministic
order. The material factory installs an opt-in texture-layout resolver for its
typed 3D texture declaration; the base shader composer retains only a nullable
scalar resolver seam, not fog or 3D-type logic.
Ordinary PBR modules contain no fog predicates, imports, shader strings or
resource interpretation; the unused resolver/installer must tree-shake away.

Transparent material bind groups are created lazily at draw time because
default task recording prepares the fog textures **after** material bindings
are built. Reuse the group while its resource token is unchanged; rebuild it
when targets/device resources change. Resource interpretation, enabled state,
identity fallback and lifetime management remain in the fog enabler. Steady
draws allocate no objects, arrays, bind groups, textures or shader variants.
The enabled flag is uploaded only when it changes. Disabling fog bypasses the
fragment lookup but retains linear blending. Direct fog disposal switches
subsequent draws to valid identity bindings rather than referencing destroyed
textures/buffers; scene/task disposal releases the fallback/control resources.
Bindings for auxiliary non-fog targets use the identity transfer. Depth/ESM
material overrides never receive this color feature.

The retained linear-material guard admits transparent PBR only through this
explicit enabler and still rejects true scene-color refraction. Compatibility
scans remain cached by renderable generation/material revision, not repeated
over all meshes every frame. Current fog/camera/lighting validation is
unchanged. No new per-frame GPU pass or texture is required: reuse the
integrated volume, fog uniforms and existing post-opaque resume phase.

This equation cannot simply be reused by AVBOIT's weighted resolve:
in-scattering behind surface extinction needs a dedicated combined resolve.
Likewise, screen-space refraction requires a separate fog-aware transport
design, not double-fogging an already-composited scene-color snapshot.

Focused non-visual GPU coverage must check colored attenuation/in-scattering
at transparent depth, two ordered layers, unchanged surface alpha, occlusion,
fog off/on/disposal, resource resize, both coordinate profiles and 1x/4x MSAA.
CPU tests cover extension/cache/layout identity and explicit unsupported cases.

### Lifecycle

- `enable`: validate camera, scene fog mode, task topology and options; install shared HDR ownership, the after-opaque phase and one final present task. Must be called before `registerScene` or `registerSceneWithShadowSupport`.
- `preload`: on registration and device recovery, await compilation diagnostics and asynchronous creation of the injection pipeline using the current device, the density-source uniform's minimum binding size and the current sun-shadow receiver variant. A shadowed sun requires `registerSceneWithShadowSupport`. Reject invalid caller WGSL/layouts before frame-graph build; cache only a successfully validated pipeline for that device.
- `record`: synchronously allocate/rescale the injected/integrated textures, optional temporal ping-pong textures and any caller-owned density uniform for the task target; build temporal/integration/composite pipelines and bind groups against the current device, depth texture, sample count and prepared injection pipeline. A failed generation must not replace working state; destroy unpublished textures/buffers on error.
- `execute`: validate the scene's active tone mapper before temporarily disabling per-material image processing. After bindings synchronize, assert task-level HDR material compatibility even if fog is off. Active fog validates camera, finite sun direction components, stable shadow-generator identity, medium/temporal state and caller density-source inputs. Shadow tasks precede opaque drawing and fog. Injection writes zero for an empty cell before evaluating lighting. A density source that reports the whole medium empty skips injection, history and shadow/lighting updates. With emission, integrate using zero extinction and only the emission terms; otherwise skip local transfer and composite only the far field if installed. Empty density invalidates history on re-entry. Composite uses the unbound opaque depth. The unsplit fog executor resumes the render pass only for transparent draws.
- `resize`: rebuild grid and volumes in frame-graph task order, rebind inputs; the following frame uses the new target sizes without stale views.
- `disable`: skip injection/integration/composite, keeping the last textures for reuse; linear PBR output, the task-level HDR guard and the final image-processing task remain active, so supported opaque materials stay visually equivalent without a GPU-resource rebind.
- `dispose`: detach the after-opaque hook and free fog-owned GPU textures and buffers once. The scene-owned linear color target, PBR shader variant, HDR guard and final present stay active until scene disposal; their removal would require a material/target rebuild, and transmission may still use them.
- `device loss`: scene recovery awaits task preloads on the replacement device before rebuilding its frame graph. Pipeline preparation errors fail recovery rather than publishing stale/invalid fog; a successful rebuild recreates volumes and bind groups on the new device. No old-device view is sampled.

## Pipeline Configuration

- **Injection:** WGSL compute with an 8x8x1 dispatch (or another validated workgroup shape); evaluate the density model, skip lighting if extinction is zero, otherwise multiply scattering by incident radiance. Store `(sourceRGB,sigmaT)` in one `texture_storage_3d<rgba16float,write>`. Optional density-model uniforms are bound separately; camera/grid and lighting uniforms remain shared. A lazily composed ESM, PCF or CSM receiver samples the sun's map only for shadow-enabled injection.
- **Temporal resolve (optional):** WGSL compute 8x8x1 over the volume; read current injection plus one history volume, world-space reproject through a small previous-frame uniform, reject/clamp, and write the opposite history volume.
- **Integration:** WGSL compute, one invocation per XY column; sample the current resolved source/extinction volume and integrate true ray length into storage 3D `rgba16float`. Reuse `opticalTransferWgsl()` and specialize `buildViewVolumeDepthWgsl` with the installed mapping.
- **Composite:** Fullscreen triangle with no depth attachment; a depth texture bound as read-only plus filterable integrated 3D texture and sampler. Separate modules for `texture_depth_2d` and `texture_depth_multisampled_2d` (sample index for the latter). Color attachment is the linear `rgba16float` scene buffer at sampleCount 1 or 4, with color blend `(one,src-alpha)` and alpha blend `(zero,one)`.

## Shader Logic

See the [view-volume foundation](55-view-volume-foundation.md#shader-logic) for
optical transfer and grid mapping, and [scattering phase and lighting coefficients](#scattering-phase-and-lighting-coefficients)
for the phase, direction convention and coefficient modes. All fog shader
colors are linear RGB. No analytic `calcFogFactor` is applied simultaneously.

## State Machine / Lifecycle

Feature installation, recording and disposal follow the steps above; resources
are per scene, per render task and per device, not process-global. Injection
WGSL is prepared during preload and GPU state is built during recording, without
module-initialization shader work. Device or target changes rebuild the
affected state; steady frames allocate no textures. Fog and transmission may
share HDR ownership, but fog rejects actual refraction.

## Babylon.js Equivalence Map

Babylon Lite `setFog(scene, FogConfig)` remains the analytic fog path and has no volume, lighting injection or compute. This feature implements Wronski's camera-aligned participating-medium integration, not Babylon.js analytic fog. AVBOIT later shares only mathematical and scheduling substrates.

Babylon.js's `FrameGraphVolumetricLightingTask` is a different, mesh-bounded directional-light effect rather than a froxel implementation. Its WGSL uses a normalized Henyey-Greenstein phase and the same homogeneous Beer-Lambert integral, and its independent `lightPower` control corresponds to Lite's fog-only `sunRadianceScale`; its volume rasterization and analytic density do not supply a pixel oracle for an arbitrary spatial density field. Wronski's document is the theoretical reference.

Wronski slides 24-25 establish fused or separate density/lighting injection, camera-aligned 3D textures and configurable near-focused depth distribution. Slides 37 and 67 permit independent density models; no particular Perlin noise, wind or scene footprint is required. Slides 39-45 establish the depth-column scan and final `L + T*C` composition. Lite uses exact homogeneous-segment Beer-Lambert integration, spatial/slice interpolation and opt-in jittered temporal accumulation on a finite grid. Existing shadow maps provide visibility through fog-specific low-cost receivers, independent of opaque material filtering. Sorted transparent PBR samples the same transfer through its enabler; fog-aware refraction and AVBOIT are not supported.

## Showcase Demos

The single `demos-config.json` entry `volumetric-fog` opens
`lab/lite/demo-volumetric-fog.html`. The entry module reads `?scene=` (default
`cloister`), builds the panel with `fog/fog-demo-panels.ts` and imports only
the selected scene chunk. `#demoScene` reloads the page with the selected
scene. Collapsible sections remember their open state per scene in
`localStorage`, and F8 hides the overlays. The gallery uses the hosted
1280×720 JPG of the forest's default view through `thumbnailUrl`.

Shared demo modules under `lab/lite/src/demos/fog/` own the controls and live
resolution selector, wind-gust density, optional crop footprint, per-point
color, environment ambient, far field, emission and self-shadowing. A neutral rainbow writes zeroed color-field uniforms; a zero-gain gust
sets its active gain to zero without updating its animated inputs. Their
private clocks do not prevent static-volume reuse in these states.

- `cloister` (`fog/cloister-scene.ts`) uses the Gothic Cloister Corner of Playground WLGEJB#45, loaded from assets.babylonjs.com, with its unlit material, sun animation and a 2048 PCF shadow map. A camera-centred PBR skybox shows `environments/umhlanga_sunrise_1k.hdr` at the far plane (reverse-Z depth 0), so fog treats it as cleared sky. To avoid nearest-neighbor blocks from baking the low-resolution panorama into an environment cube, the demo plugin (`fog/fog-hdr-sky.ts`) samples the panorama directly. The plugin reads four RGBE texels from `rgba8unorm`, decodes them, and interpolates in linear radiance; hardware filtering cannot interpolate the RGBE exponent. The global fog (density 0.01, anisotropy 0.71, warm color #ffd9a8, 8-pixel tiles, 128 radial slices, temporal reprojection) installs shadow controls with Marked/Natural presets, starting from a custom style (shaft intensity 5.6, shadowed shafts 0.1, ambient in shadow 0.85, sharpness 0.73), the color field, environment ambient, emission, self-shadowing, the far field and the wind gust. The far field shows once the volume range is shorter than the distance to the sky.
- `volumes` (`fog/volumes-scene.ts`) uses the same cloister in fog-volume mode: a global haze, a 34 × 14 × 20 m box cloud in the courtyard and an ellipsoid blend zone. The cloud carries a 64³ tiling noise mask whose offset wraps modulo one repetition per axis, so it scrolls without a jump, and an optional distance fade. The 14 × 12 × 20 m zone is marked by two unlit PBR rings and has a factor (multiply) or density control per mode, a position slider and a per-mode explanation. Self-shadowing and three Standard-material pillars (`enableLinearStandardMaterials`) at about 23, 30 and 40 m complete it. `fog.maxDensity` is 1.4 so that the zone's multiply factor (maximum 1) fits next to the haze and cloud maxima.

### Pine Forest

Select `?scene=forest` to load the cropped Poly Haven Pine Forest (CC0) around the
Montaigle ruins. `fog/fog-forest-assets.ts` lists the main and caster GLBs under
`meshes/PineForest/`, the HDR environment under `ibl/` and the optional
`skyboxes/starry_night_skybox.png`, served from `https://assets.babylonjs.com/`.

- **Asset contract.** The main GLB embeds the tiled-terrain control and layer
  images under `asset.extras.pineForest.tiledTerrain`. Its terrain material
  retains a baked fallback for other viewers. The demo reads the metadata,
  exposes the embedded images as blob URLs for the terrain shader, and passes
  the same GLB bytes to `loadGltf`. Node extras `sourceObject` and
  `instanceCount` describe prototypes. A separate caster GLB provides the
  shadow proxies for three CSM cascades; the scene uses GPU-culled thin instances.
- **Fog footprint and defaults.** `asset.extras.pineForest.crop.outline`
  describes the cut boundary in glTF space as a center and angular radii.
  `fog/fog-bounds.ts` mirrors it into Lite space. The wind-gust density source
  and emission fade over the last 8 m inside it; the analytic far field stays
  global. The scene uses self-shadowing of fog and surfaces and enables fog
  transparency. Defaults are density 0.024, anisotropy 0.75, a 22 m local range,
  far-field opacity 0.1, and custom shafts (gain 2.2, ambient ×1, sharpness 1,
  shadowed shafts 0, ambient darkening 0). The default rainbow field uses 13 m
  patches at drift phase 27 s, and red lava haze uses emission strength 2.5.
- **Lighting and sky.** The free camera opens at `FOREST_CAMERA`, looking up
  into the moonlit shafts. Moon mode keeps the surface key light at 3.5 and
  hemispheric fill at 0.5, but dims the sky and reflections (environment
  intensity 0.003) and changes the fog illumination. To target moonlight
  `0.9 × [0.45, 0.65, 1]`, the demo takes the largest channel ratio to the key
  light as the fog-only gain, tints albedo by the normalized ratios, and
  divides the night fog ambient by that tint. When available, the optional
  4×3 horizontal-cross sky atlas replaces the dimmed HDR sky (**Starry night
  sky**, **Sky brightness**, default 2). The skybox plugin selects the face
  by direction, samples mip 0 with a half-texel inset and converts display
  colors to linear radiance for the final present. The atlas is oriented for
  the default view; the HDR environment still lights the surfaces.

Where the panel exposes **Animate emission**, it defaults off. The emission
wisps, lava drift and glowing-gust noise then stay frozen, allowing an
otherwise static fog volume to converge and be reused.

### Stained-glass church

The `church` scene showcases [light cookies](58-light-cookies.md). Its GLB is
hosted in BabylonJS/Assets at `meshes/RomanesqueChurch/romanesque-church.glb`
with its CC0 credits (`LICENSE.txt`), and `fog/fog-church-assets.ts` loads it
from assets.babylonjs.com. Geometry is meshopt-compressed and textures are
KTX2 (UASTC with mipmaps).

- **Asset contract and lighting.** Each pane node has `extras.lightCookie`:
  a center and full right/up extents in glTF space, plus `uvRect` with bottom-left
  and top-right texture coordinates. The demo mirrors X on those vectors,
  samples the panes' shared PBR stained-glass atlas and flips V when its texture
  has `invertY` (as for the KTX2 atlas). It enables one directional cookie per
  pane; identical source regions share a layer. **Light cookies** removes
  or re-adds the cookies, and **Glass transmittance** sets their RGB multiplier
  (default 2). Panes do not cast shadows: the masonry and iron bars occlude
  the sun through a 4096 PCF map with depth range −60 to 60 m around its origin
  in the nave. Defaults are a 36° sun, density 0.025, anisotropy 0.6, a 40 m
  radial range and natural shafts with gain 5. The free camera faces the lit
  windows from the far aisle. The optional sun animation sweeps the patches
  along the nave; camera-only movement does not redraw the fixed shadow map.
- **Task order and effects.** The [split linear graph](59-linear-scene-tasks.md)
  runs opaque surfaces, optional screen-space GI, fog, dust motes, the
  transparent stage when needed, optional bloom, then image processing.
  GI resolves opaque color/depth and renders non-pane receiver albedo before
  accumulating `albedo × bounce` into the HDR scene. The demo makes the panes
  opaque so that their emissive color contributes to the visible bounce;
  transparent panes and accumulated fog radiance are not GI sources.
  GI defaults off, with intensity 1, 12 m rays, 4 rays per pixel, 24 steps per
  ray and a 25–45 m fade. Bloom defaults on and reads a second resolve of the
  final color, with a threshold of 2 linear luminance, weight 0.7 and kernel
  of 64 px. **Window radiance** scales the emissive glass (default 8),
  initialized with `setPbrEmissive` and updated with `markMaterialUboDirty`. Disabled
  effects skip execution; when bloom is off the present reads the MSAA scene
  color directly.
- **Dust.** `fog/fog-dust.ts` supplies drifting wisps through a two-octave
  value-noise density source warped by a coarser field. The noise is centered
  at 0.5 and normalized by its approximate standard deviation of 0.137.
  The resulting `z` drives `exp(σz − σ²/2)` with `σ = 1.6 × amount`, approximately preserving
  mean density. Defaults are 30 cm/s drift, a 0.75 m feature size and amount
  0.3. Wisps finer than a froxel blur; disabling the wisps or setting zero
  drift allows an otherwise static volume to converge. Independent
  [dust motes](60-volumetric-fog-dust.md) are lit by that fog and drawn
  after it. The defaults are 2,097,152 procedural specks of mean diameter
  0.5 mm, wrapping inside a camera-centered box of half-size 9 m, with a
  scattering multiplier of 7. The **Motes** slider spans 1,024 to 16,777,216
  logarithmically; **Twinkle** redistributes their light into brief flashes
  without changing mean brightness.

### GPU timing

On an adapter with timestamp support, open the GPU timing panel and enable
capture. Hold canvas size, camera, grid and animation settings constant and
toggle one feature at a time. Compare the **3D volume** and **Composite** rows separately:
an unchanged, converged volume skips its compute passes but still composites
against the current scene depth. Shadow timing depends on which maps redraw.
In Church, **GI**, **Bloom** and **Dust motes** each have their own row; GI cost
depends on the ray/step budget, bloom on target dimensions and filter size,
and mote cost on candidate count and surviving screen coverage. A dependent
pass may account for outstanding work from its producer; also compare the
frame total over the panel's one-second window.

The profiler indexes tasks and scopes separately in execution order, starting
at zero each frame. A scope omitted for query capacity still consumes a scope
index, not a task index. `volumetric-fog-volume` exists only when volume compute
runs; `volumetric-fog-composite` covers composition even on volume-reuse frames.
The panel attributes these nested scopes to fog without counting them again
in the parent task. `droppedTaskCount` counts omitted tasks only;
`droppedScopeCount`, when present, counts omitted nested scopes. Incomplete
samples do not contribute to the panel's totals.

The production demo loads `/lite/bundle/demos/volumetric-fog.js`. Generated
bundle measurements are in `lab/public/bundle/demos-manifest.json`.
Each available scene must reach `canvas.dataset.ready` without page or
WebGPU errors in the built bundle.

## Gallery Scenes

Two settings-free gallery scenes give the opt-in features bundle-size ceilings and CI scene coverage (`skipParity`: no Babylon.js pixel oracle). Their thumbnails, like those of Scenes 350 and 371, are 1280×720 JPGs hosted in BabylonJS/Assets at `textures/lite/scene<id>.jpg` (BabylonJS/Assets#169) and referenced through each `scene-config.json` entry's `thumbnailUrl`; no fog scene ships a local `lab/public/thumbnails/` image. Fog-volume mode requires zero integrator density while the far field only extends the global height fog, so the features are split across two scenes. The PR plumbing step runs the synthetic-fixture fog specs under SwiftShader. Tests that render many frames of a full gallery scene need a hardware GPU: the `scene350-sponza-fog`, `scene351-352-fog-features` and `scene371-*` specs, and the Scene 371 page tests tagged `@hardware-gpu`, which the SwiftShader step excludes with `--grep-invert @hardware-gpu`. They run in the "WebGPU Integration (Cloud Browser)" job on a BrowserStack hardware GPU (`fog-scenes` and `hardware-gpu` projects of `config/playwright.integration-cloud.config.ts`).

- Scene 351, Volumetric Fog Atmosphere (`lab/lite/src/lite/scene351.ts`, ceiling 169.1 KB): height fog through a sunlit colonnade with a slatted pergola, a noisy `densitySource` bank, a warm-to-cool color field, an emission field of four glowing orbs, environment ambient from the hosted `environmentSpecular.env`, fog self-shadowing of fog and PBR surfaces, and an analytic far field that fogs distant monoliths and the sky beyond the 60 m volume.
- Scene 352, Fog Volumes (`lab/lite/src/lite/scene352.ts`, ceiling 182.2 KB): a global ground haze, a box cloud with a tiling 64³ noise mask and distance fade, a multiply ellipsoid tunnel carved through it, a tinted additive ellipsoid, fog self-shadowing, and Standard-material props (`enableLinearStandardMaterials`) beside PBR geometry.

Both place the directional light upstream of the casters: the orthographic shadow projection starts at the light position, so casters behind it would be clipped. `tests/lite/plumbing/scene351-352-fog-features.spec.ts` checks readiness, the 160 × 90 × 128 injection grid, the 64³ self-shadow volume and its pass, the composite pass, each feature's WGSL in the dev pages, and the absence of page and WebGPU errors (`FOG_SCENE_BUNDLE_CHECK=1` also loads the bundle pages).

## Dependencies

- `render/volume/` for validated grid mapping, optical transfer and 3D volume allocation.
- `camera/camera.ts` for active-camera projection, world transform and change detection.
- `light/directional-light.ts` for a source direction and linear radiance.
- `shadow/` and `shader/fragments/` for directional shadow maps and receiver math.
- `frame-graph/` for ordered compute, opaque render, fog composite and image processing.
- `material/pbr/fragments/` for opt-in linear HDR output.
- `engine/render-target.ts` and `resource/texture-sampler-pool.ts` for target and sampler ownership.

## Test Specification

- CPU unit: invalid values; spatial density decreases with height and saturates at maxDensity; shared Cornette-Shanks phase normalization, isotropic zero branch and forward/backward ordering; true off-axis distance at 60 degrees is twice axial slice thickness.
- Generic CPU/GPU: all mapping modes and nonquadratic power exponents use the same boundaries in every fog pass; option objects cannot mutate installed mapping; mutable ranges and camera swaps do not reallocate textures. Perspective/orthographic projection switches and asymmetric orthographic bounds reconstruct world-space samples and traveled lengths correctly.
- Ray-distance GPU: verify equal radial sample distances across perspective columns, translated/off-center orthographic origins, center-stored homogeneous optical-depth/log-radiance integration and in-place range changes. Compare quadratic filtering with its positive three-tap kernel, including boundaries and zero/tiny optical depth. Prove accepted temporal history uses the previous translated camera origin, not the world origin or previous axial depth. Preserve the original axial shader, shadow and temporal regressions.
- Generic integration, independent of Scene 371: create arbitrary PBR scenes/cameras through the root API, inject a uniform-driven bounded sphere, inspect numeric volume data, change range/camera/viewport dimensions, rebuild after device replacement, and dispose. Check resource identities and validation errors, not screenshots.
- Shadow GPU: compile ESM, PCF and CSM fog receiver variants on a real adapter, verify lit versus occluded directional source while extinction stays unchanged, and execute a real shadow-aware scene to prove the map task precedes fog injection. Plain registration with a shadowed sun fails before publishing fog GPU state. Require exactly one comparison intrinsic in each fog PCF/CSM sampler, independent of the retained nine-lookup surface tent helpers. Mixed-depth maps must produce hardware-bilinear visibility at an edge and no expanded tent footprint at the adjacent shadowed texel; preserve darkness, frustum rejection and cascade selection/blending. Receiver preparation must reuse the generator's resources and emitted fog code must not import surface PCF/CSM helpers.
- Runtime shadow gate: with an occluding map, disabling `shadowsEnabled` restores the lit directional source for ESM, PCF and CSM without changing extinction. Scene 371 updates the button, URL and canvas state without reloading or disabling surface shadows.
- Temporal GPU: verify the centered XY sequence, fixed Z, independent column phases, running-mean warmup, current-only reset frame, reprojection coordinates under continuous camera motion, off-grid rejection, 3x3x3 history clamp, ping-pong ownership, resize reset and disabled/re-enabled reset. Check the complete per-pixel range over explicitly stepped jitter cycles inside the cube-shadow fog, not only a whole-frame mean. Cubic reconstruction must preserve constant fields and bounded channels and reduce shadow-grid seams against the linear path.
- Static-volume reuse GPU: count injection and composite passes. A temporal fog at weight 0.5 injects for exactly eight frames, then only composites. A density-uniform or camera change injects again and re-converges, and weight 0 never stops injecting. A spotlight PCF caster move, which redraws the map without a version change, must inject once and change the integrated radiance, then reuse it.
- Textured fog volumes CPU/GPU: reject invalid blend modes, fades, 2D textures, zero tiling and non-finite offsets at creation; generated noise is deterministic per seed and tiles seamlessly. On a real adapter, two distinct mask textures scale densities by their sampled values, and multiply, overwrite, min, max and zero-density multiply produce the expected extinction and albedo. A scrolled constant mask is unchanged, a faded layer is skipped, and distance fades keep near media and remove media beyond their end.
- Standard materials CPU/GPU: fog rejects Standard meshes until the scene opts in, then accepts opaque Standard renderables and rejects alpha-blended ones, including with fog transparency. Opting in after registration fails. The linear output is appended after Standard scene fog and before the return. On a real adapter, an unlit Standard wall in the linear target maps back through the present to its colour within 1.5/255, without tone mapping and with tone mapping at contrast 0.8 and 1.4. With orthographic homogeneous fog, the linear wall-minus-sky difference equals the integrated transmittance times the unfogged difference. Keeping the tone-mapping flag at -1 fails the colour check.
- Self-shadowing GPU: invalid resolution, extent and strength, and a second light transport, are rejected. Under a tilted sun, an orthographic camera and a dense layer, the ratio of sun-lit injected radiance with and without self-shadowing matches the CPU optical depth above and below the layer within 10%. A wall face below the layer is darkened and one above it is not; the first frame is not black; restoring the strength restores the result. With shadow controls and no geometry shadow, the marked style leaves self-shadowed fog unchanged; removing the reference scaling fails this check.
- Environment ambient, emission and far field CPU/GPU: the uploaded environment coefficients evaluated along a view direction equal a numeric sphere integration of the environment radiance times the fog phase for isotropic, forward, backward and strong anisotropy. Intensity edits re-integrate without a history reset, and a huge environment lowers the storage scale so the integrated volume stays representable. On a real adapter, with an orthographic camera, the environment ambient equals the equivalent uniform ambient in axial, radial, shadow-controls and phase-weighted integrations, including a rotated environment. Emission is added untinted after a colour field tints the scattered environment light. The far-field lookup matches a CPU integration of the capped height fog for surfaces and sky, looking up and down through the cap, with sky distance, opacity cap, orthographic origins and an in-volume identity. A short volume plus far field matches a long volume for opaque and fogged transparent surfaces, and installing the far field after transparency fails.
- Run-time resolution CPU/GPU: invalid edits or allocation failures leave the active grid in place. On a real adapter, successful edits publish the new dimensions at a later fog phase entry and release the previous volumes. Compare with a fresh installation at that resolution for height fog and for a box fog volume whose tile culling must follow the new grid.
- Colour field CPU/GPU: reject malformed, late or repeated fields without a partial lighting selection, and report WGSL errors during preparation. The decorator forwards phase mode and phase-weighted requests. It uploads only changed uniforms, rejects non-finite ones and never requests a history reset. Integration generators emit the per-cell tint only when given a medium. On a real adapter, with axial and radial lights, and with shadow controls using a uniform-backed field in group 2, the integrated radiance of columns on each side of a colour boundary equals the colour-free radiance times the clamped per-channel colour. Extinction and optical depth must be bit-identical. A uniform colour change re-integrates a reused temporal volume once while history stays valid.
- Dynamic temporal GPU: controlled current/history uploads prove high-contrast source cells retain ordinary history contribution instead of aliasing current-only. Check current-density rescaling and empty-cell rejection for radial history, and preserve axial neighborhood clipping.
- Scene 371 controls: check the low default, explicit deep presets under the viewport budget, in-place resolution changes, URL commit after validation, rollback on failure and `?telemetry=1` for frame/pose probes.
- Radial lighting jitter CPU/GPU: verify the seven coherent phases, transmittance PDF and stable density sampling for perspective and orthographic cameras.
- Scene 371 visible shadow gate: frozen real-scene screenshots with the gate on/off must exceed minimum mean, peak and changed-channel differences for ESM, PCF and CSM. Its low ambient and elevated fog-only `sunRadianceScale` keep the directional visibility term visibly significant without changing surface lighting.
- Scene 371 shadow image probe: disable fog, use the deterministic elevated inspection camera and compare ESM, PCF and CSM against an unshadowed frame. Require exactly three disconnected ground-shadow components with minimum projected area, width, length and fill for each filter. Check the cube-face interiors for self-shadow acne and the shadow cores for light leaks.
- Jitter-cycle stability: with frame-stepped `requestAnimationFrame`, the red cube's shadowed fog must vary by at most one display level (mean below 0.08) across axial jitter phases, Lite's antipodal eight-phase design. Radial sampling uses the seven-phase hexagonal lighting order; its ESM edges keep a residual one-level oscillation before static reuse freezes the volume, so its budget is two levels (mean below 0.1).
- CPU unit: shared linear HDR retarget is idempotent under fog and transmission enable order, preserves external depth, compare and sample count, and never mutates `surface.scRT`; only one final image-processing task.
- CPU unit: render phase calls fog after opaque/direct and before sorted transparent; absent phase preserves the original opaque bundle, draw count and pass count.
- GPU numeric: injected `(sigmaS * Li,sigmaT)` and integrated-volume readbacks for a homogeneous medium match the stated coefficients and `integrateHomogeneousMedium`; include complete directional-light source, extinction and integrated radiance/transmittance, zero extinction, and off-axis ray thickness. Near-plane result is the identity, and motion of a height-fog camera changes view-ray lighting consistently.
- PBR GPU: no-IBL opaque unlit material preserves its `baseColor * unlitColor` assignment in HDR fog, and matches the unfogged baseline for a foreground cube; shader composition places both the unlit assignment and other `NI` fragments outside the image-processing gate.
- GPU cloud fixture: compile the core default and lab-only density source with the same injection/integration passes on a real adapter. Measure exact-zero source/extinction outside the fixed bank, positive extinction within it, in-place temporal variation at a fixed froxel with constant base density, continuity across temporal seed boundaries, and zero density regardless of noise. The lab source rejects non-finite animation time; the core rejects invalid source layout or callback failures before changing the render task.
- WebGPU plumbing: real opaque scene, toggled fog, zero-density identity, **fog-enabled frozen-image camera and resize comparisons**, optional 4x MSAA, scene disposal and device recovery emit no validation errors. Test that analytic fog and unsupported transparency fail explicitly.
- Lifetime/unsupported cases: malformed density WGSL, wrong binding type or too-small caller uniform reject scene registration without publishing GPU state; per-device preparation failures reject recovery before frame-graph build. A Standard material or transparent PBR added after fog disable **or disposal** fails before rendering; unchanged opaque material generations skip the scan. Non-finite directional light components fail on installation and while fog is active. A custom tone mapper is rejected only when enabled. Same-surface two-scene composition fails explicitly whether the fog scene would be the first or second registered scene; a transmission-only HDR base still allows an ordinary single-sample overlay.
- Scene 371: `?seekTime=0`, `1` and `2` freeze distinct shapes with the **same** base extinction (0.28), camera and footprint; compare both the upper contour and interior. Verify the first cube, black sky and dark foreground stay clear, and the bright bank does not disappear as if extinction were pulsing. Pointer orbit, right-drag pan and wheel zoom change the camera without changing frozen noise; the visible reset control restores the initial image. Without `seekTime`, the noise evolves each frame but base density remains constant; pausing Cloud shape freezes the entire bank and resuming morphs it again. Old `?scroll=off` links pause the new animation. Every preset reload preserves URL options, updates both textures' displayed dimensions and remains responsive after viewport resize.
- Scene 371 cube mode: verify uniform extinction at the center, all bounding-box faces and all three boxes' corners, and zero immediately outside the cube. Check that the mode selector preserves query settings in both directions, hides cloud-only animation, and leaves the volumetric shadow toggle visibly effective for ESM, PCF and CSM.
- Bundle: a non-fog scene does not grow relative to public master and fetches neither fog shader code nor the phase feature. Byte counts alone do not imply identical chunk contents.

## File Manifest

```text
docs/lite/architecture/56-volumetric-fog.md
packages/babylon-lite/src/frame-graph/linear-scene-color.ts
packages/babylon-lite/src/frame-graph/linear-render-task-execute.ts
packages/babylon-lite/src/frame-graph/render-task-phase-pass.ts
packages/babylon-lite/src/frame-graph/render-task-base.ts
packages/babylon-lite/src/frame-graph/image-processing-task.ts
packages/babylon-lite/src/frame-graph/transmission.ts
packages/babylon-lite/src/frame-graph/transmission-linear-scene.ts
packages/babylon-lite/src/material/pbr/fragments/linear-image-processing-fragment.ts
packages/babylon-lite/src/material/pbr/fragments/volumetric-fog-fragment.ts
packages/babylon-lite/src/material/pbr/pbr-flags.ts
packages/babylon-lite/src/material/pbr/pbr-compose.ts
packages/babylon-lite/src/material/pbr/pbr-pipeline.ts
packages/babylon-lite/src/material/pbr/pbr-renderable.ts
packages/babylon-lite/src/material/pbr/fragments/refraction-rtt-fragment.ts
packages/babylon-lite/src/material/pbr/pbr-material.ts
packages/babylon-lite/src/material/pbr/pbr-template.ts
packages/babylon-lite/src/shader/fragment-types.ts
packages/babylon-lite/src/shader/shader-composer.ts
packages/babylon-lite/src/render/volume/optical-transfer-wgsl.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-wgsl.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-sampling-wgsl.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-transparent.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-shadow.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-shadow-controls.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-shadow-ray.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-color-field.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-medium.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-environment.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-emission.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-far-field.ts
packages/babylon-lite/src/volumetric-fog/fog-volume-texture.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-self-shadow.ts
packages/babylon-lite/src/material/standard/std-linear-output.ts
packages/babylon-lite/src/material/standard/standard-group-builder.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-temporal.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-ray-distance.ts
packages/babylon-lite/src/volumetric-fog/volumetric-fog-ray-distance-temporal.ts
packages/babylon-lite/src/index.ts
tests/lite/unit/volumetric-fog.test.ts
tests/lite/unit/volumetric-fog-shadow-controls.test.ts
tests/lite/unit/volumetric-fog-color-field.test.ts
tests/lite/unit/volumetric-fog-medium.test.ts
tests/lite/unit/scene371-cloud-density.test.ts
tests/lite/plumbing/volumetric-fog.spec.ts
tests/lite/plumbing/volumetric-fog-transparent.spec.ts
tests/lite/plumbing/volumetric-fog-generic.spec.ts
tests/lite/plumbing/volumetric-fog-shadow.spec.ts
tests/lite/plumbing/volumetric-fog-shadow-controls.spec.ts
tests/lite/plumbing/volumetric-fog-shadow-ray-filter.spec.ts
tests/lite/plumbing/volumetric-fog-temporal.spec.ts
tests/lite/plumbing/volumetric-fog-static-reuse.spec.ts
tests/lite/plumbing/volumetric-fog-color-field.spec.ts
tests/lite/plumbing/volumetric-fog-medium.spec.ts
tests/lite/plumbing/volumetric-fog-far-field.spec.ts
tests/lite/plumbing/volumetric-fog-self-shadow.spec.ts
tests/lite/plumbing/volumetric-fog-standard.spec.ts
tests/lite/plumbing/volumetric-fog-resolution.spec.ts
lab/lite/demo-volumetric-fog.html
lab/lite/src/demos/volumetric-fog.ts
lab/lite/src/demos/fog/fog-demo-panels.ts
lab/lite/src/demos/fog/cloister-scene.ts
lab/lite/src/demos/fog/fog-hdr-sky.ts
lab/lite/src/demos/fog/volumes-scene.ts
lab/lite/src/demos/fog/forest-scene.ts
lab/lite/src/demos/fog/fog-forest-assets.ts
lab/lite/src/demos/fog/church-scene.ts
lab/lite/src/demos/fog/fog-church-assets.ts
lab/lite/src/demos/fog/fog-dust.ts
lab/lite/src/demos/fog/fog-demo-controls.ts
lab/lite/src/demos/fog/fog-demo-gpu-timings.ts
lab/lite/src/demos/fog/fog-render-lifecycle.ts
lab/lite/src/demos/fog/fog-night-sky.ts
lab/lite/src/demos/fog/fog-wind-gust.ts
lab/lite/src/demos/fog/fog-bounds.ts
tests/lite/unit/fog-bounds.test.ts
lab/lite/src/demos/fog/fog-color-field.ts
lab/lite/src/demos/fog/fog-extras.ts
lab/lite/scene351.html
lab/lite/bundle-scene351.html
lab/lite/src/lite/scene351.ts
lab/lite/scene352.html
lab/lite/bundle-scene352.html
lab/lite/src/lite/scene352.ts
tests/lite/plumbing/scene351-352-fog-features.spec.ts
lab/lite/src/shared/pine-forest-ground.ts
lab/public/bundle/demos-manifest.json
demos-config.json
scripts/bundle-demos-core.ts
tests/lite/plumbing/volumetric-fog-phase-history.spec.ts
tests/lite/plumbing/scene371-shadows.spec.ts
tests/lite/plumbing/scene371-sampling.spec.ts
tests/lite/plumbing/scene371-live-controls.spec.ts
tests/lite/plumbing/volumetric-fog-ray-distance.spec.ts
tests/lite/plumbing/volumetric-fog-hdrp-jitter.spec.ts
tests/lite/unit/volumetric-fog-hdrp-jitter.test.ts
lab/lite/scene371.html
lab/lite/bundle-scene371.html
lab/lite/src/lite/scene371.ts
lab/lite/src/shared/scene371-recovery.ts
lab/lite/src/shared/scene371-transmission.ts
lab/lite/src/shared/scene371-unlit.ts
lab/lite/src/shared/scene371-cloud-density.ts
lab/lite/src/shared/scene371-fog-range.ts
lab/lite/src/shared/scene371-resolution.ts
lab/lite/src/shared/scene371-cube-density.ts
lab/lite/src/shared/scene371-shadow-esm.ts
lab/lite/src/shared/scene371-shadow-pcf.ts
lab/lite/src/shared/scene371-shadow-csm.ts
scene-config.json
azure-pipelines.yml
```
