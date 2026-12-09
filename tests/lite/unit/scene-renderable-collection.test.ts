import { describe, expect, it, vi } from "vitest";

import { createNullEngine } from "../../../packages/babylon-lite/src/engine/null-engine";
import { buildScene, createSceneContext, disposeScene } from "../../../packages/babylon-lite/src/scene/scene-core";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import { whenSceneBuildsComplete } from "../../../packages/babylon-lite/src/scene/scene-builds-complete";
import { _addSceneRenderable, _getSceneRenderables, _removeSceneRenderable } from "../../../packages/babylon-lite/src/scene/scene-renderable-collection";
import type { SceneRenderableAttachment, SceneRenderableChangeEvent } from "../../../packages/babylon-lite/src/scene/scene-renderable-collection";
import type { Renderable } from "../../../packages/babylon-lite/src/render/renderable";
import {
    addTextRenderableToScene,
    getSceneTextRenderables,
    onSceneTextRenderablesChanged,
    removeTextRenderableFromScene,
} from "../../../packages/babylon-lite/src/text/text-renderable";
import type { TextRenderable } from "../../../packages/babylon-lite/src/text/text-renderable";
import {
    addBillboardSystemToScene,
    getSceneBillboardSystems,
    onSceneBillboardSystemsChanged,
    removeBillboardSystemFromScene,
} from "../../../packages/babylon-lite/src/sprite/billboard-scene";
import type { BillboardSpriteSystem } from "../../../packages/babylon-lite/src/sprite/billboard-sprite";
import { addDepthHostedSpriteLayerToScene, getSceneDepthHostedSpriteLayers } from "../../../packages/babylon-lite/src/sprite/sprite-scene";
import type { Sprite2DLayer } from "../../../packages/babylon-lite/src/sprite/sprite-2d";

const billboardBuilds = vi.hoisted(() => [] as { renderable: { order: number }; dispose: ReturnType<typeof vi.fn> }[]);
vi.mock("../../../packages/babylon-lite/src/sprite/billboard-renderable", () => ({
    buildBillboardRenderable: () => {
        const built = { renderable: { order: 200 }, dispose: vi.fn() };
        billboardBuilds.push(built);
        return built;
    },
}));

type Destroyable = { destroy: ReturnType<typeof vi.fn> };
type TextGpuMock = { _textU: Destroyable; _instanceBuf: Destroyable; _styleBuf: Destroyable };

function createText(name: string): TextRenderable & { name: string } {
    return { name, _gpu: null } as unknown as TextRenderable & { name: string };
}

function giveTextGpu(text: TextRenderable): TextGpuMock {
    const gpu = { _textU: { destroy: vi.fn() }, _instanceBuf: { destroy: vi.fn() }, _styleBuf: { destroy: vi.fn() } };
    (text as unknown as { _gpu: TextGpuMock })._gpu = gpu;
    return gpu;
}

function createScene(): SceneContext {
    return createSceneContext(createNullEngine(), { defaultRenderTask: false });
}

async function runDeferredBuilders(scene: SceneContext): Promise<void> {
    for (const build of scene._deferredBuilders.splice(0)) {
        await build();
    }
}

function runRetirements(scene: SceneContext): void {
    for (const retire of scene.surface.engine._retirements?.splice(0) ?? []) {
        retire();
    }
}

/** An attachment the test resolves or rejects by hand. A rejection is handled even if `attach` is never called. */
function gatedAttach() {
    let settle!: { resolve: (attachment: SceneRenderableAttachment) => void; reject: (error: unknown) => void };
    const attachment = new Promise<SceneRenderableAttachment>((resolve, reject) => (settle = { resolve, reject }));
    attachment.catch(() => undefined);
    const renderable = { order: 0 } as Renderable;
    const release = vi.fn();
    return {
        attach: vi.fn(() => attachment),
        resolve: () => settle.resolve({ _renderable: renderable, _detach: () => release }),
        reject: (error: unknown) => settle.reject(error),
        renderable,
        release,
    };
}

