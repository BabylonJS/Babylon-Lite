# Babylon Lite — Immutable Guidance

> **This document is the single source of truth for all architectural and workflow decisions.**
> It must be re-read at the start of every session, after every context compaction,
> and before every implementation decision. It is immutable unless the user explicitly
> requests changes.

---

## Core Pillars (Non-Negotiable)

### 1. WebGPU Exclusive

- Zero WebGL fallback, no legacy wrappers, no abstraction layers for older APIs.
- Built entirely around WebGPU paradigms: render pipelines, compute shaders, bind groups, command buffers.

### 2. Modern TypeScript & 100% Tree-Shakable

- Strictly typed TypeScript. Exceptionally clean, modular API.
- Designed specifically to be entirely tree-shakable — unused features completely stripped from final build.

### 3. Vite as the Foundation

- Project infrastructure, dev server, and production bundling built strictly on Vite.
- Lightning-fast module resolution and highly optimized builds.

### 4. Maximum Performance & Minimal Footprint

- Significantly faster and smaller than standard Babylon.js.
- Avoid heavy OOP overhead where data-oriented design or flat arrays serve GPU buffer transfers better.
- **We do NOT copy Babylon.js code.** We understand the math, then write the minimum code that produces identical pixels.
- **Bundle size = runtime bytes only, excluding local NME payload modules and vendor runtimes whose bytes are outside Lite's own engine code.** The bundle size tests measure JS bytes actually fetched at runtime via Playwright network interception, then subtract (a) local `*-nme.ts` graph payload modules so scene-specific checked-in NME data is not counted as engine/runtime code, and (b) bundled third-party WASM/shaping runtimes — `text-shaper`, `manifold-3d`, and `@recast-navigation` — so engine-size ceilings track Lite's own runtime code rather than upstream vendor blobs. Dynamic-import chunks that are never loaded (e.g. animation-group for a static model, pbr-reflectance-ext when no reflectance textures) are correctly excluded. Unused chunks in the build output are fine — only fetched counted bytes matter.
- **WGSL minification in production bundles.** The bundle build (scripts/bundle-scenes-core.ts) uses a Vite plugin that strips comments, `\r`, leading whitespace, and blank lines from `?raw` WGSL imports. Inline WGSL template strings in TypeScript source should also use minimal whitespace (no leading indentation). This keeps production bundles lean while source stays readable.
- **Never parse emitted WGSL strings for structured data.** The WGSL minification plugin rewrites inline template-literal content (collapses whitespace, strips newlines). Code that splits WGSL strings on `\n` or uses regex to extract field names WILL break in production bundles even if it works in dev mode. Always use typed interfaces (e.g. `UboField[]`, `BindingDecl[]`) for structured data; reserve WGSL strings for shader code only.
- **Zero module-level side effects.** No module may execute code at import time (no `register*()` calls, no `globalThis` mutations, no `new Map()`, no `new WeakMap()`, no `new Set()`). Module-level `const cache = new Map()` **kills tree-shaking** — the bundler treats the allocation as a side-effect and cannot eliminate the module even when nothing is imported from it. Use lazy-init instead: `let cache: Map | null = null; function getCache() { if (!cache) cache = new Map(); return cache; }`. Typed-array constants (`new Float32Array([...])`) are safe — bundlers treat them as pure. Caches must auto-invalidate on device change (compare `device !== _cachedDevice`). Material-swap rebuilders are discovered via `_buildGroup._rebuildSingle` property, not a global registry.
- **Opt-in features pay for themselves at their enabler.** A feature that must be explicitly enabled (device-lost recovery, capture hooks, diagnostics) owns _all_ of its code behind the enable function. Modules that merely _feed_ the feature must contain no feature semantics — no metadata encoding, no branching on feature state, no imports of feature modules. The only acceptable footprint in a general-purpose module is a single optional-chained call on an engine-installed seam (e.g. `engine._dlr?.x(...)`), where the seam object exists only after the feature is enabled. All meaning lives in the seam implementation.
- **Never pass a branch-gating object to an optional seam — pass the already-computed scalar.** This is about the _runtime value_, not the type annotation (types are erased and cost nothing). Rollup tracks the property values of object literals and uses them to prove branches dead. Handing such an object to an unknown callee (`engine._dlr?.x(bgOptions)`) forces Rollup to **deoptimize** it — the callee might mutate it — so it loses the known property values and keeps branches it would otherwise have eliminated, including the `await import()` inside them. Measured in `load-env.ts`: passing `bgOptions` (whose `skipSkybox`/`skipGround` gate dynamic background imports) retained `background-ground.js` (+4,968 B) and `background-solid-skybox.js` (+1,882 B) in 55 scenes that had tree-shaken them; passing the pre-computed boolean cost 31 B. Passing an _unrelated_ object is harmless (measured: +27 B) — the hazard is specifically an object whose properties gate tree-shakeable code.
- **Bundle-size regressions in unrelated scenes are a design defect, not a new baseline.** If a change grows scenes that don't use the feature, fix the architecture. Never absorb the growth by moving the published baseline, and never raise a `maxRawKB` ceiling without explicit user approval.

