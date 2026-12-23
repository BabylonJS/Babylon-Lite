# Module: Point Light Shadows (omnidirectional PCF)

> Package paths:
> `packages/babylon-lite/src/shadow/pcf-point-light-shadow-generator.ts`
> `packages/babylon-lite/src/shadow/omni-shadow-task-hooks.ts`
> `packages/babylon-lite/src/shader/fragments/shadow-fragment-omni.ts`

## Purpose

Shadows for a **point light**: casters are rendered six times, once per cube face, into the six layers of one
`depth32float` array texture, and receivers filter the face of their light-to-fragment direction with hardware
comparison sampling. `filteringQuality` trades softness for speed: one 2×2 PCF tap, Babylon.js's PCF3 kernel (4 taps)
or the PCF5 kernel (9 taps) shared with the spot, directional and cascaded receivers.

Each face is rendered with a field of view slightly wider than 90° (a guard band of 1, 2 or 3 texels, the kernel's
reach). A fragment always samples the face selected by the major axis of its direction, and every tap of a fragment on
that face's 90° boundary still lands inside the face. The depth reference is therefore always the face's own projected
depth, and filtering never crosses a cube seam: no seam artifacts and no per-tap face selection.

Babylon.js renders point-light shadows into a colour cube map of normalized light distances and has no PCF for them:
`usePercentageCloserFiltering` falls back to 4-tap Poisson sampling of that cube. Lite produces the same occlusion with
depth-only passes through the existing no-colour material views and hardware comparison, so only penumbra edges differ.

The feature is opt-in. A generator owns its receiver algorithm (`_receiverAlgorithm`), and creating one installs the
generic receiver-override resolvers of the shared builders: module-local seams that the bundler folds away when no
opt-in receiver is in the bundle. Scenes that do not use point-light shadows are byte-identical (see _Bundle
Discipline_).

## Public API Surface

```ts
export interface PcfPointLightShadowGeneratorConfig {
    mapSize?: number; // per-face square resolution, default 512
    bias?: number; // default 0.00005, same units as the spot PCF bias (clip-space half-bias, applied to the receiver)
    darkness?: number; // default 0
    filteringQuality?: "low" | "medium" | "high"; // default "high"
    near?: number; // face projection near plane, default 1
    far?: number; // face projection far plane, default light.range (10000 when unbounded)
    forceRefreshEveryFrame?: boolean; // default false
}

export function createPcfPointLightShadowGenerator(engine: EngineContext, light: PointLight, cfg?: PcfPointLightShadowGeneratorConfig): ShadowGenerator;
```

Usage is the same as every other generator:

```ts
const light = createPointLight([0, 3, 0]);
addToScene(scene, light);
light.shadowGenerator = createPcfPointLightShadowGenerator(engine, light, { mapSize: 512, near: 0.1, far: 30, filteringQuality: "medium" });
setShadowTaskCasterMeshes(light.shadowGenerator, casters);
await registerSceneWithShadowSupport(scene);
```

