import { opticalTransferWgsl } from "../render/volume/optical-transfer-wgsl.js";
import { buildViewVolumeDepthWgsl } from "../render/volume/view-volume-grid-wgsl.js";
import type { ViewVolumeDepthMapping } from "../render/volume/view-volume-grid.js";
import type { OpticalRgb } from "../render/volume/optical-transfer.js";
import { wgsl, type WgslSource } from "../shader/wgsl.js";
import type { Camera } from "../camera/camera.js";

/** @internal Scalar count of the shared FogParams uniform layout. */
export const FOG_PARAMS_FLOAT_COUNT = 68;

/** @internal Sampling prepared only by an opt-in temporal profile. */
export interface FogTemporalSampling {
    readonly phaseCount: number;
    readonly injectionSampling: WgslSource;
    readonly lightingSetup: WgslSource;
    jitter(phase: number): readonly [number, number, number];
}

/** @internal Optional sampling semantics, owned by their lazy profile module. */
export interface FogSamplingProfile {
    readonly viewZSuffix: WgslSource;
    readonly integrationShader: WgslSource;
    readonly compositeSampling: WgslSource;
    readonly compositeBody: WgslSource;
    readonly temporalUniformFields: WgslSource;
    readonly temporalDepthConversion: WgslSource;
    readonly temporalHistoryFilter?: WgslSource;
    readonly temporalFloatCount: number;
    readonly injectionCull?: WgslSource;
    farDepth?(camera: Camera, targetWidth: number, targetHeight: number, maxDistance: number): number;
    prepareTemporalSampling?(): Promise<FogTemporalSampling>;
    writeTemporalParams(data: Float32Array, cameraX: number, cameraY: number, cameraZ: number): void;
    validate(
        maxDensity: number,
        range: number,
        albedo: OpticalRgb,
        ambient: OpticalRgb,
        sunColor: OpticalRgb | null,
        sunIntensity: number,
        anisotropy: number,
        radianceScale?: number
    ): void;
}

/** @internal Shared parameter layout for compute, fullscreen and material bindings. */
export function fogParamsStructWgsl(name = "FogParams"): WgslSource {
    return wgsl`struct ${name} {
cameraWorld:mat4x4f,
grid:vec4f,
depth:vec4f,
fog:vec4f,
scatter:vec4f,
ambient:vec4f,
sunDirection:vec4f,
sunColor:vec4f,
screen:vec4f,
projection:vec4f,
radiance:vec4f,
far:vec4f,
farSun:vec4f,
farSunDirection:vec4f,
};`;
}

/** @internal View-ray reconstruction shared by opaque and transparent sampling. */
export function fogRayViewWgsl(): WgslSource {
    return wgsl`fn fogRayView(uv:vec2f)->vec3f{
if(fogParams.screen.w>0.0){return vec3f(0.0,0.0,1.0);}
let ndc=vec2f(uv.x*2.0-1.0,1.0-uv.y*2.0);
return normalize(vec3f(ndc.x/fogParams.depth.z,ndc.y/fogParams.depth.w,1.0));
}`;
}

/** @internal Shared fog parameter declaration and view-ray reconstruction. */
export function fogParamsWgsl(): WgslSource {
    return wgsl`${fogParamsStructWgsl()}
@group(0) @binding(0) var<uniform> fogParams:FogParams;
${fogRayViewWgsl()}`;
}

/** @internal Froxel XY sampling and world-ray reconstruction. */
export function fogFroxelRayWgsl(sampling: WgslSource | null = null): WgslSource {
    const froxelUv =
        sampling ??
        wgsl`fn fogFroxelUv(id:vec2u)->vec2f{
return clamp((vec2f(id)+vec2f(0.5))*fogParams.grid.w/fogParams.screen.xy,vec2f(0.0),vec2f(1.0));
}`;
    return wgsl`${froxelUv}
fn fogWorldRay(viewRay:vec3f)->vec3f{
return normalize((fogParams.cameraWorld*vec4f(viewRay,0.0)).xyz);
}`;
}

/** @internal HDRP's normalized anisotropic phase, with an isotropic zero branch. */
export function fogScatteringPhaseWgsl(): WgslSource {
    return wgsl`fn fogScatteringPhase(g:f32,cosTheta:f32)->f32{
if(g==0.0){return 0.07957747154594767;}
let denominator=max(1.0+g*g-2.0*g*cosTheta,0.0001);
return 0.1193662073189215*(1.0-g*g)*(1.0+cosTheta*cosTheta)/((2.0+g*g)*denominator*sqrt(denominator));
}`;
}

