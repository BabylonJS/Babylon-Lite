/**
 * Data-oriented Node-Particle build.
 *
 * Reuses the shared parser's {@link ParticleGraph} and walks inputs in post-order, so upstream outputs
 * resolve before downstream reads and update steps retain graph order. Block evaluators produce
 * column-writing {@link ParticleStep}s and index-based {@link NpeGetter}s. One {@link ParticleSystem} is produced
 * per `SystemBlock` root.
 */
import type { EngineContext } from "../../engine/engine.js";
import type { SceneContext } from "../../scene/scene.js";
import type { Vec3, Mat4, Vec2, Color4 } from "../../math/types.js";
import { createTranslationMat4 } from "../../math/create-translation-mat4.js";
import { mat4GetTranslationToRef } from "../../math/mat4-transform.js";
import type { ParticleGraph, ParsedParticleBlock, ParsedParticleInput } from "./npe-types.js";
import type { ParticleBuffer } from "../particle-buffer.js";
import { createParticleSystem, type ParticleEmitterInverse, type ParticleSystem } from "../particle-system.js";
import type { NpeGetter, NpeTextureValue, NpeValue } from "./npe-value.js";
import { loadNpeBlock } from "./npe-manifest.js";

function isInputConnected(input: ParsedParticleInput | undefined): input is ParsedParticleInput & { targetBlockId: number; targetConnectionName: string } {
    return input?.targetBlockId != null && input.targetConnectionName != null;
}

export type NpeInitializer = (block: ParsedParticleBlock, ctx: NpeBuildContext) => void;

/** @internal One root's post-order initializers, with any lazy variants resolved before simulation. */
export interface NpePlan {
    /** @internal */
    _root: ParsedParticleBlock;
    /** @internal */
    _steps: { _block: ParsedParticleBlock; _initialize?: NpeBlockEvaluator["build"] }[];
    /** @internal */
    _textures: Map<string, NpeTextureValue>;
    /** @internal */
    _system?: ParticleSystem;
}

/** Parse a literal value serialized directly on an unconnected input. */
function parseInputLiteral(input: ParsedParticleInput): NpeValue | undefined {
    const value = input.value;
    if (value === undefined || value === null) {
        return undefined;
    }
    if (input.valueType === "number" || typeof value === "number") {
        return typeof value === "number" ? value : undefined;
    }
    if (Array.isArray(value)) {
        const array = value as number[];
        switch (input.valueType) {
            case "BABYLON.Vector2":
                return { x: array[0] ?? 0, y: array[1] ?? 0 } as Vec2;
            case "BABYLON.Vector3":
                return { x: array[0] ?? 0, y: array[1] ?? 0, z: array[2] ?? 0 } as Vec3;
            case "BABYLON.Color4":
                return { r: array[0] ?? 0, g: array[1] ?? 0, b: array[2] ?? 0, a: array[3] ?? 1 } as Color4;
            default:
                return undefined;
        }
    }
    return undefined;
}

/** Build state shared with every block evaluator during the walk. */
export interface NpeBuildState {
    system: ParticleSystem | null;
    buffer: ParticleBuffer | null;
    capacity: number;
    emitter: Vec3;
    emitterWorldMatrix: Mat4;
    emitterInverseWorldMatrices?: ParticleEmitterInverse[];
    /** @internal Shared only by Loop-scope local-variable evaluators in this system build. */
    _localVariableLoopEpoch?: { value: number };
    isLocal: boolean;
    scene: SceneContext;
    textureBaseUrl?: string;
}

