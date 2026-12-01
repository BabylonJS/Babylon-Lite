/** Soft transparent shadow NodeMaterial opt-in.
 *
 *  Appends the dither WGSL to the fragment body the no-colour and ESM caster views compile, after the graph has written
 *  `_NME_FRAG_OUTPUT_`. Views inherit their source's properties, so an accessor on the material that answers by the
 *  receiver's output bits leaves the material's own colour pass, geometry views and every other consumer untouched
 *  without any hook in the always-loaded Node pipeline. The dither module is bundled only when an app imports
 *  `setNodeSoftTransparentShadow`. */

import type { NodeMaterial } from "./node-material.js";
import { NODE_ESM_SHADOW_OUTPUT, NODE_NO_COLOR_OUTPUT } from "./node-flags.js";
import { _softShadowDither } from "../soft-transparent-shadow-dither.js";

/** Make `mat` cast a partial shadow proportional to its opacity, like BJS
 *  `ShadowGenerator.enableSoftTransparentShadow`: the shadow-map pass of every filter (PCF, CSM and ESM)
 *  discards its fragments with an ordered 8x8 dither whose density follows the graph's output alpha, and the
 *  filter averages the pattern into a soft shadow. Call before the scene is first built. */
export function setNodeSoftTransparentShadow(mat: NodeMaterial): void {
    const body = mat._fragmentBody;
    const casterBody = body + "\n" + _softShadowDither("in.position", "_NME_FRAG_OUTPUT_.a");
    Object.defineProperty(mat, "_fragmentBody", {
        get(this: NodeMaterial) {
            return (this._renderFeatures?.features ?? 0) & (NODE_NO_COLOR_OUTPUT | NODE_ESM_SHADOW_OUTPUT) ? casterBody : body;
        },
        enumerable: true,
        configurable: true,
    });
}
