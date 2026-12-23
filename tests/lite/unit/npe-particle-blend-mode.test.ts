import { describe, expect, it } from "vitest";
import { createParticleBillboard, syncParticleBillboard } from "../../../packages/babylon-lite/src/particle/particle-billboard";
import { killParticle } from "../../../packages/babylon-lite/src/particle/particle-buffer";
import { addFacingBillboardSystemWithParticleBlend } from "../../../packages/babylon-lite/src/particle/particle-billboard-scene";
import { createParticleBlend } from "../../../packages/babylon-lite/src/particle/particle-blend";
import { createParticleSystem } from "../../../packages/babylon-lite/src/particle/particle-system";
import { buildNodeParticleSetWithBlendModes, enableNodeParticleBlendModes } from "../../../packages/babylon-lite/src/particle/node/npe-blend-modes";
import { buildNodeParticleSet } from "../../../packages/babylon-lite/src/particle/node/npe-build";
import { makeParticleWgsl } from "../../../packages/babylon-lite/src/particle/particle-shader";
import type { ParticleShader } from "../../../packages/babylon-lite/src/particle/particle-shader";
import { captureInitialRenderDirection } from "../../../packages/babylon-lite/src/particle/particle-render-direction";
import { createParticleSystem as createSystem } from "../../../packages/babylon-lite/src/particle/particle-system";
import type { Mat4 } from "../../../packages/babylon-lite/src/math/types";
import { parseNodeParticleSource } from "../../../packages/babylon-lite/src/particle/node/npe-parser";
import { npeBlock as systemBlock } from "../../../packages/babylon-lite/src/particle/node/blocks/system-block";
import type { NpeBuildContext } from "../../../packages/babylon-lite/src/particle/node/npe-build";
import type { NodeParticleSet } from "../../../packages/babylon-lite/src/particle/node/npe-build";
import type { ParsedParticleBlock } from "../../../packages/babylon-lite/src/particle/node/npe-types";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene";
import type { FacingBillboardSpriteSystem } from "../../../packages/babylon-lite/src/sprite/billboard-sprite";
import type { Texture2D } from "../../../packages/babylon-lite/src/texture/texture-2d";

function createBillboardForMode(blendMode: number, exact = true): FacingBillboardSpriteSystem {
    const system = createParticleSystem(1);
    system.blendMode = blendMode;
    system.texture = {
        texture: {} as GPUTexture,
        view: {} as GPUTextureView,
        sampler: {} as GPUSampler,
        width: 1,
        height: 1,
    } satisfies Texture2D;
    const billboard = createParticleBillboard(system);
    if (exact) {
        addFacingBillboardSystemWithParticleBlend(createRegistrationScene(), billboard, blendMode);
    }
    return billboard;
}

function createRegistrationScene(): SceneContext {
    return { _disposables: [], _pickSources: [], _deferredBuilders: [] } as unknown as SceneContext;
}

