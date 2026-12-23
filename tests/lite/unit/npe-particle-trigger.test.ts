import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import type { SurfaceContext } from "../../../packages/babylon-lite/src/engine/surface";
import { createTranslationMat4 } from "../../../packages/babylon-lite/src/math/create-translation-mat4";
import { buildNodeParticleSet, type BuildNodeParticleOptions } from "../../../packages/babylon-lite/src/particle/node/npe-build";
import { withNodeParticleEmitterProvider } from "../../../packages/babylon-lite/src/particle/node/npe-emitter-provider";
import { normalizeNodeParticleGraph } from "../../../packages/babylon-lite/src/particle/node/npe-graph-plumbing";
import { parseNodeParticleSource } from "../../../packages/babylon-lite/src/particle/node/npe-parser";
import { getParticleSystems, registerNodeParticleSet } from "../../../packages/babylon-lite/src/particle/particle-scene";
import { animateParticleSystem, startParticleSystem, stopParticleSystem } from "../../../packages/babylon-lite/src/particle/particle-system";
import { createSceneContext, disposeScene } from "../../../packages/babylon-lite/src/scene/scene-core";
import { getSceneBillboardSystems, onSceneBillboardSystemsChanged } from "../../../packages/babylon-lite/src/sprite/billboard-scene";
import type { Texture2D } from "../../../packages/babylon-lite/src/texture/texture-2d";

function link(name: string, targetBlockId: number, targetConnectionName = "output") {
    return { name, targetBlockId, targetConnectionName };
}

interface FixtureBlock {
    id: number;
    customType: string;
    inputs: (ReturnType<typeof link> | { name: string; value: number })[];
    startDelay?: number;
    [key: string]: unknown;
}

function graphBlocks({
    count = 2,
    limit,
    delay,
    condition = 1,
    startDelay = 0,
    preWarmCycles = 0,
    target = 10,
}: { count?: number; limit?: number; delay?: number; condition?: number; startDelay?: number; preWarmCycles?: number; target?: number } = {}): FixtureBlock[] {
    return [
        { id: 1, customType: "SystemBlock", name: "parent", capacity: 10, manualEmitCount: count, updateSpeed: 0.25, preWarmCycles, inputs: [link("particle", 5)] },
        { id: 2, customType: "CreateParticleBlock", inputs: [{ name: "lifeTime", value: 10 }] },
        { id: 3, customType: "PointShapeBlock", inputs: [link("particle", 2)] },
        { id: 4, customType: "BasicPositionUpdateBlock", inputs: [link("particle", 3)] },
        { id: 5, customType: "ParticleTriggerBlock", limit, delay, inputs: [link("input", 4), { name: "condition", value: condition }, link("system", target, "system")] },
        {
            id: 10,
            customType: "SystemBlock",
            name: "burst",
            capacity: 4,
            doNoStart: true,
            isLocal: true,
            manualEmitCount: 1,
            startDelay,
            updateSpeed: 0.5,
            inputs: [link("particle", 12)],
        },
        { id: 11, customType: "CreateParticleBlock", inputs: [{ name: "lifeTime", value: 0.5 }, link("size", 13)] },
        { id: 12, customType: "PointShapeBlock", inputs: [link("particle", 11)] },
        {
            id: 13,
            customType: "ParticleRandomBlock",
            lockMode: 3,
            inputs: [
                { name: "min", value: 2 },
                { name: "max", value: 3 },
            ],
        },
    ];
}

async function fixture(blocks: object[], options: BuildNodeParticleOptions = { emitter: { x: 2, y: 3, z: 4 } }) {
    const engine = { _currentDelta: 1000 / 60 } as EngineContext;
    const scene = createSceneContext({ engine, _renderingContexts: [] } as unknown as SurfaceContext, { defaultRenderTask: false });
    const set = await buildNodeParticleSet(engine, scene, parseNodeParticleSource({ blocks }), options);
    for (const system of set.systems) {
        system.texture = { width: 1, height: 1 } as Texture2D;
    }
    return { scene, set, parent: set.systems.find((system) => system.name === "parent")!, template: set.systems.find((system) => system.name === "burst")! };
}

