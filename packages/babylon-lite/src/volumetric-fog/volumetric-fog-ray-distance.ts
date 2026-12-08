import type { OpticalRgb } from "../render/volume/optical-transfer.js";
import { opticalTransferWgsl } from "../render/volume/optical-transfer-wgsl.js";
import type { ViewVolumeDepthMapping } from "../render/volume/view-volume-grid.js";
import { buildViewVolumeDepthWgsl } from "../render/volume/view-volume-grid-wgsl.js";
import { wgsl, type WgslSource } from "../shader/wgsl.js";
import {
    fogCurrentLightingWgsl,
    fogIntegrationCellWgsl,
    fogMediumCoefficientWgsl,
    fogParamsWgsl,
    fogScatteringPhaseWgsl,
    type FogIntegrationMediumWgsl,
    type FogSamplingProfile,
} from "./volumetric-fog-wgsl.js";
import { getEffectiveAspectRatio, getProjectionMatrix } from "../camera/camera.js";
import { rayDistanceOpticalTransferWgsl, rayDistanceQuadraticSamplingWgsl, rayDistanceCompositeBodyWgsl } from "./volumetric-fog-sampling-wgsl.js";
import { volumetricFogPhaseMaximum } from "./volumetric-fog-radiance.js";

export { rayDistanceOpticalTransferWgsl, rayDistanceQuadraticSamplingWgsl, rayDistanceCompositeBodyWgsl } from "./volumetric-fog-sampling-wgsl.js";

/** @internal Center-stored radial integration; optional `medium` terms update each cell's in-scattering. */
export function rayDistanceIntegrationWgsl(mapping: ViewVolumeDepthMapping, phaseFree: boolean, medium: FogIntegrationMediumWgsl | null = null): WgslSource {
    const coefficient = phaseFree ? "cell.rgb*phase+cell.a*ambientCoefficient" : "cell.rgb";
    return wgsl`${fogParamsWgsl()}
${buildViewVolumeDepthWgsl(mapping)}
${opticalTransferWgsl()}
${rayDistanceOpticalTransferWgsl()}
${phaseFree ? fogScatteringPhaseWgsl() : ""}${medium?.shader ?? ""}
@group(0) @binding(1) var injected:texture_3d<f32>;
@group(0) @binding(2) var integrated:texture_storage_3d<rgba16float,write>;
@compute @workgroup_size(8,8,1) fn main(@builtin(global_invocation_id) id:vec3u){
let grid=vec3u(fogParams.grid.xyz);
if(any(id.xy>=grid.xy)){return;}
${phaseFree || medium ? "let uv=clamp((vec2f(id.xy)+vec2f(0.5))*fogParams.grid.w/fogParams.screen.xy,vec2f(0.0),vec2f(1.0));" : ""}
${phaseFree ? fogCurrentLightingWgsl() : ""}${medium?.column ?? ""}
var accumulated=OpticalTransfer(vec3f(0.0),vec3f(1.0));
var opticalDepth=0.0;
var previousDistance=fogParams.depth.x;
for(var z=0u;z<grid.z;z++){
let farDistance=viewVolumeSliceToDepth(f32(z+1u),fogParams.depth.x,fogParams.depth.y,fogParams.grid.z);
let centerDistance=viewVolumeSliceToDepth(f32(z)+0.5,fogParams.depth.x,fogParams.depth.y,fogParams.grid.z);
${fogIntegrationCellWgsl(medium)}
${fogMediumCoefficientWgsl(coefficient, medium)}
let centerTravel=max(centerDistance-previousDistance,0.0);
let center=composeOpticalTransfer(accumulated,integrateHomogeneousMedium(coefficient,vec3f(cell.a),centerTravel));
let centerDepth=opticalDepth+cell.a*centerTravel;
textureStore(integrated,vec3i(vec3u(id.xy,z)),fogEncodeOpticalTransfer(center.radiance,centerDepth));
let travel=max(farDistance-previousDistance,0.0);
accumulated=composeOpticalTransfer(accumulated,integrateHomogeneousMedium(coefficient,vec3f(cell.a),travel));
opticalDepth+=cell.a*travel;
previousDistance=farDistance;
}
}`;
}

function validateRange(
    maxDensity: number,
    range: number,
    albedo: OpticalRgb,
    ambient: OpticalRgb,
    sunColor: OpticalRgb | null,
    sunIntensity: number,
    anisotropy: number,
    radianceScale = 1
): void {
    const opticalDepth = maxDensity * range;
    const phaseMaximum = volumetricFogPhaseMaximum(anisotropy);
    let encodedRadiance = 0;
    for (let channel = 0; channel < 3; channel++) {
        const incident = ambient[channel]! + (sunColor?.[channel] ?? 0) * sunIntensity * phaseMaximum;
        encodedRadiance = Math.max(encodedRadiance, albedo[channel]! * incident * opticalDepth * radianceScale);
    }
    if (!Number.isFinite(opticalDepth) || opticalDepth > 65504 || !Number.isFinite(encodedRadiance) || encodedRadiance > 65504) {
        throw new RangeError("Volumetric fog: ray-distance optical transfer exceeds FP16 range; reduce maxDensity, distance or incoming radiance.");
    }
}

/** @internal Lazy ray-distance grid and optical-transfer reconstruction profile. */
export function createRayDistanceSamplingProfile(mapping: ViewVolumeDepthMapping, phaseFree: boolean = false): FogSamplingProfile {
    return {
        viewZSuffix: wgsl`*viewRay.z`,
        integrationShader: rayDistanceIntegrationWgsl(mapping, phaseFree),
        compositeSampling: rayDistanceQuadraticSamplingWgsl(),
        farDepth(camera, targetWidth, targetHeight, maxDistance) {
            if (camera.ortho) {
                return Math.min(maxDistance, camera.farPlane);
            }
            const projection = getProjectionMatrix(camera, getEffectiveAspectRatio(camera, targetWidth, targetHeight));
            return Math.min(maxDistance, camera.farPlane * Math.hypot(1, 1 / projection[0]!, 1 / projection[5]!));
        },
        injectionCull: wgsl`if(viewZ>fogParams.screen.z){
textureStore(injected,vec3i(id),vec4f(0.0));return;
}`,
        compositeBody: rayDistanceCompositeBodyWgsl(),
        temporalUniformFields: wgsl`previousCamera:vec4f,`,
        temporalDepthConversion: wgsl`if(temporal.previousDepth.w<=0.0){
previousViewZ=distance(worldPosition,temporal.previousCamera.xyz);
}`,
        temporalHistoryFilter: wgsl`if(current.a==0.0||history.a==0.0){history=current;}
else{history=vec4f(min(history.rgb*(current.a/history.a),vec3f(65504.0)),current.a);}`,
        temporalFloatCount: 32,
        prepareTemporalSampling: () => import("./volumetric-fog-ray-distance-temporal.js").then((module) => module.createRayDistanceTemporalSampling()),
        writeTemporalParams(data, cameraX, cameraY, cameraZ) {
            data[28] = cameraX;
            data[29] = cameraY;
            data[30] = cameraZ;
            data[31] = 0;
        },
        validate: validateRange,
    };
}