### 4b. One-Way Data Ownership (Critical)

- **Only the scene knows its contents.** Components never reference the scene.
- A light is plain data. A camera is plain data. A mesh is plain data. None of them hold a reference to the scene.
- The scene holds arrays of lights, cameras, meshes. The scene is the owner.
- Factory functions like `createHemisphericLight()` return plain data — they do NOT take a **scene** parameter. The caller adds the result to the scene via `addToScene()`.
- This ensures zero circular dependencies, trivial serialization, and maximum tree-shakability.

### 4b′. Pure State Interfaces (Critical)

- **All public interfaces are pure state — no attached methods.**
- `EngineContext`, `SceneContext`, `Camera`, `ArcRotateCamera`, `FreeCamera`, `Mesh`, `LightBase`, etc. are plain data objects.
- Behaviour is provided by standalone functions that accept the interface as their first argument: `registerScene(scene)`, `startEngine(engine)`, `addToScene(scene, entity)`, `getViewMatrix(camera)`, etc.
- This maximises tree-shakability: unused functions are fully eliminated. Methods on interfaces cannot be tree-shaken.
- **Do NOT split a type into a public `Foo` + a `FooInternal` companion** just to hide implementation details. Put the internal members directly on `Foo` and tag each with `/** @internal */`. The build's d.ts trimming pass (`vite.config.ts` → `trim-internal-dts`) re-runs api-extractor with `publicTrimmedFilePath` to strip every `@internal` declaration — and any top-level imports kept alive only by them — from `dist/index.d.ts`. Public consumers see a clean type; internal code reads the field directly with full TypeScript typing. File-local `*Internal` interfaces are still fine for cases where the internal shape is genuinely a separate concrete type (e.g. an internal subtype not tied 1:1 to the public type), but the "two types for one thing" pattern is forbidden.
- **When a property needs a different access modifier in the public API than internally** (e.g. `readonly` externally but mutable internally), expose **two fields on the same object** that alias the same value: a public `foo` with the public-facing modifier and an `@internal` `_foo` with the internal one. Both point to the same underlying storage (typically the same array/object reference). Example: `SpriteRenderer.layers: readonly Sprite2DLayer[]` paired with `_layers: Sprite2DLayer[]`, where the factory sets `layers = _layers = opts.layers.slice()`. Internal mutation goes through `sr._layers.push(...)`; public consumers can only read `sr.layers`. The d.ts trim pass strips `_layers` entirely. Avoid this pattern unless you actually need divergent modifiers — most internal members just need `@internal`.
- **Never write inline `typeof import("./mod.js")` type annotations — always use a top-level `import type`.** To type a lazily-imported module or one of its exports, add `import type * as Mod from "./mod.js"` or `import type { fn } from "./mod.js"` at the top of the file and annotate with `Mod` / `typeof fn`. `import type` is fully erased, so this costs nothing at runtime and does not create a static edge for the bundler — but unlike the inline form it keeps the module path in one place, stays greppable/refactorable by tooling, and reads like every other import.

### 4d. No GPU Internals in Public API (Critical)

- **User-facing APIs must never expose raw WebGPU handles** (`GPUTexture`, `GPUTextureView`, `GPUSampler`, `GPUBuffer`, `GPUDevice`).
- Textures are represented by the `Texture2D` type (returned by `loadTexture2D()` and `createSolidTexture2D()`).
- Material property interfaces (e.g. `SheenProps.texture`, `ClearCoatProps`) accept `Texture2D`, not raw GPU objects.
- Only internal modules (`_gpu`, pipeline builders, renderable builders) may touch GPU handles.
- Scene setup code in `lab/lite/src/` is the user-facing reference — it must read like a high-level API demo, never like a WebGPU tutorial.

### 4e. One Public Package Entry Point (Critical)

- **`@babylonjs/lite` exposes exactly one package export: `"."`.** Both `packages/babylon-lite/package.json` and the publish-ready package metadata emitted by `packages/babylon-lite/vite.config.ts` must keep `exports` limited to that root entry.
- **Never add a package subpath export.** When downstream code needs a public value or type, explicitly re-export it by name from `packages/babylon-lite/src/index.ts` and import it from `babylon-lite` (workspace consumers) or `@babylonjs/lite` (published consumers).
- Root re-exports remain tree-shakable because the package is side-effect-free; alternate package entry points are not required for optional features.
- `tests/lite/build/public-api-types.test.ts` enforces the root-only export map for both source and emitted package metadata. Do not weaken or bypass that assertion.

### 4c. Materials Own Shaders (Critical)

- **Shaders are managed by materials, not by the render pipeline.**
- A material encapsulates: shader source (WGSL), bind group layout, pipeline descriptor, and bind group creation.
- The render pipeline works **through** materials — it asks each material to provide its pipeline and bind groups.
- The renderer never imports shader files directly. It only sees materials.
- This keeps rendering logic generic and makes materials self-contained, swappable units.

### 4c′. Always Use Extensions, Never Hardcode (Critical)

