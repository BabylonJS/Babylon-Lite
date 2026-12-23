import { SS } from "../engine/gpu-flags.js";
import { _getShadowTaskCasterMeshes } from "../frame-graph/shadow-inputs.js";
import type { PcfTaskState } from "../shadow/pcf-shadow-task-hooks.js";
import type { ShadowGenerator } from "../shadow/shadow-generator.js";
import { shadowProjectionCode } from "../shader/fragments/shadow-algorithms.js";
import { wgsl, type WgslSource } from "../shader/wgsl.js";

/** @internal Prepared shadow-map receiver state owned by one fog injection pipeline. */
export interface PreparedVolumetricFogShadow {
    readonly generator: ShadowGenerator;
    readonly shader: WgslSource;
    readonly layoutEntries: readonly GPUBindGroupLayoutEntry[];
    bindGroupEntries(): GPUBindGroupEntry[];
    observe(): VolumetricFogShadowObservation;
}

export interface VolumetricFogShadowObservation {
    readonly revision: number;
    release(): void;
}

interface ShadowWatch {
    users: number;
    revision: number;
    original: ShadowGenerator["_renderShadowMap"];
    render: ShadowGenerator["_renderShadowMap"];
}

let watches: WeakMap<ShadowGenerator, ShadowWatch> | undefined;

/** @internal Track publications of a sampled map, including redraws that leave its receiver matrix unchanged. */
export function observeVolumetricFogShadow(generator: ShadowGenerator): VolumetricFogShadowObservation {
    let watch = watches?.get(generator);
    if (!watch) {
        watch = { users: 0, revision: 0, original: undefined, render: undefined };
        (watches ??= new WeakMap()).set(generator, watch);
    }
    const shared = watch;
    const spotPcf = generator._shadowType === "pcf" && generator._light.lightType === "spot";
    const attach = (): void => {
        if (generator._renderShadowMap === shared.render) {
            return;
        }
        const render = generator._renderShadowMap;
        shared.original = render;
        shared.render = generator._renderShadowMap = render
            ? (engine, state) => {
                  const pcf = spotPcf ? (state as PcfTaskState) : null;
                  const before = pcf?._lastCasterVersion;
                  const draws = render.call(generator, engine, state);
                  // A spotlight PCF refresh can clear the map without a matrix update or any caster draws.
                  if (draws > 0 || (pcf && (before !== pcf._lastCasterVersion || generator._config._forceRefreshEveryFrame))) {
                      shared.revision++;
                  }
                  return draws;
              }
            : undefined;
        shared.revision++;
    };
    shared.users++;
    attach();
    let released = false;
    return {
        get revision() {
            attach();
            return shared.revision + generator._version;
        },
        release() {
            if (!released && --shared.users === 0) {
                if (generator._renderShadowMap === shared.render) {
                    generator._renderShadowMap = shared.original;
                }
                watches?.delete(generator);
            }
            released = true;
        },
    };
}

function csmShadowWgsl(suffix: string, name: string, binding: number, group: number): WgslSource {
    const helper = suffix === "_fog" ? "" : suffix;
    return wgsl`struct csmInfo${suffix}Uniforms { cascadeTransforms: array<mat4x4<f32>, 4>, viewFrustumZ: vec4<f32>, frustumLengths: vec4<f32>, shadowsInfo: vec4<f32>, csmParams: vec4<f32> };
@group(${group}) @binding(${binding}) var csmTex${suffix}:texture_depth_2d_array;
@group(${group}) @binding(${binding + 1}) var csmComp${suffix}:sampler_comparison;
@group(${group}) @binding(${binding + 2}) var<uniform> csmInfo${suffix}:csmInfo${suffix}Uniforms;
fn fogCsmFalloff${helper}(value:f32,clipSpace:vec2f,edge:f32)->f32{
let mask=smoothstep(1.0-edge,1.00000012,clamp(dot(clipSpace,clipSpace),0.0,1.0));
return mix(value,1.0,mask);
}
fn fogCsmSample${helper}(layer:i32,worldPosition:vec4f)->f32{
let positionFromLight=csmInfo${suffix}.cascadeTransforms[layer]*worldPosition;
let clipSpace=positionFromLight.xyz/positionFromLight.w;
let uv=vec2f(0.5*clipSpace.x+0.5,0.5-0.5*clipSpace.y);
let depthRef=clamp(clipSpace.z,0.0,0.99999994);
let filtered=textureSampleCompareLevel(csmTex${suffix},csmComp${suffix},uv,layer,depthRef);
let visibility=mix(csmInfo${suffix}.shadowsInfo.x,1.0,filtered);
return fogCsmFalloff${helper}(visibility,clipSpace.xy,csmInfo${suffix}.shadowsInfo.w);
}
fn ${name}(worldPosition:vec3f,viewZ:f32)->f32{
let cascadeCount=i32(csmInfo${suffix}.csmParams.x);
var cascade=-1;
var splitDistance=0.0;
for(var i=0;i<cascadeCount;i++){
splitDistance=csmInfo${suffix}.viewFrustumZ[i]-viewZ;
if(splitDistance>=0.0){cascade=i;break;}
}
if(cascade<0){cascade=cascadeCount-1;}
var visibility=fogCsmSample${helper}(cascade,vec4f(worldPosition,1.0));
let blend=clamp(splitDistance/csmInfo${suffix}.frustumLengths[cascade],0.0,1.0)*csmInfo${suffix}.csmParams.y;
if(cascade<cascadeCount-1&&blend<1.0){
visibility=mix(fogCsmSample${helper}(cascade+1,vec4f(worldPosition,1.0)),visibility,blend);
}
return visibility;
}`;
}