Casters closer to the light than `near` are clipped by every face and cast no shadow; receivers beyond `far` compare at
the far plane (shadowed by any caster in range, like Babylon.js's clamped distance). `near` and `far` bound each face's
projected depth (the distance along the face's axis), so the shadowed volume is a cube of half-size `far` around the
light, not Babylon.js's sphere of radius `shadowMaxZ` (radial distance). Both agree inside the sphere; between the
sphere and the cube's corners, Lite still compares real depths where Babylon.js clamps, and casters can shadow there.
Runtime enablement
(`setShadowGeneratorEnabled`), readiness (`isShadowGeneratorReady` / `whenShadowGeneratorReady`), caster re-supply,
caster material overrides, deformable casters and floating origin behave as for spot PCF. Device-lost scene recovery
supports only ESM and CSM generators, so a scene with a point-light generator does not recover (see
[Device-Lost Recovery](50-device-lost-recovery.md)).

## Internal Architecture

### `ShadowGenerator` fields

| Field                | Value                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `_shadowType`        | `"omni"` (variant key letter `o`, distinct from `e`, `p`, `c`)                                                              |
| `_receiverAlgorithm` | `omniShadowAlgorithm`, resolved for this generator's slots by the installed receiver-override resolvers                     |
| `_depthTexture`      | `mapSize × mapSize × 6` `depth32float`, `RENDER_ATTACHMENT \| TEXTURE_BINDING`; its default view is the receivers' 2D array |
| `_depthSampler`      | comparison sampler, `compare: "less"`, linear min/mag                                                                       |
| `_lightMatrix`       | `Sz · T(−L)`: world position → light-relative vector in face-basis space (see _Handedness_)                                 |
| `_depthValues`       | `[far/(far−near) − bias/2, −far·near/(far−near)]`: face projection depth coefficients, receiver bias included               |
| `_shadowsInfo`       | `[darkness, mapSize, kernelSize, uvScale]`, `kernelSize ∈ {1, 3, 5}`, `uvScale = 0.5 · focal`                               |
| `_config`            | `{ _mapSize, _bias, _forceRefreshEveryFrame }`                                                                              |
| `_shadowUBO`         | the shared 96-byte receiver UBO: `lightMatrix`, `depthValues`, `shadowsInfo`                                                |

`focal = (mapSize − (kernelSize + 1)) / mapSize` is the face projection's focal length `1 / tan(fov / 2)`: it leaves
`(kernelSize + 1) / 2` texels (1, 2 or 3) between a 90° boundary fragment and the map edge. The kernels reach 0.5, 1.83
and 2.75 texels (tap offsets plus the bilinear footprint) beyond the fragment's texel.

### Cube faces

Layer order `+X, −X, +Y, −Y, +Z, −Z` (`OMNI_FACE_BASES`, `[right, up, forward]`, every basis a proper left-handed
camera frame, `right × up = forward`):

| Layer | Forward | Right | Up  | Face-local vector `(x, y, z)` of `d` |
| ----- | ------- | ----- | --- | ------------------------------------ |
| 0     | +X      | −Z    | +Y  | `(−d.z, d.y, d.x)`                   |
| 1     | −X      | +Z    | +Y  | `(d.z, d.y, −d.x)`                   |
| 2     | +Y      | +X    | −Z  | `(d.x, −d.z, d.y)`                   |
| 3     | −Y      | +X    | +Z  | `(d.x, d.z, −d.y)`                   |
| 4     | +Z      | +X    | +Y  | `(d.x, d.y, d.z)`                    |
| 5     | −Z      | −X    | +Y  | `(−d.x, d.y, −d.z)`                  |

### Task state (`omni-shadow-task-hooks.ts`)

`ensureOmniShadowTaskState` builds, once per generator, six depth-only `RenderTask`s (`autoMirror: false`,
`_skipClusteredLights: true`), each over a borrowed render target whose depth view is one array layer
(`createView({ dimension: "2d", baseArrayLayer: face, arrayLayerCount: 1 })`), and six camera facades
(`createShadowCamera`). A composite `_task` records, executes and disposes the six.

Caster reconciliation follows the single-map PCF reconcile, applied to all faces at once: per-caster snapshots
(material, terminal material, renderable generation), no-colour views keyed by terminal caster material
(`getNoColorView`, shared by all faces), and per-terminal generation/feature snapshots. Only added, removed, rebuilt or
re-pointed casters are dropped (`_dropTaskMeshes` on every face) and/or queued (`_pendingMeshes` of every face); the
scheduler then records each face once. A caster whose view cannot be built yet (`holdShadowCaster`) is held out of
every face. Face matrices are written in place into six preallocated view and view-projection arrays that the camera
caches alias.

## Pipeline Configuration

Caster passes reuse the regular material renderables through the Standard/PBR/Node/Shader no-colour views (preloaded by
`preloadPcfShadowTaskState`), exactly like spot PCF: inherited vertex layout and culling, `depth32float` depth-only
target, `less-equal`, cleared to 1, no colour attachment, no pipeline depth bias.

Receivers declare, per point light `i` (group `shadow` for Standard/PBR, group 1 for Node):

| Binding        | Type                                        |
| -------------- | ------------------------------------------- |
| `shadowTex_i`  | `texture_depth_2d_array` (view `2d-array`)  |
| `shadowComp_i` | `sampler_comparison`                        |
| `shadowInfo_i` | uniform, shared 96-byte `shadowInfo` layout |

The shared vertex lines are unchanged: `vPosFromLight_i = lightMatrix · worldPos` yields the light-relative vector.

## Shader Logic

### Face matrices (`_writePointLightShadowMatrices`)

For the floating-origin-relative light position `L` and `sz = _rightHanded ? −1 : 1`:

```
lightMatrix = [1,0,0,0, 0,1,0,0, 0,0,sz,0, −Lx,−Ly,−sz·Lz,1]          (column-major)
for face f, rows r' = (r.x, r.y, sz·r.z) for each of right/up/forward of OMNI_FACE_BASES[f]:
  view[row]      = r'.x,  view[4+row] = r'.y,  view[8+row] = r'.z,  view[12+row] = −r'·L
  view[3,7,11] = 0, view[15] = 1
  viewProj[c+0] = focal · view[c+0]
  viewProj[c+1] = focal · view[c+1]
  viewProj[c+2] = depthScale · view[c+2] + depthOffset · view[c+3]
  viewProj[c+3] = view[c+2]                                         (c = 0, 4, 8, 12)
```

with `depthScale = far/(far−near)` and `depthOffset = −far·near/(far−near)`. The face projections are unbiased: the
receiver compares its own NDC depth minus `clipBias = bias · 0.5` (`_depthValues.x = depthScale − clipBias`), the same
relative offset as spot PCF, which adds `clipBias` to the caster depth instead. Biasing the casters would move every
face's far plane inwards (depth 1 at `far·near / (near + clipBias·(far − near))`, about 8000 for the defaults
`near = 1`, `far = 10000`); biasing the reference keeps the full `[near, far]` range.

### Receiver (`computeShadowOmni_i`)

```wgsl
fn computeShadowOmni_i(d: vec3f, depthValues: vec2f, info: vec4f) -> f32 {
  a = abs(d)
  if (a.x >= a.y && a.x >= a.z) { layer = d.x > 0 ? 0 : 1; l = (d.x > 0 ? −d.z : d.z, d.y, a.x) }
  else if (a.y >= a.z)          { layer = d.y > 0 ? 2 : 3; l = (d.x, d.y > 0 ? −d.z : d.z, a.y) }
  else                          { layer = d.z > 0 ? 4 : 5; l = (d.z > 0 ? d.x : −d.x, d.y, a.z) }
  uv = (0.5 + info.w · l.x / l.z, 0.5 − info.w · l.y / l.z)
  depthRef = clamp(depthValues.x + depthValues.y / l.z, 0, 0.99999994)
  if (info.z < 2)      sh = textureSampleCompareLevel(tex, cmp, uv, layer, depthRef)         // low
  else {
    tc = uv · mapSize + 0.5;  st = fract(tc);  base = (floor(tc) − 0.5) / mapSize
    if (info.z < 4)    sh = PCF3(base, st, layer, depthRef)   // uvw0 = 3 − 2st, uvw1 = 1 + 2st, 4 taps, / 16
    else               sh = PCF5(base, st, layer, depthRef)   // uvw0 = 4 − 3st, uvw1 = 7, uvw2 = 1 + 3st, 9 taps, / 144
  }
  return mix(info.x, 1, sh)
}
```

PCF3 and PCF5 are Babylon.js's `computeShadowWithPCF3` / `computeShadowWithPCF5` tap offsets and weights (PCF5 is also
`shadow-fragment-pcf.ts` and the CSM sampler), on one array layer. The kernel branch is uniform (one value per light),
so the three qualities share one pipeline and one receiver layout; only the taps of the selected branch execute. The
fragment line is `shadowFactors[i] = computeShadowOmni_i(input.vPosFromLight_i.xyz, shadowInfo_i.depthValues.xy,
shadowInfo_i.shadowsInfo);` (Node: `_sf[i]`).

