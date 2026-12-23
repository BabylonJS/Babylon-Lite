import { _addVolumetricFogMediumTerm, _volumetricFogFieldTerm, type VolumetricFogField } from "./volumetric-fog-medium.js";
import type { VolumetricFog } from "./volumetric-fog.js";

/** A per-point linear RGB colour of the medium. It multiplies the fog albedo wherever light scatters (sun,
 *  ambient and selected lights); extinction, and therefore transmittance, stays unchanged. */
export interface VolumetricFogColorField extends VolumetricFogField {
    /** WGSL defining `fn fogColorAt(worldPosition:vec3f)->vec3f`; results are clamped to [0, 1]. A field with
     *  uniforms reads them as `fogColorUniforms[index]` (`array<vec4f>`), declared by the engine. */
    readonly shader: string;
}

/** Give the medium a colour at every point before scene registration. Install it after any fog-light
 *  selection (lights, shadow controls, clustered lights); fog without one selects its sun.
 *  The colour is applied while integrating each froxel, so temporal history and composition are unchanged
 *  and changing the colour never discards history. It is sampled once per froxel: colour detail finer than a
 *  froxel is not resolved.
 */
export function enableVolumetricFogColorField(fog: VolumetricFog, field: VolumetricFogColorField): void {
    _addVolumetricFogMediumTerm(
        fog,
        _volumetricFogFieldTerm(field, { key: "fog-color-field", label: "colour field", uniformName: "fogColorUniforms", tint: "fogColorAt(mediumPosition)" }, "fogColorAt")
    );
}