/** @internal Load and specialize only the receiver algorithm used by the fog sun. */
export async function prepareVolumetricFogShadow(
    generator: ShadowGenerator,
    options?: { readonly suffix: string; readonly functionName: string; readonly binding: number; readonly allowSpot: boolean; readonly group?: number }
): Promise<PreparedVolumetricFogShadow> {
    const suffix = options?.suffix ?? "_fog";
    const functionName = options?.functionName ?? "fogDirectionalVisibility";
    const binding = options?.binding ?? 3;
    const group = options?.group ?? 0;
    if (generator._light.lightType !== "directional" && !(options?.allowSpot && generator._light.lightType === "spot" && generator._shadowType !== "csm")) {
        throw new Error("Volumetric fog shadows require a directional-light shadow generator.");
    }
    if (!_getShadowTaskCasterMeshes(generator)) {
        throw new Error("Volumetric fog shadows require setShadowTaskCasterMeshes() before scene registration.");
    }
    const shadowType = generator._shadowType;
    const layoutEntries: GPUBindGroupLayoutEntry[] = [
        {
            binding,
            visibility: SS.COMPUTE,
            texture: { sampleType: shadowType === "esm" ? "float" : "depth", viewDimension: shadowType === "csm" ? "2d-array" : "2d" },
        },
        { binding: binding + 1, visibility: SS.COMPUTE, sampler: { type: shadowType === "esm" ? "filtering" : "comparison" } },
        { binding: binding + 2, visibility: SS.COMPUTE, buffer: { type: "uniform", minBindingSize: shadowType === "csm" ? 320 : 96 } },
    ];
    let shader: WgslSource;
    if (shadowType === "csm") {
        shader = csmShadowWgsl(suffix, functionName, binding, group);
    } else {
        const samplerName = shadowType === "esm" ? `shadowSamp${suffix}` : `shadowComp${suffix}`;
        const samplerType = shadowType === "esm" ? "sampler" : "sampler_comparison";
        const textureType = shadowType === "esm" ? "texture_2d<f32>" : "texture_depth_2d";
        const info = suffix === "_fog" ? "fogShadowInfo" : `fogShadowInfo${suffix}`;
        const infoType = suffix === "_fog" ? "FogShadowInfo" : `FogShadowInfo${suffix}`;
        const declarations = wgsl`struct ${infoType}{lightMatrix:mat4x4f,depthValues:vec4f,shadowsInfo:vec4f,};
@group(${group}) @binding(${binding}) var shadowTex${suffix}:${textureType};
@group(${group}) @binding(${binding + 1}) var ${samplerName}:${samplerType};
@group(${group}) @binding(${binding + 2}) var<uniform> ${info}:${infoType};`;
        if (shadowType === "esm") {
            const algorithm = (await import("../shader/fragments/shadow-fragment-esm.js")).shadowAlgorithm;
            shader = wgsl`${declarations}
${algorithm.shadowHelper(suffix, shadowProjectionCode())}
fn ${functionName}(worldPosition:vec3f,viewZ:f32)->f32{
let positionFromLight=${info}.lightMatrix*vec4f(worldPosition,1.0);
let depthMetric=(positionFromLight.z+${info}.depthValues.x)/${info}.depthValues.y;
return computeShadowESM${suffix}(positionFromLight,depthMetric,${info}.shadowsInfo.x,${info}.shadowsInfo.z,${info}.shadowsInfo.w);
}`;
        } else {
            shader = wgsl`${declarations}
fn ${functionName}(worldPosition:vec3f,viewZ:f32)->f32{
let posFromLight=${info}.lightMatrix*vec4f(worldPosition,1.0);
let depthMetric=(posFromLight.z+${info}.depthValues.x)/${info}.depthValues.y;
${shadowProjectionCode()}
let visibility=textureSampleCompareLevel(shadowTex${suffix},${samplerName},uv,clamp(clipSpace.z,0.0,1.0));
return mix(${info}.shadowsInfo.x,1.0,visibility);
}`;
        }
    }
    return {
        generator,
        shader,
        layoutEntries,
        observe: () => observeVolumetricFogShadow(generator),
        bindGroupEntries: () => [
            { binding, resource: generator._depthTexture.createView(shadowType === "csm" ? { dimension: "2d-array" } : undefined) },
            { binding: binding + 1, resource: generator._depthSampler },
            { binding: binding + 2, resource: { buffer: generator._shadowUBO } },
        ],
    };
}
