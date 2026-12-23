import { afterEach, describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import {
    captureEngineGpuErrors,
    getEngineAdapterInfo,
    getEngineLimits,
    hasEngineFeature,
    onEngineDeviceLost,
    onEngineGpuError,
} from "../../../packages/babylon-lite/src/engine/engine-gpu-events";
import { enableDeviceLostSpriteRecovery } from "../../../packages/babylon-lite/src/engine/device-lost-sprite-recovery";
import { runDeviceLostRecovery } from "../../../packages/babylon-lite/src/engine/device-lost-recovery-run";

interface FakeDevice extends GPUDevice {
    emitError(error: GPUError): void;
    loseDevice(info: GPUDeviceLostInfo): void;
    listenerCount(): number;
}

function makeDevice(features: GPUFeatureName[] = []): FakeDevice {
    const target = new EventTarget();
    let listeners = 0;
    let lose!: (info: GPUDeviceLostInfo) => void;
    const lost = new Promise<GPUDeviceLostInfo>((resolve) => {
        lose = resolve;
    });
    return {
        features: new Set<GPUFeatureName>(features),
        limits: { maxTextureArrayLayers: 256, minUniformBufferOffsetAlignment: 256 } as GPUSupportedLimits,
        lost,
        addEventListener: (type: string, listener: EventListener) => {
            listeners++;
            target.addEventListener(type, listener);
        },
        removeEventListener: (type: string, listener: EventListener) => {
            listeners--;
            target.removeEventListener(type, listener);
        },
        emitError(error: GPUError) {
            target.dispatchEvent(Object.assign(new Event("uncapturederror"), { error }));
        },
        loseDevice(info: GPUDeviceLostInfo) {
            lose(info);
        },
        listenerCount: () => listeners,
    } as unknown as FakeDevice;
}

function makeEngine(device = makeDevice()): EngineContext {
    return { _device: device, device: {}, surfaces: [], _animFrameId: 0, _renderFn: null, _retirements: null } as unknown as EngineContext;
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("engine GPU events", () => {
    it("forwards uncaptured errors to every subscriber until it unsubscribes", () => {
        const device = makeDevice();
        const engine = makeEngine(device);
        const first = vi.fn();
        const second = vi.fn();
        const stopFirst = onEngineGpuError(engine, first);
        onEngineGpuError(engine, second);
        const error = { message: "invalid pipeline" } as GPUError;

        device.emitError(error);
        stopFirst();
        device.emitError(error);

        expect(first).toHaveBeenCalledTimes(1);
        expect(first).toHaveBeenCalledWith(error);
        expect(second).toHaveBeenCalledTimes(2);
        expect(device.listenerCount()).toBe(1);
    });

    it.each(["unknown", "destroyed"] as const)("reports the loss of the current device with reason %s", async (reason) => {
        const device = makeDevice();
        const engine = makeEngine(device);
        const lost = vi.fn();
        onEngineDeviceLost(engine, lost);
        const info = { reason, message: "device lost" } as GPUDeviceLostInfo;

        device.loseDevice(info);
        await flush();

        expect(lost).toHaveBeenCalledExactlyOnceWith(info);
    });

    it("follows the replacement device that device-lost recovery installs", async () => {
        const lostDevice = makeDevice();
        const replacement = makeDevice();
        const engine = makeEngine(lostDevice);
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const errors = vi.fn();
        const lost = vi.fn();
        onEngineGpuError(engine, errors);
        onEngineDeviceLost(engine, lost);
        try {
            vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });

            await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, []);
            recovery.disable();
            const error = { message: "after recovery" } as GPUError;
            replacement.emitError(error);
            lostDevice.emitError({ message: "stale device" } as GPUError);
            lostDevice.loseDevice({ reason: "unknown", message: "obsolete loss" } as GPUDeviceLostInfo);
            await flush();
            expect(lost).not.toHaveBeenCalled();
            replacement.loseDevice({ reason: "unknown", message: "second loss" } as GPUDeviceLostInfo);
            await flush();

            expect(errors.mock.calls).toEqual([[error]]);
            expect(lostDevice.listenerCount()).toBe(0);
            expect(lost).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "second loss" }));
        } finally {
            recovery.disable();
        }
    });

    it("queries the current device without enabling GPU event subscriptions", () => {
        const engine = makeEngine(makeDevice(["timestamp-query"]));

        expect(getEngineLimits(engine).maxTextureArrayLayers).toBe(256);
        expect(hasEngineFeature(engine, "timestamp-query")).toBe(true);
        expect(hasEngineFeature(engine, "shader-f16")).toBe(false);
        const replacement = makeDevice(["shader-f16"]);
        engine._device = replacement;
        expect(getEngineLimits(engine)).toBe(replacement.limits);
        expect(hasEngineFeature(engine, "timestamp-query")).toBe(false);
        expect(hasEngineFeature(engine, "shader-f16")).toBe(true);
        expect(engine._gpuEvents).toBeUndefined();
        expect(engine._attachGpuEvents).toBeUndefined();
        expect(replacement.listenerCount()).toBe(0);
    });

    it("reports the adapter identity of the current device", () => {
        const info = { vendor: "vendor", architecture: "arch", isFallbackAdapter: false } as unknown as GPUAdapterInfo;
        const engine = makeEngine(Object.assign(makeDevice(), { adapterInfo: info }));

        expect(getEngineAdapterInfo(engine)).toBe(info);
        expect(engine._gpuEvents).toBeUndefined();
    });

    describe("captureEngineGpuErrors", () => {
        type Scope = { filter: GPUErrorFilter; errors: GPUError[] };

        function makeScopedDevice(): { device: GPUDevice; raise(filter: GPUErrorFilter, message: string): void; depth(): number } {
            const scopes: Scope[] = [];
            const device = {
                pushErrorScope: (filter: GPUErrorFilter) => {
                    scopes.push({ filter, errors: [] });
                },
                popErrorScope: () => {
                    const scope = scopes.pop();
                    return scope ? Promise.resolve(scope.errors[0] ?? null) : Promise.reject(new Error("empty error scope stack"));
                },
            } as unknown as GPUDevice;
            return {
                device,
                raise(filter, message) {
                    for (let index = scopes.length - 1; index >= 0; index--) {
                        if (scopes[index]!.filter === filter) {
                            scopes[index]!.errors.push({ message } as GPUError);
                            return;
                        }
                    }
                },
                depth: () => scopes.length,
            };
        }

        it("returns the callback value and the first error of each kind", async () => {
            const gpu = makeScopedDevice();
            const engine = makeEngine(gpu.device as FakeDevice);

            const capture = await captureEngineGpuErrors(engine, () => {
                gpu.raise("out-of-memory", "allocation failed");
                gpu.raise("validation", "bad binding");
                gpu.raise("validation", "second");
                return 42;
            });

            expect(capture.value).toBe(42);
            expect(capture.outOfMemoryError?.message).toBe("allocation failed");
            expect(capture.validationError?.message).toBe("bad binding");
            expect(capture.internalError).toBeNull();
            expect(gpu.depth()).toBe(0);
        });

        it("reports no errors for clean work", async () => {
            const gpu = makeScopedDevice();
            const engine = makeEngine(gpu.device as FakeDevice);

            const capture = await captureEngineGpuErrors(engine, () => "ok");

            expect(capture).toEqual({ value: "ok", validationError: null, outOfMemoryError: null, internalError: null });
            expect(gpu.depth()).toBe(0);
        });

        it("closes its scopes and rethrows when the callback throws", async () => {
            const gpu = makeScopedDevice();
            const engine = makeEngine(gpu.device as FakeDevice);

            await expect(
                captureEngineGpuErrors(engine, () => {
                    throw new Error("callback failed");
                })
            ).rejects.toThrow("callback failed");
            expect(gpu.depth()).toBe(0);
        });

        it("rejects asynchronous callbacks after closing its scopes", async () => {
            const gpu = makeScopedDevice();
            const engine = makeEngine(gpu.device as FakeDevice);

            await expect(captureEngineGpuErrors(engine, () => Promise.reject(new Error("late")))).rejects.toThrow("must be synchronous");
            expect(gpu.depth()).toBe(0);
        });

        it("observes an asynchronous callback's promise before its scopes close", async () => {
            const gpu = makeScopedDevice();
            let openScopes!: () => void;
            const scopesClosed = new Promise<void>((resolve) => (openScopes = resolve));
            const popErrorScope = gpu.device.popErrorScope.bind(gpu.device);
            (gpu.device as unknown as { popErrorScope: () => Promise<GPUError | null> }).popErrorScope = () => scopesClosed.then(popErrorScope);
            const engine = makeEngine(gpu.device as FakeDevice);
            const then = vi.fn();

            const capture = captureEngineGpuErrors(engine, () => ({ then }));
            await Promise.resolve();
            await Promise.resolve();

            expect(then).toHaveBeenCalledOnce();
            openScopes();
            await expect(capture).rejects.toThrow("must be synchronous");
            expect(gpu.depth()).toBe(0);
        });
    });
});
