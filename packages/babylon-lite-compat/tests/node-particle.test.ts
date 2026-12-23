import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("babylon-lite", async (importActual) => {
    const actual = await importActual<typeof import("babylon-lite")>();
    return {
        ...actual,
        parseNodeParticleSetFromSnippet: vi.fn(),
        registerNodeParticleSet: vi.fn(),
        stopParticleSystem: vi.fn(),
        // Like Lite, a start marks the system started; stop leaves it started while particles drain.
        startParticleSystem: vi.fn((system: { _started?: boolean }) => {
            system._started = true;
        }),
        animateParticleSystem: vi.fn(),
        createParticleBillboard: vi.fn(() => ({ billboard: true })),
        syncParticleBillboard: vi.fn(),
        addBillboardSystemToScene: vi.fn(),
    };
});

import {
    parseNodeParticleSetFromSnippet,
    registerNodeParticleSet,
    stopParticleSystem,
    startParticleSystem,
    animateParticleSystem,
    createParticleBillboard,
    syncParticleBillboard,
    addBillboardSystemToScene,
} from "babylon-lite";
import type { NodeParticleSet as LiteNodeParticleSet } from "babylon-lite";

import { LiteCompatError } from "../src/error";
import { NodeParticleSystemSet, ParticleSystemSet } from "../src/particles/node-particle-system-set";
import { ParticleSystem } from "../src/particles/particle-system";
import { NullEngine } from "../src/engine/engine";
import { Scene } from "../src/scene/scene";

const parseMock = vi.mocked(parseNodeParticleSetFromSnippet);
const registerMock = vi.mocked(registerNodeParticleSet);
const stopMock = vi.mocked(stopParticleSystem);
const startMock = vi.mocked(startParticleSystem);
const animateMock = vi.mocked(animateParticleSystem);
const createBillboardMock = vi.mocked(createParticleBillboard);
const syncBillboardMock = vi.mocked(syncParticleBillboard);
const addBillboardMock = vi.mocked(addBillboardSystemToScene);

/** Minimal GPU-free stand-ins for the Lite engine/scene contexts a build needs. */
function makeScene(): { scene: Scene; liteScene: object; liteEngine: object; registrationHooks: Array<() => void> } {
    const liteEngine = { id: "engine" };
    const liteScene = { id: "scene" };
    const registrationHooks: Array<() => void> = [];
    const wrappers = new Map<object, ParticleSystem>();
    const scene = {
        _lite: liteScene,
        getEngine: () => ({ _lite: liteEngine }),
        _beforeLiteRegistration: (hook: () => void) => registrationHooks.push(hook) > 0,
        _wrapParticleSystem: (lite: never) => wrappers.get(lite) ?? wrappers.set(lite, ParticleSystem._fromLite(lite, scene)).get(lite),
        _particleSystemWrapper: (lite: object) => wrappers.get(lite),
        _unregisterParticleSystem: (lite: object) => wrappers.delete(lite),
    } as unknown as Scene;
    return { scene, liteScene, liteEngine, registrationHooks };
}