## Handedness

A right-handed engine renders the Z-mirrored world ([Right-Handed System](61-right-handed-system.md)). The generator
folds `Sz = diag(1, 1, −1)` into both sides: every face view becomes `R_f · Sz · T(−L)`, whose determinant is −1 like the
right-handed camera view, so caster pipelines keep the colour pass's flipped `frontFace`; the receiver light matrix
becomes `Sz · T(−L)`, so receivers look up the same mirrored vector. The receiver WGSL is handedness-free. Pair test:
the right-handed matrices of a light at `L` equal the left-handed ones of the light at `Sz·L` times `Sz` (Z column
negated). Scene 374 is the right-handed twin of scene 373.

## State Machine / Lifecycle

1. `createPcfPointLightShadowGenerator` installs the generic receiver-override resolver (`slot.gen?._receiverAlgorithm`)
   into the Standard/PBR builder (`_installShadowReceiverAlgorithm`) and the Node emitter
   (`_installNodeShadowReceiverAlgorithm`), then creates the generator with `_receiverAlgorithm: omniShadowAlgorithm`,
   its depth array, comparison sampler, receiver UBO and hooks.
2. Registration / caster re-supply: `_preloadShadowTask = preloadPcfShadowTaskState` imports the no-colour view
   factories of the caster families while the generator is parked.
