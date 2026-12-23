import { afterEach, describe, expect, it, vi } from "vitest";

/** Pending compat `Texture` loads, in creation order: calling one resolves that load with the given GPU handle. */
const textureLoads = vi.hoisted(() => [] as Array<(texture: Texture2D) => void>);

vi.mock("babylon-lite", async (importActual) => {
    const actual = await importActual<typeof import("babylon-lite")>();
    return {
        ...actual,
        // A SpriteManager loads its atlas image; a one-cell atlas over a stub texture stands in for it.
        loadSpriteAtlas: async () => actual.createGridSpriteAtlas({ width: 1, height: 1 } as Texture2D, { cellWidthPx: 1, cellHeightPx: 1 }),
        loadTexture2D: () => new Promise<Texture2D>((resolve) => textureLoads.push(resolve)),
    };
});

import { getParticleSystems, getSceneBillboardSystems, onSceneBillboardSystemsChanged, runHeadlessSteps } from "babylon-lite";
import type { EngineContext, Texture2D } from "babylon-lite";

import { NullEngine } from "../src/engine/engine";
import { NodeParticleSystemSet, ParticleSystemSet } from "../src/particles/node-particle-system-set";
import { ParticleSystem } from "../src/particles/particle-system";
import { Scene } from "../src/scene/scene";
import { SpriteManager } from "../src/sprites/sprites";
import { Texture } from "../src/textures/textures";

/** A Lite engine with a stub GPU device, so the scene's real registration builds and draws its billboards. */
function stubGpuEngine(): EngineContext {
    const device = {
        createBuffer: vi.fn(() => ({ destroy: vi.fn(), getMappedRange: vi.fn(() => new ArrayBuffer(4096)), unmap: vi.fn() })),
        createShaderModule: vi.fn(() => ({})),
        createBindGroupLayout: vi.fn(() => ({})),
        createPipelineLayout: vi.fn(() => ({})),
        createRenderPipeline: vi.fn(() => ({ getBindGroupLayout: vi.fn(() => ({})) })),
        createBindGroup: vi.fn(() => ({})),
        createSampler: vi.fn(() => ({})),
        createTexture: vi.fn(() => ({ createView: vi.fn(() => ({})), destroy: vi.fn() })),
        queue: { writeBuffer: vi.fn(), writeTexture: vi.fn() },
    } as unknown as GPUDevice;
    const engine = {
        canvas: { width: 800, height: 600 },
        msaaSamples: 4,
        maxDevicePixelRatio: Infinity,
        _device: device,
        format: "bgra8unorm",
        _renderingContexts: [],
        _cbs: [],
    } as unknown as EngineContext;
    Object.assign(engine, { engine, surfaces: [engine], _surfaces: [engine] });
    return engine;
}

/** A compat texture stand-in whose GPU handle has loaded. */
function loadedTexture(): never {
    return { _lite: { width: 1, height: 1 } as Texture2D } as never;
}

/** A compat texture stand-in still loading: `resolve()` resolves its GPU handle and returns it. */
function loadingTexture(): { texture: never; resolve(): Texture2D } {
    const texture: { _lite?: Texture2D } = {};
    return { texture: texture as never, resolve: () => (texture._lite = { width: 1, height: 1 } as Texture2D) };
}

/** Build a one-system graph with the given SystemBlock settings on a headless scene, through the real Lite runtime. */
async function buildSystem(settings: object, gpu = false) {
    const engine = new NullEngine();
    if (gpu) {
        engine._lite = stubGpuEngine();
    }
    const scene = new Scene(engine);
    const set = await NodeParticleSystemSet.Parse({ blocks: [{ customType: "BABYLON.SystemBlock", id: 1, ...settings }] }).buildAsync(scene);
    const system = set.systems[0]!;
    system.particleTexture = loadedTexture();
    const step = (frames = 1): void => runHeadlessSteps(engine._lite, scene._lite, frames);
    return { scene, set, system, lite: system._lite!, step };
}

/** A headless scene whose Lite engine has a stub GPU device. */
function gpuScene(): Scene {
    const engine = new NullEngine();
    engine._lite = stubGpuEngine();
    return new Scene(engine);
}

