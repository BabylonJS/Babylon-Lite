import type { EngineContext } from "./engine.js";
import { _installEngineFrameCallbacks, _startEngineLoop, stopEngine } from "./engine.js";

type FrameCallback = (deltaMs: number) => void;

let callbacksByEngine: WeakMap<EngineContext, FrameCallback[]> | undefined;

function dispatch(engine: EngineContext, deltaMs: number): void {
    const callbacks = callbacksByEngine?.get(engine);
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

/**
 * Run `cb` once before each engine frame, with the frame delta in milliseconds.
 * Registers by identity and starts the rAF loop if stopped. Returns immediately;
 * `await startEngine(engine)` also takes explicit ownership of that loop.
 * A throwing callback is reported without interrupting the remaining callbacks or frame.
 */
export function runRenderLoop(engine: EngineContext, cb: (deltaMs: number) => void): void {
    if (!callbacksByEngine) {
        callbacksByEngine = new WeakMap();
        _installEngineFrameCallbacks(dispatch);
    }
    const callbacks = callbacksByEngine.get(engine);
    if (!callbacks?.includes(cb)) {
        callbacksByEngine.set(engine, callbacks ? [...callbacks, cb] : [cb]);
    }
    if (!engine._loop) {
        _startEngineLoop(engine)._callbackOwned = true;
    }
}

/**
 * Unregister `cb`, or all callbacks if omitted. When none remain, stop the
 * scheduled loop only if it was started by `runRenderLoop` and not later adopted.
 * Device-loss recovery preserves that ownership.
 */
export function stopRenderLoop(engine: EngineContext, cb?: (deltaMs: number) => void): void {
    const callbacks = callbacksByEngine?.get(engine);
    if (!callbacks || (cb && !callbacks.includes(cb))) {
        return;
    }
    const remaining = cb && callbacks.filter((callback) => callback !== cb);
    if (remaining && remaining.length) {
        callbacksByEngine!.set(engine, remaining);
    } else {
        callbacksByEngine!.delete(engine);
        if (engine._loop?._callbackOwned) {
            stopEngine(engine);
        }
    }
}
