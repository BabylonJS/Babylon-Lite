import type { SceneContext } from "../scene/scene-core.js";

/** @internal Null unless a clustered-light container has been installed. */
export let rebuildSceneClusteredLights: ((scene: SceneContext) => void) | null = null;

/** @internal Register clustered resource recovery without importing the lighting implementation. */
export function _installClusteredLightRecovery(rebuild: NonNullable<typeof rebuildSceneClusteredLights>): void {
    rebuildSceneClusteredLights = rebuild;
}