describe("scene custom-renderable collections", () => {
    it("allocates nothing until a family is used, and families stay independent", () => {
        const scene = createScene();
        expect(getSceneTextRenderables(scene)).toEqual([]);
        expect(scene._renderableCollections).toBeUndefined();

        const text = createText("a");
        addTextRenderableToScene(scene, text);

        expect(getSceneTextRenderables(scene)).toEqual([text]);
        expect(getSceneBillboardSystems(scene)).toEqual([]);
        expect(scene.meshes).toEqual([]);
        disposeScene(scene);
    });

    it("adds idempotently, reports removal results, keeps add order, and publishes only real changes", () => {
        const scene = createScene();
        const a = createText("a");
        const b = createText("b");
        const events: string[] = [];
        onSceneTextRenderablesChanged(scene, (event) => events.push(`${event.type}:${(event.entity as typeof a).name}`));

        addTextRenderableToScene(scene, a);
        addTextRenderableToScene(scene, a);
        addTextRenderableToScene(scene, b);
        expect(scene._deferredBuilders).toHaveLength(2);
        expect(getSceneTextRenderables(scene)).toEqual([a, b]);

        expect(removeTextRenderableFromScene(scene, a)).toBe(true);
        expect(removeTextRenderableFromScene(scene, a)).toBe(false);
        expect(removeTextRenderableFromScene(scene, createText("never"))).toBe(false);
        addTextRenderableToScene(scene, a);

        expect(getSceneTextRenderables(scene)).toEqual([b, a]);
        expect(events).toEqual(["added:a", "added:b", "removed:a", "added:a"]);
        disposeScene(scene);
    });

    it("returns a snapshot rather than live membership", () => {
        const scene = createScene();
        const a = createText("a");
        addTextRenderableToScene(scene, a);
        const snapshot = getSceneTextRenderables(scene);
        removeTextRenderableFromScene(scene, a);
        expect(snapshot).toEqual([a]);
        disposeScene(scene);
    });

    it("draws a member removed and re-added before build exactly once", async () => {
        const scene = createScene();
        const text = createText("a");
        addTextRenderableToScene(scene, text);
        removeTextRenderableFromScene(scene, text);
        addTextRenderableToScene(scene, text);

        await runDeferredBuilders(scene);

        expect(scene._renderables).toEqual([text]);
        disposeScene(scene);
    });

    it("does not draw a member removed before build", async () => {
        const scene = createScene();
        const text = createText("a");
        addTextRenderableToScene(scene, text);
        removeTextRenderableFromScene(scene, text);

        await runDeferredBuilders(scene);

        expect(scene._renderables).toEqual([]);
        disposeScene(scene);
    });

    it("leaves another scene's GPU record alone when a member moved there before its first scene built", async () => {
        const first = createScene();
        const second = createScene();
        const text = createText("a");
        addTextRenderableToScene(first, text);
        removeTextRenderableFromScene(first, text);
        addTextRenderableToScene(second, text);
        await runDeferredBuilders(second);
        const gpu = giveTextGpu(text);

        await runDeferredBuilders(first);

        expect(first._renderables).toEqual([]);
        expect(second._renderables).toEqual([text]);
        expect(text._gpu).toBe(gpu);
        expect(gpu._textU.destroy).not.toHaveBeenCalled();
        disposeScene(first);
        disposeScene(second);
    });

    it("never draws a member removed at any point while its attachment resolves", async () => {
        for (let ticks = 0; ticks < 8; ticks++) {
            const scene = createScene();
            const text = createText("a");
            addTextRenderableToScene(scene, text);
            const building = scene._deferredBuilders.splice(0).map((build) => build());
            for (let i = 0; i < ticks; i++) {
                await Promise.resolve();
            }
            removeTextRenderableFromScene(scene, text);
            await Promise.all(building);

            expect(scene._renderables, `removed after ${ticks} microtasks`).toEqual([]);
            disposeScene(scene);
        }
    });

    it("drops a removed member's disposal hook so add/remove cycles do not accumulate", async () => {
        const scene = createScene();
        const text = createText("a");
        const baseline = scene._disposables.length;
        for (let i = 0; i < 3; i++) {
            addTextRenderableToScene(scene, text);
            await runDeferredBuilders(scene);
            expect(scene._disposables).toHaveLength(baseline + 1);
            removeTextRenderableFromScene(scene, text);
            expect(scene._disposables).toHaveLength(baseline);
        }
        disposeScene(scene);
    });

    it("stops drawing a built member at once and releases its GPU record after in-flight frames", async () => {
        const scene = createScene();
        const text = createText("a");
        addTextRenderableToScene(scene, text);
        await runDeferredBuilders(scene);
        const gpu = giveTextGpu(text);
        const version = scene._renderableVersion;

        expect(removeTextRenderableFromScene(scene, text)).toBe(true);

        expect(scene._renderables).toEqual([]);
        expect(scene._renderableVersion).toBe(version + 1);
        // Detached now, so a re-add's next binding creates a fresh record instead of reusing this one.
        expect(text._gpu).toBeNull();
        expect(gpu._textU.destroy).not.toHaveBeenCalled();
        runRetirements(scene);
        expect(gpu._textU.destroy).toHaveBeenCalledOnce();
        expect(gpu._instanceBuf.destroy).toHaveBeenCalledOnce();
        expect(gpu._styleBuf.destroy).toHaveBeenCalledOnce();
        disposeScene(scene);
    });

    it("releases members on scene disposal without publishing removals", async () => {
        const scene = createScene();
        const text = createText("a");
        const listener = vi.fn();
        onSceneTextRenderablesChanged(scene, listener);
        addTextRenderableToScene(scene, text);
        await runDeferredBuilders(scene);
        const gpu = giveTextGpu(text);
        listener.mockClear();

        disposeScene(scene);

        expect(gpu._textU.destroy).toHaveBeenCalledOnce();
        expect(listener).not.toHaveBeenCalled();
        expect(getSceneTextRenderables(scene)).toEqual([]);
        expect(removeTextRenderableFromScene(scene, text)).toBe(false);
        expect(() => onSceneTextRenderablesChanged(scene, listener)).toThrow("Cannot observe a disposed scene.");
    });

    it("queues listener-made changes, isolates listener failures, and unsubscribes idempotently", () => {
        const scene = createScene();
        const a = createText("a");
        const b = createText("b");
        const seen: string[] = [];
        const failure = new Error("listener failed");
        onSceneTextRenderablesChanged(scene, (event: SceneRenderableChangeEvent<TextRenderable>) => {
            seen.push(`first:${event.type}:${(event.entity as typeof a).name}`);
            if (event.entity === a && event.type === "added") {
                addTextRenderableToScene(scene, b);
                throw failure;
            }
        });
        const unsubscribe = onSceneTextRenderablesChanged(scene, (event) => seen.push(`second:${event.type}:${(event.entity as typeof a).name}`));

        expect(() => addTextRenderableToScene(scene, a)).toThrow(failure);

        expect(seen).toEqual(["first:added:a", "second:added:a", "first:added:b", "second:added:b"]);
        expect(getSceneTextRenderables(scene)).toEqual([a, b]);
        unsubscribe();
        unsubscribe();
        removeTextRenderableFromScene(scene, b);
        expect(seen.at(-1)).toBe("first:removed:b");
        disposeScene(scene);
    });

    it("unregisters a billboard's pick source and retires its built resources on removal", async () => {
        const scene = createScene();
        const system = { count: 0 } as unknown as BillboardSpriteSystem;
        addBillboardSystemToScene(scene, system);
        addBillboardSystemToScene(scene, system);
        expect(scene._pickSources).toHaveLength(1);
        await runDeferredBuilders(scene);
        const built = billboardBuilds.at(-1)!;
        expect(scene._renderables).toEqual([built.renderable]);

        expect(removeBillboardSystemFromScene(scene, system)).toBe(true);

        expect(scene._pickSources).toHaveLength(0);
        expect(scene._renderables).toEqual([]);
        expect(built.dispose).not.toHaveBeenCalled();
        runRetirements(scene);
        expect(built.dispose).toHaveBeenCalledOnce();
        expect(getSceneBillboardSystems(scene)).toEqual([]);
        disposeScene(scene);
    });

    it("registers a billboard's pick source before publishing its addition", () => {
        const scene = createScene();
        const system = { count: 0 } as unknown as BillboardSpriteSystem;
        const pickSourcesSeen: number[] = [];
        onSceneBillboardSystemsChanged(scene, (event) => {
            pickSourcesSeen.push(scene._pickSources.length);
            if (event.type === "added") {
                removeBillboardSystemFromScene(scene, system);
            }
        });

        addBillboardSystemToScene(scene, system);

        expect(pickSourcesSeen).toEqual([1, 0]);
        expect(scene._pickSources).toHaveLength(0);
        expect(getSceneBillboardSystems(scene)).toEqual([]);
        disposeScene(scene);
    });

    it("rejects depth-less sprite layers without recording membership", () => {
        const scene = createScene();
        const layer = { depth: "none" } as unknown as Sprite2DLayer;
        expect(() => addDepthHostedSpriteLayerToScene(scene, layer)).toThrow('Depth-hosted sprites require depth != "none".');
        expect(getSceneDepthHostedSpriteLayers(scene)).toEqual([]);
        disposeScene(scene);
    });
});

