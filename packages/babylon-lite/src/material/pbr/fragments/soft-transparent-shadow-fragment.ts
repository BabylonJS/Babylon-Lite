/**
 * Soft transparent shadow fragment.
 *
 * Mirrors BJS `ShadowGenerator.enableSoftTransparentShadow`: a transparent caster discards the
 * fragments of its shadow-map pass whose 8x8 Bayer threshold is not below its coverage, so the
 * map holds an ordered-dither pattern whose density follows the surface opacity. Every filter
 * (PCF, CSM and ESM) already averages the map over a footprint, which turns the pattern into a
 * partial shadow without temporal accumulation.
 *
 * The coverage is the same `alpha * material.materialAlpha` the alpha test reads: the base-colour
 * alpha (texture and factor) times the material alpha. The dither is emitted only into the
 * no-colour and ESM caster views of the material, never into its colour pass, so the material
 * keeps its own appearance and needs no second caster material.
 *
 * Zero bytes in bundles for scenes that don't use it — this module is statically imported only by
 * `set-soft-transparent-shadow.ts` (the `setPbrSoftTransparentShadow` opt-in setter).
 */

import type { ShaderFragment } from "../../../shader/fragment-types.js";
import type { PbrMaterialProps } from "../pbr-material.js";
import type { PbrExt } from "../pbr-flags.js";
import { PBR2_ESM_SHADOW_OUTPUT, PBR2_NO_COLOR_OUTPUT } from "../pbr-flag-bits.js";
import { wgsl } from "../../../shader/wgsl.js";

// Material bank bit 2, free there: PBR_HAS_ENV occupies it only in the separate sceneFeatures bank.
const PBR_HAS_SOFT_TRANSPARENT_SHADOW = 1 << 2;
const CASTER_FLAGS = PBR2_NO_COLOR_OUTPUT | PBR2_ESM_SHADOW_OUTPUT;

// bayerDither8(floor(position.xy % 8)): each coordinate bit pair contributes one base-4 digit of the 2x2 Bayer matrix
// ((2y + x + 1) % 4), the finest pair being the most significant digit.
const DITHER = wgsl`let sh=vec2u(input.clipPos.xy);
let b1=(((sh.x&1u)|((sh.y&1u)<<1u))+1u)&3u;
let b2=((((sh.x>>1u)&1u)+(sh.y&2u))+1u)&3u;
let b4=((((sh.x>>2u)&1u)+((sh.y>>1u)&2u))+1u)&3u;
if(f32(b1*16u+b2*4u+b4)>=alpha*material.materialAlpha*64.0){discard;}`;

/** @internal PBR extension that dithers the shadow-map coverage of materials opted in by `setPbrSoftTransparentShadow`. */
export const pbrExt: PbrExt = {
    id: "soft-transparent-shadow",
    phase: "fragment",
    detect: (mat) => ({ f: (mat as PbrMaterialProps)._softTransparentShadow ? PBR_HAS_SOFT_TRANSPARENT_SHADOW : 0, f2: 0 }),
    frag: (ctx): ShaderFragment | null =>
        ctx._features & PBR_HAS_SOFT_TRANSPARENT_SHADOW && ctx._features2 & CASTER_FLAGS ? { _id: "soft-transparent-shadow", _fragmentSlots: { AT: DITHER } } : null,
};
