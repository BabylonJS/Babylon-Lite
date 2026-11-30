/**
 * Shared WGSL of the soft transparent shadow dither (BJS `bayerDither8(floor(position.xy % 8))`).
 *
 * Each coordinate bit pair contributes one base-4 digit of the 2x2 Bayer matrix `(2y + x + 1) % 4`, the
 * finest pair being the most significant digit. A fragment is discarded when its threshold (0..63) is not
 * below `coverage * 64`. Imported only by the opt-in `set*SoftTransparentShadow` setters' fragments.
 */

import { wgsl } from "../shader/wgsl.js";
import type { WgslSource } from "../shader/wgsl.js";

/**
 * @param fragCoord - WGSL `vec4<f32>` expression holding the fragment position.
 * @param coverage - WGSL `f32` expression holding the fragment's opacity in [0, 1].
 */
export function _softShadowDither(fragCoord: string, coverage: string): WgslSource {
    return wgsl`let _sp=vec2u(${fragCoord}.xy);
let _s1=(((_sp.x&1u)|((_sp.y&1u)<<1u))+1u)&3u;
let _s2=((((_sp.x>>1u)&1u)+(_sp.y&2u))+1u)&3u;
let _s4=((((_sp.x>>2u)&1u)+((_sp.y>>1u)&2u))+1u)&3u;
if(f32(_s1*16u+_s2*4u+_s4)>=${coverage}*64.0){discard;}`;
}
