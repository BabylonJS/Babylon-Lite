# Module: Lite-GL Depth Bias

> Package path: `packages/babylon-lite-gl/src/depth-bias.ts`

## Purpose

Provide the WebGL2 polygon depth offset that Babylon.js exposes as `material.zOffset` and `material.zOffsetUnits`, so coplanar or nearly coplanar overlays (decals, layered shells) win the depth test without moving their geometry. The module uses the function-based engine-first API, owns its state per context, survives context loss, and is imported only by consumers that use the feature.

## Public API Surface

```typescript
/** Set the slope-scaled (`factor`) and constant (`units`) depth offset for subsequent draws. Cached and context-loss safe. */
export function setDepthBias(engine: GLEngineContext, factor: number, units: number): void;
```

The function is explicitly re-exported from the package root and is a backend-neutral `GLOps` member ([04-backend-family.md](04-backend-family.md)). No engine create option is added: importing the standalone function is the feature gate.

## Internal Architecture

The module follows the alpha-to-coverage optional-state pattern ([01-alpha-to-coverage.md](01-alpha-to-coverage.md)). It owns a lazy `WeakMap<GLEngineContext, DepthBiasState>`; module import allocates nothing. Each state record holds the requested `factor` / `units`, the values last applied to the live context, and whether `POLYGON_OFFSET_FILL` is known to be enabled, disabled or unknown.

`setDepthBias` stores the request and applies it immediately:

- `POLYGON_OFFSET_FILL` is enabled when either value is non-zero and disabled when both are zero; an unchanged capability state issues no call.
- `gl.polygonOffset(factor, units)` is issued only while enabled and only when the values differ from the applied ones.

Lost/disposed contexts receive no GL call. A lost context retains the request. The first state allocation appends an invalidator to the engine's `webglcontextlost` callbacks (state is created once per engine, so it skips `onContextLost`'s duplicate check) and registers an `onContextRestored` callback that reapplies the request. Invalidating on loss rather than on restore matters for app restore listeners registered before the first `setDepthBias`: they run first, and a call that reapplies the same values there must still reach GL. The first state allocation also appends a callback to the engine's lazily allocated `_stateCacheInvalidators`, so `wipeGLStateCache` makes the next setter reissue the capability and offset instead of trusting stale state.

The state is independent of the deferred blend / depth / stencil state in `GLState`: no other Lite-GL module touches polygon offset, so it stays in the optional module rather than the always-present state dispatcher. Apps reset it with `setDepthBias(engine, 0, 0)` after the biased draws.

## State Machine / Lifecycle

```text
unseen engine (no bias)
    -> set(0, -2)   -> gl.enable(POLYGON_OFFSET_FILL), gl.polygonOffset(0, -2)
    -> set(0, -2)   -> no-op
    -> set(0, -1)   -> gl.polygonOffset(0, -1)
    -> context lost -> applied state unknown, no GL calls, request retained
    -> context restored -> capability and offset reapplied (by the first setter in an earlier app listener, or by the module's own callback)
    -> host wipeGLStateCache -> applied state unknown; next setter reapplies
    -> set(0, 0)    -> gl.disable(POLYGON_OFFSET_FILL)
    -> dispose      -> subsequent setters are no-ops
```

## Babylon.js Equivalence Map

| Babylon.js                                                  | Lite-GL                               |
| ----------------------------------------------------------- | ------------------------------------- |
| `material.zOffset`                                          | `factor` of `setDepthBias`            |
| `material.zOffsetUnits`                                     | `units` of `setDepthBias`             |
| `engine.setZOffset` / `setZOffsetUnits` (per material bind) | `setDepthBias(engine, factor, units)` |
| `gl.POLYGON_OFFSET_FILL`                                    | same WebGL2 capability                |

## Dependencies

- `GLEngineContext` (type).
- `onContextRestored` from the core context module, and the engine's internal `_onLost` callback list.
- WebGL2 core; no extension and no external dependency.

## Test Specification

1. `tests/gl/unit/depth-bias.test.ts` asserts that polygon offset is enabled only while a bias is set, that repeats are elided, and that a zero bias disables it.
2. The same tests assert reapplication after `wipeGLStateCache` and after context restoration, no GL calls while lost, no-ops after disposal, and that an app restore listener registered before the first `setDepthBias` reaches GL when it reapplies the same values.
3. `tests/gl/build/bundle-size.test.ts` asserts that a core engine/effect/mesh/state/texture bundle contains no polygon-offset code and caps the module's added bytes.
4. GL Scene 18 (`gl-depth-bias-anisotropy`) draws decals coplanar with two receding strips (slope + constant bias) and a stripe coplanar with a flat card (constant-only bias) under depth func `LESS`, so they are visible only through the bias. It is compared against a ThinEngine `zOffset` / `zOffsetUnits` golden with the standard full-image MAD gate and also runs in the GL perf suite.

## File Manifest

- `packages/babylon-lite-gl/src/depth-bias.ts` — complete optional implementation.
- `packages/babylon-lite-gl/src/family.ts` — `GLOps` member.
- `packages/babylon-lite-gl/src/index.ts` — explicit named export.
- `tests/gl/unit/depth-bias.test.ts`, `tests/gl/build/bundle-size.test.ts` — tests.
- `lab/gl/src/{scene18,babylon-ref-scene18}.ts`, `lab/gl/src/_shared/depth-bias-anisotropy-content.ts` plus HTML/config/reference assets — visual parity and perf scene (shared with `setTextureAnisotropy`).
