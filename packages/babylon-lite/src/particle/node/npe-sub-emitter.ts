import type { Vec3 } from "../../math/types.js";
import { particleSystemList } from "../particle-system-list.js";
import { startParticleSystem, type ParticleSystem } from "../particle-system.js";
import { createNpeContext, type NpePlan } from "./npe-context.js";
import type { NpeSceneSource } from "./npe-scene-source.js";
import type { ParsedParticleBlock } from "./npe-types.js";

// Check all kinds of trigger edges together before a start or pre-warm can recurse.
export function triggerTarget(block: ParsedParticleBlock, name: "system" | "onStart" | "onEnd", plans: ReadonlyMap<number, NpePlan>): NpePlan | undefined {
    const input = block.inputs.find((candidate) => candidate.name === name);
    if (name !== "system" && input?.targetBlockId == null && input?.targetConnectionName == null) {
        return;
    }
    const plan = input?.targetBlockId != null && input.targetConnectionName === "system" ? plans.get(input.targetBlockId) : undefined;
    if (!plan) {
        throw new Error(`NodeParticle: ${block.className} ${block.id} requires a SystemBlock.system connection for ${name}`);
    }
    if (plan._triggerState === "visiting") {
        throw new Error(`NodeParticle: sub-emitter cycle at SystemBlock ${plan._root.id}`);
    }
    if (plan._triggerState === "validated") {
        return plan;
    }
    plan._triggerState = "visiting";
    for (const { _block } of plan._steps) {
        if (_block.className === "ParticleTriggerBlock") {
            triggerTarget(_block, "system", plans);
        }
    }
    triggerTarget(plan._root, "onStart", plans);
    triggerTarget(plan._root, "onEnd", plans);
    plan._triggerState = "validated";
    return plan;
}

export function onDispose(system: ParticleSystem, release: () => void): void {
    const previous = system._onDispose;
    system._onDispose = () => {
        system._onDispose = undefined;
        previous?.();
        release();
    };
}

/** Replay at a position snapshot. Only particle triggers own their children and limit their simultaneous count. */
export function spawnSubEmitter(source: NpeSceneSource, parent: ParticleSystem, plan: NpePlan, emitter: Vec3, children?: Set<ParticleSystem>, drainedDuringPreWarm = false): void {
    const scene = source.scene;
    if (!scene || (parent._disposed && !drainedDuringPreWarm)) {
        return;
    }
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
    if (children) {
        child._parentSystem = parent;
        children.add(child);
    }
    onDispose(child, () => {
        child._disposed = true;
        child._parentSystem = undefined;
        children?.delete(child);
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
}
