import type { SceneContext } from "../scene/scene.js";
import type { ParticleSystem } from "./particle-system.js";

/** @internal Shared by live registrations and manually stepped sub-emitters without pulling in rendering. */
export function particleSystemList(scene: SceneContext): ParticleSystem[] {
    if (!scene._particleSystems) {
        const systems: ParticleSystem[] = (scene._particleSystems = []);
        scene._disposables.push(() => {
            for (const system of systems) {
                system._onDispose?.();
            }
            systems.length = 0;
        });
    }
    return scene._particleSystems;
}
