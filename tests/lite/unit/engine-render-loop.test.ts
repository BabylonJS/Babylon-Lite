import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineContext, RenderingContext } from "../../../packages/babylon-lite/src/engine/engine";
import { renderFrame, startEngine, stopEngine } from "../../../packages/babylon-lite/src/engine/engine";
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
        const handle = _enableDeviceLostRecovery(engine, { _kind: "test", _recover: () => rebuild.promise, _onRecovered: recovered.resolve });
        const settled = vi.fn();
        const wait = startup.then(settled);
        loseDevice();
        await vi.waitFor(() => expect(engine._device).toBe(replacement));
        expect(rafs.size).toBe(0);
        expect(settled).not.toHaveBeenCalled();
        expect(callback).not.toHaveBeenCalled();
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
