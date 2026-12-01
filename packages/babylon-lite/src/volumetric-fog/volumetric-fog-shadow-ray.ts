import { opticalTransferWgsl } from "../render/volume/optical-transfer-wgsl.js";
import { buildViewVolumeDepthWgsl } from "../render/volume/view-volume-grid-wgsl.js";
import type { ViewVolumeDepthMapping } from "../render/volume/view-volume-grid.js";
import { wgsl, type WgslSource } from "../shader/wgsl.js";
import {
    fogCurrentLightingWgsl,
    fogIntegrationCellWgsl,
    fogMediumCoefficientWgsl,
    fogParamsWgsl,
    fogScatteringPhaseWgsl,
    type FogIntegrationMediumWgsl,
} from "./volumetric-fog-wgsl.js";
import { rayDistanceOpticalTransferWgsl } from "./volumetric-fog-sampling-wgsl.js";

/** @internal Byte size of the shared control UBO: controls plus the unshadowed sun reference. */
export const FOG_SHADOW_RAY_CONTROL_BYTES = 32;

/** @internal Shared control layout for injection and integration. */
export function fogShadowRayControlsStructWgsl(): WgslSource {
    return wgsl`struct FogShadowRayControls{controls:vec4f,reference:vec4f,};`;
}

/** Explicit sub-froxel footprint lookups, needed only when injected history is phase weighted. */
function footprintSetupWgsl(): WgslSource {
    return wgsl`var sampleRays:array<vec3f,4>;
var sampleOrigins:array<vec3f,4>;
var sampleViewZ:array<f32,4>;
if(shadowed){
let q=0.2886751345948129;
let offsets=array<vec2f,4>(vec2f(-q,-q),vec2f(q,-q),vec2f(-q,q),vec2f(q,q));
for(var sample=0u;sample<4u;sample++){
let sampleUv=clamp(uv+offsets[sample]*fogParams.grid.w/fogParams.screen.xy,vec2f(0.0),vec2f(1.0));
let sampleRay=fogRayView(sampleUv);
sampleRays[sample]=normalize((fogParams.cameraWorld*vec4f(sampleRay,0.0)).xyz);
sampleViewZ[sample]=sampleRay.z;
sampleOrigins[sample]=fogParams.cameraWorld[3].xyz;
if(fogParams.screen.w>0.0){
let ndc=vec2f(sampleUv.x*2.0-1.0,1.0-sampleUv.y*2.0);
sampleOrigins[sample]=(fogParams.cameraWorld*vec4f((ndc-fogParams.projection.xy)/fogParams.depth.zw,0.0,1.0)).xyz;
}
}
}`;
}

function footprintOcclusionWgsl(radial: boolean): WgslSource {
    return wgsl`let midDistance=0.5*(previousDistance+farDistance);
let offsetDistance=0.2886751345948129*(farDistance-previousDistance);
for(var sample=0u;sample<4u;sample++){
for(var depthSample=0u;depthSample<2u;depthSample++){
let distance=midDistance+select(-offsetDistance,offsetDistance,depthSample>0u);
let viewZ=distance${radial ? "*sampleViewZ[sample]" : ""};
if(viewZ<=fogParams.screen.z){
let position=sampleOrigins[sample]+sampleRays[sample]*(viewZ/sampleViewZ[sample]);
occlusion+=(1.0-clamp(fogRayVisibility(position,viewZ),0.0,1.0))*0.125;
}
}
}`;
}

/** Phase-free history stores sigma*albedo*sun*h(v); its ratio to the unshadowed value is the jittered,
 *  temporally accumulated visibility actually displayed, at no extra shadow-map cost. A medium transport
 *  (self-shadowing) and light cookies (coloured window filters) scale the reference, so only geometry shadows are
 *  styled. The cookie is evaluated at the froxel centre with the injection's footprint filtering. */
function historyOcclusionWgsl(transport: boolean, cookies: boolean, radial: boolean): WgslSource {
    const cookie = cookies
        ? `*lightCookieFog(u32(fogRay.reference.w),referencePosition,-fogParams.sunDirection.xyz,3.0e38,2.0*fogParams.grid.w*select(centerDistance${radial ? "*ray.z" : ""},1.0,fogParams.screen.w>0.0)/(fogParams.depth.z*fogParams.screen.x))`
        : "";
    return wgsl`${transport || cookies ? "let referencePosition=fogShadowRayPosition(uv,ray,centerDistance);" : ""}
let reference=cell.a*dot(fogParams.scatter.xyz,fogRay.reference.rgb${cookie})${transport ? "*fogLightTransmittance(referencePosition)" : ""};
if(reference>0.0){occlusion=1.0-clamp(dot(cell.rgb,vec3f(1.0))/reference,0.0,1.0);}`;
}

/** Unjittered froxel-centre world position for a slice-centre distance. */
function shadowRayPositionWgsl(radial: boolean): string {
    return `fn fogShadowRayPosition(uv:vec2f,ray:vec3f,distance:f32)->vec3f{
let viewZ=distance${radial ? "*ray.z" : ""};
if(fogParams.screen.w>0.0){
let ndc=vec2f(uv.x*2.0-1.0,1.0-uv.y*2.0);
return (fogParams.cameraWorld*vec4f((ndc-fogParams.projection.xy)/fogParams.depth.zw,viewZ,1.0)).xyz;
}
return fogParams.cameraWorld[3].xyz+normalize((fogParams.cameraWorld*vec4f(ray,0.0)).xyz)*(viewZ/ray.z);
}`;
}

