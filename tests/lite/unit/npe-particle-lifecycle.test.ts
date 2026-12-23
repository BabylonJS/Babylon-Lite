import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import type { SurfaceContext } from "../../../packages/babylon-lite/src/engine/surface";
import { buildNodeParticleSet, type NodeParticleSet } from "../../../packages/babylon-lite/src/particle/node/npe-build";
import { parseNodeParticleSource } from "../../../packages/babylon-lite/src/particle/node/npe-parser";
import { getParticleSystems, registerNodeParticleSet } from "../../../packages/babylon-lite/src/particle/particle-scene";
import {
    animateParticleSystem,
    createParticleSystem,
    isParticleSystemStarted,
    startParticleSystem,
    stopParticleSystem,
    type ParticleSystem,
} from "../../../packages/babylon-lite/src/particle/particle-system";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene";
import { createSceneContext, disposeScene } from "../../../packages/babylon-lite/src/scene/scene-core";
import { getSceneBillboardSystems, onSceneBillboardSystemsChanged } from "../../../packages/babylon-lite/src/sprite/billboard-scene";
import type { Texture2D } from "../../../packages/babylon-lite/src/texture/texture-2d";

type LifecycleSettings = Partial<Pick<ParticleSystem, "_manualEmitCount" | "_preWarmCycles" | "_preWarmStepOffset" | "_startDelay" | "_disposeOnStop" | "_doNoStart">>;

/** A system with update speed 0.25 carrying the SystemBlock lifecycle `settings`. */
function lifecycleSystem(settings: LifecycleSettings, { emitRate = 0, lifeTime = 10 } = {}): ParticleSystem {
    const system = createParticleSystem(16);
    system.texture = { width: 1, height: 1 } as Texture2D;
    system.emitRate = emitRate;
    system.updateSpeed = 0.25;
    system.createLifeTime = (i) => {
        system.buffer.lifeTime[i] = lifeTime;
    };
    return Object.assign(system, settings);
}

/** A scene whose before-render callbacks receive one 60 fps frame, so each tick advances by the update speed. */
function sceneFixture(): SceneContext {
    const engine = { _currentDelta: 1000 / 60 } as EngineContext;
    return createSceneContext({ engine, _renderingContexts: [] } as unknown as SurfaceContext, { defaultRenderTask: false });
}

afterEach(() => {
    vi.useRealTimers();
});

