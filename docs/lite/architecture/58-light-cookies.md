# Module: Light Cookies

> Package paths: `packages/babylon-lite/src/light/light-cookie.ts`, `packages/babylon-lite/src/light/light-cookie-wgsl.ts`, `packages/babylon-lite/src/material/pbr/pbr-task-extensions.ts`
>
> Related: [volumetric fog](56-volumetric-fog.md), [texture arrays](54-texture-array.md).

## Purpose

A light cookie is a coloured transmittance image that filters one light. Lite
anchors every cookie to a textured world-space rectangle. A surface point or fog
sample is tinted by a cookie when the segment from that point towards the light
crosses the rectangle. The tint is the image colour at the crossing point.

The same model covers both common uses:

- **Window or stained glass.** The rectangle is fixed in the world, inside a
  wall opening. The pattern stays on the window whatever the sun direction. The
  wall itself is handled by the light's ordinary shadow map. The glass mesh must
  not cast shadows.
- **Projector or gobo.** The rectangle is parented to the light (`parent:
light`) and placed in front of it. It then moves with the light, like a
  classic spot cookie.

Cookies affect:

- direct PBR lighting (diffuse, specular, and the first-light clearcoat, sheen
  and subsurface terms);
- volumetric fog in-scattering, for lights selected with
  `enableVolumetricFogLights`.

They do not affect Standard or Node materials, clustered lights, hemispheric
lights, or the legacy fog sun path (`fog.sun` without `enableVolumetricFogLights`).

Other engines (for comparison only):

- Unity HDRP applies RGB cookies in the shared light evaluation, so surfaces
  and volumetric fog see the same cookie.
- Unreal Engine applies light functions to surfaces and volumetric fog; local
  lights use the light-function atlas, optionally RGB.
- Godot 4 projectors do not reach volumetric fog.
- Babylon.js `SpotLight.projectionTexture` projects a texture from a spot
  light onto surfaces.

None of them computes generic coloured translucent shadows in the raster path.
Lite follows the same practical recipe: opaque occluders in the shadow map,
colour from a cookie.

## Public API Surface

```ts
export type LightCookieLight = DirectionalLight | PointLight | SpotLight;

export interface LightCookieOptions {
    /** Colour transmittance image. It must stay alive while the cookie exists. */
    texture: Texture2D;
    /** Rectangle centre, in `parent` space when a parent is set, otherwise world space. */
    position: readonly [number, number, number];
    /** Full-width vector, from the rectangle's left edge to its right edge. */
    right: readonly [number, number, number];
    /** Full-height vector, from the rectangle's bottom edge to its top edge. Orthogonal to `right`. */
    up: readonly [number, number, number];
    /** Texture coordinates at the bottom-left and top-right corners, `[uLeft, vBottom, uRight, vTop]`. Default `[0, 0, 1, 1]`. */
    uvRect?: readonly [number, number, number, number];
    /** Linear RGB multiplier. Default `[1, 1, 1]`. */
    color?: readonly [number, number, number];
    /** Optional transform parent, for example the light itself for a projector. */
    parent?: IWorldMatrixProvider | null;
    /** Whether 8-bit non-sRGB texture colours are gamma encoded. Ignored for `*-srgb` formats. Default true. */
    gammaSpace?: boolean;
}

export interface LightCookie {
    readonly light: LightCookieLight;
    texture: Texture2D;
    position: [number, number, number];
    right: [number, number, number];
    up: [number, number, number];
    uvRect: [number, number, number, number];
    color: [number, number, number];
    parent: IWorldMatrixProvider | null;
    gammaSpace: boolean;
}

export function enableLightCookie(scene: SceneContext, light: LightCookieLight, options: LightCookieOptions): LightCookie;
export function disableLightCookie(scene: SceneContext, cookie: LightCookie): void;
```

`enableLightCookie` adds a cookie to the light's list and returns it. Every
field is mutable plain data. Changes are picked up on the next frame.
`disableLightCookie` removes one cookie. It throws if the cookie does not
belong to the scene.

Orientation:

- Seen with `right` pointing to the viewer's right and `up` pointing up, the
  rectangle shows the texture region described by `uvRect`.
- `uvRect` holds the texture coordinates at the rectangle's bottom-left and
  top-right corners, exactly as a material sampling the texture would use them.
  Each value lies in [0, 1]. Reversed pairs flip the image.
- The default `[0, 0, 1, 1]` suits `loadTexture2D` images, whose material UVs
  are V up.