/** Build a set on `scene` with one textured system per capacity, so each system's billboard is identified by its capacity. */
async function buildSet(scene: Scene, ...capacities: number[]): Promise<ParticleSystemSet> {
    const graph = { blocks: capacities.map((capacity, index) => ({ customType: "BABYLON.SystemBlock", id: index + 1, capacity })) };
    const set = await NodeParticleSystemSet.Parse(graph).buildAsync(scene);
    for (const system of set.systems) {
        system.particleTexture = loadedTexture();
    }
    return set;
}

/** Build a set on `scene` whose graph has no texture, with one system per capacity (one of capacity 10 by default). */
function buildUntexturedSet(scene: Scene, ...capacities: number[]): Promise<ParticleSystemSet> {
    const blocks = (capacities.length ? capacities : [10]).map((capacity, index) => ({ customType: "BABYLON.SystemBlock", id: index + 1, capacity }));
    return NodeParticleSystemSet.Parse({ blocks }).buildAsync(scene);
}

/** The capacities of the scene's listed and drawn billboards, in scene order. */
function billboardCapacities(scene: Scene): { listed: number[]; drawn: unknown[] } {
    return {
        listed: getSceneBillboardSystems(scene._lite).map((billboard) => billboard._capacity),
        drawn: scene._lite._renderables.map((renderable) => (renderable as { _system?: { _capacity: number } })._system?._capacity),
    };
}

/** The system wrappers the set's own fields reference, directly or in an array. */
function heldSystems(set: ParticleSystemSet): unknown[] {
    return Object.values(set)
        .flat()
        .filter((value) => value instanceof ParticleSystem);
}

/** Run engine startup's deferred adds flush, then the scene's real Lite registration. */
async function startEngine(scene: Scene): Promise<void> {
    scene._flushPendingAdds();
    await scene._registerLite();
}

afterEach(() => {
    vi.useRealTimers();
    textureLoads.length = 0;
});

