/**
 * Point-light (omnidirectional) shadow receiver.
 *
 * The caster pass renders the six cube faces of a point light into the six layers of one depth array
 * (`texture_depth_2d_array`), each face with a field of view slightly wider than 90° (a guard band). The receiver
 * selects the face of its light-to-fragment direction by major axis, projects into that face, and filters within that
 * single layer with one of three kernels: one hardware 2×2 PCF tap, Babylon.js's PCF3 (4 taps), or the PCF5 kernel
 * (9 taps) of the spot and cascaded receivers. The guard band holds every tap of a fragment on the 90° face boundary,
 * so the depth reference stays the face's own projected depth and no tap crosses a face seam.
 *
 * Attached to its generators as `_receiverAlgorithm` by `createPcfPointLightShadowGenerator`, which installs the shared
 * receiver resolvers of the Standard/PBR/Node builders, so only scenes that create a point-light shadow generator carry
 * this module.
 *
 * Receiver UBO (shared 96-byte `shadowInfo` layout):
 *  - `lightMatrix`: world → light-relative direction (`Sz·(P − L)` with the build's handedness mirror), so the shared
 *    vertex line yields `vPosFromLight.xyz` = the light-to-fragment vector in face-basis space.
 *  - `depthValues.xy`: face projection depth coefficients `(far/(far−near) − bias/2, −far·near/(far−near))`. The bias
 *    lowers the receiver's reference instead of pushing casters back, so the faces keep their full `far` range.
 *  - `shadowsInfo`: `(darkness, mapSize, kernelSize, uvScale)` with `kernelSize` 1, 3 or 5 (`OMNI_KERNEL_SIZES`) and
 *    `uvScale = 0.5 / tan(faceFov / 2)`.
 */

import type { ShadowAlgorithm } from "./shadow-algorithms.js";
import { wgsl } from "../wgsl.js";

/** Cube face layer order: +X, −X, +Y, −Y, +Z, −Z. Each face is `[right, up, forward]` of a left-handed view. */
export const OMNI_FACE_BASES: readonly (readonly [readonly number[], readonly number[], readonly number[]])[] = [
    [
        [0, 0, -1],
        [0, 1, 0],
        [1, 0, 0],
    ],
    [
        [0, 0, 1],
        [0, 1, 0],
        [-1, 0, 0],
    ],
    [
        [1, 0, 0],
        [0, 0, -1],
        [0, 1, 0],
    ],
    [
        [1, 0, 0],
        [0, 0, 1],
        [0, -1, 0],
    ],
    [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
    ],
    [
        [-1, 0, 0],
        [0, 1, 0],
        [0, 0, -1],
    ],
];

/** Kernel width of each `filteringQuality`: 1 = one hardware 2×2 PCF tap, 3 = PCF3 (4 taps), 5 = PCF5 (9 taps). */
export const OMNI_KERNEL_SIZES = { low: 1, medium: 3, high: 5 } as const;

function taps(size: 2 | 3, divisor: string, suffix: string): string {
    const lines: string[] = [];
    for (let row = 0; row < size; row++) {
        for (let column = 0; column < size; column++) {
            lines.push(
                wgsl`sh += uvw${column}.x * uvw${row}.y * textureSampleCompareLevel(shadowTex${suffix}, shadowComp${suffix}, base + vec2<f32>(u[${column}], v[${row}]), layer, depthRef);`
            );
        }
    }
    return wgsl`${lines.join("\n")}
sh /= ${divisor};`;
}

/** @internal Receiver algorithm installed by the point-light shadow generator. */
export const omniShadowAlgorithm: ShadowAlgorithm = {
    viewDimension: "2d-array",
    shadowTexture: { _kind: "texture", _textureType: "texture_depth_2d_array", _sampleType: "depth" },
    shadowSamplerName: "shadowComp",
    shadowSampler: { _kind: "sampler", _samplerType: "sampler_comparison" },
    shadowFragmentLine(lightIndex, suffix, factors = "shadowFactors") {
        const info = `shadowInfo${suffix}`;
        return wgsl`${factors}[${lightIndex}] = computeShadowOmni${suffix}(input.vPosFromLight${suffix}.xyz, ${info}.depthValues.xy, ${info}.shadowsInfo);`;
    },
    shadowHelper(suffix) {
        // The face-local vectors below are `(dot(d, right), dot(d, up), dot(d, forward))` for the face bases of
        // OMNI_FACE_BASES, which the caster pass renders with. The kernel is a uniform branch on `info.z`, so the three
        // filtering qualities share one pipeline; the PCF3 and PCF5 weights are Babylon.js's computeShadowWithPCF3/5.
        return wgsl`
fn computeShadowOmni${suffix}(d: vec3<f32>, depthValues: vec2<f32>, info: vec4<f32>) -> f32 {
let a = abs(d);
var layer = 0;
var l: vec3<f32>;
if (a.x >= a.y && a.x >= a.z) {
layer = select(1, 0, d.x > 0.0);
l = vec3<f32>(select(d.z, -d.z, d.x > 0.0), d.y, a.x);
} else if (a.y >= a.z) {
layer = select(3, 2, d.y > 0.0);
l = vec3<f32>(d.x, select(d.z, -d.z, d.y > 0.0), a.y);
} else {
layer = select(5, 4, d.z > 0.0);
l = vec3<f32>(select(-d.x, d.x, d.z > 0.0), d.y, a.z);
}
let uv = vec2<f32>(0.5 + info.w * l.x / l.z, 0.5 - info.w * l.y / l.z);
let depthRef = clamp(depthValues.x + depthValues.y / l.z, 0.0, 0.99999994);
var sh = 0.0;
if (info.z < 2.0) {
sh = textureSampleCompareLevel(shadowTex${suffix}, shadowComp${suffix}, uv, layer, depthRef);
} else {
let mapSz = info.y;
let invMapSz = 1.0 / mapSz;
let tc = uv * mapSz + 0.5;
let st = fract(tc);
let base = (floor(tc) - 0.5) * invMapSz;
if (info.z < 4.0) {
let uvw0 = 3.0 - 2.0 * st;
let uvw1 = 1.0 + 2.0 * st;
let u = vec2<f32>((2.0 - st.x) / uvw0.x - 1.0, st.x / uvw1.x + 1.0) * invMapSz;
let v = vec2<f32>((2.0 - st.y) / uvw0.y - 1.0, st.y / uvw1.y + 1.0) * invMapSz;
${taps(2, "16.0", suffix)}
} else {
let uvw0 = 4.0 - 3.0 * st;
let uvw1 = vec2<f32>(7.0);
let uvw2 = 1.0 + 3.0 * st;
let u = vec3<f32>((3.0 - 2.0 * st.x) / uvw0.x - 2.0, (3.0 + st.x) / uvw1.x, st.x / uvw2.x + 2.0) * invMapSz;
let v = vec3<f32>((3.0 - 2.0 * st.y) / uvw0.y - 2.0, (3.0 + st.y) / uvw1.y, st.y / uvw2.y + 2.0) * invMapSz;
${taps(3, "144.0", suffix)}
}
}
return mix(info.x, 1.0, sh);
}`;
    },
};