- glTF images are uploaded unflipped and sampled V down, so a whole glTF image
  is `[0, 1, 1, 0]`.
- KTX2 and Basis images, including glTF ones, also keep their rows top first, but
  set `texture.invertY`: their `uvRect` is V up, like a Standard material would
  sample them. The PBR material samples glTF UVs unflipped and ignores the flag,
  so convert a glTF rectangle with `v → 1 − v` when `texture.invertY` is set.
- Taking `uvRect` from the window mesh's own corner UVs reproduces the pane's
  appearance.
- For a window, give `right` and `up` as seen from inside the building.

Lifecycle rules:

- The first `enableLightCookie` for a scene must precede `registerScene`. It
  installs the shader support used by PBR pipelines and fog lights.
- Later calls may add or remove cookies at any time, without shader rebuilds.
- A scene with cookie support and no cookies renders identically to a scene
  without cookies (every light has an empty cookie range).

Limits:

- 64 cookies per scene;
- cookie lights must be among the first 64 lights in the scene's light UBO;
- the rectangle axes must be finite, nonzero and orthogonal;
- floating-origin engines are not supported.

Errors:

- `TypeError` for an unsupported light type or a non-2D texture;
- `RangeError` for invalid vectors, rectangles, colours or limits;
- `Error` for lifecycle violations (late first enable, unknown cookie, light
  outside the scene, floating origin).

Mutation checks run every frame and throw the same errors.

## Internal Architecture

### Scene state

`enableLightCookie` installs one state object per scene on the internal seam
`scene._lightCookies` (`_LightCookieSceneState`). The state owns:

