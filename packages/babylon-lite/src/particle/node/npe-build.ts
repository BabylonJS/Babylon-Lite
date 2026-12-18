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
import type { Vec3 } from "../../math/types.js";
import { mat4GetTranslationToRef } from "../../math/mat4-transform.js";
import type { ParticleGraph, ParsedParticleBlock } from "./npe-types.js";
import type { ParticleSystem } from "../particle-system.js";
import { createNpeContext, isInputConnected, type BuildNodeParticleOptions, type NpeBlockEvaluator, type NpePlan } from "./npe-context.js";
import { loadNpeBlock } from "./npe-manifest.js";

export type { BuildNodeParticleOptions, NpeBlockEvaluator, NpeBuildContext, NpeBuildState, NpeInitializer } from "./npe-context.js";

/** A built data-oriented particle set. */
export interface NodeParticleSet {
    readonly systems: ParticleSystem[];
    /** @internal */
    _graph: ParticleGraph;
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