describe("NPE SystemBlock lifecycle", () => {
    it("emits a manual count once, without the emit rate or its carry, then stops a dispose-on-stop system", () => {
        const system = lifecycleSystem({ _manualEmitCount: 3, _disposeOnStop: true });
        const emitRate = vi.fn(() => 100);
        system._emitRateGetter = emitRate;
        startParticleSystem(system);
        system._newPartsExcess = 1.5;

        animateParticleSystem(system, 1);

        expect(system.buffer.alive).toBe(3);
        expect(system._stopped).toBe(true);

        animateParticleSystem(system, 1);

        expect(system.buffer.alive).toBe(3);
        expect(emitRate).not.toHaveBeenCalled();
    });

    it("emits nothing after the manual count while a system without dispose-on-stop keeps running", () => {
        const system = lifecycleSystem({ _manualEmitCount: 2 }, { emitRate: 100 });
        startParticleSystem(system);

        for (let frame = 0; frame < 3; frame++) {
            animateParticleSystem(system, 1);
        }

        expect(system.buffer.alive).toBe(2);
        expect(isParticleSystemStarted(system)).toBe(true);
    });

    it("ends a stopped system on the frame after its last particle dies", () => {
        const system = lifecycleSystem({ _manualEmitCount: 1 }, { lifeTime: 0.25 });
        startParticleSystem(system);
        animateParticleSystem(system, 1);
        stopParticleSystem(system);

        animateParticleSystem(system, 1);

        expect(system.buffer.alive).toBe(0);
        expect(system._started).toBe(true);

        animateParticleSystem(system, 1);

        expect(system._started).toBe(false);
    });

    it("like Babylon.js, ends a system whose target stop lands before any particle was alive, despite that frame's births", () => {
        const system = lifecycleSystem({ _disposeOnStop: true }, { emitRate: 4 });
        system.targetStopDuration = 0.25;
        startParticleSystem(system);

        animateParticleSystem(system, 1);

        expect(system.buffer.alive).toBe(1);
        expect(system._stopped).toBe(true);
        expect(system._started).toBe(false);
        expect(system._disposed).toBe(true);
    });

    it("like Babylon.js, stops drawing a registered system that ends with the cohort born on its final step", () => {
        const scene = sceneFixture();
        const system = lifecycleSystem({}, { emitRate: 4 });
        system.targetStopDuration = 0.25;
        registerNodeParticleSet(scene, { systems: [system] } as NodeParticleSet);
        const [billboard] = getSceneBillboardSystems(scene);

        scene._update();

        expect(system.buffer.alive).toBe(1);
        expect(system._started).toBe(false);
        expect(billboard!.count).toBe(0);

        scene._update();

        expect(billboard!.count).toBe(0);
        expect(getParticleSystems(scene)).toEqual([system]);
        disposeScene(scene);
    });

    it("pre-warms a started system by preWarmCycles steps of updateSpeed × preWarmStepOffset", () => {
        const system = lifecycleSystem({ _preWarmCycles: 3, _preWarmStepOffset: 2 }, { emitRate: 4 });

        startParticleSystem(system);

        expect(system.buffer.alive).toBe(6);
        expect(system._actualFrame).toBe(1.5);
        expect(system._scaledUpdateSpeed).toBe(0.5);
    });

    it("never starts or pre-warms a doNoStart system", () => {
        const system = lifecycleSystem({ _doNoStart: true, _preWarmCycles: 2 }, { emitRate: 4 });

        startParticleSystem(system);
        animateParticleSystem(system, 1);

        expect(system._started).toBe(false);
        expect(system.buffer.alive).toBe(0);
    });

    it("defers every start, including a restart, by startDelay milliseconds", () => {
        vi.useFakeTimers();
        const system = lifecycleSystem({ _startDelay: 100 }, { emitRate: 4 });

        startParticleSystem(system);
        vi.advanceTimersByTime(99);

        expect(system._started).toBe(false);

        vi.advanceTimersByTime(1);

        expect(isParticleSystemStarted(system)).toBe(true);

        animateParticleSystem(system, 1);
        stopParticleSystem(system);
        startParticleSystem(system);

        expect(system._stopped).toBe(true);

        vi.advanceTimersByTime(100);

        expect(isParticleSystemStarted(system)).toBe(true);
        expect(system._actualFrame).toBe(0);
    });

    it("removes an ended dispose-on-stop system from the scene once the frame that ended it finishes", async () => {
        const scene = sceneFixture();
        const system = lifecycleSystem({ _manualEmitCount: 1, _disposeOnStop: true }, { lifeTime: 0.25 });
        registerNodeParticleSet(scene, { systems: [system] } as NodeParticleSet);
        const frames: number[] = [];
        const later = (): void => {
            frames.push(frames.length);
        };
        scene._beforeRender.push(later);

        scene._update();
        scene._update();

        expect(system._started).toBe(true);

        scene._update();

        expect(system._started).toBe(false);
        // Removing the system's tick during the scene's callback loop would have skipped the callback after it.
        expect(frames).toEqual([0, 1, 2]);
        expect(getParticleSystems(scene)).toEqual([system]);

        await Promise.resolve();

        expect(scene._beforeRender).toEqual([later]);
        expect(getParticleSystems(scene)).toEqual([]);
        expect(scene._renderableCollections?.get("billboard")?._members.size ?? 0).toBe(0);
        expect(scene._pickSources).toHaveLength(0);
        disposeScene(scene);
    });

    it("does not register a dispose-on-stop system that already ended, even before a frame runs", () => {
        const scene = sceneFixture();
        const system = lifecycleSystem({ _disposeOnStop: true });
        startParticleSystem(system);
        stopParticleSystem(system);
        animateParticleSystem(system, 1);

        expect(system._disposed).toBe(true);

        registerNodeParticleSet(scene, { systems: [system] } as NodeParticleSet, { autoStart: false });

        expect(scene._beforeRender).toEqual([]);
        expect(getParticleSystems(scene)).toEqual([]);
        expect(getSceneBillboardSystems(scene)).toEqual([]);
        expect(scene._pickSources).toHaveLength(0);
        disposeScene(scene);
    });

    it("never starts or animates an externally disposed system again, so a pending delayed start cannot revive it", async () => {
        vi.useFakeTimers();
        const scene = sceneFixture();
        const system = lifecycleSystem({ _startDelay: 100, _preWarmCycles: 2 }, { emitRate: 4 });
        registerNodeParticleSet(scene, { systems: [system] } as NodeParticleSet);
        stopParticleSystem(system);
        system._disposed = true;
        vi.advanceTimersByTime(100);
        vi.useRealTimers();

        expect(system._started).toBe(false);
        expect(system.buffer.alive).toBe(0);

        scene._update();

        expect(system.buffer.alive).toBe(0);
        expect(system._actualFrame).toBe(0);

        await Promise.resolve();

        expect(scene._beforeRender).toEqual([]);
        expect(getParticleSystems(scene)).toEqual([]);
        expect(scene._renderableCollections?.get("billboard")?._members.size ?? 0).toBe(0);
        disposeScene(scene);
    });

    it("stops drawing a system disposed between frames on its next frame, before its registration is released", async () => {
        const scene = sceneFixture();
        const system = lifecycleSystem({}, { emitRate: 4 });
        registerNodeParticleSet(scene, { systems: [system] } as NodeParticleSet);
        const [billboard] = getSceneBillboardSystems(scene);
        scene._update();

        expect(billboard!.count).toBe(1);

        system._disposed = true;
        scene._update();

        expect(billboard!.count).toBe(0);
        expect(getSceneBillboardSystems(scene)).toEqual([billboard]);

        await Promise.resolve();

        expect(getSceneBillboardSystems(scene)).toEqual([]);
        disposeScene(scene);
    });

    it("neither animates nor draws a system without a texture, like a Babylon.js system that is not ready, until it has one", () => {
        const scene = sceneFixture();
        const system = lifecycleSystem({}, { emitRate: 4 });
        system.texture = null;

        expect(() => registerNodeParticleSet(scene, { systems: [system] } as NodeParticleSet)).not.toThrow();
        scene._update();

        expect(getSceneBillboardSystems(scene)).toEqual([]);
        expect(system.buffer.alive).toBe(0);

        system.texture = { width: 1, height: 1 } as Texture2D;
        scene._update();

        const [billboard] = getSceneBillboardSystems(scene);
        expect(system.buffer.alive).toBe(1);
        expect(billboard!.count).toBe(1);
        disposeScene(scene);
    });

    it("keeps and releases the late billboard even if the first added notification throws", async () => {
        const scene = sceneFixture();
        const system = lifecycleSystem({}, { emitRate: 4 });
        const texture = system.texture;
        system.texture = null;
        registerNodeParticleSet(scene, { systems: [system] } as NodeParticleSet);
        let added = 0;
        onSceneBillboardSystemsChanged(scene, (change) => {
            if (change.type === "added" && ++added === 1) {
                throw new Error("listener failure");
            }
        });
        system.texture = texture;
        expect(() => scene._update()).toThrow("listener failure");
        const [billboard] = getSceneBillboardSystems(scene);
        scene._update();
        expect(getSceneBillboardSystems(scene)).toEqual([billboard]);
        expect(billboard!.count).toBe(1);

        system._disposed = true;
        scene._update();
        await Promise.resolve();
        expect(getSceneBillboardSystems(scene)).toEqual([]);
        disposeScene(scene);
    });

    it("stops registering a set once a listener disposes the scene while a system's billboard joins it", () => {
        const scene = sceneFixture();
        const systems = [lifecycleSystem({}), lifecycleSystem({})];
        onSceneBillboardSystemsChanged(scene, (change) => {
            if (change.type === "added") {
                disposeScene(scene);
            }
        });

        registerNodeParticleSet(scene, { systems } as NodeParticleSet);

        expect(systems.map(isParticleSystemStarted)).toEqual([false, false]);
        expect(getParticleSystems(scene)).toEqual([]);
        expect(scene._beforeRender).toEqual([]);
    });

    it("releases each tick and system list entry before its billboard, so a throwing billboard listener abandons no registration", () => {
        const scene = sceneFixture();
        const systems = [lifecycleSystem({}), lifecycleSystem({})];
        registerNodeParticleSet(scene, { systems } as NodeParticleSet, { autoStart: false });
        onSceneBillboardSystemsChanged(scene, (change) => {
            if (change.type === "removed") {
                throw new Error("listener failure");
            }
        });
        const microtasks: Array<() => void> = [];
        const queueMicrotaskSpy = vi.spyOn(globalThis, "queueMicrotask").mockImplementation((callback) => {
            microtasks.push(callback);
        });
        for (const system of systems) {
            system._disposed = true;
        }

        try {
            scene._update();
        } finally {
            queueMicrotaskSpy.mockRestore();
        }

        expect(microtasks).toHaveLength(2);
        expect(() => microtasks[0]!()).toThrow("listener failure");
        expect(scene._beforeRender).toHaveLength(1);
        expect(getParticleSystems(scene)).toEqual([systems[1]]);
        expect(() => microtasks[1]!()).toThrow("listener failure");
        expect(scene._beforeRender).toEqual([]);
        expect(getParticleSystems(scene)).toEqual([]);
        disposeScene(scene);
    });

    it.each([
        {
            name: "serialized settings",
            settings: { manualEmitCount: 0, preWarmCycles: 3, preWarmStepOffset: 2, startDelay: 50, disposeOnStop: true, doNoStart: true },
            expected: { _manualEmitCount: 0, _preWarmCycles: 3, _preWarmStepOffset: 2, _startDelay: 50, _disposeOnStop: true, _doNoStart: true },
        },
        {
            name: "Babylon.js defaults for omitted settings",
            settings: {},
            expected: { _manualEmitCount: -1, _preWarmCycles: 0, _preWarmStepOffset: 1, _startDelay: 0, _disposeOnStop: false, _doNoStart: false },
        },
    ])("SystemBlock copies its lifecycle settings onto the system: $name", async ({ settings, expected }) => {
        const graph = parseNodeParticleSource({ blocks: [{ customType: "BABYLON.SystemBlock", id: 1, ...settings }] });

        const set = await buildNodeParticleSet({} as EngineContext, {} as SceneContext, graph);

        expect(set.systems[0]).toMatchObject(expected);
    });
});