describe("scene custom-renderable collections after the scene builds", () => {
    it("attaches a member at once, keeps the draw list sorted, and rebinds the render tasks", async () => {
        const scene = createScene();
        const first = Object.assign(createText("first"), { order: 300 });
        addTextRenderableToScene(scene, first);
        await buildScene(scene);
        const version = scene._renderableVersion;
        const disposers = scene._disposables.length;

        const second = Object.assign(createText("second"), { order: 100 });
        addTextRenderableToScene(scene, second);
        expect(scene._deferredBuilders).toEqual([]);
        await whenSceneBuildsComplete(scene);

        expect(scene._renderables).toEqual([second, first]);
        expect(scene._renderableVersion).toBe(version + 1);
        expect(scene._disposables).toHaveLength(disposers + 1);
        disposeScene(scene);
    });

    it("draws a billboard once its lazily loaded renderable builds, and whenSceneBuildsComplete waits for it", async () => {
        const scene = createScene();
        await buildScene(scene);
        const system = { count: 0 } as unknown as BillboardSpriteSystem;

        addBillboardSystemToScene(scene, system);
        expect(scene._pickSources).toHaveLength(1);
        expect(scene._renderables).toEqual([]);
        await whenSceneBuildsComplete(scene);

        expect(scene._renderables).toEqual([billboardBuilds.at(-1)!.renderable]);
        disposeScene(scene);
    });

    it("draws a member added at any point while buildScene finishes", async () => {
        for (let ticks = 0; ticks < 8; ticks++) {
            const scene = createScene();
            const late = createText("late");
            scene._deferredBuilders.push(() => {
                void (async () => {
                    for (let i = 0; i < ticks; i++) {
                        await Promise.resolve();
                    }
                    addTextRenderableToScene(scene, late);
                })();
            });

            await buildScene(scene);
            await new Promise((resolve) => setTimeout(resolve, 0));
            await whenSceneBuildsComplete(scene);

            expect(scene._renderables, `added after ${ticks} microtasks`).toEqual([late]);
            disposeScene(scene);
        }
    });

    it("releases an attachment whose member leaves, or whose scene is disposed, while it resolves", async () => {
        const leaves: ((scene: SceneContext, entity: object) => void)[] = [(scene, entity) => _removeSceneRenderable(scene, "test", entity), (scene) => disposeScene(scene)];
        for (const leave of leaves) {
            for (const started of [false, true]) {
                const scene = createScene();
                await buildScene(scene);
                const entity = {};
                const gate = gatedAttach();
                _addSceneRenderable(scene, "test", entity, gate.attach);
                const attaching = scene._renderableAttach;
                if (started) {
                    await vi.waitFor(() => expect(gate.attach).toHaveBeenCalled());
                }
                leave(scene, entity);
                const disposers = scene._disposables.length;

                gate.resolve();
                await attaching;

                // A member that leaves before its attachment starts never acquires one.
                expect(gate.attach).toHaveBeenCalledTimes(started ? 1 : 0);
                expect(gate.release).toHaveBeenCalledTimes(started ? 1 : 0);
                expect(scene._renderables).toEqual([]);
                expect(scene._disposables).toHaveLength(disposers);
                disposeScene(scene);
            }
        }
    });

    it("leaves another scene's GPU record alone when a member moves there at any point while its attachment builds", async () => {
        for (let ticks = 0; ticks < 8; ticks++) {
            const first = createScene();
            await buildScene(first);
            const second = createScene();
            const text = createText("a");
            addTextRenderableToScene(first, text);
            const attaching = first._renderableAttach;
            for (let i = 0; i < ticks; i++) {
                await Promise.resolve();
            }
            removeTextRenderableFromScene(first, text);
            addTextRenderableToScene(second, text);
            await runDeferredBuilders(second);
            const gpu = giveTextGpu(text);

            await attaching;

            expect(gpu._textU.destroy, `moved after ${ticks} microtasks`).not.toHaveBeenCalled();
            expect(text._gpu).toBe(gpu);
            expect(first._renderables).toEqual([]);
            expect(second._renderables).toEqual([text]);
            disposeScene(first);
            disposeScene(second);
        }
    });

    it("waits in whenSceneBuildsComplete for every attachment, in any settle order, including adds made while waiting", async () => {
        const scene = createScene();
        await buildScene(scene);
        const first = gatedAttach();
        const second = gatedAttach();
        const third = gatedAttach();
        _addSceneRenderable(scene, "test", {}, first.attach);
        _addSceneRenderable(scene, "test", {}, second.attach);
        await vi.waitFor(() => expect(second.attach).toHaveBeenCalled());
        let complete = false;
        const waiting = whenSceneBuildsComplete(scene).then(() => (complete = true));
        const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

        second.resolve();
        await flush();
        expect(complete).toBe(false);

        _addSceneRenderable(scene, "test", {}, third.attach);
        first.resolve();
        await flush();
        expect(complete).toBe(false);

        third.resolve();
        await waiting;
        // Equal orders keep settle order (Array.prototype.sort is stable).
        expect(scene._renderables).toEqual([second.renderable, first.renderable, third.renderable]);
        // Each add chains onto the previous one, so the chain must not carry every earlier result along.
        await expect(scene._renderableAttach).resolves.toBeUndefined();
        disposeScene(scene);
    });

    it("throws a failed attachment from the next frame while its member is still listed", async () => {
        const scene = createScene();
        await buildScene(scene);
        const failure = new Error("attach failed");
        const kept = {};
        const gone = {};
        const keptGate = gatedAttach();
        const goneGate = gatedAttach();
        _addSceneRenderable(scene, "test", kept, keptGate.attach);
        _addSceneRenderable(scene, "test", gone, goneGate.attach);
        await vi.waitFor(() => expect(goneGate.attach).toHaveBeenCalled());
        _removeSceneRenderable(scene, "test", gone);
        const callbacks = scene._beforeRender.length;

        keptGate.reject(failure);
        goneGate.reject(new Error("superseded"));
        await whenSceneBuildsComplete(scene);

        expect(scene._beforeRender).toHaveLength(callbacks + 1);
        expect(() => scene._beforeRender.at(-1)!(16)).toThrow(failure);
        expect(scene._beforeRender).toHaveLength(callbacks);
        // The still-listed member's entry no longer holds the delivered callback (or, through it, the error).
        expect(scene._renderableCollections!.get("test")!._members.get(kept)!._raise).toBeUndefined();
        expect(_getSceneRenderables(scene, "test")).toEqual([kept]);
        expect(scene._renderables).toEqual([]);
        disposeScene(scene);
    });

    it("drops a failed attachment's pending error when its member leaves, including when it rejoins", async () => {
        for (const rejoin of [false, true]) {
            const scene = createScene();
            await buildScene(scene);
            const entity = {};
            const failing = gatedAttach();
            _addSceneRenderable(scene, "test", entity, failing.attach);
            const callbacks = scene._beforeRender.length;
            failing.reject(new Error("attach failed"));
            await whenSceneBuildsComplete(scene);
            expect(scene._beforeRender).toHaveLength(callbacks + 1);

            _removeSceneRenderable(scene, "test", entity);
            const replacement = gatedAttach();
            if (rejoin) {
                _addSceneRenderable(scene, "test", entity, replacement.attach);
                replacement.resolve();
            }
            await whenSceneBuildsComplete(scene);

            expect(scene._beforeRender, `rejoin: ${rejoin}`).toHaveLength(callbacks);
            expect(() => [...scene._beforeRender].forEach((callback) => callback(16))).not.toThrow();
            expect(scene._renderables).toEqual(rejoin ? [replacement.renderable] : []);
            disposeScene(scene);
        }
    });

    it("delivers a failed staging-module load like a failed attachment, and later adds still extend readiness", async () => {
        const stagingPath = "../../../packages/babylon-lite/src/scene/scene-renderable-staging";
        const loadFailure = new Error("chunk load failed");
        let failedLoads = 0;
        vi.resetModules();
        vi.doMock(stagingPath, async () => {
            if (failedLoads++ === 0) {
                throw loadFailure;
            }
            return vi.importActual(stagingPath);
        });
        try {
            const core = await import("../../../packages/babylon-lite/src/scene/scene-core");
            const collection = await import("../../../packages/babylon-lite/src/scene/scene-renderable-collection");
            const readiness = await import("../../../packages/babylon-lite/src/scene/scene-builds-complete");
            const scene = core.createSceneContext(createNullEngine(), { defaultRenderTask: false });
            await core.buildScene(scene);
            const kept = {};
            const gone = {};
            const keptGate = gatedAttach();
            const goneGate = gatedAttach();
            const callbacks = scene._beforeRender.length;
            collection._addSceneRenderable(scene, "test", kept, keptGate.attach);
            collection._addSceneRenderable(scene, "test", gone, goneGate.attach);
            collection._removeSceneRenderable(scene, "test", gone);

            await expect(readiness.whenSceneBuildsComplete(scene)).resolves.toBeUndefined();

            expect(keptGate.attach).not.toHaveBeenCalled();
            expect(goneGate.attach).not.toHaveBeenCalled();
            // Only the still-listed member's failure is pending, once, and it goes as it is delivered.
            expect(scene._beforeRender).toHaveLength(callbacks + 1);
            expect(() => scene._beforeRender.at(-1)!(16)).toThrow(expect.objectContaining({ cause: loadFailure }));
            expect(scene._beforeRender).toHaveLength(callbacks);
            expect(collection._getSceneRenderables(scene, "test")).toEqual([kept]);

            const later = gatedAttach();
            let complete = false;
            collection._addSceneRenderable(scene, "test", {}, later.attach);
            const waiting = readiness.whenSceneBuildsComplete(scene).then(() => (complete = true));
            await vi.waitFor(() => expect(later.attach).toHaveBeenCalled());
            expect(complete).toBe(false);
            later.resolve();
            await waiting;
            expect(scene._renderables).toEqual([later.renderable]);
            core.disposeScene(scene);
        } finally {
            vi.doUnmock(stagingPath);
            vi.resetModules();
        }
    });
});