describe("NodeParticleSystemSet", () => {
    it("Parse(json).buildAsync forwards inline JSON to Lite (BJS defaults, empty snippet id)", async () => {
        parseMock.mockReset();
        const liteSet = { systems: [] } as unknown as LiteNodeParticleSet;
        parseMock.mockResolvedValueOnce(liteSet);
        const { scene, liteScene, liteEngine } = makeScene();

        const source = { name: "MyGraph", blocks: [] };
        const graph = NodeParticleSystemSet.Parse(source);
        expect(graph).toBeInstanceOf(NodeParticleSystemSet);
        expect(graph.name).toBe("MyGraph");
        expect(graph.getClassName()).toBe("NodeParticleSystemSet");

        const set = await graph.buildAsync(scene);
        expect(parseMock).toHaveBeenCalledWith(liteEngine, liteScene, "", { json: source });
        expect(set).toBeInstanceOf(ParticleSystemSet);
    });

    it("ParseFromSnippetAsync(id).buildAsync forwards the snippet id with no inline JSON", async () => {
        parseMock.mockReset();
        const liteSet = { systems: [] } as unknown as LiteNodeParticleSet;
        parseMock.mockResolvedValueOnce(liteSet);
        const { scene, liteScene, liteEngine } = makeScene();

        const graph = await NodeParticleSystemSet.ParseFromSnippetAsync("#W5054F");
        expect(graph.name).toBe("#W5054F");

        await graph.buildAsync(scene);
        expect(parseMock).toHaveBeenCalledWith(liteEngine, liteScene, "#W5054F", {});
    });

    it("ParseFromSnippetAsync reuses an existing set when passed one", async () => {
        const existing = new NodeParticleSystemSet("existing");
        const result = await NodeParticleSystemSet.ParseFromSnippetAsync("#ABC", existing);
        expect(result).toBe(existing);
        expect(result.name).toBe("#ABC");
    });

    it("throws on the programmatic graph-authoring surface", () => {
        const set = NodeParticleSystemSet.Parse({});
        expect(() => set.getBlockByName("x")).toThrow(LiteCompatError);
        expect(() => set.attachedBlocks).toThrow(LiteCompatError);
        expect(() => set.serialize()).toThrow(LiteCompatError);
        expect(() => set.editAsync()).toThrow(LiteCompatError);
        expect(() => NodeParticleSystemSet.CreateDefault("d")).toThrow(LiteCompatError);
    });

    it("does not repopulate a disposed scene when a delayed build completes", async () => {
        parseMock.mockReset();
        let resolveSet!: (set: LiteNodeParticleSet) => void;
        parseMock.mockReturnValueOnce(
            new Promise<LiteNodeParticleSet>((resolve) => {
                resolveSet = resolve;
            })
        );
        const scene = new Scene(new NullEngine());
        const build = NodeParticleSystemSet.Parse({}).buildAsync(scene);

        scene.dispose();
        resolveSet({ systems: [{ updateSpeed: 0.1, texture: null }] } as unknown as LiteNodeParticleSet);
        const set = await build;

        expect(set.systems).toHaveLength(1);
        expect(scene.particleSystems).toEqual([]);
    });
});

