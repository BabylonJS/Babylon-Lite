import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineContext, RenderingContext } from "../../../packages/babylon-lite/src/engine/engine";
import { renderFrame, startEngine, stopEngine } from "../../../packages/babylon-lite/src/engine/engine";
import { disposeEngine } from "../../../packages/babylon-lite/src/engine/engine-dispose";
import { runRenderLoop, stopRenderLoop } from "../../../packages/babylon-lite/src/engine/engine-render-loop";
import { _enableDeviceLostRecovery } from "../../../packages/babylon-lite/src/engine/device-lost-recovery";
import type { DeviceLostRecoveryState } from "../../../packages/babylon-lite/src/engine/device-lost-recovery";
import { runDeviceLostRecovery } from "../../../packages/babylon-lite/src/engine/device-lost-recovery-run";

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => (resolve = done));
    return { promise, resolve };
}

function harness() {
    const rafs = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
        rafs.set(++id, cb);
        return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => void rafs.delete(handle));

    const createCommandEncoder = vi.fn(() => ({ finish: () => ({}) }));
    const loss = deferred<GPUDeviceLostInfo>();
    const engine = {
        _renderFn: null,
        _animFrameId: 0,
        _renderingContexts: [] as RenderingContext[],
        canvas: { width: 64, height: 32 },
        _context: { configure: vi.fn(), unconfigure: vi.fn(), getCurrentTexture: () => ({ createView: () => ({}), width: 64, height: 32 }) },
        scRT: {},
        device: {},
        _device: { createCommandEncoder, queue: { submit: vi.fn() }, features: new Set(), lost: loss.promise, destroy: vi.fn() },
        _cbs: [],
    } as unknown as EngineContext;
    const surfaces = [engine];
    Object.assign(engine, { engine, surfaces, _surfaces: surfaces });
    function tick(time: number): void {
        expect(rafs.size).toBe(1);
        const [handle, cb] = rafs.entries().next().value!;
        rafs.delete(handle);
        cb(time);
    }

    return { engine, rafs, tick, createCommandEncoder, loseDevice: () => loss.resolve({ reason: "unknown", message: "test device lost" } as GPUDeviceLostInfo) };
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("engine render-loop callbacks", () => {
    it("runs unique callbacks in order before surface work with the same delta", () => {
        const { engine, tick, rafs } = harness();
        const order: string[] = [];
        const a = (delta: number) => order.push(`a:${delta}`);
        const b = (delta: number) => order.push(`b:${delta}`);
        engine._renderingContexts.push({
            _kind: "test",
            _drawCallsPre: 0,
            clearColor: { r: 0, g: 0, b: 0, a: 1 },
            _update: () => void order.push(`update:${engine._currentDelta}`),
            _record: () => 1,
        });

        runRenderLoop(engine, a);
        runRenderLoop(engine, a);
        runRenderLoop(engine, b);
        tick(10);
        stopRenderLoop(engine, a);
        tick(26);
        stopRenderLoop(engine);
        expect(order).toEqual(["a:0", "b:0", "update:0", "b:16", "update:16"]);
        expect(rafs.size).toBe(0);
    });

    it("can take explicit ownership without a second rAF and keeps it when callbacks are removed", async () => {
        const { engine, tick, rafs, createCommandEncoder } = harness();
        const callback = vi.fn();
        runRenderLoop(engine, callback);
        const firstFrame = startEngine(engine);
        expect(rafs.size).toBe(1);
        tick(10);
        await firstFrame;
        stopRenderLoop(engine, callback);
        tick(30);
        expect(callback).toHaveBeenCalledExactlyOnceWith(0);
        expect(createCommandEncoder).not.toHaveBeenCalled();
        stopEngine(engine);
        expect(rafs.size).toBe(0);

        const explicit = startEngine(engine);
        runRenderLoop(engine, callback);
        tick(40);
        await explicit;
        stopRenderLoop(engine);
        expect(rafs.size).toBe(1);
        stopEngine(engine);
    });

    it("reports a throwing callback without blocking the rest of the frame or the next rAF", async () => {
        const { engine, tick, rafs } = harness();
        const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const error = new Error("callback failure");
        const next = vi.fn();
        runRenderLoop(engine, () => {
            throw error;
        });
        runRenderLoop(engine, next);
        const firstFrame = startEngine(engine);

        tick(10);
        await firstFrame;
        expect(report).toHaveBeenCalledWith(expect.any(String), error);
        expect(next).toHaveBeenCalledExactlyOnceWith(0);
        expect(rafs.size).toBe(1);
        stopEngine(engine);
    });

    it.each(["callback", "explicit"])("preserves %s ownership across device recovery", async (owner) => {
        const { engine, tick, rafs } = harness();
        const callback = vi.fn();
        runRenderLoop(engine, callback);
        const firstFrame = owner === "explicit" ? startEngine(engine) : undefined;
        tick(10);
        if (firstFrame) {
            await firstFrame;
        }
        vi.stubGlobal("navigator", {
            gpu: { requestAdapter: async () => ({ features: new Set(), requestDevice: async () => ({}) }) },
        });

        const state = { _requiredFeatures: [], _textures: new Set() } as unknown as DeviceLostRecoveryState;

        const recovery = runDeviceLostRecovery(engine, state, []);
        expect(rafs.size).toBe(0);
        await vi.waitFor(() => expect(rafs.size).toBe(1));
        tick(20);
        await recovery;
        expect(callback).toHaveBeenCalledTimes(2);
        stopRenderLoop(engine, callback);
        expect(rafs.size).toBe(owner === "callback" ? 0 : 1);
        stopEngine(engine);
    });

    it.each(["direct", "adopted"])("settles the original %s first-frame wait only after device recovery renders", async (owner) => {
        const { engine, loseDevice, tick, rafs } = harness();
        const replacement = { ...engine._device, lost: new Promise<GPUDeviceLostInfo>(() => undefined) };
        const rebuild = deferred<void>();
        const recovered = deferred<void>();
        const callback = vi.fn();
        engine._renderingContexts.push({ _kind: "test", _drawCallsPre: 0, _update: vi.fn(), _record: () => 1 } as unknown as RenderingContext);
        vi.stubGlobal("navigator", { gpu: { requestAdapter: async () => ({ features: new Set(), requestDevice: async () => replacement }) } });

        if (owner === "adopted") {
            runRenderLoop(engine, callback);
        }
        const startup = startEngine(engine);
        const oldFrame = rafs.values().next().value!;
        const handle = _enableDeviceLostRecovery(engine, {
            _kind: "test",
            _recover: () => rebuild.promise,
            _onLost: () => {
                expect(rafs.size).toBe(0);
                oldFrame(10);
            },
            _onRecovered: recovered.resolve,
        });
        const settled = vi.fn();
        const wait = startup.then(settled);
        loseDevice();
        await vi.waitFor(() => expect(engine._device).toBe(replacement));
        expect(rafs.size).toBe(0);
        expect(settled).not.toHaveBeenCalled();
        expect(callback).not.toHaveBeenCalled();
        expect(replacement.queue.submit).not.toHaveBeenCalled();
        rebuild.resolve();
        await vi.waitFor(() => expect(rafs.size).toBe(1));
        expect(settled).not.toHaveBeenCalled();
        tick(20);
        await Promise.all([wait, recovered.promise]);
        expect(settled).toHaveBeenCalledOnce();
        expect(replacement.queue.submit).toHaveBeenCalledOnce();
        if (owner === "adopted") {
            expect(callback).toHaveBeenCalledExactlyOnceWith(0);
            stopRenderLoop(engine, callback);
            expect(rafs.size).toBe(1);
        }
        stopEngine(engine);
        handle.disable();
    });

    it("shares the recovered first frame with app runRenderLoop and startEngine calls during recovery", async () => {
        const { engine, loseDevice, tick, rafs } = harness();
        const replacement = { ...engine._device, lost: new Promise<GPUDeviceLostInfo>(() => undefined) };
        const adapter = deferred<GPUAdapter>();
        const originalCallback = vi.fn();
        const newCallback = vi.fn();
        const requestAdapter = vi.fn(() => adapter.promise);
        vi.stubGlobal("navigator", { gpu: { requestAdapter } });
        _enableDeviceLostRecovery(engine, { _kind: "test", _recover: vi.fn() });
        runRenderLoop(engine, originalCallback);
        const originalStart = startEngine(engine);
        loseDevice();
        await vi.waitFor(() => expect(requestAdapter).toHaveBeenCalledOnce());

        runRenderLoop(engine, newCallback);
        const duringRecovery = startEngine(engine);
        const settled = vi.fn();
        const waits = Promise.all([originalStart, duringRecovery]).then(settled);
        expect(rafs.size).toBe(0);
        adapter.resolve({ features: new Set(), requestDevice: async () => replacement } as unknown as GPUAdapter);
        await vi.waitFor(() => expect(rafs.size).toBe(1));
        expect(settled).not.toHaveBeenCalled();
        tick(20);
        await waits;
        expect(originalCallback).toHaveBeenCalledExactlyOnceWith(0);
        expect(newCallback).toHaveBeenCalledExactlyOnceWith(0);
        stopRenderLoop(engine);
        expect(rafs.size).toBe(1);
        stopEngine(engine);
    });

    it.each(["adapter", "device", "frame"])("cancels recovery while waiting for the replacement %s", async (stage) => {
        const { engine, loseDevice, rafs } = harness();
        const original = engine._device;
        const destroy = vi.fn();
        const replacement = { ...original, destroy, lost: new Promise<GPUDeviceLostInfo>(() => undefined) };
        const adapter = deferred<GPUAdapter>();
        const device = deferred<GPUDevice>();
        const requestAdapter = vi.fn(() => adapter.promise);
        const requestDevice = vi.fn(() => device.promise);
        const recovered = vi.fn();
        vi.stubGlobal("navigator", { gpu: { requestAdapter } });
        _enableDeviceLostRecovery(engine, { _kind: "test", _recover: vi.fn(), _onRecovered: recovered });
        const firstFrame = startEngine(engine);
        const settled = vi.fn();
        const wait = firstFrame.then(settled);
        loseDevice();
        await vi.waitFor(() => expect(requestAdapter).toHaveBeenCalledOnce());

        if (stage !== "adapter") {
            adapter.resolve({ features: new Set(), requestDevice } as unknown as GPUAdapter);
            await vi.waitFor(() => expect(requestDevice).toHaveBeenCalledOnce());
        }
        if (stage === "frame") {
            device.resolve(replacement);
            await vi.waitFor(() => expect(rafs.size).toBe(1));
        }
        expect(settled).not.toHaveBeenCalled();
        if (stage === "device") {
            disposeEngine(engine);
        } else {
            stopEngine(engine);
        }
        await wait;
        expect(settled).toHaveBeenCalledOnce();
        adapter.resolve({ features: new Set(), requestDevice } as unknown as GPUAdapter);
        device.resolve(replacement);
        await vi.waitFor(() => expect(engine._deviceLostRecovery!._recovering).toBe(false));
        expect(rafs.size).toBe(0);
        expect(recovered).not.toHaveBeenCalled();
        expect(engine._device).toBe(stage === "frame" ? replacement : original);
        expect(requestDevice).toHaveBeenCalledTimes(stage === "adapter" ? 0 : 1);
        expect(destroy).toHaveBeenCalledTimes(stage === "device" ? 1 : 0);
    });

    it("does not start recovery if disposal wins before loss notification", async () => {
        const { engine, loseDevice, rafs } = harness();
        const onLost = vi.fn();
        const requestAdapter = vi.fn();
        vi.stubGlobal("navigator", { gpu: { requestAdapter } });
        _enableDeviceLostRecovery(engine, { _kind: "test", _recover: vi.fn(), _onLost: onLost });
        loseDevice();
        disposeEngine(engine);
        await engine._device.lost;
        expect(onLost).not.toHaveBeenCalled();
        expect(requestAdapter).not.toHaveBeenCalled();
        expect(rafs.size).toBe(0);
    });

    it("still resolves on the original frame after device loss when recovery is disabled", async () => {
        const { engine, loseDevice, tick } = harness();
        const startup = startEngine(engine);
        loseDevice();
        await engine._device.lost;
        tick(20);
        await startup;
        stopEngine(engine);
    });

    it("uses a stable dispatch list and does not double-schedule a replacement loop", () => {
        const { engine, tick, rafs } = harness();
        const next = vi.fn();
        const previous = vi.fn();
        runRenderLoop(engine, () => {
            stopRenderLoop(engine);
            runRenderLoop(engine, next);
        });
        runRenderLoop(engine, previous);

        tick(10);
        expect(previous).toHaveBeenCalledExactlyOnceWith(0);
        expect(next).not.toHaveBeenCalled();
        tick(20);
        expect(next).toHaveBeenLastCalledWith(0);
        renderFrame(engine, 25);
        expect(next).toHaveBeenLastCalledWith(25);
        stopRenderLoop(engine, next);
        expect(rafs.size).toBe(0);
    });
});
