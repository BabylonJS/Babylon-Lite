import { particleSystemList } from "../../particle-system-list.js";
import { startParticleSystem, type ParticleSystem } from "../../particle-system.js";
import { createNpeContext, type NpeBlockEvaluator, type NpeInitializer, type NpePlan } from "../npe-context.js";
import { getNpeSceneSource } from "../npe-scene-source.js";
import type { ParsedParticleBlock } from "../npe-types.js";

function target(block: ParsedParticleBlock, plans: ReadonlyMap<number, NpePlan>): NpePlan {
    const input = block.inputs.find((candidate) => candidate.name === "system");
    const plan = input?.targetBlockId != null && input.targetConnectionName === "system" ? plans.get(input.targetBlockId) : undefined;
    if (!plan) {
        throw new Error(`NodeParticle: ParticleTriggerBlock ${block.id} requires a SystemBlock.system connection`);
    }
    return plan;
}

// A cyclic template could recurse during pre-warm or grow the live scene list indefinitely within one frame.
let validated: WeakSet<NpePlan> | undefined;
function validateTemplate(root: NpePlan, plans: ReadonlyMap<number, NpePlan>): void {
    const visiting = new Set<NpePlan>();
    const checked = (validated ??= new WeakSet());
    const visit = (plan: NpePlan): void => {
        if (checked.has(plan)) {
            return;
        }
        if (visiting.has(plan)) {
            throw new Error(`NodeParticle: sub-emitter cycle at SystemBlock ${plan._root.id}`);
        }
        visiting.add(plan);
        for (const { _block } of plan._steps) {
            if (_block.className === "ParticleTriggerBlock") {
                visit(target(_block, plans));
            }
        }
        visiting.delete(plan);
        checked.add(plan);
    };
    visit(root);
}

function onDispose(system: ParticleSystem, release: () => void): void {
    const previous = system._onDispose;
    system._onDispose = () => {
        system._onDispose = undefined;
        previous?.();
        release();
    };
}

/** A system connection names a template. Each firing replays its prepared steps into independent columns. */
export const npeBlock: NpeBlockEvaluator = {
    build(block, ctx) {
        const plans = ctx._plans!;
        const plan = target(block, plans);
        validateTemplate(plan, plans);
        // Retain only the target and its own dependencies, not the scene, build context or unrelated roots.
        return Promise.resolve(installTrigger(plan));
    },
};

function installTrigger(plan: NpePlan): NpeInitializer {
    return (block, ctx) => {
        const parent = ctx.state.system!;
        const source = getNpeSceneSource(ctx.state.scene);
        const condition = ctx.input(block, "condition", () => 0);
        const limit = typeof block.serialized.limit === "number" ? block.serialized.limit : 5;
        const delay = typeof block.serialized.delay === "number" ? block.serialized.delay : 250;
        const children = new Set<ParticleSystem>();
        let previous: number | undefined;
        onDispose(parent, () => {
            for (const child of children) {
                child._disposed = true;
                child._onDispose?.();
            }
        });

        parent.updateSteps.push((index) => {
            const scene = source.scene;
            if (!scene || parent._disposed || condition(index) === 0 || (limit !== 0 && children.size >= limit)) {
                return;
            }
            const now = Date.now();
            if (previous !== undefined && now - previous < delay) {
                return;
            }
            const { posX, posY, posZ } = parent.buffer;
            const emitter = { x: posX[index]!, y: posY[index]!, z: posZ[index]! };
            // Babylon.js replaces the template emitter with a position snapshot, even for a live provider.
            const clone = createNpeContext(scene.surface.engine, scene, plan, emitter);
            const child = clone.state.system!;
            for (const step of plan._steps) {
                const pending = step._initialize!(step._block, clone);
                if (pending) {
                    throw new Error(`NodeParticle: unexpected asynchronous replay of ${step._block.className}`);
                }
            }
            child._registerBillboard = plan._system!._registerBillboard;
            child._doNoStart = false;
            child._disposeOnStop = true;
            child._parentSystem = parent;
            previous = now;
            children.add(child);
            onDispose(child, () => {
                child._disposed = true;
                child._parentSystem = undefined;
                children.delete(child);
                if (!child._registerChild) {
                    // Manual callers may be walking the same live list.
                    queueMicrotask(() => {
                        const systems = source.scene?._particleSystems;
                        const at = systems?.indexOf(child) ?? -1;
                        if (at >= 0) {
                            systems!.splice(at, 1);
                        }
                    });
                }
            });
            if (parent._registerChild) {
                parent._registerChild(scene, child);
            } else {
                particleSystemList(scene).push(child);
                startParticleSystem(child);
            }
        });
    };
}
