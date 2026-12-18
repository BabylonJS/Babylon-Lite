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

function graphBlocks({
    count = 2,
    limit,
    delay,
    condition = 1,
    startDelay = 0,
    preWarmCycles = 0,
    target = 10,
}: { count?: number; limit?: number; delay?: number; condition?: number; startDelay?: number; preWarmCycles?: number; target?: number } = {}) {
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

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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
