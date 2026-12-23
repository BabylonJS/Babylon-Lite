import type { SceneContext } from "../../scene/scene.js";

/** The scene a node-particle step reads per frame, until scene disposal detaches it. */
export interface NpeSceneSource {
    scene: SceneContext | null;
}

let sources: WeakMap<SceneContext, NpeSceneSource> | null = null;

/**
 * One detachable source per scene, shared by every node-particle step that reads the scene after build (the active
 * camera, the render surface), so builds add no scene work. A manually stepped system reads a disposed scene as
 * detached, holding no reference to it, just as Babylon.js reads a disposed scene's camera as null.
 */
export function getNpeSceneSource(scene: SceneContext): NpeSceneSource {
    const map = (sources ??= new WeakMap());
    let source = map.get(scene);
    if (!source) {
        const created: NpeSceneSource = { scene: null };
        map.set(scene, (source = created));
        // A scene disposed while the build awaited block loads has already run its disposers, so its source starts detached.
        if (!scene._z) {
            created.scene = scene;
            // Disposal runs the early-dispose chain before any disposer, so a throwing disposer cannot keep the scene attached.
            const previous = scene._earlyDispose;
            scene._earlyDispose = () => {
                previous?.();
                created.scene = null;
            };
        }
    }
    return source;
}
