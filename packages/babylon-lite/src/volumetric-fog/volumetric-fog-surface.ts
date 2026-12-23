import type { _PbrTaskContributor } from "../material/pbr/pbr-flags.js";
import { _addPbrTaskExtension, _removePbrTaskExtension } from "../material/pbr/pbr-task-extensions.js";
import type { SceneContext } from "../scene/scene-core.js";
import type { VolumetricFog } from "./volumetric-fog.js";

interface FogSurfaceExtensions {
    fog: VolumetricFog;
    transfer?: _PbrTaskContributor;
    lighting?: _PbrTaskContributor;
}

let scenes: WeakMap<SceneContext, FogSurfaceExtensions> | null = null;

/** @internal Compose fog-owned surface features without putting their semantics in PBR builders. */
export function installVolumetricFogSurfaceExtension(fog: VolumetricFog, kind: "transfer" | "lighting", extension: _PbrTaskContributor): void {
    const scene = fog._task.scene;
    let state = scenes?.get(scene);
    if (!state) {
        const owned: FogSurfaceExtensions = { fog };
        state = owned;
        (scenes ??= new WeakMap()).set(scene, state);
        const dispose = fog._task.dispose.bind(fog._task);
        fog._task.dispose = () => {
            try {
                dispose();
            } finally {
                _removePbrTaskExtension(scene, owned.transfer);
                _removePbrTaskExtension(scene, owned.lighting);
                scenes?.delete(scene);
            }
        };
    }
    if (state.fog !== fog || state[kind]) {
        throw new Error("Volumetric fog surface feature was already installed.");
    }
    state[kind] = extension;
    // Transmittance transfer only concerns alpha-blended surfaces; surface lighting applies to every colour variant.
    _addPbrTaskExtension(scene, extension, kind === "transfer");
}
