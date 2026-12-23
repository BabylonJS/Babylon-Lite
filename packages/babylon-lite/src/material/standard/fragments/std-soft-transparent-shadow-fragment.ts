/**
 * Standard soft transparent shadow fragment.
 *
 * Dithers the shadow-map coverage of a transparent caster with an 8x8 Bayer pattern (see
 * `soft-transparent-shadow-dither.ts`). The coverage is the fragment `alpha` (the material alpha times any
 * opacity texture), times the diffuse texture alpha when there is one, as in Babylon.js. It is emitted only into the no-colour and ESM caster views of materials opted in by
 * `setStandardSoftTransparentShadow`, so the material's own colour pass is untouched.
 *
 * Zero bytes in bundles for scenes that don't use it — statically imported only by the setter.
 */

import type { StdExt } from "../standard-flags.js";
import { ESM_SHADOW_OUTPUT, HAS_DIFFUSE_TEXTURE, NO_COLOR_OUTPUT } from "../standard-flags.js";
import { _softShadowDither } from "../../soft-transparent-shadow-dither.js";

const ID = "std-soft-transparent-shadow";

/** @internal Variant key keeping opted-in and ordinary caster shaders apart (feature bits are exhausted). */
export function stdSoftTransparentShadowKey(mat: { _softTransparentShadow?: boolean }): string {
    return mat._softTransparentShadow ? ":sts" : "";
}

/** @internal Standard extension; ids sort after `std-opacity`, so the opacity texture is already folded into `alpha`. */
export const stdSoftTransparentShadowExt: StdExt = {
    _id: ID,
    _phase: "mesh",
    _feature: NO_COLOR_OUTPUT | ESM_SHADOW_OUTPUT,
    _frag: (features, _meshFeatures, mat) => ({
        _id: ID,
        _fragmentSlots: mat?._softTransparentShadow ? { AT: _softShadowDither("input.clipPos", features & HAS_DIFFUSE_TEXTURE ? "alpha*_ds.a" : "alpha") } : undefined,
    }),
};
