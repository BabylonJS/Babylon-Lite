import { _installLinearStandardMode } from "../../frame-graph/linear-render-task-execute.js";
import type { RenderTaskBase } from "../../frame-graph/render-task-base.js";
import type { ShaderFragment } from "../../shader/fragment-types.js";
import type { SceneContext } from "../../scene/scene-core.js";
import { wgsl } from "../../shader/wgsl.js";
import { STD_SCENE_LINEAR } from "./standard-flags.js";
import { _installStdLinearSceneShader } from "./standard-group-builder.js";
import type { StandardSceneShaderContext } from "./standard-material.js";

/** Inverse of the shared linear present (image-processing-task.ts): contrast, gamma 2.2, standard tone mapping and
 *  exposure. It runs only while a linear scene-color task executes (`vImageInfos.w` is -1, or -2 with tone mapping),
 *  so the present reproduces the Standard colour exactly and other tasks keep the original output. */
const STD_LINEAR_OUTPUT_BLOCK = wgsl`if(scene.vImageInfos.w<0.0){
var linearColor=clamp(color.rgb,vec3f(0.0),vec3f(1.0));
let contrast=scene.vImageInfos.y;
if(contrast<1.0){
linearColor=select(vec3f(0.5),clamp((linearColor-vec3f(0.5*(1.0-contrast)))/contrast,vec3f(0.0),vec3f(1.0)),contrast>0.0);
}else if(contrast>1.0){
var low=vec3f(0.0);
var high=vec3f(1.0);
for(var step=0;step<16;step++){
let middle=0.5*(low+high);
let curve=middle+(middle*middle*(vec3f(3.0)-2.0*middle)-middle)*(contrast-1.0);
let below=curve<linearColor;
low=select(low,middle,below);
high=select(middle,high,below);
}
linearColor=0.5*(low+high);
}
linearColor=pow(linearColor,vec3f(2.2));
if(scene.vImageInfos.w<-1.5){linearColor=-log2(max(vec3f(1.0)-linearColor,vec3f(1e-6)))/1.5905790328979492;}
if(scene.vImageInfos.x>0.0){linearColor/=scene.vImageInfos.x;}
color=vec4<f32>(linearColor,color.a);
}`;

/** Standard's shader inverts different curves for the two linear sentinels (-1, and -2 with tone mapping). Invalidate
 *  the task's cached scene UBO on a mode change without adding the mode to the shared render path's key. */
function refreshLinearStandardMode(task: RenderTaskBase, toneMapping: boolean): number {
    if (!task.scene._stdLinearOutput) {
        return -1;
    }
    const mode = toneMapping ? -2 : -1;
    if (task._stdLinearMode !== mode) {
        task._sceneUboCacheKey[0] = undefined;
        task._stdLinearMode = mode;
    }
    return mode;
}

/** Linear output runs after scene fog, on the final Standard colour. */
function linearSceneShader(scene: SceneContext, context: StandardSceneShaderContext | null): StandardSceneShaderContext | undefined {
    const linear = scene._stdLinearOutput;
    return linear && { ...context, _features: (context?._features ?? 0) | STD_SCENE_LINEAR, _fragments: [...(context?._fragments ?? []), linear] };
}

/**
 * Let opaque and alpha-tested Standard materials render into linear scene color (volumetric fog, scene transmission).
 * Call before enabling those features and before registration. In a linear task, Standard output is converted to the
 * linear radiance that the final present maps back to the same display colour, so Standard meshes look unchanged
 * while fog and transmission operate on linear light. Alpha-blended Standard materials remain unsupported there.
 */
export function enableLinearStandardMaterials(scene: SceneContext): void {
    if (scene._built) {
        throw new Error("Linear Standard materials must be enabled before scene registration.");
    }
    _installStdLinearSceneShader(linearSceneShader);
    _installLinearStandardMode(refreshLinearStandardMode);
    scene._stdLinearOutput ??= { _id: "std-linear-output", _fragmentSlots: { BA: STD_LINEAR_OUTPUT_BLOCK } } satisfies ShaderFragment;
}
