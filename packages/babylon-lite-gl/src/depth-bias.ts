import { onContextRestored } from "./context.js";
import type { GLEngineContext } from "./context.js";

interface DepthBiasState {
    factor: number;
    units: number;
    appliedFactor: number;
    appliedUnits: number;
    /** -1 unknown, 0 disabled, 1 enabled. */
    appliedEnabled: number;
}

// Allocated on first use, keyed weakly so it never extends engine lifetime and
// consumers that never import this module carry no depth-bias state or code.
let _states: WeakMap<GLEngineContext, DepthBiasState> | null = null;

/**
 * Set the polygon depth offset for subsequent draws — the lite-gl equivalent of
 * Babylon.js `material.zOffset` (`factor`) and `material.zOffsetUnits` (`units`).
 * Enables `POLYGON_OFFSET_FILL` when either value is non-zero and disables it
 * when both are zero. Applied immediately (it is independent of the deferred
 * blend / depth / stencil state); repeated values are elided.
 *
 * @param engine - The engine.
 * @param factor - Slope-scaled offset (`gl.polygonOffset` factor).
 * @param units - Constant offset in depth-resolution units (`gl.polygonOffset` units).
 */
export function setDepthBias(engine: GLEngineContext, factor: number, units: number): void {
    if (engine._disposed) {
        return;
    }
    const state = getOrCreateState(engine);
    state.factor = factor;
    state.units = units;
    applyState(engine, state);
}

function getOrCreateState(engine: GLEngineContext): DepthBiasState {
    let states = _states;
    if (!states) {
        states = _states = new WeakMap();
    }
    const state = states.get(engine);
    if (state) {
        return state;
    }
    const created: DepthBiasState = { factor: 0, units: 0, appliedFactor: NaN, appliedUnits: NaN, appliedEnabled: -1 };
    states.set(engine, created);
    // NaN never equals a requested value, so the next enabled apply always
    // reissues polygonOffset even if a disabled apply has made the state known.
    const invalidate = (): void => {
        created.appliedEnabled = -1;
        created.appliedFactor = created.appliedUnits = NaN;
    };
    (engine._stateCacheInvalidators ??= []).push(invalidate);
    // Invalidate on loss, not on restore: an app restore listener registered
    // before this one must reach GL even when it reapplies the same values.
    // State is created once per engine, so no duplicate-registration check.
    engine._onLost.push(invalidate);
    onContextRestored(engine, () => applyState(engine, created));
    return created;
}

function applyState(engine: GLEngineContext, state: DepthBiasState): void {
    if (engine._isLost || engine._disposed) {
        return;
    }
    const gl = engine.gl;
    const enabled = state.factor !== 0 || state.units !== 0 ? 1 : 0;
    if (state.appliedEnabled !== enabled) {
        if (enabled) {
            gl.enable(gl.POLYGON_OFFSET_FILL);
        } else {
            gl.disable(gl.POLYGON_OFFSET_FILL);
        }
        state.appliedEnabled = enabled;
    }
    if (enabled && (state.appliedFactor !== state.factor || state.appliedUnits !== state.units)) {
        gl.polygonOffset(state.factor, state.units);
        state.appliedFactor = state.factor;
        state.appliedUnits = state.units;
    }
}
