import { renderFrame, resizeEngine, waitForGpuIdle, type EngineContext } from "babylon-lite";

/** Dispose on departure, then recreate the renderer if the browser restores the disposed document. */
export function bindFogPageLifecycle(events: AbortController): () => void {
    const hide = (): void => events.abort();
    const show = (event: PageTransitionEvent): void => {
        if (event.persisted) {
            location.reload();
        }
    };
    window.addEventListener("pagehide", hide, { once: true, signal: events.signal });
    window.addEventListener("pageshow", show);
    return () => {
        window.removeEventListener("pageshow", show);
        events.abort();
    };
}

/** Validate a frame before starting the normal loop: startEngine cannot report a thrown or cancelled first RAF. */
export function validateFirstFogFrame(engine: EngineContext, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason);
            return;
        }
        const device = engine._device;
        let frame = 0;
        const cleanup = (): void => {
            cancelAnimationFrame(frame);
            signal.removeEventListener("abort", abort);
            device.removeEventListener("uncapturederror", gpuError);
        };
        const fail = (failure: unknown): void => {
            cleanup();
            reject(failure);
        };
        const abort = (): void => fail(signal.reason);
        const gpuError = (event: GPUUncapturedErrorEvent): void => fail(new Error(event.error.message));
        signal.addEventListener("abort", abort, { once: true });
        device.addEventListener("uncapturederror", gpuError);
        frame = requestAnimationFrame(() => {
            try {
                device.pushErrorScope("validation");
                device.pushErrorScope("out-of-memory");
                try {
                    resizeEngine(engine);
                    renderFrame(engine, 0);
                } finally {
                    const memory = device.popErrorScope();
                    const validation = device.popErrorScope();
                    void Promise.all([memory, validation, waitForGpuIdle(engine)]).then(([memoryError, validationError]) => {
                        const error = memoryError ?? validationError;
                        if (error) {
                            fail(new Error(error.message));
                        } else {
                            cleanup();
                            resolve();
                        }
                    }, fail);
                }
            } catch (failure) {
                fail(failure);
            }
        });
    });
}