function lifecycleBlocks(events: ("onStart" | "onEnd")[], settings: { startDelay?: number; disposeOnStop?: boolean; preWarmCycles?: number } = {}): FixtureBlock[] {
    const blocks = graphBlocks({ count: 1 });
    const parent = blocks.find((block) => block.id === 1)!;
    Object.assign(parent, settings);
    parent.inputs = [link("particle", 4), ...events.map((name) => link(name, name === "onStart" ? 10 : 20, "system"))];
    const burst = blocks.find((block) => block.id === 10)!;
    return [...blocks.filter((block) => block.id !== 5), { ...burst, id: 20, name: "end", inputs: [link("particle", 12)] }];
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("SystemBlock lifecycle triggers", () => {
    it("replays implicit point emitters for a shape-less parent and its local burst", async () => {
        const blocks = lifecycleBlocks(["onStart"]);
        blocks.find((block) => block.id === 4)!.inputs = [link("particle", 2, "particle")];
        blocks.find((block) => block.id === 10)!.inputs = [link("particle", 11, "particle")];
        const { scene, parent } = await fixture(blocks);
        startParticleSystem(parent);
        const child = getParticleSystems(scene)[0]!;
        for (const system of [parent, child]) {
            animateParticleSystem(system, 1);
            expect(system.buffer.posY[0]).toBe(3);
            expect(system.buffer.dirY[0]).toBe(1);
        }
        disposeScene(scene);
    });

    it("fires once per effective start and consumes all armed end triggers on the first stop", async () => {
        const { scene, parent, template } = await fixture(lifecycleBlocks(["onStart", "onEnd"]).reverse());
        startParticleSystem(template);
        stopParticleSystem(parent);
        expect(getParticleSystems(scene)).toHaveLength(0);
        startParticleSystem(parent);
        startParticleSystem(parent);
        const children = getParticleSystems(scene);
        expect(children.map((child) => child.name)).toEqual(["burst", "burst"]);
        stopParticleSystem(parent);
        stopParticleSystem(parent);
        expect(children.map((child) => child.name)).toEqual(["burst", "burst", "end", "end"]);
        expect(children[2]!.buffer).not.toBe(children[3]!.buffer);
        startParticleSystem(parent);
        stopParticleSystem(parent);
        expect(children.slice(4).map((child) => child.name)).toEqual(["burst", "end"]);
        expect(scene._beforeRender).toHaveLength(0);
        disposeScene(scene);
    });

    it("snapshots the current emitter at delayed start and stop without following it afterwards", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        let x = 1;
        const { scene, parent } = await fixture(
            lifecycleBlocks(["onStart", "onEnd"], { startDelay: 50 }),
            withNodeParticleEmitterProvider(() => createTranslationMat4(x, 3, 4))
        );
        startParticleSystem(parent);
        vi.advanceTimersByTime(49);
        expect(getParticleSystems(scene)).toHaveLength(0);
        x = 5;
        vi.advanceTimersByTime(1);
        x = 8;
        stopParticleSystem(parent);
        x = 13;
        const children = getParticleSystems(scene);
        for (const child of children) {
            animateParticleSystem(child, 1);
        }
        expect(children.map((child) => child.buffer.posX[0])).toEqual([5, 8]);
        disposeScene(scene);
    });

    it("runs the start notification after pre-warm and does not arm a stop retroactively", async () => {
        const { scene, parent } = await fixture(lifecycleBlocks(["onStart", "onEnd"], { preWarmCycles: 1, disposeOnStop: true }));
        startParticleSystem(parent);
        expect(parent._stopped).toBe(true);
        stopParticleSystem(parent);
        expect(getParticleSystems(scene).map((child) => child.name)).toEqual(["burst"]);
        disposeScene(scene);
    });

    it("keeps the completed start burst when pre-warm drains the parent, but rejects a later restart", async () => {
        const blocks = lifecycleBlocks(["onStart", "onEnd"], { preWarmCycles: 3, disposeOnStop: true });
        blocks.find((block) => block.id === 1)!.updateSpeed = 0.5;
        blocks.find((block) => block.id === 2)!.inputs = [{ name: "lifeTime", value: 0.5 }];
        const { scene, parent } = await fixture(blocks);
        startParticleSystem(parent);
        expect(parent._disposed).toBe(true);
        startParticleSystem(parent);
        const children = getParticleSystems(scene);
        expect(children.map((child) => child.name)).toEqual(["burst"]);
        animateParticleSystem(children[0]!, 1);
        expect(children[0]!.buffer.alive).toBe(1);
        disposeScene(scene);
    });

    it.each(["onStart", "onEnd"] as const)("skips %s replay if the emitter provider disposes the source", async (event) => {
        const matrix = createTranslationMat4(1, 2, 3);
        const provider = vi.fn(() => matrix);
        const { scene, parent } = await fixture(lifecycleBlocks([event]), withNodeParticleEmitterProvider(provider));
        if (event === "onEnd") {
            startParticleSystem(parent);
            startParticleSystem(parent);
        }
        provider.mockImplementationOnce(() => {
            parent._disposed = true;
            return matrix;
        });
        if (event === "onStart") {
            startParticleSystem(parent);
        } else {
            stopParticleSystem(parent);
        }
        expect(parent._disposed).toBe(true);
        expect(getParticleSystems(scene)).toHaveLength(0);
        disposeScene(scene);
    });

    it("preserves armed end bursts when a live emitter sample fails during stop", async () => {
        let x = 1;
        const { scene, parent } = await fixture(
            lifecycleBlocks(["onEnd"]),
            withNodeParticleEmitterProvider(() => createTranslationMat4(x, 0, 0))
        );
        startParticleSystem(parent);
        startParticleSystem(parent);
        x = Number.NaN;
        expect(() => stopParticleSystem(parent)).toThrow("finite 16-element matrix");
        expect(getParticleSystems(scene)).toHaveLength(0);
        x = 5;
        stopParticleSystem(parent);
        const children = getParticleSystems(scene);
        for (const child of children) {
            animateParticleSystem(child, 1);
        }
        expect(children.map((child) => child.buffer.posX[0])).toEqual([5, 5]);
        disposeScene(scene);
    });

    it("spawns on target duration while the parent is still draining and ticks the child in the same frame", async () => {
        const blocks = lifecycleBlocks(["onEnd"]);
        const root = blocks.find((block) => block.id === 1)!;
        root.inputs.push({ name: "targetStopDuration", value: 0.5 });
        let calls = 0;
        const { scene, parent, set } = await fixture(
            blocks,
            withNodeParticleEmitterProvider(() => createTranslationMat4(++calls, 0, 0))
        );
        registerNodeParticleSet(scene, set);
        scene._update();
        expect(getParticleSystems(scene)).toHaveLength(3);
        scene._update();
        expect(parent._stopped).toBe(true);
        expect(parent.buffer.alive).toBe(1);
        const end = getParticleSystems(scene)[3]!;
        expect(end.name).toBe("end");
        expect(end.buffer.alive).toBe(1);
        expect(calls).toBe(3);
        expect(end.buffer.posX[0]).toBe(3);
        expect(getSceneBillboardSystems(scene).at(-1)!.count).toBe(1);
        disposeScene(scene);
    });

    it("lets a delayed end burst outlive a self-disposing root, but not the scene", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        const blocks = lifecycleBlocks(["onEnd"], { disposeOnStop: true });
        blocks.find((block) => block.id === 20)!.startDelay = 10;
        const { scene, parent } = await fixture(blocks);
        startParticleSystem(parent);
        animateParticleSystem(parent, 1);
        const end = getParticleSystems(scene)[0]!;
        animateParticleSystem(parent, 40);
        animateParticleSystem(parent, 1);
        expect(parent._disposed).toBe(true);
        vi.advanceTimersByTime(10);
        animateParticleSystem(end, 1);
        expect(end.buffer.alive).toBe(1);
        disposeScene(scene);
        expect(end._disposed).toBe(true);
    });

    it("replays nested lifecycle triggers independently on each clone", async () => {
        const blocks = lifecycleBlocks(["onStart"]);
        blocks.find((block) => block.id === 10)!.inputs.push(link("onEnd", 20, "system"));
        const { scene, parent } = await fixture(blocks);
        startParticleSystem(parent);
        startParticleSystem(parent);
        const children = getParticleSystems(scene);
        for (const child of children) {
            animateParticleSystem(child, 1);
        }
        expect(children.map((child) => child.name)).toEqual(["burst", "burst", "end", "end"]);
        expect(children.map((child) => child.buffer.alive)).toEqual([1, 1, 1, 1]);
        disposeScene(scene);
    });

    it("keeps an end burst alive when a particle trigger releases its own child", async () => {
        const blocks = graphBlocks({ count: 1 });
        const burst = blocks.find((block) => block.id === 10)!;
        blocks.push({ ...burst, id: 20, name: "end", inputs: [...burst.inputs] });
        burst.inputs.push(link("onEnd", 20, "system"));
        const { scene, parent } = await fixture(blocks);
        startParticleSystem(parent);
        animateParticleSystem(parent, 1);
        animateParticleSystem(parent, 1);
        const children = getParticleSystems(scene);
        const child = children[0]!;
        animateParticleSystem(child, 1);
        const end = children[1]!;
        parent._disposed = true;
        animateParticleSystem(parent, 1);
        await Promise.resolve();
        expect(child._disposed).toBe(true);
        expect(getParticleSystems(scene)).toEqual([end]);
        animateParticleSystem(end, 1);
        expect(end.buffer.alive).toBe(1);
        disposeScene(scene);
    });

    it("does not fire a scheduled start after scene disposal", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        const { scene, parent } = await fixture(lifecycleBlocks(["onStart", "onEnd"], { startDelay: 10 }));
        startParticleSystem(parent);
        disposeScene(scene);
        vi.advanceTimersByTime(10);
        stopParticleSystem(parent);
        expect(getParticleSystems(scene)).toHaveLength(0);
    });

    it("rejects missing targets, wrong outputs and mixed or direct cycles before starting", async () => {
        const invalid = lifecycleBlocks([]);
        const root = invalid.find((block) => block.id === 1)!;
        for (const input of [
            { name: "onEnd", targetBlockId: 20 },
            { name: "onStart", targetConnectionName: "system" },
        ]) {
            await expect(fixture([{ ...root, inputs: [...root.inputs, input] }, ...invalid.slice(1)])).rejects.toThrow("SystemBlock.system");
        }
        root.inputs.push(link("onStart", 99, "system"));
        await expect(fixture(invalid)).rejects.toThrow("SystemBlock.system");
        root.inputs[1] = link("onStart", 10, "output");
        await expect(fixture(invalid)).rejects.toThrow("SystemBlock.system");
        root.inputs[1] = link("onEnd", 1, "system");
        await expect(fixture(invalid)).rejects.toThrow("sub-emitter cycle");
        const mixed = graphBlocks();
        mixed.find((block) => block.id === 10)!.inputs.push(link("onStart", 1, "system"));
        await expect(fixture(mixed)).rejects.toThrow("sub-emitter cycle");
    });
});

