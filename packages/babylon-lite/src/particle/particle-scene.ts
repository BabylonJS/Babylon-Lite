import { animateParticleSystem, startParticleSystem } from "./particle-system.js";
import { createParticleBillboard, syncParticleBillboard } from "./particle-billboard.js";
import { clearBillboardSprites } from "../sprite/billboard-sprite.js";
import { addBillboardSystemToScene, removeBillboardSystemFromScene } from "../sprite/billboard-scene.js";
import type { SceneContext } from "../scene/scene.js";
import type { NodeParticleSet } from "./node/node-particle.js";
import type { ParticleSystem } from "./particle-system.js";
import type { FacingBillboardSpriteSystem } from "../sprite/billboard-sprite.js";

/** Systems registered through registerNodeParticleSet, in first-registration order, listed once.
 *  Returns a live readonly array; copy for a snapshot. Scene disposal clears the list. */
export function getParticleSystems(scene: SceneContext): readonly ParticleSystem[] {
    return scene._particleSystems ?? [];
}

/** One simulated frame at 60 fps, used to convert frame delta time to an update-speed ratio. */
const FRAME_MS = 1000 / 60;

/** Options for {@link registerNodeParticleSet}. */
export interface RegisterNodeParticleOptions {
    /** Start emission immediately (default `true`). */
    autoStart?: boolean;
}

/**
 * Register a built node particle set with the scene: each system is rendered as a camera-facing billboard
 * system and advanced once per frame (scaled by the real frame delta). Like Babylon.js, a system draws nothing while it
 * is not started: before its start, and after it ends. A system leaves the scene once it is disposed: a dispose-on-stop
 * system when it ends, or any system whose `_disposed` flag its owner sets. A disposed system draws nothing from its next
 * frame on, and its registration is released after that frame. An already-disposed system is not registered. A system
 * without a texture neither animates nor draws until it has one, like a Babylon.js system that is not ready, and a set
 * whose scene is disposed while it registers stops registering.
 * Use this for live/interactive scenes. Deterministic parity scenes drive the simulation manually instead
 * (seed RNG → step N → sync → freeze).
 */
export function registerNodeParticleSet(scene: SceneContext, set: NodeParticleSet, options: RegisterNodeParticleOptions = {}): void {
    const autoStart = options.autoStart ?? true;

    for (const system of set.systems) {
        // A scene listener can dispose the scene while an earlier system's billboard joins it.
        if (scene._z) {
            return;
        }
        if (system._disposed) {
            continue;
        }
        let billboard: FacingBillboardSpriteSystem | undefined;
        const attach = (): void => {
            // Publication can throw after the scene commits the billboard. Keep it for the next tick and disposal.
            billboard = createParticleBillboard(system);
            (system._registerBillboard ?? addBillboardSystemToScene)(scene, billboard);
        };
        // Like Babylon.js, which neither animates nor draws a system that is not ready, a system without a texture
        // waits: it attaches its billboard on the first frame it has one.
        if (system.texture) {
            attach();
        }
        if (scene._z) {
            return;
        }

        if (!scene._particleSystems) {
            const systems: ParticleSystem[] = (scene._particleSystems = []);
            scene._disposables.push(() => {
                systems.length = 0;
            });
        }
        if (!scene._particleSystems.includes(system)) {
            scene._particleSystems.push(system);
        }

        if (autoStart) {
            startParticleSystem(system);
        }

        const tick = (deltaMs: number): void => {
            if (!billboard && system.texture && !system._disposed) {
                attach();
            }
            if (billboard) {
                // A disposed system never animates again, so a start scheduled before its disposal cannot revive it.
                if (!system._disposed) {
                    const ratio = deltaMs > 0 ? deltaMs / FRAME_MS : 1;
                    animateParticleSystem(system, ratio);
                }
                // An ended system can still hold the cohort born on its final step, and a disposed one its last frame;
                // Babylon.js draws neither.
                if (system._started && !system._disposed) {
                    syncParticleBillboard(system, billboard);
                } else {
                    clearBillboardSprites(billboard);
                }
            }
            if (system._disposed) {
                // A disposed system leaves the scene. The scene walks its before-render callbacks with a live loop, so
                // removing this tick now would skip the next one; the removal waits for the current task. The billboard
                // goes last, so a throwing billboard listener cannot leave the tick or the system list behind.
                queueMicrotask(() => {
                    const ticks = scene._beforeRender;
                    const tickIndex = ticks.indexOf(tick);
                    if (tickIndex < 0) {
                        return;
                    }
                    ticks.splice(tickIndex, 1);
                    const systems = scene._particleSystems;
                    const systemIndex = systems ? systems.indexOf(system) : -1;
                    if (systemIndex >= 0) {
                        systems!.splice(systemIndex, 1);
                    }
                    if (billboard) {
                        removeBillboardSystemFromScene(scene, billboard);
                    }
                });
            }
        };
        scene._beforeRender.push(tick);
    }
}
