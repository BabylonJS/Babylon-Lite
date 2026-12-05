import { describe, expect, it } from "vitest";
import { SCENE262_NPE_JSON } from "../../../lab/lite/src/shared/scene262-npe";
import type { Mat4 } from "../../../packages/babylon-lite/src/math/types";
import { spawnParticle } from "../../../packages/babylon-lite/src/particle/particle-buffer";
import { animateParticleSystem, createParticleSystem, startParticleSystem, type ParticleSystem } from "../../../packages/babylon-lite/src/particle/particle-system";
import type { NpeBlockEvaluator, NpeBuildContext } from "../../../packages/babylon-lite/src/particle/node/npe-build";
import type { NpeGetter, NpeValue } from "../../../packages/babylon-lite/src/particle/node/npe-value";
import type { ParsedParticleBlock } from "../../../packages/babylon-lite/src/particle/node/npe-types";
import { npeBlock as basicColorUpdateBlock } from "../../../packages/babylon-lite/src/particle/node/blocks/basic-color-update-block";
import { npeBlock as basicPositionUpdateBlock } from "../../../packages/babylon-lite/src/particle/node/blocks/basic-position-update-block";
import { npeBlock as updateAgeBlock } from "../../../packages/babylon-lite/src/particle/node/blocks/update-age-block";
import { npeBlock as updateScaleBlock } from "../../../packages/babylon-lite/src/particle/node/blocks/update-scale-block";
import { simulateNodeParticleGraph, snapshotParticles } from "./particle-test-utils";

interface RawBlock {
    customType: string;
    id: number;
    name: string;
    inputs: Array<{ name: string; targetBlockId?: number; targetConnectionName?: string; value?: unknown }>;
    value?: unknown;
    isLocal?: boolean;
}

/**
 * Scene 262's box system made emitter-local, with BasicPositionUpdate as its only update, emitting two particles a
 * step, every one born at local (1, 0, 0) and moving along local +X.
 */
function localBoxWithBasicPositionUpdate(): unknown {
    const graph = structuredClone(SCENE262_NPE_JSON) as unknown as { blocks: RawBlock[] };
    const fixed: Record<string, number[]> = { "Min Emit Box": [1, 0, 0], "Max Emit Box": [1, 0, 0], "Direction 1": [1, 0, 0], "Direction 2": [1, 0, 0] };
    for (const block of graph.blocks) {
        if (block.name in fixed) {
            block.value = fixed[block.name];
        }
    }
    const box = graph.blocks.find((block) => block.customType === "BABYLON.BoxShapeBlock")!;
    const system = graph.blocks.find((block) => block.customType === "BABYLON.SystemBlock")!;
    const updateId = Math.max(...graph.blocks.map((block) => block.id)) + 1;
    graph.blocks.push({
        customType: "BABYLON.BasicPositionUpdateBlock",
        id: updateId,
        name: "Basic position update",
        inputs: [{ name: "particle", targetBlockId: box.id, targetConnectionName: "output" }],
    });
    system.isLocal = true;
    system.inputs.find((input) => input.name === "emitRate")!.value = 200;
    Object.assign(
        system.inputs.find((input) => input.name === "particle")!,
        { targetBlockId: updateId, targetConnectionName: "output" }
    );
    return graph;
}

/** Build `evaluator` onto `system` against a mock context whose connected inputs are `inputs`. */
function buildOnto(system: ParticleSystem, evaluator: NpeBlockEvaluator, inputs: Record<string, NpeGetter> = {}): void {
    const block = { id: 1, className: "Block", name: "block", serialized: {}, inputs: [] } as unknown as ParsedParticleBlock;
    const ctx = {
        state: { system, buffer: system.buffer },
        input: (_block: ParsedParticleBlock, name: string, fallback?: NpeGetter): NpeGetter => inputs[name] ?? fallback ?? (() => null as unknown as NpeValue),
        isConnected: (_block: ParsedParticleBlock, name: string): boolean => name in inputs,
    } as unknown as NpeBuildContext;
    void evaluator.build(block, ctx);
}

/**
 * A started, non-emitting system with update speed 0.25 holding one particle of lifetime 1. A particle aged 0.9
 * dies on the next step, whose own step is clamped to 0.1 while the frame's update speed stays 0.25.
 */
function systemWithParticle(age: number): ParticleSystem {
    const system = createParticleSystem(4);
    system.emitRate = 0;
    system.updateSpeed = 0.25;
    const buffer = system.buffer;
    const i = spawnParticle(buffer);
    buffer.lifeTime[i] = 1;
    buffer.age[i] = age;
    startParticleSystem(system);
    return system;
}