describe("ParticleTriggerBlock", () => {
    it.each([false, true])("spawns independent systems in the same frame at the updated world positions (template first: %s)", async (first) => {
        const blocks = graphBlocks({ delay: 0, condition: -1 });
        const { scene, set, parent, template } = await fixture(first ? blocks.reverse() : blocks);
        registerNodeParticleSet(scene, set);
        scene._update();
        expect(getParticleSystems(scene)).toHaveLength(2);
        parent.buffer.posX[1] = 7;
        scene._update();
        const systems = getParticleSystems(scene);
        expect(systems).toHaveLength(4);
        expect(set.systems).toHaveLength(2);
        expect(template._started).toBe(false);
        expect(template.buffer.alive).toBe(0);
        expect(parent.buffer.alive).toBe(2);
        const a = systems[2]!;
        const b = systems[3]!;
        expect(a.buffer).not.toBe(b.buffer);
        expect(a.texture).toBe(template.texture);
        expect(a.buffer.alive).toBe(1);
        expect(a.buffer.size[0]).toBeGreaterThanOrEqual(2);
        expect([a.buffer.posX[0], a.buffer.posY[0], a.buffer.posZ[0], b.buffer.posX[0]]).toEqual([2, 3.25, 4, 7]);
        expect(getSceneBillboardSystems(scene).map((billboard) => billboard.count)).toEqual(first ? [0, 2, 1, 1] : [2, 0, 1, 1]);
        disposeScene(scene);
    });

    it("anchors the clone to the triggering particle, not the template's moving emitter", async () => {
        let x = 2;
        const provider = vi.fn(() => createTranslationMat4(x, 3, 4));
        const { scene, parent } = await fixture(graphBlocks({ count: 1 }), withNodeParticleEmitterProvider(provider));
        startParticleSystem(parent);
        animateParticleSystem(parent, 1);
        x = 8;
        animateParticleSystem(parent, 1);
        const child = getParticleSystems(scene)[0]!;
        x = 12;
        provider.mockClear();
        animateParticleSystem(child, 1);
        expect(provider).not.toHaveBeenCalled();
        expect([child.buffer.posX[0], child.buffer.posY[0], child.buffer.posZ[0]]).toEqual([2, 3.25, 4]);
        disposeScene(scene);
    });

    it("uses the wall clock, not simulation time, for the default 250 ms delay", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const { scene, parent } = await fixture(graphBlocks());
        startParticleSystem(parent);
        animateParticleSystem(parent, 1);
        animateParticleSystem(parent, 1);
        const children = getParticleSystems(scene);
        expect(children).toHaveLength(1);
        vi.setSystemTime(Date.now() + 249);
        animateParticleSystem(parent, 10);
        expect(children).toHaveLength(1);
        vi.setSystemTime(Date.now() + 1);
        animateParticleSystem(parent, 1);
        expect(children).toHaveLength(2);
        expect(scene._beforeRender).toHaveLength(0);
        animateParticleSystem(children[0]!, 1);
        expect(children[0]!.buffer.posY[0]).toBe(3.25);
        disposeScene(scene);
    });

    it.each([
        [undefined, 5],
        [0, 7],
        [1, 1],
    ] as const)("enforces limit %s across live and draining children", async (limit, expected) => {
        const { scene, set } = await fixture(graphBlocks({ count: 7, limit, delay: 0 }));
        registerNodeParticleSet(scene, set);
        scene._update();
        scene._update();
        const systems = getParticleSystems(scene);
        expect(systems).toHaveLength(2 + expected);
        const first = systems[2]!;
        expect(first._stopped).toBe(true);
        scene._update();
        expect(systems).toHaveLength(2 + (limit === 0 ? 14 : expected));
        expect(first.buffer.alive).toBe(0);
        expect(first._started).toBe(true);
        scene._update();
        await Promise.resolve();
        expect(systems).not.toContain(first);
        scene._update();
        expect(systems.length).toBeGreaterThanOrEqual(2 + expected);
        disposeScene(scene);
    });

    it("evaluates the condition per particle before consuming a slot", async () => {
        const blocks = graphBlocks({ limit: 1 });
        const trigger = blocks.find((block) => block.id === 5)!;
        trigger.inputs[1] = link("condition", 20);
        const { scene, parent, set } = await fixture([...blocks, { id: 20, customType: "ParticleInputBlock", contextualValue: 0x19 }]);
        registerNodeParticleSet(scene, set);
        scene._update();
        parent.buffer.size[0] = 0;
        parent.buffer.posX[1] = 9;
        scene._update();
        expect(getParticleSystems(scene)[2]!.buffer.posX[0]).toBe(9);
        disposeScene(scene);
    });

    it.each(["parent", "scene"])("cancels a pre-warmed parent's delayed child on %s disposal but not stop", async (owner) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
        const { scene, parent, set } = await fixture(graphBlocks({ startDelay: 50, preWarmCycles: 2, limit: 1 }));
        registerNodeParticleSet(scene, set);
        const child = getParticleSystems(scene)[1]!;
        stopParticleSystem(parent);
        scene._update();
        expect(child.name).toBe("burst");
        expect(child._disposed).not.toBe(true);
        if (owner === "parent") {
            parent._disposed = true;
            scene._update();
        } else {
            disposeScene(scene);
        }
        vi.advanceTimersByTime(50);
        await Promise.resolve();
        expect(child._started).toBe(false);
        expect(child._disposed).toBe(true);
        expect(getParticleSystems(scene)).not.toContain(child);
        disposeScene(scene);
    });

    it.each(["parent", "child"])("releases a disposed manual parent's children when stepping the %s", async (next) => {
        const { scene, parent } = await fixture(graphBlocks({ delay: 0 }));
        startParticleSystem(parent);
        animateParticleSystem(parent, 1);
        animateParticleSystem(parent, 1);
        const children = getParticleSystems(scene);
        expect(children).toHaveLength(2);
        const child = children[0]!;
        animateParticleSystem(child, 1);
        parent._disposed = true;
        animateParticleSystem(next === "parent" ? parent : child, 1);
        expect(children.every((system) => system._disposed)).toBe(true);
        expect(child.buffer.alive).toBe(1);
        await Promise.resolve();
        expect(children).toHaveLength(0);
        disposeScene(scene);
    });

    it("releases a delayed manual child even when the disposed parent is never stepped again", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        const { scene, parent } = await fixture(graphBlocks({ startDelay: 50, preWarmCycles: 2, limit: 1 }));
        startParticleSystem(parent);
        const child = getParticleSystems(scene)[0]!;
        parent._disposed = true;
        vi.advanceTimersByTime(50);
        await Promise.resolve();
        expect(child._started).toBe(false);
        expect(child._disposed).toBe(true);
        expect(getParticleSystems(scene)).toHaveLength(0);
        disposeScene(scene);
    });

    it("keeps child registration intact if a billboard listener throws", async () => {
        const { scene, set, parent } = await fixture(graphBlocks({ limit: 1 }));
        registerNodeParticleSet(scene, set);
        scene._update();
        const unsubscribe = onSceneBillboardSystemsChanged(scene, () => {
            throw new Error("publication");
        });
        expect(() => scene._update()).toThrow("publication");
        unsubscribe();
        scene._update();
        expect(getSceneBillboardSystems(scene)).toHaveLength(3);
        parent._disposed = true;
        scene._update();
        await Promise.resolve();
        expect(getSceneBillboardSystems(scene)).toHaveLength(1);
        disposeScene(scene);
    });

    it("reuses decoded pixels and gives each clone fresh random sprite columns", async () => {
        const fetch = vi.fn(async () => ({ ok: true, blob: async () => ({}) }));
        vi.stubGlobal("fetch", fetch);
        vi.stubGlobal("createImageBitmap", async () => ({ width: 1, height: 1, close: vi.fn() }));
        vi.stubGlobal(
            "OffscreenCanvas",
            class {
                getContext() {
                    return { drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray([255, 0, 0, 255]) }) };
                }
            }
        );
        const blocks = graphBlocks({ delay: 0 });
        blocks.find((block) => block.id === 10)!.inputs[0] = link("particle", 14);
        const { scene, parent, template } = await fixture([
            ...blocks,
            { id: 14, customType: "UpdateNoiseBlock", inputs: [link("particle", 15), link("noiseTexture", 16, "texture")] },
            { id: 15, customType: "SetupSpriteSheetBlock", randomStartCell: true, start: 2, end: 5, inputs: [link("particle", 12)] },
            { id: 16, customType: "ParticleTextureSourceBlock", url: "noise.png" },
        ]);
        startParticleSystem(parent);
        animateParticleSystem(parent, 1);
        animateParticleSystem(parent, 1);
        const systems = getParticleSystems(scene);
        expect(systems).toHaveLength(2);
        const a = systems[0]!;
        const b = systems[1]!;
        expect(a._spriteSheet!.cellIndex).not.toBe(b._spriteSheet!.cellIndex);
        expect(a._spriteSheet!.cellIndex).not.toBe(template._spriteSheet!.cellIndex);
        animateParticleSystem(a, 1);
        animateParticleSystem(a, 0.5);
        expect(a.buffer.dirX[0]).toBe(25);
        expect(b.buffer.alive).toBe(0);
        expect(fetch).toHaveBeenCalledTimes(1);
        disposeScene(scene);
    });

    it("propagates live registration and disposal through nested templates", async () => {
        const blocks = graphBlocks({ limit: 1 });
        blocks.find((block) => block.id === 10)!.inputs[0] = link("particle", 20);
        const { scene, set, parent } = await fixture([
            ...blocks,
            { id: 20, customType: "ParticleTriggerBlock", inputs: [link("input", 12), { name: "condition", value: 1 }, link("system", 21, "system")] },
            { id: 21, customType: "SystemBlock", name: "nested", capacity: 1, manualEmitCount: 1, doNoStart: true, inputs: [link("particle", 12)] },
        ]);
        registerNodeParticleSet(scene, set);
        scene._update();
        scene._update();
        scene._update();
        const systems = getParticleSystems(scene);
        expect(systems.map((system) => system.name)).toEqual(["parent", "burst", "nested", "burst", "nested"]);
        expect(systems[4]!.buffer.alive).toBe(1);
        parent._disposed = true;
        scene._update();
        await Promise.resolve();
        expect(systems).toEqual(set.systems.slice(1));
        disposeScene(scene);
    });

    it("recognizes the trigger's input as particle flow during normalization", async () => {
        const blocks = graphBlocks();
        blocks.find((block) => block.id === 5)!.inputs[0] = link("input", 20);
        const graph = parseNodeParticleSource({ blocks: [...blocks, { id: 20, customType: "ParticleDebugBlock", inputs: [link("input", 4)] }] });
        await expect(normalizeNodeParticleGraph(graph)).rejects.toThrow("does not support particle flow");
    });

    it("rejects unresolved or recursive templates before pre-warm", async () => {
        await expect(fixture(graphBlocks({ target: 3 }))).rejects.toThrow("requires a SystemBlock.system");
        await expect(fixture(graphBlocks({ target: 1 }))).rejects.toThrow("sub-emitter cycle");
        const blocks = graphBlocks();
        blocks.find((block) => block.id === 10)!.inputs[0] = link("particle", 20);
        await expect(fixture([...blocks, { id: 20, customType: "ParticleTriggerBlock", inputs: [link("input", 12), link("system", 1, "system")] }])).rejects.toThrow(
            "sub-emitter cycle"
        );
    });
});
