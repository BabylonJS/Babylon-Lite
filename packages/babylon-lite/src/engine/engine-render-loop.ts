import type { EngineContext } from "./engine.js";
import { _installEngineRenderLoopHooks, startEngine, stopEngine } from "./engine.js";

type FrameCallback = (deltaMs: number) => void;

interface RenderLoopState {
    callbacks: FrameCallback[];
    started?: { render: EngineContext["_renderFn"]; firstFrame: Promise<void>; owned: boolean };
}

let loops: WeakMap<EngineContext, RenderLoopState> | undefined;

function dispatch(engine: EngineContext, deltaMs: number): void {
    const callbacks = loops!.get(engine)?.callbacks;
    if (callbacks) {
        for (const cb of callbacks) {
            cb(deltaMs);
        }
    }
}

function adopt(engine: EngineContext): Promise<void> | undefined {
    const active = loops!.get(engine)?.started;
    if (active?.render && active.render === engine._renderFn) {
        active.owned = false;
        return active.firstFrame;
    }
}

/**
 * Run `cb` once before each engine frame, with the frame delta in milliseconds.
 * Registers by identity and starts the rAF loop if stopped. Returns immediately;
 * `await startEngine(engine)` also takes explicit ownership of that loop.
 */
export function runRenderLoop(engine: EngineContext, cb: (deltaMs: number) => void): void {
    if (!loops) {
        loops = new WeakMap();
        _installEngineRenderLoopHooks(dispatch, adopt);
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