- **Every optional feature MUST be expressed as an extension module.** The three extension surfaces are:
    - glTF loader extensions → `packages/babylon-lite/src/loader-gltf/gltf-ext-*.ts` or `gltf-feature-*.ts` implementing `GltfFeature` (hooks: `preMesh`, `applyMaterial`, `applyMesh`, `applyAsset`). Registered in `load-gltf.ts` as `[needs(json), () => import(...)]` tuples — dynamic-imported only when the asset triggers them.
    - PBR material extensions → `packages/babylon-lite/src/material/pbr/fragments/*-fragment.ts` implementing `PbrExt` (`detect`, `frag`, `writeUbo`, `bind`, `textures`). Registered via `_registerPbrExt(ext)` after dynamic-import from `pbr-renderable.ts`.
    - Standard material extensions → follow the same pattern on the standard material side.
- **Never hardcode feature-specific logic in the core loader or core material builders.** No `if (primitive.extensions?.KHR_...)` in `load-gltf.ts`. No `if (mat.subsurface)` inside the core PBR pipeline. The core walks an opaque feature list; feature modules own their triggers and their code paths.
- **Why:** zero bytes for unused features (tree-shaking + dynamic import), no coupling between core and feature code, new extensions can be added without touching the core. Violating this rule breaks bundle-size ceilings for all scenes.
- **Define extension-only feature bits INSIDE the lazy fragment, not in the shared `pbr-flag-bits.ts`.** A `features2` bit (e.g. `PBR2_CC_UV_TX`) that is set in a fragment's `detect()` and read in its `frag()` is used only within that one lazy fragment module. If you `export const` it from the shared `pbr-flag-bits.ts`, the constant is **retained in the entry/shared chunk** (the lazy fragment chunks import it cross-chunk, so it cannot be tree-shaken) and **every scene's `scene*.js` grows by ~18 bytes per bit — including scenes that never use the feature** (e.g. scene1/BoomBox moved +90 bytes from 5 such bits). Instead, declare the bit as a plain `const` at the top of the fragment file and leave only a **reservation comment** in `pbr-flag-bits.ts` documenting which bit numbers are taken (to prevent collisions). This yields literally 0 KB movement on non-feature scenes. Verified: moving 5 UV-transform bits out of `pbr-flag-bits.ts` returned scene1 to byte-identical vs the pre-feature commit, while feature scenes (scene26 subsurface, scene28 clearcoat) grew as expected.

### 5. Pixel-Perfect Accuracy

- Rendering output must be mathematically and visually identical to Babylon.js.
- No approximations. No "close enough."
- Validated via automated pixel diff against Spector.GPU reference captures.

### 6. Frictionless Portability

- Public API must feel like Babylon.js — a developer ports a standard scene with minimal friction.
- Internal implementation is completely different, but developer experience stays familiar.

### 7. Never hack dumb solution

- Always aim for the long term solution. Never hack a fix

### 8. Y-Orientation Convention (Mandatory)

Babylon Lite uses BJS Y-up UVs throughout the mesh and shader stack (V=1 is top of texture). WebGPU samplers are Y-down (V=0 is row 0 = top of texture in storage). A V-axis conversion is therefore required somewhere on every textured surface. The codebase performs that conversion through exactly **two paths**; do not invent new ones:

1. **Raster upload-flip.** `texture-2d.ts` calls `copyExternalImageToTexture({ flipY: invertY=true })` on image-decoded uploads (PNG/JPG/HTMLImage/Bitmap). The decoded image data is row 0 = top; the upload writes row 0 = bottom into the GPU texture, so subsequent `textureSample(uv)` with V=1=top reads back upright. This is the default for raster `loadTexture2D`.

2. **Material-side V-flip via `invertY`.** Codec-decoded textures (ktx2/basis) store data row 0 = top in the GPU texture (no upload flip) and set `Texture2D.invertY = true`. Standard/PBR pipelines see this flag and emit a UV V-flip in the material shader (`v = 1 - v`, implemented as a `(scaleY, offsetY)` UV uniform in `standard-pipeline.ts`). This works for clamp/repeat/mirror-repeat where UVs land in `[0, 1]`; for clamp-to-edge with UVs outside `[0, 1]` the V-flip is still safe by codebase convention (atlases always stay in `[0, 1]`).

Offscreen render targets are **not** a third path. As of PR #192 they render **upright** (Y-up, no projection flip, `frontFace = "ccw"` throughout) — the old per-RT Y-flip convention (`RenderTargetDescriptor.flipY` / `RenderTargetSignature._flipY`, `viewProj` row-1 negation, `frontFace = "cw"`) has been removed. Downstream sampling of an RT is handled uniformly by the copy-to-texture / post-process vertex shaders' single unconditional UV convention, so there is no per-RT `flipY` field to set or override.

### 8b. Handedness Seams (Mandatory)

Babylon Lite is left-handed by default and right-handed when built with the `babylon-lite-rh` resolve condition (`docs/lite/architecture/61-right-handed-system.md`). Both builds share one source, so left-handed code that ignores the right-handed case breaks it silently:

