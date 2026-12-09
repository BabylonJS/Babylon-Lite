import type { Vec3 } from "../../../math/types.js";
import type { SceneContext } from "../../../scene/scene.js";
import { getNpeSceneSource } from "../npe-scene-source.js";
import type { NpeGetter } from "../npe-value.js";

/**
 * Build the `CameraPosition` system-source getter: the active camera's world position, or zero without a camera.
 * Loaded lazily by `ParticleInputBlock`, so graphs that never read the camera pay none of this code.
 */
export function createCameraPositionGetter(scene: SceneContext): NpeGetter {
    const source = getNpeSceneSource(scene);
    const position: Vec3 = { x: 0, y: 0, z: 0 };
    return () => {
        const world = source.scene?.camera?.worldMatrix;
        position.x = world ? world[12]! : 0;
        position.y = world ? world[13]! : 0;
        position.z = world ? world[14]! : 0;
        return position;
    };
}