/** Build context handed to each NPE block evaluator. */
export interface NpeBuildContext {
    /** @internal System references are resolved against this build only. */
    _plans?: ReadonlyMap<number, NpePlan>;
    /** @internal Set only while replaying a prepared system. */
    _template?: ParticleSystem;
    state: NpeBuildState;
    engine: EngineContext;
    /** Per-particle value of an input. Throws when the input is wired to a texture output. */
    input(block: ParsedParticleBlock, name: string, fallback?: NpeGetter): NpeGetter;
    isConnected(block: ParsedParticleBlock, name: string): boolean;
    /**
     * Whether a connected input carries Babylon.js `Int` typing. Only Int-typed left operands change math
     * results (Babylon.js truncates them with `| 0`); value blocks forward the typing of their type-source input.
     */
    isInt(block: ParsedParticleBlock, name: string): boolean;
    /** Publish an output getter; `isInt` marks it as Babylon.js `Int` typed for downstream {@link NpeBuildContext.isInt}. */
    setOutput(blockId: number, name: string, getter: NpeGetter, isInt?: boolean): void;
    /** Texture descriptor of a texture input, or null when it is unconnected. Throws when it is wired to a value output. */
    texture(block: ParsedParticleBlock, name: string): NpeTextureValue | null;
    setTexture(blockId: number, name: string, value: NpeTextureValue): void;
    addBuildPromise(promise: Promise<void>): void;
}

/**
 * An NPE block evaluator: wires a parsed block into the runtime during the build walk. A block that lazy-loads
 * an optional path resolves its initializer instead, so the same path can run synchronously for sub-emitters.
 */
export interface NpeBlockEvaluator {
    build(block: ParsedParticleBlock, ctx: NpeBuildContext): void | Promise<NpeInitializer>;
}

/** A built data-oriented particle set. */
export interface NodeParticleSet {
    readonly systems: ParticleSystem[];
    /** @internal */
    _graph: ParticleGraph;
}

/** Options for building a node-particle set. */
export interface BuildNodeParticleOptions {
    /** Emitter world position (translation-only emitter). Ignored when {@link BuildNodeParticleOptions.emitterWorldMatrix} is set. */
    emitter?: Vec3;
    /** Emitter world matrix (translation + rotation + scale). Takes precedence over {@link BuildNodeParticleOptions.emitter}. */
    emitterWorldMatrix?: Mat4;
    /** Base URL used to resolve relative texture URLs in the graph (mirrors BJS texture-base resolution). */
    textureBaseUrl?: string;
    /** @internal */
    _setupEmitter?: (state: NpeBuildState) => void;
}

/** Build data-oriented particle systems from a parsed graph. */
export async function buildNodeParticleSet(engine: EngineContext, scene: SceneContext, graph: ParticleGraph, options: BuildNodeParticleOptions = {}): Promise<NodeParticleSet> {
    const systems: ParticleSystem[] = [];
    const buildPromises: Promise<void>[] = [];
    // Copy the emitter position before the first await, so a caller reusing one scratch vector across builds cannot move
    // a pending build. An explicit matrix stays shared by reference, because shape blocks read it while emitting.
    const explicitMatrix = options.emitterWorldMatrix;
    const emitterAtStart: Vec3 = { x: 0, y: 0, z: 0 };
    if (explicitMatrix) {
        mat4GetTranslationToRef(explicitMatrix, emitterAtStart);
    } else if (options.emitter) {
        emitterAtStart.x = options.emitter.x;
        emitterAtStart.y = options.emitter.y;
        emitterAtStart.z = options.emitter.z;
    }
    const evaluators = new Map<string, NpeBlockEvaluator | undefined>();
    const plans = new Map<number, NpePlan>();
    for (const systemId of graph.systemBlockIds) {
        const root = graph.blocks.get(systemId);
        if (!root) {
            continue;
        }
        const visited = new Set<number>();
        const steps: NpePlan["_steps"] = [];
        const visit = (block: ParsedParticleBlock | undefined): void => {
            // System outputs are template references, never part of the consuming system's particle chain.
            if (!block || visited.has(block.id) || (block !== root && block.className === "SystemBlock")) {
                return;
            }
            visited.add(block.id);
            for (const particleFirst of [true, false]) {
                for (const input of block.inputs) {
                    if ((input.name === "particle") === particleFirst && isInputConnected(input)) {
                        visit(graph.blocks.get(input.targetBlockId));
                    }
                }
            }
            evaluators.set(block.className, undefined);
            steps.push({ _block: block });
        };
        visit(root);
        plans.set(systemId, { _root: root, _steps: steps, _textures: new Map() });
    }
    await Promise.all(Array.from(evaluators.keys(), async (name) => evaluators.set(name, await loadNpeBlock(name))));
    for (const plan of plans.values()) {
        const ctx = createNpeContext(engine, scene, plan, { ...emitterAtStart }, options, plans, buildPromises);
        for (const step of plan._steps) {
            const block = step._block;
            const { build } = evaluators.get(block.className)!;
            const pending = build(block, ctx);
            if (pending) {
                const initialize = await pending;
                initialize(block, ctx);
                step._initialize = initialize;
            } else {
                step._initialize = build;
            }
        }
        systems.push((plan._system = ctx.state.system!));
    }
    await Promise.all(buildPromises);
    return { systems, _graph: graph };
}

