import type { HavokThinInstancePhysicsOptions, PhysicsWorld } from "./havok.js";
import { createHavokThinInstanceContext } from "./havok-thin-instances.js";
import { teleportThinInstances } from "./havok-thin-teleport.js";

/**
 * Enable Havok rigid bodies for meshes with thin-instance matrices synchronously.
 *
 * Use this variant when an adapter must preserve a synchronous setup contract.
 * Enables explicit thin-body teleports unless `options.teleport` is `false`.
 * Native Lite applications should normally prefer {@link enableHavokThinInstancePhysics},
 * which loads the implementation on demand.
 */
export function enableHavokThinInstancePhysicsSync(world: PhysicsWorld, options?: HavokThinInstancePhysicsOptions): void {
    world._thin ??= createHavokThinInstanceContext(world, options?.teleport === false ? undefined : teleportThinInstances);
}