3. `ShadowTask.record/execute` → `_ensureShadowTaskState` → `ensureOmniShadowTaskState` (build once, then reconcile).
4. `_renderShadowMap` → `renderOmniShadowMap`: when the caster version sum, the light version or the floating-origin
   camera/version changed (or `forceRefreshEveryFrame`), it rewrites the matrices if the light or the offset moved
   (receiver UBO upload, `_version++`), advances the six camera facades' keys through `updateShadowCameraBase` (on every
   redraw, as for single-map PCF, so each face task rewrites its scene uniforms, such as a Node caster's clip planes,
   even when the light is static) and executes the six face tasks; otherwise it renders nothing. Static lights and
   casters cost no shadow pass.

## Babylon.js Equivalence Map

| Babylon Lite                                  | Babylon.js                                                                         |
| --------------------------------------------- | ---------------------------------------------------------------------------------- |
| `createPcfPointLightShadowGenerator()`        | `new ShadowGenerator(mapSize, pointLight)` + `usePercentageCloserFiltering = true` |
| `filteringQuality: "low" / "medium" / "high"` | `filteringQuality = QUALITY_LOW / MEDIUM / HIGH` (PCF1 / PCF3 / PCF5)              |
| `near` / `far`                                | `light.shadowMinZ` / `light.shadowMaxZ`                                            |
| Six face passes into a depth array            | Cube render target of normalized distances (`USEDISTANCE`)                         |
| Hardware comparison PCF per face              | Poisson sampling fallback (`computeShadowWithPoissonSamplingCube`)                 |
| `darkness`, `bias`, `mapSize`                 | `darkness`, `bias`, `mapSize`                                                      |

## Bundle Discipline (no movement for unrelated scenes)

Shared edits are type widenings (`"omni"` in `ShadowGenerator._shadowType`, `ShadowLightSlot`, Node shadow slot types),
an optional `viewDimension` on `ShadowAlgorithm`, and one folded expression in `node-shadow-emitter.ts`. Receiver
selection reuses the existing opt-in override seams (see [Shadow Generator](16-shadow-generator.md), _Opt-in PCF
receiver-plane depth correction_):

- `shadow-fragment-builder.ts` and `node-shadow-emitter.ts` each hold a module-local `receiverAlgorithm` resolver,
  `null` unless an opt-in feature calls its installer; slot selection reads `receiverAlgorithm?.(slot) ?? …`.
- The Node emitter's group-1 texture entry uses `(receiverAlgorithm && algorithm.viewDimension) || "2d"`.