- Handedness-sensitive code — a pipeline `frontFace`, a left-handed matrix builder, the glTF RH→LH root mirror, anything that assumes +Z forward — imports `_rightHanded` from `"#coordinate-system"` (never by relative path) and handles both cases, preferably as `_rightHanded ? a : b` so the left-handed build folds back to the original bytes.
- A file that needs no seam goes in `HANDEDNESS_EXEMPT` in `tests/lite/unit/handedness-guard.test.ts` with the reason; the test fails on any unlisted file and on stale exemptions.
- A feature that gains right-handed support gets a right-handed twin scene (`"rightHanded": true` in `scene-config.json`, Lite wrapper and Babylon.js reference that only import the source scene), so CI's impact selection re-runs it whenever the source or the engine code it bundles changes.

---

## Target API Shape

```typescript
async function main(): Promise<void> {
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);

    addToScene(scene, await loadGltf(engine, "https://playground.babylonjs.com/scenes/BoomBox.glb"));
    await loadEnvironment(scene, ".../environment.env");

    // Components are plain data — scene is the owner
    const light = createHemisphericLight([0, 1, 0], 0.7);
    addToScene(scene, light);

    const camera = createDefaultCamera(scene);
    camera.alpha += Math.PI;

    // Materials own their renderable builders — no explicit pipeline building
    await registerScene(scene); // builds deferred work, partitions renderables
    await startEngine(engine); // resolves after first frame rendered; renders all registered scenes
}
```

---

## Workflow Directives

### 0. Never Revert Unknown Changes (Critical)

- **Never run `git checkout --`, `git restore`, or `git reset` on files you did not personally modify in this session.**
- If you see unexpected changes in `git diff`, **ask the user** before reverting — those may be the user's uncommitted work.
- Reverting unstaged changes is **destructive and irreversible**. There is no undo.
- Only revert files that you can confirm were modified by your own edits or sub-agents in the current session.

### 0b. Clean Up Before Commit (Mandatory)

- **Before committing, delete ALL temporary/debug files** created during the session: isolated test scenes, debug screenshots, amplified diff images, pixel comparison scripts, Spector JSON captures, and any other artifacts not part of the final deliverable.
- **Remove debug code**: `console.warn`/`console.log` diagnostics, `(window as any).__bjsScene` exposures, and shader debug overrides (e.g. `color = vec4(reflectionColor * 10, 1)`) must be reverted before commit.
- **Run `git status --short`** and verify every untracked file (`??`) belongs in the commit. If it's a temp file, delete it.

### 0c. Agent Test Commands (Strict)