describe("ParticleSystemSet", () => {
    it("start() starts every system now, like Babylon.js, and registers the set for rendering once", async () => {
        parseMock.mockReset();
        registerMock.mockReset();
        startMock.mockClear();
        const s0 = { updateSpeed: 0.1, texture: null };
        const s1 = { updateSpeed: 0.1, texture: null };
        const liteSet = { systems: [s0, s1] } as unknown as LiteNodeParticleSet;
        parseMock.mockResolvedValueOnce(liteSet);
        const { scene, liteScene, registrationHooks } = makeScene();

        const set = await NodeParticleSystemSet.Parse({}).buildAsync(scene);
        set.start();
        set.start();
        expect(startMock.mock.calls).toEqual([[s0], [s1]]);
        // Registration waits for the scene's registration, when its texture loads have settled.
        expect(registerMock).not.toHaveBeenCalled();
        expect(registrationHooks).toHaveLength(1);

        registrationHooks[0]!();
        expect(registerMock).toHaveBeenCalledTimes(1);
        expect(registerMock).toHaveBeenCalledWith(liteScene, liteSet, { autoStart: false });
    });

    it("start() registers the Lite systems with the wrapper particleTexture bound", async () => {
        parseMock.mockReset();
        registerMock.mockReset();
        const s0 = { updateSpeed: 0.1, texture: null as unknown };
        const s1 = { updateSpeed: 0.1, texture: null as unknown };
        const liteSet = { systems: [s0, s1] } as unknown as LiteNodeParticleSet;
        parseMock.mockResolvedValueOnce(liteSet);
        const { scene, registrationHooks } = makeScene();

        const set = await NodeParticleSystemSet.Parse({}).buildAsync(scene);
        // The standard Babylon.js sequence: assign per-system textures, then start the set.
        const tex0 = { gpu: "tex0" };
        const tex1 = { gpu: "tex1" };
        set.systems[0]!.particleTexture = { _lite: tex0 } as never;
        set.systems[1]!.particleTexture = { _lite: tex1 } as never;
        set.start();

        expect(registrationHooks).toHaveLength(1);
        registrationHooks[0]!();
        expect(s0.texture).toBe(tex0);
        expect(s1.texture).toBe(tex1);
        expect(registerMock).toHaveBeenCalledTimes(1);
    });

    it("start() suppresses the per-system billboard build (Lite renders the set)", async () => {
        parseMock.mockReset();
        registerMock.mockReset();
        createBillboardMock.mockReset();
        addBillboardMock.mockReset();
        const s0 = { updateSpeed: 0.1, texture: null as unknown };
        const liteSet = { systems: [s0] } as unknown as LiteNodeParticleSet;
        parseMock.mockResolvedValueOnce(liteSet);
        const { scene, registrationHooks } = makeScene();

        const set = await NodeParticleSystemSet.Parse({}).buildAsync(scene);
        const system = set.systems[0]!;
        system.particleTexture = { _lite: { gpu: "tex" } } as never;
        system.start();
        set.start();

        expect(registrationHooks).toHaveLength(2);
        for (const run of registrationHooks) {
            run();
        }
        expect(createBillboardMock).not.toHaveBeenCalled();
        expect(addBillboardMock).not.toHaveBeenCalled();
        expect(registerMock).toHaveBeenCalledTimes(1);
    });

    it("isStarted() follows the Lite started state the set's start() sets, and stays true after stop()", async () => {
        parseMock.mockReset();
        const s0 = { updateSpeed: 0.1, texture: null, _started: false };
        const liteSet = { systems: [s0] } as unknown as LiteNodeParticleSet;
        parseMock.mockResolvedValueOnce(liteSet);
        const { scene } = makeScene();

        const set = await NodeParticleSystemSet.Parse({}).buildAsync(scene);
        const system = set.systems[0]!;
        expect(system.isStarted()).toBe(false);

        set.start();
        expect(system.isStarted()).toBe(true);

        system.stop();
        expect(system.isStarted()).toBe(true);

        // Lite clears the flag once a stopped system ends.
        s0._started = false;
        expect(system.isStarted()).toBe(false);
    });

    it("dispose() stops every built system and marks it disposed, so its registration removes it", async () => {
        parseMock.mockReset();
        stopMock.mockReset();
        const s0: { id: number; _disposed?: boolean } = { id: 0 };
        const s1: { id: number; _disposed?: boolean } = { id: 1 };
        const liteSet = { systems: [s0, s1] } as unknown as LiteNodeParticleSet;
        parseMock.mockResolvedValueOnce(liteSet);
        const { scene } = makeScene();

        const set = await NodeParticleSystemSet.Parse({}).buildAsync(scene);
        set.dispose();
        expect(stopMock.mock.calls).toEqual([[s0], [s1]]);
        expect(s0._disposed).toBe(true);
        expect(s1._disposed).toBe(true);
        expect(set.systems).toEqual([]);
    });

    it("a directly-constructed empty set is inert (no systems, no forwarding)", () => {
        registerMock.mockReset();
        stopMock.mockReset();
        const set = new ParticleSystemSet();
        expect(set.getClassName()).toBe("ParticleSystemSet");
        expect(set.systems).toEqual([]);
        set.start();
        set.dispose();
        expect(registerMock).not.toHaveBeenCalled();
        expect(stopMock).not.toHaveBeenCalled();
    });

    it("systems returns stable-identity ParticleSystem wrappers over the built Lite systems", async () => {
        parseMock.mockReset();
        const s0 = { updateSpeed: 0.1, texture: null };
        const liteSet = { systems: [s0] } as unknown as LiteNodeParticleSet;
        parseMock.mockResolvedValueOnce(liteSet);
        const { scene } = makeScene();

        const set = await NodeParticleSystemSet.Parse({}).buildAsync(scene);
        const systems = set.systems;
        expect(systems).toHaveLength(1);
        expect(systems[0]).toBeInstanceOf(ParticleSystem);
        expect(systems[0]!.getClassName()).toBe("ParticleSystem");
        // Stable identity across reads.
        expect(set.systems[0]).toBe(systems[0]);
    });
});