describe("compat NPE lifecycle over the real Lite registrar", () => {
    it("drops a dispose-on-stop system from scene.particleSystems once it ends on its own", async () => {
        const { scene, set, system, lite, step } = await buildSystem({ manualEmitCount: 0, disposeOnStop: true }, true);
        set.start();
        await startEngine(scene);

        expect(scene.particleSystems).toEqual([system]);

        step(2);

        expect(lite._disposed).toBe(true);
        expect(scene.particleSystems).toEqual([]);

        await Promise.resolve();

        expect(getParticleSystems(scene._lite)).toEqual([]);
        expect(getSceneBillboardSystems(scene._lite)).toEqual([]);
    });

    it("dispose() ends an active system and its registration", async () => {
        const { scene, set, system, step } = await buildSystem({}, true);
        set.start();
        await startEngine(scene);

        expect(system.isStarted()).toBe(true);

        system.dispose();
        step();
        await Promise.resolve();

        expect(system.isStarted()).toBe(false);
        expect(scene.particleSystems).toEqual([]);
        expect(getSceneBillboardSystems(scene._lite)).toEqual([]);
    });

    it("only an explicit stop fires an armed end burst, not disposal", async () => {
        const scene = new Scene(new NullEngine());
        const parent = { customType: "BABYLON.SystemBlock", inputs: [{ name: "onEnd", targetBlockId: 3, targetConnectionName: "system" }] };
        const set = await NodeParticleSystemSet.Parse({
            blocks: [
                { ...parent, id: 1 },
                { ...parent, id: 2 },
                { customType: "BABYLON.SystemBlock", id: 3, name: "end", doNoStart: true },
            ],
        }).buildAsync(scene);
        set.start();
        set.systems[0]!.dispose();
        expect(getParticleSystems(scene._lite)).toHaveLength(0);
        set.systems[1]!.stop();
        expect(getParticleSystems(scene._lite).map((system) => system.name)).toEqual(["end"]);
        scene.dispose();
    });

    it("dispose() cancels a pending delayed start, including its pre-warm", async () => {
        vi.useFakeTimers();
        const { set, system, lite } = await buildSystem({ startDelay: 100, preWarmCycles: 2 });
        set.start();
        system.dispose();
        vi.advanceTimersByTime(100);

        expect(system.isStarted()).toBe(false);
        expect(lite._actualFrame).toBe(0);
    });

    it("dispose() removes the billboard a standalone start() drew", async () => {
        const { scene, system } = await buildSystem({}, true);
        system.start();
        await startEngine(scene);

        expect(getSceneBillboardSystems(scene._lite)).toHaveLength(1);

        system.dispose();

        expect(getSceneBillboardSystems(scene._lite)).toEqual([]);
    });

    it("a standalone billboard snapshot requested before dispose() is never built", async () => {
        const { scene, system } = await buildSystem({}, true);
        system.start();
        system.dispose();
        await startEngine(scene);

        expect(getSceneBillboardSystems(scene._lite)).toEqual([]);
    });

    it("like Babylon.js, a standalone start() draws nothing for a system that ended before the scene registers", async () => {
        const { scene, system, lite } = await buildSystem({}, true);
        system.updateSpeed = 0.25;
        lite.emitRate = 4;
        lite.targetStopDuration = 0.25;
        system.start();
        system.animate();

        expect(lite.buffer.alive).toBe(1);
        expect(system.isStarted()).toBe(false);

        await startEngine(scene);

        expect(getSceneBillboardSystems(scene._lite)).toEqual([]);
    });

    type SystemFixture = Awaited<ReturnType<typeof buildSystem>>;
    type StartupStep = (fixture: SystemFixture, texture: SystemFixture["system"]["particleTexture"]) => void;
    const steps =
        (...sequence: StartupStep[]): StartupStep =>
        (fixture, texture) => {
            for (const step of sequence) {
                step(fixture, texture);
            }
        };
    const idle: StartupStep = () => undefined;
    const start: StartupStep = ({ system }) => system.start();
    const startSet: StartupStep = ({ set }) => set.start();
    const clearTexture: StartupStep = ({ system }) => {
        system.particleTexture = null;
    };
    const restoreTexture: StartupStep = ({ system }, texture) => {
        system.particleTexture = texture;
    };
    const endBeforeEngineStart: StartupStep = ({ system, lite }) => {
        system.updateSpeed = 0.25;
        lite.emitRate = 4;
        lite.targetStopDuration = 0.25;
        system.start();
        system.animate();
    };
    // Without clearing the stop duration, the restart's own pre-warm would end the system again with no particles.
    const restartEnded: StartupStep = ({ system, lite }) => {
        lite.targetStopDuration = 0;
        system.start();
    };
    // The standalone snapshot contract. Columns: case, how many scene billboards are listed and drawn, then the step before
    // the deferred adds flush, the step after the flush but before the scene registers, and the step on the registered scene.
    // Before registration only the state at registration matters; after it, Lite attaches no new billboard, so the
    // last two rows pin the known gap that runtime attachment for scene renderable collections will close.
    it.each<[string, number, number, StartupStep, StartupStep, StartupStep]>([
        ["a start() before the deferred adds flush", 1, 1, start, idle, idle],
        ["a first start() after the flush but before the scene registers", 1, 1, idle, start, idle],
        ["a set started after the flush but before the scene registers", 1, 1, idle, startSet, idle],
        ["a start() then set.start() after the flush but before the scene registers", 1, 1, idle, steps(start, startSet), idle],
        ["a start() before the flush then set.start() before the scene registers", 1, 1, start, startSet, idle],
        ["a set.start() then start() after the flush but before the scene registers", 1, 1, idle, steps(startSet, start), idle],
        ["a restart before the scene registers after the system ended", 1, 1, endBeforeEngineStart, restartEnded, idle],
        ["a texture assigned before the scene registers after a texture-less start()", 1, 1, steps(clearTexture, start), restoreTexture, idle],
        ["a texture assigned after a texture-less start(), both before the scene registers", 1, 1, idle, steps(clearTexture, start, restoreTexture), idle],
        ["a texture cleared before the scene registers after a start()", 0, 0, start, clearTexture, idle],
        ["a texture cleared and a restart before the scene registers after the system ended", 0, 0, endBeforeEngineStart, steps(clearTexture, restartEnded), idle],
        ["a first start() on the registered scene", 0, 0, idle, idle, start],
        ["a restart on the registered scene after the snapshot was built", 1, 1, start, idle, start],
        ["a restart on the registered scene after the system ended before registration", 0, 0, endBeforeEngineStart, idle, restartEnded],
        ["a texture and restart on the registered scene after a texture-less start()", 0, 0, steps(clearTexture, start), idle, steps(restoreTexture, start)],
        ["a set started on the registered scene (known gap)", 1, 0, idle, idle, startSet],
        ["a set started on the registered scene after the snapshot was built (known gap)", 2, 1, start, idle, startSet],
    ])("%s lists %i and draws %i scene billboards", async (_case, listed, drawn, beforeFlush, beforeRegistration, onRegisteredScene) => {
        const fixture = await buildSystem({ preWarmCycles: 2 }, true);
        const { scene, system, lite } = fixture;
        // Enough emission that start()'s two pre-warm steps leave particles in the snapshot.
        lite.emitRate = 600;
        const texture = system.particleTexture;
        beforeFlush(fixture, texture);
        scene._flushPendingAdds();
        beforeRegistration(fixture, texture);
        await scene._registerLite();
        onRegisteredScene(fixture, texture);

        expect(system.isStarted()).toBe(true);
        expect(getSceneBillboardSystems(scene._lite)).toHaveLength(listed);
        expect(scene._lite._renderables).toHaveLength(drawn);
        if (drawn) {
            expect(lite.buffer.alive).toBeGreaterThan(0);
        }
    });

    it("a scene listener that disposes a system while its standalone billboard is added removes that billboard", async () => {
        const { scene, system } = await buildSystem({}, true);
        system.start();
        onSceneBillboardSystemsChanged(scene._lite, (change) => {
            if (change.type === "added") {
                system.dispose();
            }
        });
        await startEngine(scene);

        expect(system.isStarted()).toBe(false);
        expect(getSceneBillboardSystems(scene._lite)).toEqual([]);
    });

    const startStandalone = (set: ParticleSystemSet): void => set.systems[0]!.start();
    const startWholeSet = (set: ParticleSystemSet): void => set.start();
    type StartPair = (first: ParticleSystemSet, second: ParticleSystemSet) => void;
    const neither: StartPair = () => undefined;

    // Startup attaches in start order whichever path started each system (on equal depth and order, Lite draws transparent
    // billboards in attachment order).
    it.each<[string, StartPair, StartPair]>([
        [
            "a standalone start() then an unrelated set.start(), both before the flush",
            (first, second) => {
                startStandalone(first);
                startWholeSet(second);
            },
            neither,
        ],
        [
            "a set.start() then an unrelated standalone start(), both before the flush",
            (first, second) => {
                startWholeSet(first);
                startStandalone(second);
            },
            neither,
        ],
        ["a standalone start() before the flush, then an unrelated set.start() before the scene registers", startStandalone, (_first, second) => startWholeSet(second)],
        ["a set.start() before the flush, then an unrelated standalone start() before the scene registers", startWholeSet, (_first, second) => startStandalone(second)],
    ])("%s attach their billboards in start order", async (_case, beforeFlush, beforeRegistration) => {
        const scene = gpuScene();
        const first = await buildSet(scene, 10);
        const second = await buildSet(scene, 20);
        beforeFlush(first, second);
        scene._flushPendingAdds();
        beforeRegistration(first, second);
        await scene._registerLite();

        expect(billboardCapacities(scene)).toEqual({ listed: [10, 20], drawn: [10, 20] });
    });

    it.each([
        ["a standalone system", startStandalone],
        ["a set", startWholeSet],
    ])("%s started by a listener of a startup billboard's addition is attached after it", async (_case, startSecond) => {
        const scene = gpuScene();
        const first = await buildSet(scene, 10);
        const second = await buildSet(scene, 20);
        startStandalone(first);
        let startedSecond = false;
        onSceneBillboardSystemsChanged(scene._lite, (change) => {
            if (change.type === "added" && !startedSecond) {
                startedSecond = true;
                startSecond(second);
            }
        });
        await startEngine(scene);

        expect(billboardCapacities(scene)).toEqual({ listed: [10, 20], drawn: [10, 20] });
    });

    it("a set started by a listener during registration removes the snapshot its member drew earlier in it, so the member draws once", async () => {
        const scene = gpuScene();
        const first = await buildSet(scene, 10);
        const second = await buildSet(scene, 20);
        startStandalone(second);
        startWholeSet(first);
        onSceneBillboardSystemsChanged(scene._lite, (change) => {
            if (change.type === "added" && change.entity._capacity === 10) {
                startWholeSet(second);
            }
        });
        await startEngine(scene);

        expect(billboardCapacities(scene)).toEqual({ listed: [10, 20], drawn: [10, 20] });
    });

    it("a set draws each member once when a scene listener removes members from its systems array while it takes over their snapshots", async () => {
        const scene = gpuScene();
        const first = await buildSet(scene, 10);
        const second = await buildSet(scene, 20, 30);
        for (const system of second.systems) {
            system.start();
        }
        startWholeSet(first);
        onSceneBillboardSystemsChanged(scene._lite, (change) => {
            if (change.type === "added" && change.entity._capacity === 10) {
                startWholeSet(second);
            } else if (change.type === "removed") {
                second.systems.shift();
            }
        });
        await startEngine(scene);

        expect(billboardCapacities(scene)).toEqual({ listed: [10, 20, 30], drawn: [10, 20, 30] });
    });

    it.each<[string, (set: ParticleSystemSet, member: ParticleSystem) => void]>([
        [
            "started before the set",
            (set, member) => {
                member.start();
                set.start();
            },
        ],
        [
            "started after the set",
            (set, member) => {
                set.start();
                member.start();
            },
        ],
    ])("a set draws a member %s once after it was removed from the set's systems array", async (_case, startBoth) => {
        const scene = gpuScene();
        const set = await buildSet(scene, 10);
        const member = set.systems[0]!;
        set.systems.length = 0;
        startBoth(set, member);
        await startEngine(scene);

        expect(billboardCapacities(scene)).toEqual({ listed: [10], drawn: [10] });
    });

    it.each([
        ["a set", startWholeSet],
        ["a standalone system", startStandalone],
    ])("%s draws with a texture that was still loading when assigned and loaded during engine startup", async (_case, start) => {
        const scene = gpuScene();
        const set = await buildUntexturedSet(scene);
        const system = set.systems[0]!;
        system.particleTexture = new Texture("particle.png", scene);
        start(set);
        const handle = { width: 1, height: 1 } as Texture2D;
        textureLoads.shift()!(handle);
        await scene._awaitPendingTextures();
        await startEngine(scene);

        expect(system._lite!.texture).toBe(handle);
        expect(billboardCapacities(scene)).toEqual({ listed: [10], drawn: [10] });
    });

    it("a set started before its systems are first read draws with a texture that was still loading when assigned", async () => {
        const scene = gpuScene();
        // `buildAsync` reads `systems` before it returns, so assemble a set whose wrappers are built only after `start()`.
        const set = new ParticleSystemSet();
        set._lite = (await buildUntexturedSet(scene))._lite;
        set._scene = scene;
        set.start();
        const system = set.systems[0]!;
        system.particleTexture = new Texture("particle.png", scene);
        const handle = { width: 1, height: 1 } as Texture2D;
        textureLoads.shift()!(handle);
        await scene._awaitPendingTextures();
        await startEngine(scene);

        expect(system._lite!.texture).toBe(handle);
        expect(billboardCapacities(scene)).toEqual({ listed: [10], drawn: [10] });
    });

    it.each<[string, (set: ParticleSystemSet) => void, boolean]>([
        ["a set", startWholeSet, false],
        ["a standalone system", startStandalone, false],
        ["a set whose texture loaded after its assignment", startWholeSet, true],
        ["a standalone system whose texture loaded after its assignment", startStandalone, true],
    ])("%s draws with its loaded texture when a still-loading replacement is assigned before the scene registers", async (_case, start, loadedAfterAssignment) => {
        const scene = gpuScene();
        const set = await buildSet(scene, 10);
        const system = set.systems[0]!;
        let loaded = system._lite!.texture;
        if (loadedAfterAssignment) {
            const pending = loadingTexture();
            system.particleTexture = pending.texture;
            loaded = pending.resolve();
        }
        start(set);
        scene._flushPendingAdds();
        system.particleTexture = loadingTexture().texture;
        await scene._registerLite();

        expect(loaded).not.toBeNull();
        expect(system._lite!.texture).toBe(loaded);
        expect(billboardCapacities(scene)).toEqual({ listed: [10], drawn: [10] });
    });

    it("a set started by its texture's onLoad on a registered scene registers with that texture", async () => {
        const scene = gpuScene();
        const set = await buildUntexturedSet(scene);
        const system = set.systems[0]!;
        await startEngine(scene);
        const texture = new Texture("particle.png", scene, false, true, undefined, () => set.start());
        system.particleTexture = texture;
        const handle = { width: 1, height: 1 } as Texture2D;
        textureLoads.shift()!(handle);
        await texture.whenReadyAsync();

        expect(system._lite!.texture).toBe(handle);
        expect(getParticleSystems(scene._lite)).toEqual([system._lite]);
        // Lite attaches no billboard once the scene has registered (known gap).
        expect(billboardCapacities(scene)).toEqual({ listed: [10], drawn: [] });
    });

    it("a texture still loading when it is replaced and its system disposed holds no reference to the system", async () => {
        const { scene, system } = await buildSystem({});
        const texture = new Texture("particle.png", scene);
        system.particleTexture = texture;
        system.particleTexture = null;
        system.dispose();

        expect((texture as unknown as { _readyListeners?: unknown[] })._readyListeners).toBeUndefined();
    });

    it("a texture that finishes loading after a later assignment does not replace it", async () => {
        const { system, lite } = await buildSystem({});
        const superseded = loadingTexture();
        system.particleTexture = superseded.texture;
        const latest = loadedTexture();
        system.particleTexture = latest;
        superseded.resolve();

        expect(lite.texture).toBe((latest as { _lite: Texture2D })._lite);
    });

    // Babylon.js draws a rendering group's sprites before its particles whatever their creation order. Lite depth-sorts
    // transparent billboards and breaks an exact tie by attachment order, so startup attaches particles after sprites.
    it.each<[string, (set: ParticleSystemSet) => void, boolean]>([
        ["a set started before a SpriteManager is created", startWholeSet, false],
        ["a set started after a SpriteManager is created", startWholeSet, true],
        ["a standalone system started before a SpriteManager is created", startStandalone, false],
        ["a standalone system started after a SpriteManager is created", startStandalone, true],
    ])("%s attaches its billboard after the manager's", async (_case, start, managerFirst) => {
        const scene = gpuScene();
        const set = await buildSet(scene, 10);
        const createManager = (): SpriteManager => new SpriteManager("sprites", "sprites.png", 30, { width: 1, height: 1 }, scene);
        if (managerFirst) {
            createManager();
        }
        start(set);
        if (!managerFirst) {
            createManager();
        }
        await scene._awaitPendingTextures();
        await startEngine(scene);

        expect(billboardCapacities(scene)).toEqual({ listed: [30, 10], drawn: [30, 10] });
    });

    it.each([
        ["a standalone system", startStandalone],
        ["a set", startWholeSet],
    ])("%s started before a scene disposed between the flush and its registration attaches nothing", async (_case, start) => {
        const scene = gpuScene();
        const set = await buildSet(scene, 10);
        start(set);
        scene._flushPendingAdds();
        scene.dispose();
        await scene._registerLite();

        expect(scene._lite._pickSources).toEqual([]);
        expect(scene._lite._renderables).toEqual([]);
        expect(getParticleSystems(scene._lite)).toEqual([]);
    });

    it("a scene disposed by a listener while it attaches startup billboards attaches nothing more", async () => {
        const scene = gpuScene();
        const set = await buildSet(scene, 10, 20);
        for (const system of set.systems) {
            system.start();
        }
        onSceneBillboardSystemsChanged(scene._lite, (change) => {
            if (change.type === "added") {
                scene.dispose();
            }
        });
        await startEngine(scene);

        expect(scene._lite._pickSources).toEqual([]);
        expect(scene._lite._renderables).toEqual([]);
    });

    it("a set whose takeover of a member's snapshot disposes the scene registers nothing", async () => {
        const scene = gpuScene();
        const first = await buildSet(scene, 10);
        const second = await buildSet(scene, 20);
        startStandalone(second);
        startWholeSet(first);
        onSceneBillboardSystemsChanged(scene._lite, (change) => {
            if (change.type === "added" && change.entity._capacity === 10) {
                startWholeSet(second);
            } else if (change.type === "removed") {
                scene.dispose();
            }
        });
        await startEngine(scene);

        expect(getParticleSystems(scene._lite)).toEqual([]);
        expect(scene._lite._beforeRender).toEqual([]);
    });

    it("a set started after its scene is disposed registers nothing", async () => {
        const scene = gpuScene();
        const set = await buildSet(scene, 10);
        await startEngine(scene);
        scene.dispose();
        set.start();

        expect(getParticleSystems(scene._lite)).toEqual([]);
        expect(scene._lite._beforeRender).toEqual([]);
    });

    it("a disposed set holds no reference to its systems, including from a registration queued before it was disposed", async () => {
        const scene = gpuScene();
        const set = await buildSet(scene, 10);
        const system = set.systems[0]!;
        set.start();
        set.dispose();
        const bindTexture = vi.spyOn(system, "_bindTexture");
        const removeBillboard = vi.spyOn(system, "_removeBillboard");

        expect(heldSystems(set)).toEqual([]);

        await startEngine(scene);

        // The queued registration finds no wrapper for a disposed system, so it reaches none.
        expect(bindTexture).not.toHaveBeenCalled();
        expect(removeBillboard).not.toHaveBeenCalled();
        expect(billboardCapacities(scene)).toEqual({ listed: [], drawn: [] });
    });

    it("a member removed from the set's systems array survives set.dispose() and draws with a texture still loading when assigned", async () => {
        const scene = gpuScene();
        const set = await buildUntexturedSet(scene, 10, 20);
        const removed = set.systems[0]!;
        removed.particleTexture = new Texture("particle.png", scene);
        set.systems.shift();
        set.start();
        // Like Babylon.js, dispose() disposes only the members still in the public array.
        set.dispose();
        const handle = { width: 1, height: 1 } as Texture2D;
        textureLoads.shift()!(handle);
        await scene._awaitPendingTextures();
        await startEngine(scene);

        expect(removed.isStarted()).toBe(true);
        expect(removed._lite!.texture).toBe(handle);
        expect(billboardCapacities(scene)).toEqual({ listed: [10], drawn: [10] });
    });

    it("a member removed from the set's systems array and started on its own draws once when the disposed set starts", async () => {
        const scene = gpuScene();
        const set = await buildSet(scene, 10, 20);
        const removed = set.systems[0]!;
        set.systems.shift();
        set.dispose();
        removed.start();
        set.start();
        await startEngine(scene);

        expect(billboardCapacities(scene)).toEqual({ listed: [10], drawn: [10] });
    });

    it("set.dispose() finishes every system when a billboard removal listener edits systems and throws, then rethrows", async () => {
        const scene = gpuScene();
        const set = await buildSet(scene, 10, 20);
        const systems = [...set.systems];
        for (const system of systems) {
            system.start();
        }
        await startEngine(scene);
        onSceneBillboardSystemsChanged(scene._lite, (change) => {
            if (change.type === "removed") {
                // Drop the just-disposed member from the public list, which must not make disposal skip the next one.
                set.systems.shift();
                throw new Error("listener failure");
            }
        });

        expect(systems).toHaveLength(2);
        expect(getSceneBillboardSystems(scene._lite)).toHaveLength(2);

        expect(() => set.dispose()).toThrow("listener failure");

        expect(systems.map((system) => [system.isStarted(), system._lite!._disposed])).toEqual([
            [false, true],
            [false, true],
        ]);
        expect(set.systems).toEqual([]);
        expect(heldSystems(set)).toEqual([]);
        expect(scene.particleSystems).toEqual([]);
        expect(getSceneBillboardSystems(scene._lite)).toEqual([]);
    });

    it("preWarmStepOffset reads the graph's value, and an override drives start()'s pre-warm", async () => {
        const { system, lite } = await buildSystem({ preWarmCycles: 1, preWarmStepOffset: 2 });

        expect(system.preWarmStepOffset).toBe(2);

        system.preWarmStepOffset = 3;
        system.start();

        expect(lite._scaledUpdateSpeed).toBe(lite.updateSpeed * 3);
    });
});
