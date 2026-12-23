import type { EngineContext } from "../../engine/engine.js";
import type { SceneContext } from "../../scene/scene.js";
import type { Vec3, Mat4 } from "../../math/types.js";
import { createTranslationMat4 } from "../../math/create-translation-mat4.js";
import type { ParsedParticleBlock, ParsedParticleInput } from "./npe-types.js";
import type { ParticleBuffer } from "../particle-buffer.js";
import { createParticleSystem, type ParticleEmitterInverse, type ParticleSystem } from "../particle-system.js";
import { literalType, numberOr, parseNpeComponents, TYPE_FLOAT, type NpeGetter, type NpeTextureValue, type NpeValue } from "./npe-value.js";

export function isInputConnected(input: ParsedParticleInput | undefined): input is ParsedParticleInput & { targetBlockId: number; targetConnectionName: string } {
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
    /** @internal Depth-first validation of particle and lifecycle template edges during this build. */
    _triggerState?: "visiting" | "validated";
}

/** Parse a literal value serialized directly on an unconnected input. */
function parseInputLiteral({ value, valueType }: ParsedParticleInput): NpeValue | undefined {
    if (typeof value === "number") {
        return value;
    }
    return Array.isArray(value) ? parseNpeComponents(literalType(valueType), value) : undefined;
}

/** Build state shared with every block evaluator during the walk. */
export interface NpeBuildState {
    system: ParticleSystem | null;
    buffer: ParticleBuffer | null;
    capacity: number;
    emitter: Vec3;
    emitterWorldMatrix: Mat4;
    /** @internal Read a live transform for a lifecycle event outside the frame update. */
    _readEmitterMatrix?: () => Mat4;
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
    /** Resolve a socket's effective type without sampling a potentially stateful getter. */
    inputType(block: ParsedParticleBlock, name: string): number;
    /** Publish a getter and its Babylon.js connection point type (Float by default). */
    setOutput(blockId: number, name: string, getter: NpeGetter, type?: number): void;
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

/** @internal Fresh mutable state for a root or a synchronous replay of its prepared plan. */
export function createNpeContext(
    engine: EngineContext,
    scene: SceneContext,
    plan: NpePlan,
    emitter: Vec3,
    options: BuildNodeParticleOptions = {},
    plans?: ReadonlyMap<number, NpePlan>,
    buildPromises?: Promise<void>[]
): NpeBuildContext {
    const systemBlock = plan._root;
    const capacity = numberOr(systemBlock.serialized.capacity, 1000);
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
    const outputs = new Map<string, { _getter: NpeGetter; _type: number }>();
    const textures = plan._textures;
    const findInput = (block: ParsedParticleBlock, name: string): ParsedParticleInput | undefined => block.inputs.find((input) => input.name === name);
    const connection = (input?: ParsedParticleInput): string | undefined => (isInputConnected(input) ? `${input.targetBlockId}:${input.targetConnectionName}` : undefined);
    function resolveOutput(block: ParsedParticleBlock, name: string, source: string) {
        const output = outputs.get(source);
        if (output) {
            return output;
        }
        if (textures.has(source)) {
            throw new Error(`NodeParticle: ${block.className}.${name} does not accept a texture`);
        }
        throw new Error(`NodeParticle: unresolved connection ${block.className}.${name}`);
    }

    return {
        _plans: plans,
        _template: plan._system,
        state,
        engine,
        input(block, name, fallback) {
            const input = findInput(block, name);
            const source = connection(input);
            if (source) {
                return resolveOutput(block, name, source)._getter;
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
        inputType(block, name) {
            const input = findInput(block, name);
            const source = connection(input);
            if (source) {
                return resolveOutput(block, name, source)._type;
            }
            return Array.isArray(input?.value) ? literalType(input.valueType) : TYPE_FLOAT;
        },
        setOutput(blockId, name, getter, type = TYPE_FLOAT) {
            outputs.set(`${blockId}:${name}`, { _getter: getter, _type: type });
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
            // Observe a rejection now, so one that settles before the builder's aggregate, or after a later block
            // throws, is not reported as unhandled. The aggregate still rejects with it.
            promise.catch(() => undefined);
            if (!buildPromises) {
                throw new Error("NodeParticle: unprepared sub-emitter resource");
            }
            buildPromises.push(promise);
        },
    };
}
