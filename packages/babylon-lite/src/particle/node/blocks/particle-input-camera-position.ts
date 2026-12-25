import type { Vec3 } from "../../../math/types.js";
import type { ParticleSystem } from "../../particle-system.js";
import type { SceneContext } from "../../../scene/scene.js";
import { getNpeSceneSource } from "../npe-scene-source.js";
import { TYPE_VECTOR3, type NpeGetter } from "../npe-value.js";
import type { NpeInitializer } from "../npe-build.js";

export const initialize: NpeInitializer = (block, ctx) => ctx.setOutput(block.id, "output", createCameraPositionGetter(ctx.state.system!, ctx.state.scene), TYPE_VECTOR3);

/**
 * Build the `CameraPosition` system-source getter: the active camera's world position, or zero without a camera,
 * sampled once per simulation call like the emitter position. Loaded lazily by `ParticleInputBlock`, so graphs that
 * never read the camera pay none of this code.
 */
export function createCameraPositionGetter(system: ParticleSystem, scene: SceneContext): NpeGetter {
    const source = getNpeSceneSource(scene);
    const position: Vec3 = { x: 0, y: 0, z: 0 };
    const preparePosition = (): void => {
        const world = source.scene?.camera?.worldMatrix;
        position.x = world ? world[12]! : 0;
        position.y = world ? world[13]! : 0;
        position.z = world ? world[14]! : 0;
    };
    const previous = system._prepareFrame;
    system._prepareFrame = previous
        ? (preWarmCycle) => {
              previous(preWarmCycle);
              preparePosition();
          }
        : preparePosition;
    return () => position;
}