/** @internal Fresh mutable state for a root or a synchronous replay of its prepared plan. */
export function createNpeContext(
    engine: EngineContext,
    scene: SceneContext,
    plan: NpePlan,
    emitter: Vec3,
    options: BuildNodeParticleOptions,
    plans?: ReadonlyMap<number, NpePlan>,
    buildPromises?: Promise<void>[]
): NpeBuildContext {
    const systemBlock = plan._root;
    const capacity = typeof systemBlock.serialized.capacity === "number" ? systemBlock.serialized.capacity : 1000;
    const system = createParticleSystem(capacity);
    if (systemBlock.name) {
        system.name = systemBlock.name;
    }

    const emitterWorldMatrix = options.emitterWorldMatrix ?? createTranslationMat4(emitter.x, emitter.y, emitter.z);
    const state: NpeBuildState = {
        system,
        buffer: system.buffer,
        capacity,
        emitter,
        emitterWorldMatrix,
        isLocal: systemBlock.serialized.isLocal === true,
        scene,
        textureBaseUrl: options.textureBaseUrl,
    };
    options._setupEmitter?.(state);

    // Texture descriptors live apart from per-particle getters, so a cross-kind connection fails here, once, at build.
    const outputs = new Map<string, NpeGetter>();
    const textures = plan._textures;
    const intOutputs = new Set<string>();
    const findInput = (block: ParsedParticleBlock, name: string): ParsedParticleInput | undefined => block.inputs.find((input) => input.name === name);
    const connection = (input?: ParsedParticleInput): string | undefined => (isInputConnected(input) ? `${input.targetBlockId}:${input.targetConnectionName}` : undefined);

    return {
        _plans: plans,
        _template: plan._system,
        state,
        engine,
        input(block, name, fallback) {
            const input = findInput(block, name);
            const source = connection(input);
            if (source) {
                const getter = outputs.get(source);
                if (getter) {
                    return getter;
                }
                throw new Error(
                    textures.has(source) ? `NodeParticle: ${block.className}.${name} does not accept a texture` : `NodeParticle: unresolved connection ${block.className}.${name}`
                );
            }
            if (input) {
                const literal = parseInputLiteral(input);
                if (literal !== undefined) {
                    return () => literal;
                }
            }
            return fallback ?? (() => null as unknown as NpeValue);
        },
        isConnected(block, name) {
            return isInputConnected(findInput(block, name));
        },
        isInt(block, name) {
            const source = connection(findInput(block, name));
            return !!source && intOutputs.has(source);
        },
        setOutput(blockId, name, getter, isInt) {
            outputs.set(`${blockId}:${name}`, getter);
            if (isInt) {
                intOutputs.add(`${blockId}:${name}`);
            }
        },
        texture(block, name) {
            const source = connection(findInput(block, name));
            if (!source) {
                return null;
            }
            const texture = textures.get(source);
            if (!texture) {
                throw new Error(`NodeParticle: ${block.className}.${name} expects a texture`);
            }
            return texture;
        },
        setTexture(blockId, name, value) {
            textures.set(`${blockId}:${name}`, value);
        },
        addBuildPromise(promise) {
            // Observe a rejection now, so one that settles before the aggregate below, or after a later block
            // throws, is not reported as unhandled. The aggregate still rejects with it.
            promise.catch(() => undefined);
            if (!buildPromises) {
                throw new Error("NodeParticle: unprepared sub-emitter resource");
            }
            buildPromises.push(promise);
        },
    };
}
