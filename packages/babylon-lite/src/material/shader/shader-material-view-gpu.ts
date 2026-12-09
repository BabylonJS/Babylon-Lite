import { retireGpuResources } from "../../engine/gpu-resource-retirement.js";
import { isShaderMaterial } from "../material-guards.js";
import type { MaterialView } from "../material.js";
import { isMaterialView } from "../material-view.js";

/** Abandon a ShaderMaterial view after detaching all its draws. Only its own custom buffer is
 * retired; source/borrowed state and shared bindings remain alive. Recreate a view to use it again. */
export function releaseMaterialViewGpu(view: MaterialView): void {
    if (!isMaterialView(view) || !isShaderMaterial(view) || !Object.hasOwn(view, "_shaderCustomUbo") || !view._shaderCustomUbo) {
        return;
    }
    const buffer = view._shaderCustomUbo;
    const owner = view._shaderCustomEngine!;
    view._shaderCustomUbo = null;
    view._shaderCustomData = null;
    view._shaderCustomBytes = null;
    view._shaderCustomVersion = -1;
    view._shaderCustomEngine = undefined;
    retireGpuResources(owner, () => buffer.destroy());
}
