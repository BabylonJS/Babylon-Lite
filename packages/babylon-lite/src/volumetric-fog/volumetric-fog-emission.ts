import { _addVolumetricFogMediumTerm, _volumetricFogFieldTerm, type VolumetricFogField } from "./volumetric-fog-medium.js";
import type { VolumetricFog } from "./volumetric-fog.js";

/** Light emitted by the medium itself (glowing gas, lava haze, neon mist). */
export interface VolumetricFogEmissionField extends VolumetricFogField {
    /** WGSL defining `fn fogEmissionAt(worldPosition:vec3f,extinction:f32)->vec3f`: linear radiance emitted per
     *  world unit along the view ray, clamped to be non-negative. `extinction` is the froxel's filtered extinction,
     *  so `colour*extinction` glows only where fog exists. A field with uniforms reads them as
     *  `fogEmissionUniforms[index]` (`array<vec4f>`), declared by the engine. */
    readonly shader: string;
}

/** Make the medium emit light at every point before scene registration. Install it after any fog-light
 *  selection; fog without one selects its sun. Emission is added while integrating each froxel and is
 *  attenuated by the fog in front of it like in-scattered light. It needs no light, is unaffected by shadows,
 *  phase and the colour field, and changing it never discards temporal history. It is sampled once per froxel:
 *  detail finer than a froxel is not resolved. Keep the integrated radiance (emission × path length) within
 *  half-float storage.
 */
export function enableVolumetricFogEmissionField(fog: VolumetricFog, field: VolumetricFogEmissionField): void {
    _addVolumetricFogMediumTerm(
        fog,
        _volumetricFogFieldTerm(
            field,
            { key: "fog-emission-field", label: "emission field", uniformName: "fogEmissionUniforms", emission: "fogEmissionAt(mediumPosition,cell.a)" },
            "fogEmissionAt"
        )
    );
}