/** Record particle 0's columns after the preceding update steps, before the lifetime check can recycle it. */
function captureAfterSteps(system: ParticleSystem, read: (i: number) => number[]): number[][] {
    const captured: number[][] = [];
    system.updateSteps.push((i) => {
        captured.push(read(i));
    });
    return captured;
}

describe("NPE core update blocks", () => {
    it("BasicPositionUpdate advances by direction times the particle's clamped dying step", () => {
        const system = systemWithParticle(0.9);
        const buffer = system.buffer;
        buffer.posX[0] = 1;
        buffer.dirX[0] = 1;
        buffer.dirY[0] = 2;
        buffer.dirZ[0] = -1;
        buildOnto(system, basicPositionUpdateBlock);
        const captured = captureAfterSteps(system, (i) => [buffer.posX[i]!, buffer.posY[i]!, buffer.posZ[i]!]);

        animateParticleSystem(system, 1);

        expect(captured).toHaveLength(1);
        const [x, y, z] = captured[0]!;
        expect(x).toBeCloseTo(1.1, 6);
        expect(y).toBeCloseTo(0.2, 6);
        expect(z).toBeCloseTo(-0.1, 6);
        expect(buffer.alive).toBe(0);
    });

    it("BasicColorUpdate advances by the unclamped frame update speed and clamps negative alpha to zero", () => {
        const system = systemWithParticle(0.9);
        const buffer = system.buffer;
        buffer.colorR[0] = 0.5;
        buffer.colorG[0] = 0.5;
        buffer.colorB[0] = 0.5;
        buffer.colorA[0] = 0.1;
        buffer.colorStepR[0] = 0.4;
        buffer.colorStepG[0] = -0.4;
        buffer.colorStepA[0] = -1;
        buildOnto(system, basicColorUpdateBlock);
        const captured = captureAfterSteps(system, (i) => [buffer.colorR[i]!, buffer.colorG[i]!, buffer.colorB[i]!, buffer.colorA[i]!]);

        animateParticleSystem(system, 1);

        const [r, g, b, a] = captured[0]!;
        expect(r).toBeCloseTo(0.6, 6);
        expect(g).toBeCloseTo(0.4, 6);
        expect(b).toBeCloseTo(0.5, 6);
        expect(a).toBe(0);
    });

    it("UpdateAge overwrites the age the lifetime check reads, keeping a dying particle alive", () => {
        const system = systemWithParticle(0.9);
        const indices: number[] = [];
        buildOnto(system, updateAgeBlock, {
            age: (i) => {
                indices.push(i);
                return 0.5;
            },
        });

        animateParticleSystem(system, 1);

        expect(indices).toEqual([0]);
        expect(system.buffer.alive).toBe(1);
        expect(system.buffer.age[0]).toBe(0.5);
    });

    it("UpdateScale writes both scale columns from its Vector2 input", () => {
        const system = systemWithParticle(0);
        buildOnto(system, updateScaleBlock, { scale: (i) => ({ x: 2 + i, y: 0.5 }) });

        animateParticleSystem(system, 1);

        expect(system.buffer.scaleX[0]).toBe(2);
        expect(system.buffer.scaleY[0]).toBe(0.5);
    });

    it("UpdateAge and UpdateScale add no update step when their input is unconnected", () => {
        const system = systemWithParticle(0);
        buildOnto(system, updateAgeBlock);
        buildOnto(system, updateScaleBlock);

        expect(system.updateSteps).toHaveLength(0);
    });

    it("BasicPositionUpdate on an emitter-local system adds the local direction to the world birth position, like Babylon.js", async () => {
        // Babylon.js's isLocal creation step moves the birth position to world space, while the direction stays local;
        // BasicPositionUpdate then adds that direction to the world position, so a rotated emitter does not turn it.
        const rotateZ90AndMoveX10 = new Float32Array([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1]) as unknown as Mat4;
        const system = await simulateNodeParticleGraph(localBoxWithBasicPositionUpdate(), 2, { emitterWorldMatrix: rotateZ90AndMoveX10 });
        const particles = snapshotParticles(system);
        const step = system.updateSpeed;

        expect(particles).toHaveLength(4);
        expect(particles.filter((particle) => particle.age > 0)).toHaveLength(2);
        for (const particle of particles) {
            expect(particle.direction).toEqual({ x: 1, y: 0, z: 0 });
            expect(particle.position.x).toBeCloseTo(particle.age > 0 ? 10 + step : 10, 5);
            expect(particle.position.y).toBeCloseTo(1, 5);
            expect(particle.position.z).toBeCloseTo(0, 5);
        }
    });
});
