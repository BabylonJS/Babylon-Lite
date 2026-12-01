import { _addVolumetricFogMediumTerm } from "./volumetric-fog-medium.js";
import type { VolumetricFog } from "./volumetric-fog.js";
import { FOG_VOLUME_SAMPLE_EXPRESSION } from "./fog-volume.js";

/** Editable environment lighting of the medium. */
export interface VolumetricFogEnvironmentAmbient {
    /** Multiplier of the scene environment's radiance in the medium. Default 1. */
    intensity: number;
}

/** Zonal coefficients of the fog's normalized Cornette-Shanks phase (isotropic at zero), as in HDRP. */
function phaseBand1(g: number, g2: number): number {
    return (0.6 * g * (4 + g2)) / (2 + g2);
}

function phaseBand2(g2: number): number {
    return g2 === 0 ? 0 : (7 + 80 * g2 + 18 * g2 * g2) / (35 * (2 + g2));
}

/** Light the medium with the scene environment (its irradiance spherical harmonics) instead of only the uniform
 *  `ambientRadiance`, before scene registration. Install it after any fog-light selection; fog without one
 *  selects its sun.
 *
 *  The environment is convolved with the fog's phase function, so fog looking toward a bright sky region is
 *  brighter with forward scattering, and coloured skies tint the fog directionally. It is evaluated once per
 *  froxel column after temporal history, so camera rotation, environment changes and intensity edits never
 *  discard history. Like the uniform ambient it is unshadowed (except by shadow controls' ambient darkening)
 *  and adds to `ambientRadiance`, which is often set to zero with this feature. Without a loaded environment it
 *  contributes nothing. Incompatible with independent fog volumes.
 */
export function enableVolumetricFogEnvironmentAmbient(fog: VolumetricFog, options: { readonly intensity?: number } = {}): VolumetricFogEnvironmentAmbient {
    if (fog._densitySource?.sampleExpression === FOG_VOLUME_SAMPLE_EXPRESSION) {
        throw new Error("Volumetric fog environment ambient cannot be combined with independent fog volumes.");
    }
    const handle: VolumetricFogEnvironmentAmbient = { intensity: options.intensity ?? 1 };
    const scene = fog._task.scene;
    const validate = (): void => {
        if (!Number.isFinite(handle.intensity) || handle.intensity < 0) {
            throw new RangeError("Volumetric fog environment ambient intensity must be finite and non-negative.");
        }
    };
    validate();
    _addVolumetricFogMediumTerm(fog, {
        key: "fog-environment-ambient",
        label: "environment ambient",
        uniformName: "fogEnvironmentSh",
        uniformFloatCount: 36,
        // Pre-scaled irradiance harmonics (E/PI) become phase-convolved radiance: bands scale by k/(1, 2/3, 1/4).
        shader: `fn fogEnvironmentAmbient(direction:vec3f)->vec3f{
let c=fogEnvironmentSh[0].w;let s=fogEnvironmentSh[1].w;
let d=vec3f(direction.x*c+direction.z*s,direction.y,-direction.x*s+direction.z*c);
return fogEnvironmentSh[0].xyz+fogEnvironmentSh[1].xyz*d.y+fogEnvironmentSh[2].xyz*d.z+fogEnvironmentSh[3].xyz*d.x
+fogEnvironmentSh[4].xyz*(d.y*d.x)+fogEnvironmentSh[5].xyz*(d.y*d.z)+fogEnvironmentSh[6].xyz*(3.0*d.z*d.z-1.0)
+fogEnvironmentSh[7].xyz*(d.z*d.x)+fogEnvironmentSh[8].xyz*(d.x*d.x-d.y*d.y);
}`,
        ambient: "fogEnvironmentAmbient(mediumRay)",
        validate,
        writeUniforms(data) {
            const harmonics = scene._envTextures?.sphericalHarmonics;
            const g = fog.anisotropy;
            const g2 = g * g;
            const k1 = phaseBand1(g, g2);
            const k2 = phaseBand2(g2);
            for (let index = 0; index < 9; index++) {
                const scale = handle.intensity * (index === 0 ? 1 : index < 4 ? 1.5 * k1 : 4 * k2);
                for (let channel = 0; channel < 4; channel++) {
                    data[index * 4 + channel] = harmonics && channel < 3 ? harmonics[index * 4 + channel]! * scale : 0;
                }
            }
            const rotation = scene._environmentRotation ?? 0;
            data[3] = Math.cos(rotation);
            data[7] = Math.sin(rotation);
        },
        addAmbientBound(bound) {
            const harmonics = scene._envTextures?.sphericalHarmonics;
            if (!harmonics || handle.intensity === 0) {
                return;
            }
            const g = fog.anisotropy;
            const g2 = g * g;
            const k1 = 1.5 * Math.abs(phaseBand1(g, g2));
            const k2 = 4 * phaseBand2(g2);
            for (let channel = 0; channel < 3; channel++) {
                bound[channel] =
                    bound[channel]! +
                    handle.intensity *
                        (Math.abs(harmonics[channel]!) +
                            k1 * (Math.abs(harmonics[4 + channel]!) + Math.abs(harmonics[8 + channel]!) + Math.abs(harmonics[12 + channel]!)) +
                            k2 *
                                (0.5 * (Math.abs(harmonics[16 + channel]!) + Math.abs(harmonics[20 + channel]!) + Math.abs(harmonics[28 + channel]!)) +
                                    2 * Math.abs(harmonics[24 + channel]!) +
                                    Math.abs(harmonics[32 + channel]!)));
            }
        },
        ambientMean() {
            // The band-0 coefficient of irradiance / PI is the mean incident radiance, which every phase preserves.
            const harmonics = scene._envTextures?.sphericalHarmonics;
            return harmonics ? [harmonics[0]! * handle.intensity, harmonics[1]! * handle.intensity, harmonics[2]! * handle.intensity] : [0, 0, 0];
        },
    });
    return handle;
}