describe("ParticleSystem (per-system NPE handle)", () => {
    beforeEach(() => {
        parseMock.mockReset();
        startMock.mockReset();
        animateMock.mockReset();
        stopMock.mockReset();
        createBillboardMock.mockReset();
        createBillboardMock.mockReturnValue({ billboard: true } as never);
        syncBillboardMock.mockReset();
        addBillboardMock.mockReset();
    });

    async function buildOneSystem(lite: object) {
        const liteSet = { systems: [lite] } as unknown as LiteNodeParticleSet;
        parseMock.mockResolvedValueOnce(liteSet);
        const scene = makeScene();
        const set = await NodeParticleSystemSet.Parse({}).buildAsync(scene.scene);
        const system = set.systems[0]!;
        return { system, ...scene };
    }

    it("imperative construction throws (Lite has no graph-authoring API)", () => {
        expect(() => new ParticleSystem()).toThrow(LiteCompatError);
    });

    it("updateSpeed proxies the backing Lite system", async () => {
        const lite = { updateSpeed: 0.0167, texture: null };
        const { system } = await buildOneSystem(lite);
        expect(system.updateSpeed).toBe(0.0167);
        system.updateSpeed = 0;
        expect(lite.updateSpeed).toBe(0);
    });

    it("start() forwards to startParticleSystem on every call (Babylon.js restarts emission)", async () => {
        const lite = { updateSpeed: 0.1, texture: null };
        const { system } = await buildOneSystem(lite);
        system.start();
        system.start();
        expect(startMock.mock.calls).toEqual([[lite], [lite]]);
    });

    it("start() → stop() → start() resumes emission", async () => {
        const lite = { updateSpeed: 0.1, texture: null };
        const { system, registrationHooks } = await buildOneSystem(lite);
        system.start();
        system.stop();
        system.start();
        expect(startMock).toHaveBeenCalledTimes(2);
        expect(stopMock).toHaveBeenCalledTimes(1);
        // The one-time billboard snapshot stays requested exactly once.
        expect(registrationHooks).toHaveLength(1);
    });

    it("keeps isStarted() true after stop(), matching Babylon.js lifecycle semantics", async () => {
        const lite = { updateSpeed: 0.1, texture: null };
        const { system } = await buildOneSystem(lite);
        expect(system.isStarted()).toBe(false);
        system.start();
        system.stop();
        expect(system.isStarted()).toBe(true);
    });

    it("animate() uses preWarmStepOffset while prewarming and ratio 1 otherwise", async () => {
        const lite = { updateSpeed: 0.1, texture: null };
        const { system } = await buildOneSystem(lite);
        system.preWarmStepOffset = 4;
        system.animate(true);
        system.animate();
        system.preWarmStepOffset = 1;
        system.animate(true);
        expect(animateMock.mock.calls).toEqual([
            [lite, 4],
            [lite, 1],
            [lite, 1],
        ]);
    });

    it("stop()/dispose() forward to stopParticleSystem, and dispose() marks the Lite system disposed", async () => {
        const lite: { updateSpeed: number; texture: null; _disposed?: boolean } = { updateSpeed: 0.1, texture: null };
        const { system } = await buildOneSystem(lite);
        system.stop();
        expect(lite._disposed).toBeUndefined();
        system.dispose();
        expect(stopMock.mock.calls).toEqual([[lite], [lite]]);
        expect(lite._disposed).toBe(true);
    });

    it("preserves the Lite system name and reads isStarted() from the Lite system", async () => {
        const lite = { name: "sparks", updateSpeed: 0.1, texture: null, _started: true };
        const { system } = await buildOneSystem(lite);

        expect(system.name).toBe("sparks");
        expect(system.isStarted()).toBe(true);
    });

    it("start() requests a billboard snapshot at scene registration that builds from the loaded texture and renders once", async () => {
        const lite = { updateSpeed: 0.1, texture: null as unknown };
        const { system, scene, liteScene, registrationHooks } = await buildOneSystem(lite);
        // Mirror the ported oracle: assign a (loaded) particle texture, then start.
        const loadedTexture2D = { gpu: "tex" };
        system.particleTexture = { _lite: loadedTexture2D } as never;
        expect(system.particleTexture).not.toBeNull();
        system.start();
        // Nothing rendered until the scene registers.
        expect(createBillboardMock).not.toHaveBeenCalled();
        expect(registrationHooks).toHaveLength(1);

        registrationHooks[0]!();
        expect(lite.texture).toBe(loadedTexture2D);
        expect(createBillboardMock).toHaveBeenCalledWith(lite);
        expect(syncBillboardMock).toHaveBeenCalledWith(lite, { billboard: true });
        expect(addBillboardMock).toHaveBeenCalledWith(liteScene, { billboard: true });
        void scene;
    });

    it("the registration snapshot skips rendering when no texture is available", async () => {
        const lite = { updateSpeed: 0.1, texture: null as unknown };
        const { system, registrationHooks } = await buildOneSystem(lite);
        system.start();
        expect(registrationHooks).toHaveLength(1);
        registrationHooks[0]!();
        expect(createBillboardMock).not.toHaveBeenCalled();
        expect(addBillboardMock).not.toHaveBeenCalled();
    });
});