Without an installer the resolvers are provably `null` and the bundler folds every read away. Each seam lives in the
module that reads it: a seam exported from the shared `shadow-algorithms.ts` chunk (split out when a scene loads both
Standard/PBR and Node receivers) is not folded across the chunk boundary (an earlier draft grew scenes 111 and 141 by
102 bytes that way). Measured against the CI master baseline, scenes 1, 3, 4, 5, 18, 22, 65, 66, 72, 111, 140, 141, 164,
207, 214, 215, 271 and 354 are byte-identical with identical chunk hashes. The feature itself costs about 5 KB raw in
point-light scenes (`omni-shadow-task-hooks` 2.1 KB, receiver WGSL 1.7–2.2 KB, generator 1.2 KB).

## Dependencies

- `shadow-base.ts`: `casterVersionSum`, `createShadowCamera`, `updateShadowCameraBase`, `writeShadowUboFields`,
  `createSharedShadowUBO`, `createShadowParamsUBO`.
- `pcf-shadow-task-hooks.ts`: `preloadPcfShadowTaskState`, `getNoColorView`, `holdShadowCaster`;
  `shadow-caster-terminal.ts`: `resolveShadowCasterMaterial`.
- `shadow-task-meshes.ts`: `_dropTaskMeshes`; `frame-graph/render-task.ts`: `createRenderTask`,
  `_enableTaskMeshPopulation`.
- `shader/fragments/shadow-algorithms.ts`: `ShadowAlgorithm`, `ShadowLightSlot`; `shadow-fragment-builder.ts`:
  `_installShadowReceiverAlgorithm`; `node-shadow-emitter.ts`: `_installNodeShadowReceiverAlgorithm`.
- `#coordinate-system`: `_rightHanded`.

## Test Specification

1. **Render/sample agreement** (`point-light-shadows.test.ts`): for receivers in every direction (face centres, edges,
   corners, near seams) and distances, the face selected by the receiver's major-axis rule projects the point through
   that face's view-projection to `ndc = focal · (x, y) / z` and depth `depthScale + depthOffset / z`, inside the 90°
   part of the face.
2. **Comparison-side bias**: the face view-projections are unbiased (a caster at depth 9000 of `far = 10000` stays
   inside every face's clip range), and the receiver reference is the caster NDC depth minus `clipBias`.
3. **Guard band**: for each `filteringQuality`, `shadowsInfo.z` is the kernel size and `(0.5 − uvScale) · mapSize` is at
   least the kernel's reach (0.5, 11/6, 2.75 texels).
4. **Receivers**: Standard/PBR builder binds an omni slot as `texture_depth_2d_array` + comparison sampler next to a PCF
   slot and emits `computeShadowOmni_i`; Node binds a `2d-array` depth texture and comparison sampler; the omni variant key
   differs from PCF's.
5. **Right-handed pair** (`right-handed-pairs.test.ts`): `M_RH(L) = M_LH(Sz·L) · Sz` for the light matrix and all face
   views and view-projections.
6. **Parity**: scene 373 (ground and two walls, four casters around a point light, shadows through four faces and across
   seams) against Babylon.js with `usePercentageCloserFiltering` (MAD 0.18 locally, ceiling 0.35, ≥98% within 5); scene
   374, its right-handed twin. No WebGPU validation error.

## File Manifest

| File                                             | Role                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `src/shadow/pcf-point-light-shadow-generator.ts` | Public factory and config, face/receiver matrix writer (handedness seam), resolver install |
| `src/shadow/omni-shadow-task-hooks.ts`           | Six face tasks, shared caster reconciliation, dirty-tracked face rendering                 |
| `src/shader/fragments/shadow-fragment-omni.ts`   | Face bases, kernel sizes, receiver bindings and WGSL (face selection, PCF1/PCF3/PCF5)      |
| `src/shader/fragments/shadow-algorithms.ts`      | `ShadowAlgorithm.viewDimension` (optional) and the `"omni"` slot type                      |
| `src/material/node/node-shadow-emitter.ts`       | Folded `viewDimension` read for opt-in receivers                                           |
| `lab/lite/src/lite/scene373.ts`, `scene374.ts`   | Parity scene (`?filteringQuality=` switch) and right-handed twin                           |