/** @internal Prefix-radiance styling; physical transfer and reference weights remain unstyled.
 *  Phase-free injection keeps phase and shadowed ambient outside temporal history and derives
 *  visibility from it. Phase-weighted injection uses the supplied receiver over each froxel footprint.
 */
export function fogShadowRayIntegrationWgsl(
    mapping: ViewVolumeDepthMapping,
    radial: boolean,
    receiver: WgslSource | null,
    phaseFree: boolean = false,
    medium: FogIntegrationMediumWgsl | null = null,
    transport: WgslSource | null = null,
    cookies: WgslSource | null = null
): WgslSource {
    if (!phaseFree && !receiver) {
        throw new Error("Phase-weighted shadow-ray integration requires a shadow receiver.");
    }
    const coefficient = phaseFree ? "cell.rgb*phase+cell.a*ambientCoefficient*ambientShadow" : "cell.rgb";
    return wgsl`${fogParamsWgsl()}
${buildViewVolumeDepthWgsl(mapping)}
${opticalTransferWgsl()}
${radial ? rayDistanceOpticalTransferWgsl() : ""}
${phaseFree ? fogScatteringPhaseWgsl() : ""}
${phaseFree ? "" : (receiver ?? "")}
${medium?.shader ?? ""}
${
    phaseFree && (transport || cookies)
        ? wgsl`${transport ?? ""}
${cookies ?? ""}
${shadowRayPositionWgsl(radial)}`
        : ""
}
${fogShadowRayControlsStructWgsl()}
@group(1)@binding(0)var<uniform> fogRay:FogShadowRayControls;
@group(0)@binding(1)var injected:texture_3d<f32>;
@group(0)@binding(2)var integrated:texture_storage_3d<rgba16float,write>;
fn fogStyleRay(radiance:vec3f,weights:vec2f)->vec3f{
if(weights.y<=0.0){return radiance;}
let visibility=clamp(1.0-weights.x/weights.y,0.0,1.0);
let gain=mix(fogRay.controls.w,1.0,pow(visibility,1.0+7.0*fogRay.controls.y));
return radiance*gain;
}
@compute @workgroup_size(8,8,1)fn main(@builtin(global_invocation_id) id:vec3u){
let grid=vec3u(fogParams.grid.xyz);
if(any(id.xy>=grid.xy)){return;}
let uv=clamp((vec2f(id.xy)+vec2f(0.5))*fogParams.grid.w/fogParams.screen.xy,vec2f(0.0),vec2f(1.0));
let ray=fogRayView(uv);
${phaseFree ? fogCurrentLightingWgsl() : ""}${medium?.column ?? ""}
let styled=fogRay.controls.z>0.0&&fogRay.controls.w<1.0;
let shadowed=fogRay.controls.z>0.0&&(fogRay.controls.w<1.0${phaseFree ? "||fogRay.controls.x>0.0" : ""});
${phaseFree ? "" : footprintSetupWgsl()}
var accumulated=OpticalTransfer(vec3f(0.0),vec3f(1.0));
var weights=vec2f(0.0);
var opticalDepth=0.0;
var previousDistance=fogParams.depth.x;
for(var z=0u;z<grid.z;z++){
let farDistance=viewVolumeSliceToDepth(f32(z+1u),fogParams.depth.x,fogParams.depth.y,fogParams.grid.z);
let centerDistance=viewVolumeSliceToDepth(f32(z)+0.5,fogParams.depth.x,fogParams.depth.y,fogParams.grid.z);
${fogIntegrationCellWgsl(medium)}
var occlusion=0.0;
if(shadowed&&cell.a>0.0){
${phaseFree ? historyOcclusionWgsl(!!transport, !!cookies, radial) : footprintOcclusionWgsl(radial)}
}
let sigma=vec3f(cell.a);
let weightSource=vec3f(cell.a*occlusion,cell.a,0.0);
${phaseFree ? "let ambientShadow=mix(1.0,1.0-occlusion,fogRay.controls.x);" : ""}
${fogMediumCoefficientWgsl(coefficient, medium, phaseFree ? "*ambientShadow" : "")}
${
    radial
        ? wgsl`let centerTravel=max(centerDistance-previousDistance,0.0);
let center=composeOpticalTransfer(accumulated,integrateHomogeneousMedium(coefficient,sigma,centerTravel));
var centerWeights=vec2f(0.0);
if(styled){centerWeights=weights+accumulated.transmittance.x*integrateHomogeneousMedium(weightSource,sigma,centerTravel).radiance.xy;}
let centerDepth=opticalDepth+cell.a*centerTravel;
textureStore(integrated,vec3i(vec3u(id.xy,z)),fogEncodeOpticalTransfer(fogStyleRay(center.radiance,centerWeights),centerDepth));`
        : ""
}
let travel=max(farDistance-previousDistance,0.0)${radial ? "" : "/ray.z"};
if(styled){weights+=accumulated.transmittance.x*integrateHomogeneousMedium(weightSource,sigma,travel).radiance.xy;}
accumulated=composeOpticalTransfer(accumulated,integrateHomogeneousMedium(coefficient,sigma,travel));
${radial ? "opticalDepth+=cell.a*travel;" : "textureStore(integrated,vec3i(vec3u(id.xy,z)),vec4f(fogStyleRay(accumulated.radiance,weights),accumulated.transmittance.x));"}
previousDistance=farDistance;
}
}`;
}
