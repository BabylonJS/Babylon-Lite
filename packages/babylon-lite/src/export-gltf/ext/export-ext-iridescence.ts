/** KHR_materials_iridescence writer. */

import type { MaterialExtensionWriter } from "../export-context.js";
import { attachExtension } from "../export-context.js";
import type { GltfJsonObject } from "../export-gltf-types.js";
import { materialLabel, setUnlessDefault } from "../export-material-slots.js";

export const iridescenceWriter: MaterialExtensionWriter = (ctx, material, out) => {
    const ir = material._iridescence;
    if (ir?.isEnabled !== true) {
        return;
    }
    // The loader samples these maps as sRGB, while glTF requires linear data.
    if (ir.texture || ir.thicknessTexture) {
        ctx.warn(
            `Material "${materialLabel(material)}" uses iridescence textures, which Lite cannot round-trip with glTF linear channels; exporting iridescence factors without the textures.`
        );
    }
    const payload: GltfJsonObject = {};
    setUnlessDefault(payload, "iridescenceFactor", ir.intensity ?? 1, 0);
    setUnlessDefault(payload, "iridescenceIor", ir.indexOfRefraction ?? 1.3, 1.3);
    setUnlessDefault(payload, "iridescenceThicknessMinimum", ir.minimumThickness ?? 100, 100);
    setUnlessDefault(payload, "iridescenceThicknessMaximum", ir.maximumThickness ?? 400, 400);
    attachExtension(ctx, out, "KHR_materials_iridescence", payload);
};
