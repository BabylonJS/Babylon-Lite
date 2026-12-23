import type { EngineContext } from "./engine.js";

/** Receives a WebGPU validation, out-of-memory or internal error that no error scope caught. */
export type EngineGpuErrorCallback = (error: GPUError) => void;

/** Receives the loss of the engine's device. `info.reason` is `"destroyed"` after `disposeEngine` (or a forced test loss). */
export type EngineDeviceLostCallback = (info: GPUDeviceLostInfo) => void;

/** @internal Listener registry installed on the first subscription. */
export interface EngineGpuEvents {
    /** @internal */
    readonly _errors: Set<EngineGpuErrorCallback>;
    /** @internal */
    readonly _lost: Set<EngineDeviceLostCallback>;
    /** @internal Device the listeners are attached to. */
    _device: GPUDevice | null;
    /** @internal */
    readonly _onError: (event: Event) => void;
}

function attach(engine: EngineContext): void {
    const events = engine._gpuEvents!;
    const device = engine._device;
    if (events._device === device) {
        return;
    }
    events._device?.removeEventListener("uncapturederror", events._onError);
    events._device = device;
    device.addEventListener("uncapturederror", events._onError);
    void device.lost.then((info) => {
        // A replaced device (device-lost recovery) reports through its own subscription.
        if (events._device !== device) {
            return;
        }
        for (const callback of events._lost) {
            callback(info);
        }
    });
}

function eventsFor(engine: EngineContext): EngineGpuEvents {
    let events = engine._gpuEvents;
    if (!events) {
        const errors = new Set<EngineGpuErrorCallback>();
        events = engine._gpuEvents = {
            _errors: errors,
            _lost: new Set(),
            _device: null,
            _onError: (event) => {
                const error = (event as GPUUncapturedErrorEvent).error;
                for (const callback of errors) {
                    callback(error);
                }
            },
        };
        // Device-lost recovery calls this after installing the replacement device.
        engine._attachGpuEvents = attach;
    }
    attach(engine);
    return events;
}

/**
 * Subscribe to GPU errors that no error scope caught on the engine's device, and on any device that
 * device-lost recovery installs later. WebGPU otherwise only logs them, and a broken pipeline renders
 * nothing without failing. Returns the unsubscribe function.
 */
export function onEngineGpuError(engine: EngineContext, callback: EngineGpuErrorCallback): () => void {
    const events = eventsFor(engine);
    events._errors.add(callback);
    return () => {
        events._errors.delete(callback);
    };
}

/**
 * Subscribe to the loss of the engine's device, whether or not device-lost recovery is enabled; with recovery,
 * the callback runs once per lost device, before the replacement is requested. Returns the unsubscribe function.
 */
export function onEngineDeviceLost(engine: EngineContext, callback: EngineDeviceLostCallback): () => void {
    const events = eventsFor(engine);
    events._lost.add(callback);
    return () => {
        events._lost.delete(callback);
    };
}

/** Errors raised by the GPU commands that {@link captureEngineGpuErrors} issued, plus the callback's result. */
export interface EngineGpuErrorCapture<T> {
    /** Value returned by the captured callback. */
    readonly value: T;
    /** First validation error, or null. */
    readonly validationError: GPUError | null;
    /** First out-of-memory error, e.g. a failed buffer allocation, or null. */
    readonly outOfMemoryError: GPUError | null;
    /** First internal error, or null. */
    readonly internalError: GPUError | null;
}

function isThenable(value: unknown): boolean {
    return (typeof value === "object" || typeof value === "function") && value !== null && typeof (value as { then?: unknown }).then === "function";
}

/**
 * Run a synchronous callback inside validation, out-of-memory and internal error scopes on the engine's
 * current device and report what its GPU commands raised. Allocation and validation failures surface
 * asynchronously in WebGPU, so this is how a caller detects that resources it just created are unusable.
 * Captured errors are not delivered to {@link onEngineGpuError}. Work that the callback leaves pending
 * after it returns is not captured, so a callback returning a promise is rejected. If the callback throws,
 * the scopes are closed and the exception propagates.
 */
export async function captureEngineGpuErrors<T>(engine: EngineContext, callback: () => T): Promise<EngineGpuErrorCapture<T>> {
    const device = engine._device;
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    device.pushErrorScope("internal");
    let value: T;
    try {
        value = callback();
        if (isThenable(value)) {
            // Observe the promise now: a rejection must not go unhandled while the scopes close.
            void Promise.resolve(value).catch(() => undefined);
            throw new Error("captureEngineGpuErrors: the callback must be synchronous; GPU work issued after it returns cannot be captured.");
        }
    } catch (error) {
        await Promise.allSettled([device.popErrorScope(), device.popErrorScope(), device.popErrorScope()]);
        throw error;
    }
    const [internalError, validationError, outOfMemoryError] = await Promise.all([device.popErrorScope(), device.popErrorScope(), device.popErrorScope()]);
    return { value, validationError, outOfMemoryError, internalError };
}

/** Identity of the adapter behind the engine's current device (vendor, architecture, fallback status), for diagnostics and capability reports. Read-only information. */
export function getEngineAdapterInfo(engine: EngineContext): GPUAdapterInfo {
    return engine._device.adapterInfo;
}

/** The limits of the engine's current device, for sizing buffers, arrays and dispatches. Read-only information. */
export function getEngineLimits(engine: EngineContext): GPUSupportedLimits {
    return engine._device.limits;
}

/** Whether the engine's current device enabled an optional WebGPU feature (see `createEngineWithFeatures`). */
export function hasEngineFeature(engine: EngineContext, feature: GPUFeatureName): boolean {
    return engine._device.features.has(feature);
}