/** @internal Current view-dependent phase and uniform ambient, outside history. */
export function fogCurrentLightingWgsl(): WgslSource {
    return wgsl`let worldRay=normalize((fogParams.cameraWorld*vec4f(fogRayView(uv),0.0)).xyz);
let phase=fogScatteringPhase(fogParams.scatter.w,dot(fogParams.sunDirection.xyz,-worldRay));
let ambientCoefficient=fogParams.scatter.xyz*fogParams.ambient.xyz;`;
}

function fogIncidentLightingWgsl(shadow: WgslSource | null, phaseFree: boolean, transport: WgslSource | null): WgslSource {
    const visibility = shadow ?? wgsl`fn fogDirectionalVisibility(worldPosition:vec3f,viewZ:f32)->f32{return 1.0;}`;
    return wgsl`${visibility}
${phaseFree ? "" : fogScatteringPhaseWgsl()}
${transport ?? ""}
fn fogIncidentLighting(worldPosition:vec3f,viewZ:f32,worldRay:vec3f)->vec3f{
${phaseFree ? "" : "let phase=fogScatteringPhase(fogParams.scatter.w,dot(fogParams.sunDirection.xyz,-worldRay));"}
var shadowVisibility=1.0;
if(fogParams.sunColor.w>0.0){shadowVisibility=fogDirectionalVisibility(worldPosition,viewZ);}
return ${phaseFree ? "" : "fogParams.ambient.xyz+"}fogParams.sunColor.xyz*fogParams.sunDirection.w*${phaseFree ? "" : "phase*"}shadowVisibility${transport ? "*fogLightTransmittance(worldPosition)" : ""};
}`;
}

/** @internal The global height medium, shared by injection and light-space passes. */
export function fogBaseDensityWgsl(): WgslSource {
    return wgsl`fn fogBaseExtinction()->f32{return fogParams.fog.x;}
fn fogBaseDensity(worldPosition:vec3f)->f32{
return fogBaseExtinction()*exp(clamp(-fogParams.fog.z*(worldPosition.y-fogParams.fog.y),-80.0,80.0));
}`;
}

/** Density provider WGSL defines fogDensityAt(worldPosition) and may use the base-density helpers. */
export function fogInjectWgsl(
    source: string | null = null,
    depthMapping: ViewVolumeDepthMapping = { kind: "power", exponent: 2 },
    shadow: WgslSource | null = null,
    sampling: WgslSource | null = null,
    profile: FogSamplingProfile | null = null,
    lightingSetup: WgslSource | null = null,
    phaseFree: boolean = false,
    transport: WgslSource | null = null,
    lighting: WgslSource | null = null,
    densityExpression: string = "fogDensityAt(worldPosition)",
    lightingFunction: string = "fogIncidentLighting"
): WgslSource {
    const model = source ?? wgsl`fn fogDensityAt(worldPosition:vec3f)->f32{return fogBaseDensity(worldPosition);}`;
    return wgsl`${fogParamsWgsl()}
${buildViewVolumeDepthWgsl(depthMapping)}
${fogFroxelRayWgsl(sampling)}
${fogBaseDensityWgsl()}
${model}
${lighting ?? fogIncidentLightingWgsl(shadow, phaseFree, transport)}
@group(0) @binding(1) var injected:texture_storage_3d<rgba16float,write>;
@compute @workgroup_size(8,8,1) fn main(@builtin(global_invocation_id) id:vec3u){
let grid=vec3u(fogParams.grid.xyz);
if(any(id>=grid)){return;}
let uv=fogFroxelUv(id.xy);
let viewRay=fogRayView(uv);
let worldRay=fogWorldRay(viewRay);
let viewZ=viewVolumeSliceToDepth(f32(id.z)+0.5,fogParams.depth.x,fogParams.depth.y,fogParams.grid.z)${profile?.viewZSuffix ?? ""};
${profile?.injectionCull ?? ""}
var worldPosition=fogParams.cameraWorld[3].xyz+worldRay*(viewZ/viewRay.z);
if(fogParams.screen.w>0.0){
let ndc=vec2f(uv.x*2.0-1.0,1.0-uv.y*2.0);
let origin=(ndc-fogParams.projection.xy)/fogParams.depth.zw;
worldPosition=(fogParams.cameraWorld*vec4f(origin,viewZ,1.0)).xyz;
}
let density=clamp(${densityExpression},0.0,fogParams.fog.w);
if(density==0.0){
textureStore(injected,vec3i(id),vec4f(0.0));
return;
}
${lightingSetup ?? ""}
let source=density*fogParams.scatter.xyz*${lightingFunction}(${lightingSetup ? "lightingPosition,lightingViewZ,lightingRay" : "worldPosition,viewZ,worldRay"}${lighting ? ",id" : ""});
textureStore(injected,vec3i(id),vec4f(source,density));
}`;
}

