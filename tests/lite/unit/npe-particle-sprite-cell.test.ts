import { describe, expect, it, vi, type MockInstance } from "vitest";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene";
import { buildNodeParticleSet } from "../../../packages/babylon-lite/src/particle/node/npe-build";
import { makeExtraContextualGetter } from "../../../packages/babylon-lite/src/particle/node/npe-contextual-extra";
import { parseNodeParticleSource } from "../../../packages/babylon-lite/src/particle/node/npe-parser";
import { column, spawnParticle } from "../../../packages/babylon-lite/src/particle/particle-buffer";
import { animateParticleSystem, createParticleSystem, startParticleSystem, type ParticleSystem } from "../../../packages/babylon-lite/src/particle/particle-system";

const CTX_SPRITE_CELL_INDEX = 0x0010;
const CTX_SPRITE_CELL_START = 0x0011;
const CTX_SPRITE_CELL_END = 0x0012;

type GraphBlock = Record<string, unknown>;

function particle(targetBlockId: number): Record<string, unknown> {
    return { name: "particle", targetBlockId, targetConnectionName: targetBlockId === 1 ? "particle" : "output" };
}

const create: GraphBlock = { customType: "BABYLON.CreateParticleBlock", id: 1, inputs: [] };
const cellValue: GraphBlock = { customType: "BABYLON.ParticleInputBlock", id: 2, type: 0x0002, value: 3.7, inputs: [] };

function updateCellIndex(id: number, particleSource: number): GraphBlock {
    return { customType: "BABYLON.UpdateSpriteCellIndexBlock", id, inputs: [particle(particleSource), { name: "cellIndex", targetBlockId: 2, targetConnectionName: "output" }] };
}

function setupSheet(id: number, particleSource: number): GraphBlock {
    return { customType: "BABYLON.SetupSpriteSheetBlock", id, start: 2, end: 5, width: 64, height: 64, inputs: [particle(particleSource)] };
}

async function build(blocks: GraphBlock[], lastId: number, extraSystemInputs: Record<string, unknown>[] = [], capacity = 4): Promise<ParticleSystem> {
    const system = { customType: "BABYLON.SystemBlock", id: 99, capacity, inputs: [particle(lastId), ...extraSystemInputs] };
    const set = await buildNodeParticleSet({} as EngineContext, {} as SceneContext, parseNodeParticleSource({ blocks: [...blocks, system] }));
    return set.systems[0]!;
}

function connect(name: string, targetBlockId: number): Record<string, unknown> {
    return { name, targetBlockId, targetConnectionName: "output" };
}

function floatInput(id: number, value: number): GraphBlock {
    return { customType: "BABYLON.ParticleInputBlock", id, type: 0x0002, value, inputs: [] };
}

const cellSource = (id: number): GraphBlock => ({ customType: "BABYLON.ParticleInputBlock", id, contextualValue: CTX_SPRITE_CELL_INDEX, inputs: [] });
// The creation-time size reads the cell, so a stale reused slot would leak into the new particle's size.
const createSizedByCell: GraphBlock = { customType: "BABYLON.CreateParticleBlock", id: 1, inputs: [connect("lifeTime", 10), connect("size", 11)] };
const sizedByCellInputs = [floatInput(10, 0.75), cellSource(11), cellValue];
const createLived: GraphBlock = { customType: "BABYLON.CreateParticleBlock", id: 1, inputs: [connect("lifeTime", 10)] };

const spriteUpdate = (id: number, particleSource: number): GraphBlock => ({ customType: "BABYLON.BasicSpriteUpdateBlock", id, inputs: [particle(particleSource)] });
const sheet = (id: number, particleSource: number, start: number, randomStartCell: boolean): GraphBlock => ({
    ...setupSheet(id, particleSource),
    start,
    end: start + 3,
    loop: false,
    randomStartCell,
});

/**
 * Runs a one-slot system at two births per second and half-second steps, recording [age, cell, random draws] after each frame.
 * With a 0.75 lifetime, frame 3 kills the particle on its clamped last update and respawns into the same slot.
 */
function recordSpriteFrames(system: ParticleSystem, random: MockInstance, count: number): number[][] {
    const buffer = system.buffer;
    system.emitRate = 2;
    system.updateSpeed = 0.5;
    const cellIndex = column(buffer, "sprite.cellIndex", Int32Array);
    startParticleSystem(system);
    return Array.from({ length: count }, () => {
        animateParticleSystem(system, 1);
        return [buffer.age[0]!, cellIndex[0]!, random.mock.calls.length];
    });
}