- `cookies: LightCookie[]` in insertion order;
- one uniform buffer (`LIGHT_COOKIE_UBO_BYTES` = 5376 bytes);
- one `rgba8unorm-srgb` 2D texture array, `512 × 512`, full mip chain, one
  layer per distinct active [source key](#texture-array);
- a linear, anisotropic (4×), clamp-to-edge sampler;
- versions: `_data` (any uploaded change) and `_structure` (cookie
  added/removed, a layer re-copied, light index changed);
- a binding `_generation` object, replaced when the texture array is
  reallocated.

Only the cookie module creates or reads this state. PBR and fog reach it through
the seam methods below.

### Uniform layout

```wgsl
struct LightCookie{origin:vec4f,u:vec4f,v:vec4f,n:vec4f,color:vec4f,};
struct lightCookiesUniforms{ranges:array<vec4u,16>,cookies:array<LightCookie,64>,};
```

- `ranges`: one `u32` per light-UBO index (64 lights, four per `vec4u`),
  `first | count << 16`.
- `origin.xyz`: world-space rectangle centre; `origin.w`: texture-array layer.
- `u.xyz = U / |U|²`, where `U` is the world half-width vector. `dot(h, u.xyz)`
  maps the rectangle to `[-1, 1]`.
- `u.w`: texels per world unit, `0.5 × 512 × max(|u.xyz|, |v.xyz|)`. Used for fog
  LOD selection.
- `v.xyz = V / |V|²` for the half-height vector `V`; `v.w` is unused.
- `n.xyz = normalize(U × V)`; `n.w` is unused.
- `color.rgb`: linear multiplier; `color.w` is unused.

Each frame (`onBeforeRender`), the state:

1. maps lights to light-UBO indices with the same rule as
   `scene-lights-ubo.ts` (lights with `_writeLightUbo`, first `MAX_LIGHTS`);
2. validates active inputs and reuses the packed order and layer assignment
   unless membership, light indices or layer keys change. Active cookies are
   grouped by light index, preserving insertion order within each light;
3. repacks records only when their rectangle, colour, parent transform, layer
   or packed position changes. A parent transform applies to `position`,
   `right` and `up` before packing;
4. uploads only when the packed data differs from the last upload.

Cookies whose light left the scene are inactive until it is added again.

### Texture array

A layer stores the cookie image already rectified to the rectangle: texel row 0
is the image top. The source key is the `Texture2D` facade, its GPU backing,
the four `uvRect` values, effective gamma decoding and `invertY`. Identical
keys share a layer. On a layout change, the cache claims still-live matching
layers before assigning new sources to free or stale slots. An unchanged
layer keeps its uploaded pixels and mips; editing only the projection or
color parameters does not require another copy.

A replacement backing on the same facade triggers a fresh copy. Pixel edits
to the same backing are not tracked: disable all cookies sharing that source,
render a frame to drop the unused layer, then re-enable them to force a copy.
New or invalidated layers are filled as follows:

- A fullscreen-triangle blit samples the source `Texture2D` with its own
  linear clamp sampler at `uv = (mix(uLeft, uRight, x), mix(vTop, vBottom, y))`, with `x`, `y` the layer coordinates (row 0 at the top). V is flipped
  when `texture.invertY` is set.
- When the source is gamma encoded (`gammaSpace` and a non-sRGB format), the
  blit decodes with `pow(rgb, 2.2)`, matching PBR albedo decoding.
- The target layer is a `rgba8unorm-srgb` attachment, so linear values are
  stored with sRGB precision.
- `recordMipmaps` then fills the layer's mip chain.

Commands are recorded into `engine._currentEncoder`, before any pass of the
frame.

The array grows to the next power of two of the needed layer count. Growth:

1. allocates a new array and re-copies every layer;
2. replaces `_generation`;
3. bumps the visibility epoch, so cached opaque render bundles re-record with
   the new bind group;
4. destroys the previous array on the next frame.

With no cookies, the state keeps a 1×1 one-layer array, so bindings are always
valid.

### PBR integration

PBR materials only expose one task-extension seam. Several opt-in features
need it (fog transmittance, fog sun attenuation, fog self-shadowing, cookies),
so `pbr-task-extensions.ts` multiplexes contributors per scene:

```ts
/** @internal One opt-in, task-dependent PBR feature (pbr-flags.ts). */
export interface _PbrTaskContributor extends PbrExt {
    _prepareBindGroup(target: RenderTargetSignature): object; // stable generation of its resources for `target`
}
/** @internal */
export function _addPbrTaskExtension(scene: SceneContext, part: _PbrTaskContributor, alphaOnly: boolean): void;
/** @internal Absent contributors are ignored. */
export function _removePbrTaskExtension(scene: SceneContext, part: _PbrTaskContributor | undefined): void;
/** @internal */
export function _combinePbrTaskContributors(parts: readonly _PbrTaskContributor[]): _PbrTaskExtension;
```

Contributors only prepare their resources and push their bindings. The
renderer-facing `_PbrTaskExtension._createDraw` is produced once, by the
multiplexer.

The multiplexer installs the PBR resolver, composition and binding writer.

- Resolution skips no-colour and ESM depth variants.
- It selects the contributors that apply to the variant (`alphaOnly`
  contributors only for alpha-blended materials).
- It caches one composed extension per variant class (opaque, alpha-blended).
  Adding or removing a contributor clears the cache.
- The composed extension:
    - concatenates fragment slots, bindings and helpers in registration order;
    - chains `_pc` patches;
    - chains `bind`;
    - in each draw closure (one per render task), rebuilds the bind group
      whenever any part's generation for that task changes. Tracking is
      per-draw: alternating render tasks never rebuild each other's group.

Each owner installs its contributor once (fog surfaces per fog kind, cookies
per scene state), so the multiplexer does not check for duplicates.

`volumetric-fog-surface.ts` registers its transfer (`alphaOnly`) and lighting
contributors through it. The fog transparency, sun attenuation and
self-shadowing contributors no longer carry their own `_createDraw`.

The cookie contributor (`id: "light-cookie"`, phase `fragment`) contributes:

- bindings `lightCookies` (uniform buffer), `lightCookieTexture`
  (`texture_2d_array<f32>`) and `lightCookieSampler`;
- helpers: the struct above, `lightCookieRange`, and the surface function;
- slot `SV`: `let lightCookieDx=dpdx(input.worldPos);let
lightCookieDy=dpdy(input.worldPos);` — derivatives are taken once, in uniform
  control flow;
- a `_pc` patch of the composed fragment WGSL (whitespace-tolerant regexes,
  exact-count assertions):

| Light mode        | Source statement                            | Replacement                                                                                                                                                             |
| ----------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| multi-light alias | `let lightColor = pl0.specColor;`           | `let lightCookie0=lightCookieTint(lightIndex0,entry0.vLightData,…);let lightColor=pl0.specColor*lightCookie0;`                                                          |
| multi-light loop  | `let sf = shadowFactors[lightIndex];`       | `var lightCookie=lightCookie0;if(li!=0u){lightCookie=lightCookieTint(lightIndex,lights.lights[lightIndex].vLightData,…);}let sf=shadowFactors[lightIndex]*lightCookie;` |
| single light      | `let lightColor = entry.vLightDiffuse.rgb;` | `let lightColor=entry.vLightDiffuse.rgb*lightCookieTint(mli(0u),entry.vLightData,…);`                                                                                   |

In the loop, `sf` becomes a `vec3f`. Every use of it multiplies a colour, so
diffuse and specular are tinted per light. Each light is evaluated once per
fragment.

A shader that reads `lights.lights[` but matches neither the multi-light pair
nor the single-light statement fails with an `Error`. That catches template
drift. Shaders without lights are left unchanged.

The multiplexer is imported only by fog surface features and cookies.
Scenes using neither do not fetch the multiplexer or cookie shader code.

### Fog integration

`_LightCookieSceneState` exposes three methods to fog:

```ts
_lightIndex(light: LightBase): number;     // light-UBO index, or 64 (no cookies) when absent
_fog(binding: number, group?: number): { shader: WgslSource; layoutEntries: GPUBindGroupLayoutEntry[]; bindGroupEntries(): GPUBindGroupEntry[] };
_generation: object;
```

`enableVolumetricFogLights`:

- writes `_lightIndex(light)` into the unused `position.w` field of each
  selected source;
- places the cookie bindings at the fixed group-0 range
  `LIGHT_COOKIE_FOG_BINDING` (80..82), clear of the shadow, clustered (from 4),
  fog-volume mask (64+) and self-shadowing (72+) bindings;
- adds the cookie factor to every directional, point and spot source.

The per-source term is:

```wgsl
result += light.colorRange.rgb * attenuation * phaseFactor * visibility
          * lightCookieFog(u32(light.position.w), worldPosition, d, tMax, cookieFootprint);
```

- `d = L`, `tMax = 3e38` for directional lights.
- `d = toLight`, `tMax = 1` for point and spot lights.
- `phaseFactor` is the phase for phase-weighted lighting and 1 for
  [phase-free lighting](56-volumetric-fog.md#scattering-phase-and-lighting-coefficients).
  An enabled light transport also multiplies its directional contribution.
- `cookieFootprint = 2·grid.w·viewZ / (depth.z·screen.x)` is the lateral froxel
  size (`viewZ` is replaced by 1 for orthographic cameras).

`beginFrame` compares the cookie versions:

- a `_data` change marks lighting changed (the volume is re-injected, history
  kept);
- a `_structure` change also requests a temporal reset.

The fog GPU state records the cookie `_generation`. `executeFogPhase` rebuilds
the GPU state (like a froxel-resolution change) when it differs, so the inject
bind group never references a destroyed array. Wrapping lighting providers
(shadow controls) forward `generation`.

Shadow controls (shaft styling):

- With a sole directional sun, the fog history is phase-free. Styling then
  derives each froxel's occlusion from the ratio of the injected light to an
  unshadowed reference.
- A cookie tint would read as shadow and be darkened away. So the integration
  pass multiplies the reference by the sun's cookie tint at the froxel centre:
  `lightCookieFog(u32(fogRay.reference.w), …, -fogParams.sunDirection.xyz, 3e38, footprint)`.
- Its bindings come from `_fog(LIGHT_COOKIE_FOG_BINDING, 1)` in the
  integration's group 1. `reference.w` carries the sun's light-UBO index.
- The result: only geometry shadows are styled, as for a medium transport.
- Indoors, the Marked style still darkens view rays that cross mostly shadowed
  fog, which is nearly every ray. Interiors read best with natural shafts.

## Pipeline Configuration

Blit pipeline (one per device):

- vertex: fullscreen triangle;
- fragment target: `rgba8unorm-srgb`;
- bind group: uniform `{rect: vec4f, flags: vec4f}`, source `texture_2d<f32>`,
  source sampler.

PBR: the cookie bindings are appended to group 1 after all other fragment
bindings, as task-extension bindings. Visibility is `FRAGMENT`. The texture
binding uses `viewDimension: "2d-array"`.

Fog compute: bindings 80..82 (`LIGHT_COOKIE_FOG_BINDING`), in group 0 of the
inject pass and in group 1 of the shadow-controls integration pass. Visibility
is `COMPUTE`.

## Shader Logic

Shared loop, generated twice (`sample` = gradient or explicit LOD):

```wgsl
fn lightCookieTransmittance(range:vec2u,P:vec3f,d:vec3f,tMax:f32,...)->vec3f{
var tint=vec3f(1.0);
for(var i=range.x;i<range.x+range.y;i++){
let c=lightCookies.cookies[i];
let denom=dot(d,c.n.xyz);
if(denom==0.0){continue;}
let t=dot(c.origin.xyz-P,c.n.xyz)/denom;
if(t<=0.0||t>=tMax){continue;}
let h=P+d*t-c.origin.xyz;
let uv=vec2f(dot(h,c.u.xyz),dot(h,c.v.xyz));
if(max(abs(uv.x),abs(uv.y))>1.0){continue;}
let s=select(1.0-t,1.0,tMax>2.0);          // projection scale, 1 for directional
tint*=sample(c, uv*vec2f(0.5,-0.5)+0.5, …).rgb*c.color.rgb;
}
return tint;
}
```

The projection from the shaded point `P` to the crossing point `H` has the
Jacobian `dH/dP = s·(I - d·nᵀ / dot(d,n))`. Here `s = 1` for directional lights
and `s = 1 - t` for positional lights, with `d = Lpos - P`.

- Surfaces project `dpdx(P)` and `dpdy(P)` through it, then call
  `textureSampleGrad`. Explicit gradients are valid in non-uniform control flow.
  Oblique floors keep anisotropic filtering.
- Fog uses `textureSampleLevel` with `lod = log2(max(cookieFootprint·s·u.w,
1))`, so sub-froxel leading does not shimmer through the temporal history.

The surface wrapper derives `d` and `tMax` from the light-UBO entry:

- `data.w == 1` (directional): `d = -normalize(data.xyz)`;
- otherwise: `d = data.xyz - P`.

Hemispheric lights never own cookies, so their range is empty.

## State Machine / Lifecycle

1. **Unregistered scene.** The first `enableLightCookie` validates its input,
   creates the scene state, registers the PBR contributor and
   `onBeforeRender(update)`, and pushes a scene disposer. GPU resources are
   created lazily on the first update.
2. **Registration.** PBR variants compose with the contributor. Fog lights
   query `_fog` while preparing their inject shader.
3. **Each frame.**
    - A device change recreates the buffers, sampler and array, and re-copies
      every layer.
    - Validate cookies and compare active entries with their cached layer
      keys. Rebuild the layout only on a mismatch, including a backing-texture
      change on the same facade. Grow if needed and blit only uncopied layers.
      Update changed uniform data separately.
    - Retired arrays are destroyed.
4. **Mutation.** Cookie fields can change in place. `enableLightCookie` and
   `disableLightCookie` edit the list.
5. **Scene disposal.** Destroys the array, buffers and retired arrays, and
   removes the PBR contributor.

## Babylon.js Equivalence Map

| Babylon.js                                                | Lite                                                  |
| --------------------------------------------------------- | ----------------------------------------------------- |
| `SpotLight.projectionTexture` + `projectionTextureMatrix` | `enableLightCookie(scene, spot, { parent: spot, … })` |
| no directional or point projection textures               | supported with the same rectangle model               |
| no volumetric fog cookies                                 | fog sources multiply by `lightCookieFog`              |

The rectangle model is a superset of a spot projection. A rectangle in front of
a spot light, parented to it, is a perspective projection from the light
position. Babylon.js parity is best effort: there is no BJS reference scene for
this feature.

## Dependencies

- `light/light-cookie.ts`:
    - `scene-core` (`onBeforeRender`);
    - `engine` (`bumpVisibilityEpoch`);
    - `generate-mipmaps` (`recordMipmaps`);
    - the sampler pool;
    - `pbr-task-extensions`;
    - `light-cookie-wgsl`.
- `light/light-cookie-wgsl.ts`: `shader/wgsl` only.
- `volumetric-fog-lights.ts`, `volumetric-fog-shadow-controls.ts` and
  `volumetric-fog.ts` reach cookies only through the scene seam (`import type`).
  Scenes without cookies load no cookie code.

## Test Specification

Unit (`tests/lite/unit/light-cookie.test.ts`):

- packing: centre, `U/|U|²`, `V/|V|²`, unit normal, texel density, layer and
  colour for a known rectangle; degenerate and skewed axes rejected;
- ranges grouped by light index, in insertion order;
- the light-UBO index rule (lights without `_writeLightUbo` skipped);
- layer sharing for identical source keys, and invalidation on a backing
  replacement or changes to rectangle, effective gamma or orientation;
- validation: hemispheric light (`TypeError`), array texture (`TypeError`),
  non-orthogonal axes, degenerate or out-of-range `uvRect` (reversed corners
  are valid), negative colour, non-finite position (`RangeError`), cookie
  limit, light outside the scene, late first enable, floating origin, unknown
  cookie in `disableLightCookie`;
- PBR patch:
    - the multi-light and single-light templates are rewritten once each;
    - a light-free shader is untouched;
    - a lit shader without the expected statements throws;
- fog styling: the phase-free shadow-ray integration multiplies its reference
  by `lightCookieFog` only when cookie WGSL is supplied;
- task multiplexer:
    - an alpha-only contributor applies only to alpha-blended variants, and
      compositions are cached per variant class;
    - a draw rebuilds its bind group only when a part's generation changes;
    - fragments concatenate slots, bindings, helpers and `_pc` in order.

Visual, only with the [local church asset](56-volumetric-fog.md#stained-glass-church)
installed: open the volumetric fog demo's `church` scene and check:

- coloured floor patches and shafts;
- white light with cookies disabled;
- the animated sun.

Shipped bundle scenes do not use cookies. Their bytes are unchanged, except the
fog gallery scenes, which carry the multiplexer.

## Showcase Demo

The [stained-glass church](56-volumetric-fog.md#stained-glass-church) in
`lab/lite/src/demos/fog/church-scene.ts` requires the local, git-ignored GLB at
`lab/public/fog-church/meshes/RomanesqueChurch/romanesque-church.glb`.
The demo disables the Church selector option when the asset is absent;
a direct Church URL falls back to the Cloister with an explanation.
Each pane node of the church GLB carries its cookie rectangle in
`extras.lightCookie` (glTF space, `uvRect` in glTF texture coordinates). The
demo mirrors X into Lite space and enables one cookie per pane on the sun,
reusing the panes' own stained-glass texture. The demo flips each `uvRect` in
V when the atlas has `invertY`, as it does for the KTX2 atlas.

## File Manifest

| File                                                                                                                                           | Role                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `packages/babylon-lite/src/light/light-cookie.ts`                                                                                              | API, scene state, packing, texture array, PBR contributor, fog seam            |
| `packages/babylon-lite/src/light/light-cookie-wgsl.ts`                                                                                         | Shared WGSL (struct, range lookup, surface and fog transmittance, PBR patch)   |
| `packages/babylon-lite/src/material/pbr/pbr-task-extensions.ts`                                                                                | Per-scene PBR task-extension multiplexer                                       |
| `packages/babylon-lite/src/volumetric-fog/volumetric-fog-surface.ts`                                                                           | Fog surface contributors registered through the multiplexer                    |
| `packages/babylon-lite/src/volumetric-fog/volumetric-fog-lights.ts`                                                                            | Cookie term per selected fog source                                            |
| `packages/babylon-lite/src/volumetric-fog/volumetric-fog.ts`                                                                                   | Fog GPU-state rebuild on a cookie binding generation change                    |
| `packages/babylon-lite/src/volumetric-fog/volumetric-fog-shadow-controls.ts`                                                                   | Cookie bindings for phase-free shaft styling; sun light index in `reference.w` |
| `packages/babylon-lite/src/volumetric-fog/volumetric-fog-shadow-ray.ts`                                                                        | Cookie-aware phase-free styling reference                                      |
| `packages/babylon-lite/src/volumetric-fog/volumetric-fog-transparent.ts`, `volumetric-fog-sun-attenuation.ts`, `volumetric-fog-self-shadow.ts` | `_PbrTaskContributor`s without their own `_createDraw`                         |
| `packages/babylon-lite/src/material/pbr/pbr-flags.ts`                                                                                          | `_PbrTaskContributor` type                                                     |
| `packages/babylon-lite/src/shader/fragment-types.ts`                                                                                           | `texture_2d_array<f32>` binding type                                           |
| `packages/babylon-lite/src/scene/scene-core.ts`                                                                                                | `_lightCookies` seam field                                                     |
| `packages/babylon-lite/src/index.ts`                                                                                                           | `enableLightCookie`, `disableLightCookie` and their types                      |
| `tests/lite/unit/light-cookie.test.ts`                                                                                                         | Unit tests                                                                     |
| `lab/lite/src/demos/fog/church-scene.ts`, `fog-church-assets.ts`                                                                               | Stained-glass church demo scene and its local asset probe                      |
