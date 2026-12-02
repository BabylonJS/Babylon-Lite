/** Soft transparent shadow Standard material opt-in.
 *
 *  Statically imports the soft-transparent-shadow fragment, so it only bundles when an app imports
 *  `setStandardSoftTransparentShadow`. Scenes that never call it pay zero bytes. */

import type { StandardMaterialProps } from "./standard-material.js";
import { _installStdMaterialVariantKey, _registerStdExt } from "./standard-flags.js";
import { stdSoftTransparentShadowExt, stdSoftTransparentShadowKey } from "./fragments/std-soft-transparent-shadow-fragment.js";

/** Make `mat` cast a partial shadow proportional to its opacity, like BJS
 *  `ShadowGenerator.enableSoftTransparentShadow`: the shadow-map pass of every filter (PCF, CSM and ESM)
 *  discards its fragments with an ordered 8x8 dither whose density follows `alpha` (times the opacity
 *  texture, if any), and the filter averages the pattern into a soft shadow. The material's own rendering
 *  is unchanged. Call before the scene is first built. */
export function setStandardSoftTransparentShadow(mat: StandardMaterialProps): void {
    mat._softTransparentShadow = true;
    _registerStdExt(stdSoftTransparentShadowExt);
    _installStdMaterialVariantKey(stdSoftTransparentShadowKey);
}
