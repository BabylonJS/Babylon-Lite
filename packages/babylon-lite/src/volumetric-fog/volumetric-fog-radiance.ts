import type { OpticalRgb } from "../render/volume/optical-transfer.js";

/** @internal Maximum of the normalized phase over all view directions. */
export function volumetricFogPhaseMaximum(anisotropy: number): number {
    const g = Math.abs(anisotropy);
    return ((1 + g) / (4 * Math.PI * (1 - g) ** 2)) * (g === 0 ? 1 : 3 / (2 + g * g));
}

/** @internal Power-of-two RGB storage units; physical light and extinction remain unchanged. */
export function volumetricFogRadianceScale(
    maxDensity: number,
    range: number,
    albedo: OpticalRgb,
    ambient: OpticalRgb,
    sunColor: OpticalRgb | null,
    sunIntensity: number,
    anisotropy: number,
    phaseFree: boolean,
    radial: boolean,
    integratedAmbient: OpticalRgb = ambient
): number {
    const opticalDepth = maxDensity * range;
    if (maxDensity > 65504 || !Number.isFinite(opticalDepth) || (radial && opticalDepth > 65504)) {
        throw new RangeError("Volumetric fog: extinction or optical depth exceeds FP16 range.");
    }
    const phase = volumetricFogPhaseMaximum(anisotropy);
    let maximum = 0;
    for (let channel = 0; channel < 3; channel++) {
        const directional = (sunColor?.[channel] ?? 0) * sunIntensity;
        const phased = directional * phase;
        const injection = albedo[channel]! * maxDensity * (phaseFree ? directional : ambient[channel]! + phased);
        const integrated = albedo[channel]! * (integratedAmbient[channel]! + phased) * (radial ? opticalDepth : 1);
        maximum = Math.max(maximum, injection, integrated);
    }
    const scale = maximum > 65504 ? 2 ** Math.floor(Math.log2(65504 / maximum)) : 1;
    if (!Number.isFinite(maximum) || !(scale > 0) || !Number.isFinite(Math.fround(1 / scale))) {
        throw new RangeError("Volumetric fog: physical radiance cannot be represented by finite storage units.");
    }
    return scale;
}
