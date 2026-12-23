/** Shadow-caster override support for PBR group builds.
 *
 *  A `setShadowCasterMaterial` override that is never assigned to a mesh casts through the visible material's group, so
 *  its UV transforms and UV2 need the shared `pbr-template-ext` that group would otherwise skip. Registered only by
 *  `setShadowCasterMaterial`, so scenes without overrides pay nothing. */

import type { Mesh } from "../../mesh/mesh.js";
import type { PbrMaterialProps } from "./pbr-material.js";

type CasterChainLink = Pick<PbrMaterialProps, "_hasUvTx"> & { _uv2Mask?: number; _shadowCasterMaterial?: CasterChainLink };

/** @internal Scene hook: whether any override in the group's casters' chains needs UV transforms or UV2. */
export function preparePbrCasterExt(_scene: unknown, _engine: unknown, meshes: readonly Mesh[]): boolean {
    for (const mesh of meshes) {
        for (let caster = (mesh.material as CasterChainLink | null)?._shadowCasterMaterial; caster; caster = caster._shadowCasterMaterial) {
            if (caster._hasUvTx || (mesh._gpu.uv2Buffer && caster._uv2Mask)) {
                return true;
            }
        }
    }
    return false;
}
