/** Soft transparent shadow PBR material opt-in.
 *
 *  Statically imports the soft-transparent-shadow fragment's `pbrExt`, so the fragment plus its
 *  registration wiring are bundled only when an app imports `setPbrSoftTransparentShadow`. Scenes that
 *  never call it pay zero bytes: no always-loaded scan and no dynamic-import specifier. */

import type { PbrMaterialProps } from "./pbr-material.js";
import { pbrExt } from "./fragments/soft-transparent-shadow-fragment.js";
import { _registerPbrExt } from "./pbr-flags.js";

/** Make `mat` cast a partial shadow proportional to its opacity, like BJS
 *  `ShadowGenerator.enableSoftTransparentShadow`: the shadow-map pass of every filter (PCF, CSM and ESM)
 *  discards its fragments with an ordered 8x8 dither whose density follows `alpha * baseColor alpha`, and the
 *  filter averages the pattern into a soft shadow. The material's own rendering is unchanged. Combine it with
 *  `alpha`, `alphaBlend` or an alpha cutoff as for any transparent material. Call before the scene is first built.
 *
 *  Supported on PBR materials only. */
export function setPbrSoftTransparentShadow(mat: Partial<PbrMaterialProps>): void {
    mat._softTransparentShadow = true;
    _registerPbrExt(pbrExt);
}