/** @internal Optional integration-time medium terms (colour, environment ambient, emission), owned by their
 *  enablers. `column` runs once per froxel column after `uv` is known; `cell` updates `var coefficient`
 *  from `uv`, `z` and `cell`, scaling any ambient term by `ambientScale`. */
export interface FogIntegrationMediumWgsl {
    readonly shader: WgslSource;
    readonly column: string;
    readonly hasEmission?: boolean;
    cell(ambientScale: string): string;
}

/** @internal The per-cell in-scattering coefficient, optionally updated by medium terms. */
export function fogMediumCoefficientWgsl(coefficient: string, medium: FogIntegrationMediumWgsl | null, ambientScale: string = ""): string {
    return medium ? `var coefficient=${coefficient};\n${medium.cell(ambientScale)}` : `let coefficient=${coefficient};`;
}

/** @internal Integration can run emission against zero extinction without dispatching injection. */
export function fogIntegrationCellWgsl(medium: FogIntegrationMediumWgsl | null): string {
    const load = "textureLoad(injected,vec3i(vec3u(id.xy,z)),0)";
    return medium?.hasEmission ? `var cell=vec4f(0.0);\nif(fogParams.radiance.z==0.0){cell=${load};}` : `let cell=${load};`;
}

/** Optional `medium` terms update each cell's in-scattering after temporal history. */
export function fogIntegrateWgsl(
    depthMapping: ViewVolumeDepthMapping = { kind: "power", exponent: 2 },
    phaseFree: boolean = false,
    medium: FogIntegrationMediumWgsl | null = null
): WgslSource {
    const coefficient = phaseFree ? "cell.rgb*phase+cell.a*ambientCoefficient" : "cell.rgb";
    return wgsl`${fogParamsWgsl()}
${buildViewVolumeDepthWgsl(depthMapping)}
${opticalTransferWgsl()}
${phaseFree ? fogScatteringPhaseWgsl() : ""}${medium?.shader ?? ""}
@group(0) @binding(1) var injected:texture_3d<f32>;
@group(0) @binding(2) var integrated:texture_storage_3d<rgba16float,write>;
@compute @workgroup_size(8,8,1) fn main(@builtin(global_invocation_id) id:vec3u){
let grid=vec3u(fogParams.grid.xyz);
if(any(id.xy>=grid.xy)){return;}
let uv=clamp((vec2f(id.xy)+vec2f(0.5))*fogParams.grid.w/fogParams.screen.xy,vec2f(0.0),vec2f(1.0));
let ray=fogRayView(uv);
${phaseFree ? fogCurrentLightingWgsl() : ""}${medium?.column ?? ""}
var accumulated=OpticalTransfer(vec3f(0.0),vec3f(1.0));
var previousZ=fogParams.depth.x;
for(var z=0u;z<grid.z;z++){
let farZ=viewVolumeSliceToDepth(f32(z+1u),fogParams.depth.x,fogParams.depth.y,fogParams.grid.z);
let distance=(farZ-previousZ)/ray.z;
${fogIntegrationCellWgsl(medium)}
${fogMediumCoefficientWgsl(coefficient, medium)}
let segment=integrateHomogeneousMedium(coefficient,vec3f(cell.a),distance);
accumulated=composeOpticalTransfer(accumulated,segment);
textureStore(integrated,vec3i(vec3u(id.xy,z)),vec4f(accumulated.radiance,accumulated.transmittance.x));
previousZ=farZ;
}
}`;
}

