import type { EngineContext } from "./engine.js";
import { _installEngineRenderLoopHooks, startEngine, stopEngine } from "./engine.js";

type FrameCallback = (deltaMs: number) => void;

interface RenderLoopState {
    callbacks: FrameCallback[];
    started?: { render: EngineContext["_renderFn"]; firstFrame: Promise<void>; owned: boolean };
}

let loops: WeakMap<EngineContext, RenderLoopState> | undefined;

function dispatch(engine: EngineContext, deltaMs: number): void {
    const callbacks = loops?.get(engine)?.callbacks;
    if (callbacks) {
        for (const cb of callbacks) {
            try {
                cb(deltaMs);
            } catch (error) {
                console.error("runRenderLoop: callback threw.", error);
            }
        }
    }
}

function adopt(engine: EngineContext): Promise<void> | undefined {
    const active = loops?.get(engine)?.started;
    if (active?.render && active.render === engine._renderFn) {
        active.owned = false;
        return engine._startLoop?.() ?? active.firstFrame;
    }
    return engine._startLoop?.();
}

/** @internal Install the shared callback and adoption seams for opt-in loop features. */
export function _enableRenderLoopHooks(): void {
    _installEngineRenderLoopHooks(dispatch, adopt);
}

/** @internal Keep callback-loop ownership paired to the suspended callback. */
export function _replaceRenderLoopCallback(engine: EngineContext, render: NonNullable<EngineContext["_renderFn"]>): void {
    const active = loops?.get(engine)?.started;
    if (active && active.render === engine._renderFn) {
        active.render = render;
    }
}

/** @internal Capture callback-loop ownership before device recovery stops the current rAF. */
export function _captureRenderLoopRestart(engine: EngineContext): (() => Promise<void> | undefined) | undefined {
    const state = loops?.get(engine);
    const active = state?.started;
    if (!state || !active?.render || active.render !== engine._renderFn) {
        return;
    }
    return () => {
        if (engine._renderFn || (active.owned && !state.callbacks.length)) {
            return;
        }
        const firstFrame = startEngine(engine);
        state.started = { render: engine._renderFn, firstFrame, owned: active.owned };
        return firstFrame;
    };
}

/**
 * Run `cb` once before each engine frame, with the frame delta in milliseconds.
 * Registers by identity and starts the rAF loop if stopped. Returns immediately;
 * `await startEngine(engine)` also takes explicit ownership of that loop.
 * A throwing callback is reported without interrupting the remaining callbacks or frame.
 */
export function runRenderLoop(engine: EngineContext, cb: (deltaMs: number) => void): void {
    if (!loops) {
        loops = new WeakMap();
        _enableRenderLoopHooks();
    }
    let state = loops.get(engine);
    if (!state) {
        state = { callbacks: [] };
        loops.set(engine, state);
    }
    if (!state.callbacks.includes(cb)) {
        state.callbacks = [...state.callbacks, cb];
    }
    if (!engine._renderFn) {
        const firstFrame = startEngine(engine);
        state.started = { render: engine._renderFn, firstFrame, owned: true };
        void firstFrame.catch((error: unknown) => console.error("runRenderLoop: could not start engine.", error));
    }
}

/**
 * Unregister `cb`, or all callbacks if omitted. When none remain, stop the
 * scheduled loop only if it was started by `runRenderLoop` and not later adopted.
 * Device-loss recovery preserves that ownership.
 */
export function stopRenderLoop(engine: EngineContext, cb?: (deltaMs: number) => void): void {
    const state = loops?.get(engine);
    if (!state) {
        return;
    }
    if (cb && !state.callbacks.includes(cb)) {
        return;
    }
    state.callbacks = cb ? state.callbacks.filter((callback) => callback !== cb) : [];
    if (state.callbacks.length === 0) {
        if (state.started?.owned && state.started.render === engine._renderFn) {
            stopEngine(engine);
        }
        // Keep an adopted loop's first-frame promise available to explicit starters.
        if (!state.started || state.started.render !== engine._renderFn) {
            loops!.delete(engine);
        }
    }
}