describe("NPE particle blend modes", () => {
    it("preserves a serialized SystemBlock mode through billboard creation", () => {
        const system = createParticleSystem(1);
        const block = { id: 1, className: "SystemBlock", name: "system", serialized: { blendMode: 4 }, inputs: [] } as ParsedParticleBlock;
        const ctx = {
            state: { system },
            input(_block: ParsedParticleBlock, _name: string, fallback?: () => unknown) {
                return fallback ?? (() => null);
            },
            isConnected() {
                return false;
            },
            texture: () => null,
        } as unknown as NpeBuildContext;
        systemBlock.build(block, ctx);
        system.texture = {
            texture: {} as GPUTexture,
            view: {} as GPUTextureView,
            sampler: {} as GPUSampler,
            width: 1,
            height: 1,
        } satisfies Texture2D;
        const billboard = createParticleBillboard(system);
        addFacingBillboardSystemWithParticleBlend(createRegistrationScene(), billboard, system.blendMode);

        expect(system.blendMode).toBe(4);
        expect(billboard.blendMode._key).toBe("p4");
    });

    it("maps Babylon.js modes 0 through 4 and falls back to Add", () => {
        expect([0, 1, 2, 3, 4, 99].map((mode) => createBillboardForMode(mode).blendMode._key)).toEqual(["p0", "p1", "p2", "p3", "p4", "p2"]);
    });

    it("keeps the base builder mapping and falls back unsupported modes to Add", () => {
        expect([0, 1, 2, 3, 4, 99].map((mode) => createBillboardForMode(mode, false).blendMode._key)).toEqual(["oneone", "alpha", "additive", "additive", "additive", "additive"]);
    });

    it("resolves a mutable blend mode when the enriched set is registered", async () => {
        const graph = parseNodeParticleSource({
            blocks: [{ customType: "BABYLON.SystemBlock", id: 1, name: "system", capacity: 1, blendMode: 3, inputs: [], outputs: [] }],
        });
        const set = await buildNodeParticleSetWithBlendModes({} as EngineContext, {} as SceneContext, graph);
        const system = set.systems[0]!;
        system.blendMode = 4;
        system.texture = {
            texture: {} as GPUTexture,
            view: {} as GPUTextureView,
            sampler: {} as GPUSampler,
            width: 1,
            height: 1,
        } satisfies Texture2D;
        const base = createParticleBillboard(system);
        system._registerBillboard!(createRegistrationScene(), base);

        expect(base.blendMode._key).toBe("p4");
        expect(base._customShader?._key).toBe("particle:7:1");
    });

    it("enables blend modes on a set produced by any specialized builder", () => {
        const set = { systems: [createParticleSystem(1)] } as NodeParticleSet;

        expect(enableNodeParticleBlendModes(set)).toBe(set);
        expect(set.systems[0]!._registerBillboard).toBeTypeOf("function");
    });

    it("matches Babylon.js color and alpha blend factors", () => {
        expect(createParticleBlend(0)._descriptor).toEqual({
            color: { srcFactor: "one", dstFactor: "one", operation: "add" },
            alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" },
        });
        expect(createParticleBlend(1)._descriptor).toEqual({
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one", operation: "add" },
        });
        expect(createParticleBlend(2)._descriptor).toEqual({
            color: { srcFactor: "src-alpha", dstFactor: "one", operation: "add" },
            alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" },
        });
        expect(createParticleBlend(3)._descriptor).toEqual({
            color: { srcFactor: "dst", dstFactor: "zero", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one", operation: "add" },
        });
    });

    it("defines MultiplyAdd as a Multiply shader pass followed by Add", () => {
        expect(createParticleBlend(4)._descriptor).toEqual(createParticleBlend(3)._descriptor);
    });
});

function buildRenderSettingsSet(settings: { billBoardMode?: number; isBillboardBased?: boolean; translationPivot?: number[]; textureMask?: number[] }): Promise<NodeParticleSet> {
    const graph = parseNodeParticleSource({
        blocks: [
            {
                customType: "BABYLON.SystemBlock",
                id: 1,
                name: "system",
                capacity: 1,
                billBoardMode: settings.billBoardMode ?? 7,
                isBillboardBased: settings.isBillboardBased ?? true,
                inputs: [
                    { name: "translationPivot", valueType: "BABYLON.Vector2", value: settings.translationPivot ?? [0, 0] },
                    { name: "textureMask", valueType: "BABYLON.Color4", value: settings.textureMask ?? [1, 1, 1, 1] },
                ],
                outputs: [],
            },
        ],
    });
    return buildNodeParticleSet({} as EngineContext, {} as SceneContext, graph);
}

describe("NPE particle render settings", () => {
    it("copies the SystemBlock render settings onto the system, keeping Babylon.js's defaults for missing ones", async () => {
        const defaults = (await buildRenderSettingsSet({})).systems[0]!;
        expect([defaults._billboardMode, defaults._translationPivot, defaults._textureMask]).toEqual([7, { x: 0, y: 0 }, { r: 1, g: 1, b: 1, a: 1 }]);

        const graph = parseNodeParticleSource({ blocks: [{ customType: "BABYLON.SystemBlock", id: 1, name: "system", capacity: 1, inputs: [], outputs: [] }] });
        const missing = (await buildNodeParticleSet({} as EngineContext, {} as SceneContext, graph)).systems[0]!;
        expect([missing._billboardMode, missing._translationPivot, missing._textureMask]).toEqual([7, { x: 0, y: 0 }, { r: 1, g: 1, b: 1, a: 1 }]);

        const set = (await buildRenderSettingsSet({ billBoardMode: 2, translationPivot: [0.35, -0.2], textureMask: [1, 0.5, 1, 1] })).systems[0]!;
        expect([set._billboardMode, set._translationPivot, set._textureMask]).toEqual([2, { x: 0.35, y: -0.2 }, { r: 1, g: 0.5, b: 1, a: 1 }]);

        // A system that is not billboard-based keeps its billboard mode, which its shader then ignores, as Babylon.js does.
        const notBillboard = (await buildRenderSettingsSet({ billBoardMode: 2, isBillboardBased: false })).systems[0]!;
        expect([notBillboard._isBillboardBased, notBillboard._billboardMode]).toEqual([false, 2]);

        const grouped = parseNodeParticleSource({
            blocks: [{ customType: "BABYLON.SystemBlock", id: 1, name: "system", capacity: 1, renderingGroupId: 2, inputs: [], outputs: [] }],
        });
        expect((await buildNodeParticleSet({} as EngineContext, {} as SceneContext, grouped)).systems[0]!._renderingGroupId).toBe(2);
        expect(defaults._renderingGroupId).toBe(0);
    });

    it("draws every particle billboard with its system's settings, including through the exact Multiply pass", async () => {
        const set = await buildRenderSettingsSet({ billBoardMode: 2, translationPivot: [0.35, -0.2], textureMask: [1, 0.5, 1, 1] });
        const system = set.systems[0]!;
        system.texture = { texture: {} as GPUTexture, view: {} as GPUTextureView, sampler: {} as GPUSampler, width: 1, height: 1 } satisfies Texture2D;

        const billboard = createParticleBillboard(system);
        const shader = billboard._customShader as ParticleShader;
        expect(shader._key).toBe("particle:2:0");
        addFacingBillboardSystemWithParticleBlend(createRegistrationScene(), billboard, 3);
        expect(billboard._customShader?._key).toBe("particle:2:1");
        expect((billboard._customShader as ParticleShader)._variants).toBe(shader._variants);

        // The pivot's Y flips into Lite's billboard convention, where billboard-local Y points down the screen.
        let written: number[] = [];
        const engine = {
            _device: {
                createBuffer: () => ({ destroy() {} }),
                queue: { writeBuffer: (_buffer: unknown, _offset: number, data: Float32Array) => (written = Array.from(data)) },
            },
        } as unknown as EngineContext;
        shader._createLayerFx(engine, "test");
        expect(written).toEqual([1, 0.5, 1, 1, Math.fround(0.35), Math.fround(0.2), 0, 0]);
    });
});

describe("NPE particle direction modes", () => {
    const texture = { texture: {} as GPUTexture, view: {} as GPUTextureView, sampler: {} as GPUSampler, width: 1, height: 1 } satisfies Texture2D;

    /** A recording device: every direction upload, and every direction buffer it created. */
    function recordingEngine() {
        const uploads: { buffer: object; data: number[] }[] = [];
        const created: object[] = [];
        const engine = {
            _device: {
                createBuffer: (descriptor: GPUBufferDescriptor) => {
                    const buffer = { label: descriptor.label, destroy() {} };
                    if (descriptor.label?.endsWith("-directions")) {
                        created.push(buffer);
                    }
                    return buffer;
                },
                queue: {
                    // Typed-array writes count `dataOffset` and `size` in elements, as WebGPU specifies.
                    writeBuffer: (buffer: { label?: string }, _offset: number, data: Float32Array, dataOffset = 0, size = data.length - dataOffset) => {
                        if (buffer.label?.endsWith("-directions")) {
                            uploads.push({ buffer, data: Array.from(data.subarray(dataOffset, dataOffset + size)) });
                        }
                    },
                },
            },
        } as unknown as EngineContext;
        return { engine, uploads, created };
    }

    /** Syncs `system` into a new billboard, then draws its particle shader once; returns the direction upload. */
    function drawDirections(system: ReturnType<typeof createSystem>): number[] {
        const billboard = createParticleBillboard(system);
        syncParticleBillboard(system, billboard);
        const { engine, uploads } = recordingEngine();
        (billboard._customShader as ParticleShader)._createLayerFx(engine, "test")!.update([], 0);
        return uploads.at(-1)?.data ?? [];
    }

    function nonBillboardSystem(count: number, matrix: Mat4 | null = null) {
        const system = createSystem(count);
        const buffer = system.buffer;
        system.createEmitPower = (i) => {
            buffer.dirX[i] = buffer.dirX[i]! * system._emitPower;
            buffer.dirY[i] = buffer.dirY[i]! * system._emitPower;
            buffer.dirZ[i] = buffer.dirZ[i]! * system._emitPower;
        };
        captureInitialRenderDirection(system, matrix);
        system._isBillboardBased = false;
        system.texture = texture;
        return system;
    }

    it("selects the Babylon.js stretched and non-billboard shaders, which bind a direction buffer", async () => {
        const cases: [{ billBoardMode?: number; isBillboardBased?: boolean }, string, number][] = [
            [{ billBoardMode: 7 }, "particle:7:0", 1],
            [{ billBoardMode: 8 }, "particle:8:0", 2],
            [{ billBoardMode: 9 }, "particle:9:0", 2],
            [{ billBoardMode: 8, isBillboardBased: false }, "particle:0:0", 2],
        ];
        for (const [settings, key, bindings] of cases) {
            const system = (await buildRenderSettingsSet(settings)).systems[0]!;
            system.texture = texture;
            const shader = createParticleBillboard(system)._customShader as ParticleShader;
            expect([shader._key, shader._layoutEntries(3).length], JSON.stringify(settings)).toEqual([key, bindings]);
        }
    });

    it("collapses a stretched basis before normalizing a zero direction or the exact cross product it normalizes", () => {
        const guard = (vector: string): string => `if(dot(${vector},${vector})==0.0){returnB(vec3f(),vec3f());}`;
        for (const mode of [8, 9]) {
            for (const multiply of [false, true]) {
                const code = makeParticleWgsl(mode, multiply).replace(/\s+/g, "");
                const basis = code.slice(code.indexOf("fnbasis(p:vec3f,d:vec3f)->B{"), code.indexOf("returnB(r,"));
                const label = `mode ${mode}, multiply ${multiply}`;
                // Each guard tests the vector the next normalize divides by, and no normalize runs before its guard.
                expect(basis.indexOf(guard("d")), label).toBeGreaterThan(0);
                expect(basis.indexOf("normalize(d)"), label).toBeGreaterThan(basis.indexOf(guard("d")));
                const cross = basis.indexOf("letc=cross(n,t);");
                expect(cross, label).toBeGreaterThan(basis.indexOf("letn=normalize(d);"));
                expect(basis.indexOf(guard("c")), label).toBe(cross + "letc=cross(n,t);".length);
                expect(basis.endsWith(`${guard("c")}letr=normalize(c);`), label).toBe(true);
            }
        }
    });

    it("draws stretched particles along their current direction", async () => {
        const system = (await buildRenderSettingsSet({ billBoardMode: 9 })).systems[0]!;
        system.texture = texture;
        const buffer = system.buffer;
        buffer.alive = 1;
        [buffer.dirX[0], buffer.dirY[0], buffer.dirZ[0]] = [0, 2, 0];
        expect(drawDirections(system).slice(0, 3)).toEqual([0, 2, 0]);
    });

    it("draws the directions of the particles last synced, even after the simulation moves on", () => {
        const system = createSystem(2);
        system._billboardMode = 8;
        system.texture = texture;
        const buffer = system.buffer;
        buffer.alive = 2;
        [buffer.dirX[0], buffer.dirY[0], buffer.dirZ[0]] = [1, 0, 0];
        [buffer.dirX[1], buffer.dirY[1], buffer.dirZ[1]] = [0, 0, 1];
        const billboard = createParticleBillboard(system);
        syncParticleBillboard(system, billboard);
        // Particle 0 dies and particle 1 moves into its slot before the next draw, without another sync.
        killParticle(buffer, 0);
        buffer.dirX[0] = 5;
        const { engine, uploads } = recordingEngine();
        (billboard._customShader as ParticleShader)._createLayerFx(engine, "test")!.update([], 0);
        expect(uploads.at(-1)!.data).toEqual([1, 0, 0, 0, 0, 0, 1, 0]);
    });

    it("draws a non-billboard particle along its birth direction only when born with zero emit power, as Babylon.js does", () => {
        const system = nonBillboardSystem(2);
        const buffer = system.buffer;
        for (const [i, power] of [
            [0, 0],
            [1, 2],
        ] as const) {
            [buffer.dirX[i], buffer.dirY[i], buffer.dirZ[i]] = [0, 1, 0];
            system._emitPower = power;
            system.createEmitPower!(i);
        }
        buffer.alive = 2;
        // Particle 0 keeps its pre-power direction; particle 1 uses its scaled current one. Both have zero X and Z, so
        // Babylon.js nudges X to 0.001 for the shader.
        expect(drawDirections(system).map((value) => Math.fround(value))).toEqual([0.001, 1, 0, 0, 0.001, 2, 0, 0].map((value) => Math.fround(value)));
    });

    it("writes the vertical-direction nudge back into a world-space particle at sync, so it drifts like Babylon.js", () => {
        const system = nonBillboardSystem(1);
        const buffer = system.buffer;
        [buffer.dirX[0], buffer.dirY[0], buffer.dirZ[0]] = [0, 2, 0];
        system._emitPower = 1;
        system.createEmitPower!(0);
        buffer.alive = 1;
        syncParticleBillboard(system, createParticleBillboard(system));
        expect(buffer.dirX[0]).toBe(Math.fround(0.001));
        // The next position step integrates the nudged direction, as Babylon.js's does.
        system.updateSteps.push((i) => {
            buffer.posX[i] = buffer.posX[i]! + buffer.dirX[i]!;
        });
        system.updateSteps[0]!(0);
        expect(buffer.posX[0]).toBe(Math.fround(0.001));
    });

    it("turns a local non-billboard system's directions through its emitter matrix when drawn, leaving the particle untouched", () => {
        // A 90° turn around Z: local +Y points along world -X, and local +Z stays put.
        const matrix = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as unknown as Mat4;
        const system = nonBillboardSystem(2, matrix);
        const buffer = system.buffer;
        [buffer.dirX[0], buffer.dirY[0], buffer.dirZ[0]] = [0, 1, 0];
        [buffer.dirX[1], buffer.dirY[1], buffer.dirZ[1]] = [0, 1, 0];
        system._emitPower = 1;
        system.createEmitPower!(0);
        system.createEmitPower!(1);
        // Particle 1 turns to world -X; a local direction is nudged only for the shader, as in Babylon.js.
        [buffer.dirX[0], buffer.dirY[0]] = [0, 0];
        buffer.dirZ[0] = 0;
        buffer.alive = 2;
        const directions = drawDirections(system).map((value) => Math.round(value * 1e6) / 1e6);
        expect(directions).toEqual([0.001, 0, 0, 0, -1, 0, 0, 0]);
        expect(buffer.dirX[0]).toBe(0);
    });

    it("uploads each snapshot once per device, shared by every renderable and both MultiplyAdd passes", async () => {
        const system = (await buildRenderSettingsSet({ billBoardMode: 9 })).systems[0]!;
        system.texture = texture;
        system.buffer.alive = 1;
        const billboard = createParticleBillboard(system);
        const [ordinary, multiply] = (billboard._customShader as ParticleShader)._variants;
        const { engine, uploads, created } = recordingEngine();
        const passes = [multiply._createLayerFx(engine, "multiply")!, ordinary._createLayerFx(engine, "add")!];
        syncParticleBillboard(system, billboard);
        for (const pass of passes) {
            pass.update([], 0);
        }
        expect(created).toHaveLength(1);
        expect(uploads).toHaveLength(1);
        const bound = passes.map((pass) => (pass.bindEntries(3)[1]!.resource as GPUBufferBinding).buffer);
        expect(bound).toEqual([created[0], created[0]]);
        // Nothing new is uploaded until the next sync.
        passes[0]!.update([], 0);
        expect(uploads).toHaveLength(1);
    });
});