/** @internal One optical-transfer lookup for opaque and alpha-blended surfaces. */
export function fogTransferLookupWgsl(
    depthMapping: ViewVolumeDepthMapping = { kind: "power", exponent: 2 },
    sampling: WgslSource | null = null,
    profile: Pick<FogSamplingProfile, "compositeSampling" | "compositeBody"> | null = null,
    farField: WgslSource | null = null
): WgslSource {
    const integratedSample =
        sampling ??
        profile?.compositeSampling ??
        wgsl`fn fogSampleIntegrated(uv:vec2f,z:f32)->vec4f{
return textureSampleLevel(integrated,integratedSampler,vec3f(uv,z),0.0);
}`;
    const compositeBody =
        profile?.compositeBody ??
        wgsl`let slice=viewVolumeDepthToSlice(viewZ,fogParams.depth.x,fogParams.depth.y,fogParams.grid.z);
var fog=fogSampleIntegrated(volumeUv,(slice-0.5)/fogParams.grid.z);
if(slice<1.0){fog=mix(vec4f(0.0,0.0,0.0,1.0),fog,slice);}
return vec4f(fog.rgb,clamp(fog.a,0.0,1.0));`;
    const raySetup =
        profile || farField
            ? `let pixelUv=(vec2f(coord)+vec2f(0.5))/fogParams.screen.xy;
let viewRay=fogRayView(pixelUv);
let invRayZ=1.0/viewRay.z;
let viewDistance=viewZ*invRayZ;
let farDistance=${profile ? "min(fogParams.depth.y,fogParams.screen.z*invRayZ)" : "fogParams.depth.y*invRayZ"};`
            : "";
    const storedArgs = profile ? "coord,min(farDistance,viewDistance)" : "coord,viewZ";
    return wgsl`${buildViewVolumeDepthWgsl(depthMapping)}
${integratedSample}
fn fogStoredTransferAtDepth(coord:vec2i,${profile ? "distance" : "viewZ"}:f32)->vec4f{
let volumeUv=(vec2f(coord)+vec2f(0.5))/(fogParams.grid.xy*fogParams.grid.w);
${compositeBody}
}
${farField ?? ""}
fn fogTransferAtDepth(coord:vec2i,deviceDepth:f32)->vec4f{
var viewZ=${profile ? "fogParams.screen.z" : "fogParams.depth.y"};
if(deviceDepth>0.0){
viewZ=fogParams.depth.x*fogParams.screen.z/(fogParams.depth.x+deviceDepth*(fogParams.screen.z-fogParams.depth.x));
if(fogParams.screen.w>0.0){
viewZ=fogParams.screen.z-deviceDepth*(fogParams.screen.z-fogParams.depth.x);
}
}
${raySetup}
${
    farField
        ? `var transfer=vec4f(0.0,0.0,0.0,1.0);
if(fogParams.radiance.z!=1.0){transfer=fogStoredTransferAtDepth(${storedArgs});}
let end=select(fogParams.farSun.w,viewDistance,deviceDepth>0.0);
let far=fogFarTransfer(pixelUv,viewRay,farDistance,end);
return vec4f(transfer.rgb*fogParams.radiance.x+transfer.a*far.rgb,transfer.a*far.a);`
        : `let transfer=fogStoredTransferAtDepth(${storedArgs});\nreturn vec4f(transfer.rgb*fogParams.radiance.x,transfer.a);`
}
}`;
}

export function fogCompositeWgsl(
    multisampled: boolean,
    depthMapping: ViewVolumeDepthMapping = { kind: "power", exponent: 2 },
    sampling: WgslSource | null = null,
    profile: FogSamplingProfile | null = null,
    farField: WgslSource | null = null
): WgslSource {
    const depthType = multisampled ? "texture_depth_multisampled_2d" : "texture_depth_2d";
    const sampleArg = multisampled ? ",@builtin(sample_index) sampleIndex:u32" : "";
    const depthLoad = multisampled ? "textureLoad(sceneDepth,coord,i32(sampleIndex))" : "textureLoad(sceneDepth,coord,0)";
    return wgsl`${fogParamsWgsl()}
@group(0) @binding(1) var sceneDepth:${depthType};
@group(0) @binding(2) var integrated:texture_3d<f32>;
@group(0) @binding(3) var integratedSampler:sampler;
${fogTransferLookupWgsl(depthMapping, sampling, profile, farField)}
@vertex fn vs(@builtin(vertex_index) id:u32)->@builtin(position) vec4f{
let p=array<vec2f,3>(vec2f(-1.0,-1.0),vec2f(3.0,-1.0),vec2f(-1.0,3.0))[id];
return vec4f(p,0.0,1.0);
}
@fragment fn fs(@builtin(position) position:vec4f${sampleArg})->@location(0) vec4f{
let coord=clamp(vec2i(position.xy),vec2i(0),vec2i(fogParams.screen.xy)-vec2i(1));
return fogTransferAtDepth(coord,${depthLoad});
}`;
}