- **Agents MUST NOT run `pnpm test:perf`.** Performance tests are machine-sensitive and reserved for the user / CI; running them from an agent session wastes time and produces unreliable signal.
- **Agents MUST NOT run all scenes unless the user explicitly requests it.** Do not execute `pnpm test`, full `pnpm test:parity`, or unfiltered `pnpm build:bundle-scenes`; CI owns repository-wide scene coverage.
- **Use scoped commands:** run individual parity specs with `pnpm exec playwright test tests/lite/parity/scenes/<spec>.spec.ts`, and filter bundle builds with `pnpm exec tsx scripts/build-bundle-scenes.ts --scenes sceneN,sceneM` after `pnpm build:lib` when runtime bytes may change.
- **The bundle-size baseline is published by CI, not tracked in git.** Everything under `lab/public/bundle/` is generated build output and gitignored — nothing there belongs in a PR. A master-triggered pipeline (`azure-pipelines-bundle-manifest.yml`) measures every scene after each merge and publishes the aggregate manifest to `https://snapshots-cvgtc2eugrd3cgfd.z01.azurefd.net/lite/bundle-baseline/manifest.json`; PR builds and local `pnpm build:bundle-scenes` fetch it from there to compute the delta report. This replaced ~227 tracked per-scene files that were simultaneously the dominant cause of red CI (any merge left every other branch's copy stale) and of merge conflicts (two branches rewriting the same 200 generated files). It is safe because the baseline gates nothing and a missing baseline only skips the advisory delta. **Bundle-size regressions are still gated by the `scene-config.json` ceilings**, which `pnpm build:bundle-scenes` enforces byte-exactly and which no automation may raise.
- **Changes confined to tests, docs, lab UI, thumbnails, or static assets do not require scene bundle or parity runs** unless the user explicitly asks. Use focused unit tests and static checks instead.
- **Lab-only UI changes do not require parity/test suites.** When a task only changes the lab UI or static lab presentation, do not run parity or other test suites unless explicitly requested; use lightweight static inspection or a lab build only if validation is needed.
- **Keep final validation scoped too.** Run only the unit tests, filtered bundles, and parity specs affected by the change. Do not add an all-scene "final guardrail"; CI supplies that signal.
- If perf validation is needed, ask the user to run `pnpm test:perf` locally.

### 0d. Lite Work and Compat Work

- **Working on Lite? Focus on Lite.** A Lite change does not need to expose its new behaviour through `@babylonjs/lite-compat`. The compat maintenance workflow (`.github/copilot/skills/update-compat-layer.md`) reconciles compat with Lite and Babylon.js changes.
- **Working on compat? Focus on compat.** Compat work, including that maintenance workflow, may make the small Lite changes compat needs. Those Lite changes still follow the rest of this guidance (tree-shaking, bundle-size ceilings).
- **A Lite change keeps what compat already supports working.** It stays responsible for the compat regressions it causes, whether CI or a reviewer finds them: preserve the behaviour in Lite where possible, otherwise include the smallest compat adapter fix that restores it.
- **New compat coverage and existing compat gaps go to an issue, not the Lite PR.** Reviewers ask for such an issue instead of requesting that coverage on the PR. File it with the Compat API request template (`.github/ISSUE_TEMPLATE/compat-api-request.yml`), which adds the `compat` label. Filing only routes it: a maintainer with triage-or-higher permission reviews it and applies `agent-approved` to authorize the automation, as described in [Automated maintenance](packages/babylon-lite-compat/CONTRIBUTING.md#automated-maintenance).

### 1. Live Inspection Tooling (Zero Guesswork)

- Use the **Spector.GPU** MCP tools (`spector-gpu-navigate`, `spector-gpu-capture`, `spector-gpu-get_resource`, etc.) to capture reference frames from Babylon.js (WebGPU mode).
- Extract: buffer data, pipeline states, matrix math, shader outputs.
- **All screenshots / visual captures shared in a request MUST be encoded as JPG at low-enough quality to stay well under the 5 MB per-request limit.** PNG captures routinely exceed it. Use quality ≤ 60 (e.g. `magick screenshot.png -quality 60 screenshot.jpg` or equivalent) and verify the file is under 1 MB before attaching. If it is still too large, reduce quality further (try 40, then 25) until it fits.
- The parity harness runs Babylon.js (iframe oracle) side-by-side with Babylon Lite.
- **Zero guesswork** — every rendering decision is validated against captured GPU state.
- **ALWAYS capture and compare with Spector before making rendering changes.**
    - Capture BOTH the reference scene AND our scene.
    - Compare: shaders, pipeline configs, uniform buffer contents, texture formats/sizes, draw call order.
    - Never guess pixel values, color formulas, or material parameters. Extract them from the captures.

### 1b. Debugging Pixel Diffs — Isolate Before Analyzing (Mandatory)

When a parity diff exists on specific meshes:

1. **Identify the mesh** — use BJS picking (`scene.pick(x, y)`) on the hotspot pixel to get the mesh name and material.
2. **Create a minimal isolated scene** — render ONLY the offending mesh(es) in both BJS and Lite with a black background. This eliminates occlusion, blending, and sorting noise.
3. **Capture both with Spector** — with only 1-2 draw calls, you can directly compare UBO data, shader source, and texture bindings without searching through hundreds of commands.
4. **Compare buffer values** — use `spector-gpu-get_resource` to read the exact float values in each UBO (world matrix, material uniforms, light data) and diff them between engines.
5. **Compare shaders** — extract the fragment shader from both captures and diff the key statements (lighting equation, reflection computation, alpha handling).
6. **Fix and verify** — make the fix, re-run the isolated scene to confirm the specific mesh now matches, then run the full parity test.

### 1c. glTF Loader Parity Root-Causes (Recurring)

Hard-won gotchas that have each caused multiple parity failures. Check these first when a glTF scene renders black, garbled, exploded, or mis-coloured:

- **Interleaved vertex attributes must honor `bufferView.byteStride`.** `resolveAccessor` reads a _tight_ typed-array view and ignores stride. Any feature that calls it on a strided source reads padding / a neighbouring attribute and corrupts the result. Each attribute family needs its own de-stride: skinned rigs interleave `JOINTS_0`/`WEIGHTS_0` (mis-read → exploded or mis-posed mesh — see `gltf-feature-skeleton.ts`); `COLOR_0` is often interleaved _and_ normalized `UNSIGNED_BYTE`/VEC4 (mis-read → rainbow garbage — see `resolveColorVec3` in `gltf-interleave.ts`). The tight path de-strides via `gltf-interleave.ts`; mirror its handling for any new attribute consumer.
- **A primitive without `NORMAL` needs generated normals on _every_ path.** The tight loader calls `computeSmoothNormals`; the interleaved path previously zero-filled, yielding `normalize(0)` = NaN → pure-black lit fragments (material-less skinned meshes hit this). Always synthesize normals, never zero-fill. **But the glTF spec requires no-`NORMAL` primitives to be _flat_-shaded** (one normal per face), which BJS does — so Lite sets `MSH_FLAT_NORMAL` and derives the face normal per-fragment from `dpdx/dpdy(worldPos)` (oriented to the viewer) instead of interpolating the smooth normal. The WGSL lives in lazily-imported `flat-normal-wgsl.ts` (zero bytes for normal-having scenes).
- **Vertex color is `float32x4` (RGBA), not RGB.** glTF `COLOR_0` alpha modulates the fragment alpha (vertex-color-driven alpha blending / alpha-clip), so the rgb multiplies base color **and** `alpha *= vColor.a` is threaded before the alpha-test discard. VEC3 sources get `a = 1`. This matches the engine's existing vec4 convention for procedural/node/shader meshes.
- **`KHR_animation_pointer` material-factor targets need their UBO slot to pre-exist.** Material flags (e.g. `PBR2_HAS_BASE_COLOR_FACTOR`, `PBR_HAS_EMISSIVE_COLOR`) are computed at first render from `!!mat.field`. Seed the animated field during load (before first render) or the pointer animates nothing. `emissiveColor` is stored pre-multiplied (`factor × strength`); keep factor and strength separate so either pointer can recombine.

### 1d. Parity-Harness Gotchas — BJS Image Processing & Loading Overlay (Mandatory)

- **Match `loadEnvironment`'s image processing in the BJS reference scene.** `loadEnvironment` enables tone mapping and sets `exposure = 0.8`, `contrast = 1.2` (mirroring BJS `createDefaultEnvironment`). A flat-`clearColor` BJS scene that skips `createDefaultEnvironment` leaves all three at their defaults (tone mapping OFF, 1.0/1.0) — a non-linear mismatch that silently inflates MAD on every IBL-lit model (the dominant residual, ~10-50% darker mid-tones). Set **all three** in the BJS scene: `scene.imageProcessingConfiguration.exposure = 0.8; contrast = 1.2; toneMappingEnabled = true;`. (Tone mapping was the single biggest parity lever on the cx20 scene batch — it dropped multiple scenes from MAD ~1.5 to ~0.01.)
- **BJS loading overlay leaks into canvas screenshots.** `page.locator("canvas").screenshot()` captures whatever HTML composites over the canvas box, **including Babylon's `babylonjsLoadingDiv` spinner**. A still-fading overlay darkens the whole frame by a scene-dependent amount and inflates MAD (worst on heavy scenes). In BJS reference scenes that import `@babylonjs/core/Loading/loadingScreen` (a required side-effect for some assets), no-op the overlay right after engine init: `engine.displayLoadingUI = function () {};`.
- **Use the same flat `clearColor` in both engines** for IBL-only test scenes (a buffer clear is pixel-identical across BJS/Lite, unlike a skybox whose projected geometry diverges at arbitrary framings) so the full-image compare passes with no background masking.

### 2. Iterative Scene-Based Evolution

- Engine is built progressively, one reference scene at a time.
- Each scene adds capability; all previous scenes must remain pixel-perfect (regression).
- **Scene 1**: `playground.babylonjs.com/full.html?webgpu=1#QCU8DJ#800` (BoomBox + default env)
- **Before adding or fixing a scene, you MUST study existing scenes first:**
    1. **Read the BJS scene code** (`bjs-sceneN.ts`) to understand exactly which BJS APIs are used (e.g. `createDefaultEnvironment()`, `PBRMaterial`, `CubeTexture`, etc.).
    2. **Find existing Lite scenes that use the same BJS features.** Search all `lab/lite/src/lite/scene*.ts` files for similar patterns (DDS skybox, environment loading, material types, camera setup, etc.).
    3. **Reuse their implementation patterns.** If scene14 already loads a DDS cube skybox, scene20 should use the same `buildDdsSkyboxRenderable` approach — not reinvent a flat-color approximation. If scene7 already handles animated glTF with `seekTime`, copy that pattern.
    4. **Use Spector.GPU captures** to compare BJS and Lite shader pipelines side-by-side. Never guess what a BJS shader does — extract and read the actual WGSL from the capture.
- **When adding a new scene, you MUST:**
    1. Create `lab/lite/sceneN.html` + `lab/lite/src/lite/sceneN.ts`
    2. Add the entry to `lab/vite.config.ts` rollup inputs
    3. Add a Playwright parity test in `tests/lite/parity/scenes/sceneN-*.spec.ts`
    4. Add a reference screenshot to `reference/lite/sceneN-*/babylon-ref-golden.png`
    5. Save a downscaled JPG thumbnail (≤720p, e.g. 1280×720) of the golden to `lab/public/thumbnails/sceneN.jpg`
    6. Add a card to `lab/index.html` (the scene gallery)
    7. Add a bundle-size ceiling test in `tests/lite/parity/bundle-size.spec.ts`
    8. Add an entry to `scene-config.json` with `id`, `slug`, `name`, and `maxMad`
    9. **Never change a bundle-size ceiling without explicit user approval.** If a ceiling is exceeded, report the numbers and ask the user before raising the limit.

### 2b. Reference Image Convention (Mandatory)

- **All golden and test images live under `reference/lite/sceneN-<slug>/`** — never in `tests/lite/` or anywhere else.
- **Golden reference:** `babylon-ref-golden.png` (every scene, no exceptions).
- **Test actual output:** `test-actual.png` (written by the parity test).
- **Live reference (optional):** `live-ref.png` (captured at test time from Babylon.js; falls back to golden if capture fails).
- **Thumbnail:** A downscaled JPG of the golden lives at `lab/public/thumbnails/sceneN.jpg` — see **§2b″ Thumbnail Convention**.
- Parity specs define `REFERENCE_DIR = path.resolve(__dirname, '../../../../reference/lite/sceneN-<slug>')` and resolve all images relative to it.

### 2b″. Thumbnail Convention (Mandatory)

Gallery thumbnails are presentation assets for the lab/pages cards — **not** parity ground truth. The lossless PNGs under `reference/lite/**` are reserved for pixel-diffing and must never be served to cards.

- **Format:** JPG only. **Never commit a PNG to `lab/public/thumbnails/`.**
- **Resolution:** exactly **1280×720** (720p). This is "far enough" for how cards display them and keeps the repo lean. Cover-crop (center, fill, crop overflow) rather than letterbox — gallery cards are 16:9 `object-fit: cover`, so anything taller/wider is cropped at render time anyway. Quality ≈ 78 (raise selectively only if a flat/dark image shows banding; keep files well under ~250 KB).
- **Naming:** `sceneN.jpg` for scenes, `demo-<slug>.jpg` for demos.
- **Source:** scene thumbnails are a downscaled JPG of that scene's `babylon-ref-golden.png`; demo thumbnails are a JPG of a representative in-app screenshot.
- **Cards load thumbnails, not reference images.** Both the scene gallery and the demo gallery `<img src>` point at `/lite/thumbnails/…jpg` and hide on error (`onerror`). Do **not** point cards at `reference/lite/**` or `test-actual.png`.
- **Every static-server MIME map must map `.jpg`/`.jpeg`** (`lab/vite.config.ts`, `scripts/bundle-scenes-core.ts`, `scripts/coverage-scene.ts`, `scripts/test-scenes-quick.ts`). Adding a new server? Add the JPEG MIME entries.
- This convention is distinct from the **request-shared screenshots** rule in §1 (JPG, quality ≤ 60, < 1 MB) which governs images attached to a chat turn, not committed thumbnails.

### 2b′. Scene Config — MAD Thresholds (Mandatory)

- **`scene-config.json`** at the repo root is the single source of truth for all per-scene MAD ceilings.
- Each entry has: `id`, `slug`, `name`, `maxMad` (full-image ceiling), and optionally `maxRegionMad` (region-only ceiling).
- **Parity tests** read thresholds via `getSceneConfig(id)` from `tests/lite/parity/compare-utils.ts` — no hardcoded MAD values in test files.
- **Lab parity tab** fetches `/scene-config.json` at runtime and uses per-scene `maxMad` for pass/fail coloring.
- **When adding a new scene**, add its entry to `scene-config.json` with an appropriate `maxMad`.
- **Never raise a scene's `maxMad` without explicit user approval.** If a parity test fails, fix the rendering — don't loosen the threshold.

### 2c. Animated Scene Golden References (Mandatory)

- **Animated scenes use `?seekTime=` to freeze at a deterministic pose.** Both the BJS reference HTML and the Lite scene must support `?seekTime=` (seek to `seekTime * 60` frames, freeze, set `canvas.dataset.animationFrozen = 'true'`).
- **The golden is captured ONCE from BJS** (manually or via a one-off script) with the desired `seekTime`, then committed as `babylon-ref-golden.png`. It is never regenerated at test time.
- **Parity tests compare Lite against the golden only** — they do NOT open a BJS page. The test loads `sceneN.html?seekTime=X`, waits for `animationFrozen`, screenshots, and compares against the golden.
- **No parity test may open a BJS reference page at runtime.** Goldens are the ground truth. Only regenerate them when the user explicitly asks.

### 3. Test-Driven Stability

- Every module gets unit tests + integration tests driven by the parity harness.
- Babylon Lite must remain provably stable as it evolves.

### 4. Documentation-Driven Architecture (The "One-Shot" Rule)

- Generate exhaustive architectural documentation **first**, before code.
- Docs contain: complete API signatures, data structures, shader logic outlines, pipeline configs.
- Must be so rigorous that if all source code were deleted, an LLM could regenerate it perfectly in one shot from the docs alone.
- Docs are the formal specification; code is the implementation of the spec.

### 5. Context Preservation (Anti-Amnesia)

- **Every time** context is compacted or a new session starts:
    1. Re-read this file (`GUIDANCE.md`)
    2. Re-read the plan (`plan.md` in session state)
    3. Re-read the scene spec (`files/scene1-spec.md` in session state)
- These instructions are immutable. They always take priority.

### 6. Code Quality: ESLint + Prettier (Mandatory)

- **All code you write must pass ESLint and Prettier before being considered done.**
- ESLint config: `eslint.config.mjs` (flat config). Prettier config: `.prettierrc`.
- Prettier settings: 4-space tabs, 180 print width, trailing commas (es5), auto line endings.
- **Key ESLint rules enforced:**
    - Formatting is checked separately by `pnpm format:check:code` and the CI Prettier step; `eslint-config-prettier` disables conflicting lint rules.
    - `@typescript-eslint/no-floating-promises: error` — all promises must be awaited, caught, or explicitly voided.
    - `@typescript-eslint/consistent-type-imports: error` — use `import type` for type-only imports.
    - `@typescript-eslint/await-thenable: error` — don't await non-Promise values.
    - `no-console: error` — only `console.warn`, `console.error`, `console.time`, `console.timeEnd`, `console.trace` allowed.
    - `curly: error` — always use braces for control flow.
- **Commands:**
    - `pnpm run lint` — runs Prettier's code check, ESLint, and `tsc --noEmit` (full check).
    - `pnpm run lint:fix` — run Prettier's code formatter, then auto-fix ESLint issues.
    - `pnpm run format:code` / `pnpm run format:check:code` — format/check maintained code, including GL and compat tests and playground source, while excluding generated/vendor output.
    - `pnpm run format` / `pnpm run format:check` — retain the broader source/config/documentation formatting commands for explicit use.
- **After every code change, run `pnpm run lint:fix` to auto-format, then verify with `pnpm run lint`.**

### 7. Bundle Size Analysis (analyze-bundle)

- **`pnpm run analyze-bundle <sceneN>`** — builds a single scene with `rollup-plugin-visualizer` and prints a per-chunk, per-module size breakdown (rendered bytes + gzip).
- Script: `scripts/analyze-bundle.ts`. Also writes an interactive treemap to `/tmp/<scene>-bundle-stats.html`.
- **Use this tool whenever investigating bundle size regressions or exploring reduction opportunities.**
- Example: `pnpm run analyze-bundle scene7`

### 7b. Lab Bundle Files Panel (per-export tokens)

- After `pnpm build:bundle-scenes`, the lab's **Bundle** tab exposes a **📄 Files** button on every scene card that opens a per-scene breakdown of every chunk, every module, and every **exported symbol (token chip)** that survived tree-shaking, annotated with runtime-loaded vs built-but-not-fetched.
- Backing data lives in `lab/public/bundle/bundle-info/<scene>.json` (full module + export list) and the per-scene `lab/public/bundle/manifest/<scene>.json` (runtime-fetched chunk set per scene).
- **When tasked with reducing bundle size, you MUST consult the bundle files data before proposing changes.** Compare the exported tokens retained for a scene against what the scene's `.ts` file actually imports:
    - Tokens that survive tree-shaking but aren't needed by the scene's features reveal unconditional imports, side-effectful modules, or missing feature gates — these are the real optimization targets.
    - Runtime-loaded chunks whose functionality the scene has explicitly opted out of (e.g. `background-renderable` despite `skipSkybox+skipGround`, `skeleton-*` for a non-skinned GLB) indicate conditional dynamic imports that are missing.
    - Duplicate exports appearing in multiple chunks indicate re-exports or accidental duplication worth collapsing.
- Read the JSON directly (e.g. `lab/public/bundle/bundle-info/scene12.json`) for scriptable analysis; use the lab UI for interactive exploration.

---

## Babylon.js Reference Repository

- Location: `D:\Repos\Babylon.js`
- Use for understanding internal math and algorithms — never for copying code.
- Key paths:
    - WebGPU engine: `packages/dev/core/src/Engines/webgpuEngine.ts`
    - PBR material: `packages/dev/core/src/Materials/PBR/`
    - PBR shaders: `packages/dev/core/src/Shaders/pbr.vertex.fx`, `pbr.fragment.fx`
    - WGSL shader includes: `packages/dev/core/src/ShadersWGSL/ShadersInclude/`
    - Scene helpers: `packages/dev/core/src/Helpers/sceneHelpers.ts`
    - Environment helper: `packages/dev/core/src/Helpers/environmentHelper.ts`
    - glTF loader: `packages/dev/loaders/src/glTF/2.0/glTFLoader.ts`
    - Env texture loader: `packages/dev/core/src/Materials/Textures/Loaders/envTextureLoader.ts`

---

## Design Philosophy: Slim, Not Dumb

For any feature, we follow this process:

1. **Capture** — Use Spector.GPU to extract the exact GPU state Babylon.js produces.
2. **Understand** — Read Babylon.js source to understand the mathematical algorithm (not the implementation).
3. **Specify** — Write the one-shot doc describing our minimal implementation.
4. **Implement** — Write the smallest possible code that produces identical output.
5. **Validate** — Pixel-diff against the Spector reference capture.

We never ask "how does Babylon.js implement this?" — we ask "what math produces these pixels?"
Then we write that math in the cleanest, most direct WGSL/TypeScript possible.

**Example**: Babylon's PBR fragment shader is 1,373 lines because it handles every possible feature.
For Scene 1 (BoomBox), the active math is ~150 lines of WGSL:

- GGX normal distribution
- Smith-GGX geometry function
- Schlick Fresnel
- IBL cubemap sampling (split-sum)
- Hemispheric light contribution
- Tangent-space normal mapping
- Emissive additive term

---

## One-Shot Documentation Template

Every module gets a doc in `docs/lite/architecture/` using this format:

```
# Module: [name]
> Package path: `packages/babylon-lite/src/[name]/`

## Purpose
## Public API Surface (types, functions, constants — full signatures)
## Internal Architecture (data structures, memory layouts)
## Pipeline Configuration (vertex/fragment stages, bind groups, depth/stencil)
## Shader Logic (WGSL outline or pseudocode with exact math)
## State Machine / Lifecycle
## Babylon.js Equivalence Map
## Dependencies
## Test Specification
## File Manifest
```

The documentation must be complete enough that deleting all source code and
regenerating from docs alone produces a working, pixel-identical engine.