describe("NPE sprite-cell values", () => {
    it.each([
        { settings: {}, expected: 6 },
        { settings: { loop: false }, expected: 6 },
        { settings: { loop: true }, expected: 2 },
    ])("wraps past the end cell only when enabled: $settings", async ({ settings, expected }) => {
        const setup = { ...setupSheet(3, 1), spriteCellChangeSpeed: 2, ...settings };
        const system = await build([floatInput(10, 1), createLived, setup, spriteUpdate(4, 3)], 4);
        system.emitRate = 2;
        system.updateSpeed = 0.5;
        startParticleSystem(system);
        animateParticleSystem(system, 1);
        animateParticleSystem(system, 1);
        expect(system._spriteSheet!.cellIndex[0]).toBe(expected);
    });

    it.each([
        { name: "without a sprite sheet", blocks: [...sizedByCellInputs, createSizedByCell, updateCellIndex(3, 1)], start: 0 },
        { name: "with a sprite sheet built after the update", blocks: [...sizedByCellInputs, createSizedByCell, updateCellIndex(3, 1), setupSheet(4, 3)], start: 2 },
        { name: "with a sprite sheet built before the update", blocks: [...sizedByCellInputs, createSizedByCell, setupSheet(3, 1), updateCellIndex(4, 3)], start: 2 },
    ])("resets a reused slot's cell before the creation getters read it $name", async ({ blocks, start }) => {
        const system = await build(blocks, blocks.at(-1)!.id as number, [], 1);
        system.emitRate = 2;
        system.updateSpeed = 0.5;
        const buffer = system.buffer;
        const cellIndex = column(buffer, "sprite.cellIndex", Int32Array);
        startParticleSystem(system);

        animateParticleSystem(system, 1);
        expect([buffer.alive, buffer.size[0], cellIndex[0]]).toEqual([1, start, start]);

        animateParticleSystem(system, 1);
        expect(cellIndex[0]).toBe(3);

        // The particle dies at 0.75 and a new one spawns into the same slot, which still holds the floored cell.
        animateParticleSystem(system, 1);
        expect([buffer.alive, buffer.age[0], buffer.size[0], cellIndex[0]]).toEqual([1, 0, start, start]);
    });

    it.each([
        {
            name: "fixed",
            randomStartCell: false,
            frames: [
                [0, 2, 0],
                [0.5, 4, 0],
                [0, 2, 0],
                [0.5, 4, 0],
            ],
        },
        {
            name: "random",
            randomStartCell: true,
            frames: [
                [0, 2, 0],
                [0.5, 5, 1],
                [0, 2, 1],
                [0.5, 4, 2],
            ],
        },
    ])("resets $name start cells at spawn when createLifeTime is replaced", async ({ randomStartCell, frames }) => {
        const random = vi.spyOn(Math, "random").mockReturnValueOnce(0.2).mockReturnValueOnce(0);
        try {
            const system = await build([create, sheet(3, 1, 2, randomStartCell), spriteUpdate(4, 3)], 4, [], 1);
            // A caller-owned lifetime slot that knows nothing about the birth reset.
            system.createLifeTime = (i) => {
                system.buffer.lifeTime[i] = 0.75;
            };
            // Frame 3 respawns into the slot whose particle died on the non-looping end cell, 6.
            expect(recordSpriteFrames(system, random, frames.length)).toEqual(frames);
        } finally {
            random.mockRestore();
        }
    });

    // Babylon.js keeps one sheet configuration on the system, so the last SetupSpriteSheetBlock drives birth and update wherever it sits.
    it.each([
        {
            name: "a fixed sheet replacing a random one",
            blocks: [sheet(3, 1, 2, true), spriteUpdate(4, 3), sheet(5, 4, 10, false)],
            frames: [
                [0, 10, 0],
                [0.5, 12, 0],
                [0, 10, 0],
                [0.5, 12, 0],
            ],
        },
        {
            name: "a random sheet replacing a fixed one",
            blocks: [sheet(3, 1, 2, false), spriteUpdate(4, 3), sheet(5, 4, 10, true)],
            frames: [
                [0, 10, 0],
                [0.5, 13, 1],
                [0, 10, 1],
                [0.5, 12, 2],
            ],
        },
        {
            name: "a sheet built after the update",
            blocks: [spriteUpdate(3, 1), sheet(4, 3, 2, false)],
            frames: [
                [0, 2, 0],
                [0.5, 4, 0],
                [0, 2, 0],
                [0.5, 4, 0],
            ],
        },
    ])("animates cells with $name on fresh and recycled slots", async ({ blocks, frames }) => {
        const random = vi.spyOn(Math, "random").mockReturnValueOnce(0.2).mockReturnValueOnce(0);
        try {
            const system = await build([floatInput(10, 0.75), createLived, ...blocks], blocks.at(-1)!.id as number, [], 1);
            expect(recordSpriteFrames(system, random, frames.length)).toEqual(frames);
        } finally {
            random.mockRestore();
        }
    });

    it("writes cell 0 without a sprite sheet like Babylon.js", async () => {
        const system = await build([create, cellValue, updateCellIndex(3, 1), spriteUpdate(4, 3)], 4);
        const cellIndex = column(system.buffer, "sprite.cellIndex", Int32Array);

        const i = spawnParticle(system.buffer);
        for (const step of system.updateSteps) {
            step(i);
        }
        // UpdateSpriteCellIndex writes 3, then Babylon.js cell math without a sheet is NaN, which truncates to 0.
        expect([system._spriteSheet, cellIndex[i]]).toEqual([undefined, 0]);
    });

    it("keeps one cell reset per system however many readers", () => {
        const system = createParticleSystem(1);
        makeExtraContextualGetter(system.buffer, system, CTX_SPRITE_CELL_INDEX);
        const fallback = system._resetParticle;
        makeExtraContextualGetter(system.buffer, system, CTX_SPRITE_CELL_INDEX);
        expect(system._resetParticle).toBe(fallback);
    });

    it("keeps signed cell intermediates between chained updates like Babylon.js", async () => {
        const next = { customType: "BABYLON.ParticleMathBlock", id: 24, operation: 0, inputs: [connect("left", 23), connect("right", 21)] };
        const wrapped = { customType: "BABYLON.ParticleNumberMathBlock", id: 25, operation: 0, inputs: [connect("left", 24), connect("right", 22)] };
        const first = { customType: "BABYLON.UpdateSpriteCellIndexBlock", id: 3, inputs: [particle(1), connect("cellIndex", 20)] };
        const second = { customType: "BABYLON.UpdateSpriteCellIndexBlock", id: 4, inputs: [particle(3), connect("cellIndex", 25)] };
        const system = await build([create, floatInput(20, -1), floatInput(21, 1), floatInput(22, 10), cellSource(23), next, wrapped, first, second], 4);
        const cellIndex = column(system.buffer, "sprite.cellIndex", Int32Array);

        const i = spawnParticle(system.buffer);
        for (const step of system.updateSteps) {
            step(i);
        }
        // (-1 + 1) % 10 is 0; an unsigned column would wrap -1 to 65535 and produce 6.
        expect(cellIndex[i]).toBe(0);
    });
    it("leaves the cell column untouched when cellIndex is unconnected", async () => {
        const system = await build([create, { customType: "BABYLON.UpdateSpriteCellIndexBlock", id: 3, inputs: [particle(1)] }], 3);
        expect(system.buffer._columns.has("sprite.cellIndex")).toBe(false);
        expect(system.updateSteps).toHaveLength(0);
    });

    it("reads the cell column per particle and the sheet range lazily", () => {
        const system = createParticleSystem(2);
        const index = makeExtraContextualGetter(system.buffer, system, CTX_SPRITE_CELL_INDEX);
        const start = makeExtraContextualGetter(system.buffer, system, CTX_SPRITE_CELL_START);
        const end = makeExtraContextualGetter(system.buffer, system, CTX_SPRITE_CELL_END);
        expect([start(0), end(0)]).toEqual([0, 0]);

        const cellIndex = column(system.buffer, "sprite.cellIndex", Int32Array);
        cellIndex[1] = 7;
        system._spriteSheet = { cellWidth: 1, cellHeight: 1, startCellID: 2, endCellID: 5, cellIndex, update: () => {} };
        expect([index(1), start(0), end(0)]).toEqual([7, 2, 5]);
    });

    it("types sprite-cell contextual sources as Int", async () => {
        const end = { customType: "BABYLON.ParticleInputBlock", id: 5, contextualValue: CTX_SPRITE_CELL_END, inputs: [] };
        const half = { customType: "BABYLON.ParticleInputBlock", id: 6, type: 0x0002, value: 0.5, inputs: [] };
        const pow = {
            customType: "BABYLON.ParticleNumberMathBlock",
            id: 7,
            operation: 1,
            inputs: [
                { name: "left", targetBlockId: 5, targetConnectionName: "output" },
                { name: "right", targetBlockId: 6, targetConnectionName: "output" },
            ],
        };
        const system = await build([create, setupSheet(3, 1), end, half, pow], 3, [{ name: "targetStopDuration", targetBlockId: 7, targetConnectionName: "output" }]);
        expect(system.targetStopDuration).toBe(2);
    });
});
