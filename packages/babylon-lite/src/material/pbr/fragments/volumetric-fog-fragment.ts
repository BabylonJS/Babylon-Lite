import { SS } from "../../../engine/gpu-flags.js";
import type { ShaderFragment } from "../../../shader/fragment-types.js";
import { _installShaderTextureViewDimension } from "../../../shader/shader-composer.js";
import { wgsl } from "../../../shader/wgsl.js";
import type { VolumetricFog } from "../../../volumetric-fog/volumetric-fog.js";
import { fogParamsStructWgsl, fogRayViewWgsl, fogTransferLookupWgsl } from "../../../volumetric-fog/volumetric-fog-wgsl.js";
import { rayDistanceCompositeBodyWgsl, rayDistanceQuadraticSamplingWgsl, volumetricFogCubicSamplingWgsl } from "../../../volumetric-fog/volumetric-fog-sampling-wgsl.js";

/** @internal Sample the existing integrated volume at an alpha-blended surface's depth. */
export function createVolumetricFogFragment(fog: Pick<VolumetricFog, "rayDistanceSampling" | "temporalReprojection" | "depthMapping" | "_farField">): ShaderFragment {
    _installShaderTextureViewDimension((type) => (type === "texture_3d<f32>" ? "3d" : undefined));
    const profile = fog.rayDistanceSampling ? { compositeSampling: rayDistanceQuadraticSamplingWgsl(), compositeBody: rayDistanceCompositeBodyWgsl() } : null;
    const sampling = fog.temporalReprojection && !profile ? volumetricFogCubicSamplingWgsl() : null;
    const farField = fog._farField?.shader ?? null;
    return {
        _id: `volumetric-fog-surface:${JSON.stringify(fog.depthMapping)}:${fog.rayDistanceSampling}:${sampling !== null}${farField ? ":far" : ""}`,
        _bindings: [
            { _name: "fogParams", _type: { _kind: "uniform-buffer" }, _visibility: SS.FRAGMENT },
            { _name: "integrated", _type: { _kind: "texture", _textureType: "texture_3d<f32>" }, _visibility: SS.FRAGMENT },
            { _name: "integratedSampler", _type: { _kind: "sampler", _samplerType: "sampler" }, _visibility: SS.FRAGMENT },
            { _name: "fogControl", _type: { _kind: "uniform-buffer" }, _visibility: SS.FRAGMENT },
        ],
        _helperFunctions: wgsl`${fogParamsStructWgsl("fogParamsUniforms")}
struct fogControlUniforms { value:vec4f, };
${fogRayViewWgsl()}
${fogTransferLookupWgsl(fog.depthMapping, sampling, profile, farField)}`,
        _fragmentSlots: {
            BC: wgsl`if(fogControl.value.x>0.0){
let fogCoord=clamp(vec2i(input.clipPos.xy),vec2i(0),vec2i(fogParams.screen.xy)-vec2i(1));
let fogSurface=fogTransferAtDepth(fogCoord,input.clipPos.z);
color=fogSurface.rgb+fogSurface.a*color;
}`,
        },
    };
}
