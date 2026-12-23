import { writeWorldLightDirection } from "../light/light-base.js";
import { wgsl } from "../shader/wgsl.js";
import { fogScatteringPhaseWgsl } from "./volumetric-fog-wgsl.js";
import type { VolumetricFog } from "./volumetric-fog.js";

/** Editable analytic fog beyond the froxel volume. */
export interface VolumetricFogFarField {
    /** Largest opacity the far fog may add, in [0, 1]. Default 1. */
    maxOpacity: number;
    /** Distance along the view ray at which sky pixels (cleared depth) stop accumulating far fog. Default Infinity. */
    skyDistance: number;
}

/** Height-fog optical depth from height `y0` along `span` units of a ray with vertical component `dy`.
 *  Density follows the global medium and its `maxDensity` cap exactly, as during injection. */
function farFieldWgsl(): string {
    return `fn fogFarDensity(y:f32)->f32{return fogParams.fog.x*exp(clamp(-fogParams.fog.z*(y-fogParams.fog.y),-80.0,80.0));}
fn fogFarOpticalDepth(y0:f32,dy:f32,span:f32)->f32{
let cap=fogParams.fog.w;
let k=fogParams.fog.z;
if(fogParams.fog.x<=0.0||cap<=0.0||span<=0.0){return 0.0;}
if(abs(k*dy*span)<0.001){return min(fogFarDensity(y0+dy*0.5*span),cap)*span;}
let tc=(fogParams.fog.y+log(fogParams.fog.x/cap)/k-y0)/dy;
var lo=0.0;
var hi=span;
if(dy>0.0){lo=clamp(tc,0.0,span);}else{hi=clamp(tc,0.0,span);}
var result=cap*(span-(hi-lo));
if(abs(k*dy*(hi-lo))<0.001){result+=fogFarDensity(y0+dy*0.5*(lo+hi))*(hi-lo);}
else{result+=(fogFarDensity(y0+dy*lo)-fogFarDensity(y0+dy*hi))/(k*dy);}
return result;
}
fn fogFarTransfer(uv:vec2f,viewRay:vec3f,start:f32,end:f32)->vec4f{
if(end<=start||fogParams.far.w<=0.0){return vec4f(0.0,0.0,0.0,1.0);}
let worldRay=normalize((fogParams.cameraWorld*vec4f(viewRay,0.0)).xyz);
var origin=fogParams.cameraWorld[3].xyz;
if(fogParams.screen.w>0.0){
let ndc=vec2f(uv.x*2.0-1.0,1.0-uv.y*2.0);
origin=(fogParams.cameraWorld*vec4f((ndc-fogParams.projection.xy)/fogParams.depth.zw,0.0,1.0)).xyz;
}
let opacity=min(1.0-exp(-fogFarOpticalDepth(origin.y+worldRay.y*start,worldRay.y,end-start)),fogParams.far.w);
let incident=fogParams.far.xyz+fogParams.farSun.xyz*fogScatteringPhase(fogParams.scatter.w,dot(fogParams.farSunDirection.xyz,-worldRay));
return vec4f(fogParams.scatter.xyz*incident*opacity,1.0-opacity);
}`;
}

/**
 * Continue the global height fog analytically beyond `maxDistance`, up to every surface and, for sky pixels, up
 * to `skyDistance` (Unreal's exponential height fog beyond its volumetric range). Install it before scene
 * registration and before `enableVolumetricFogTransparency`, which then fogs distant transparent surfaces too.
 *
 * The far fog follows the fog's density, height, falloff, `maxDensity` cap, albedo and anisotropy. It is lit by the
 * fog sun with its phase and by `ambientRadiance` plus the mean environment ambient, without shadows or other
 * lights, and it ignores density sources and fog volumes. It costs a few ALU per pixel in the existing composite:
 * keep `maxDistance` short for near detail and let the far field cover the distance.
 */
export function enableVolumetricFogFarField(fog: VolumetricFog, options: { readonly maxOpacity?: number; readonly skyDistance?: number } = {}): VolumetricFogFarField {
    const task = fog._task;
    if (fog._disposed || task._disposed || task.scene._built || fog._injectionStarted || fog._preparedInjection || fog._farField || fog._surfaceTransfer) {
        throw new Error("Volumetric fog far fields require live, unregistered fog without another far field, installed before fog transparency.");
    }
    const handle: VolumetricFogFarField = { maxOpacity: options.maxOpacity ?? 1, skyDistance: options.skyDistance ?? Infinity };
    const validate = (): void => {
        if (!(handle.maxOpacity >= 0 && handle.maxOpacity <= 1) || !(handle.skyDistance > 0)) {
            throw new RangeError("Volumetric fog far field requires maxOpacity in [0, 1] and a positive skyDistance.");
        }
    };
    validate();
    fog._farField = {
        shader: wgsl`${fogScatteringPhaseWgsl()}
${farFieldWgsl()}`,
        write(data) {
            validate();
            for (let channel = 0; channel < 3; channel++) {
                let ambient = fog.ambientRadiance[channel]!;
                for (const term of fog._mediumTerms ?? []) {
                    ambient += term.ambientMean?.()[channel] ?? 0;
                }
                data[56 + channel] = ambient;
            }
            data[59] = handle.maxOpacity;
            const sun = fog.sun;
            const radiance = sun ? sun.intensity * fog.sunRadianceScale : 0;
            data[60] = sun ? sun.diffuse[0] * radiance : 0;
            data[61] = sun ? sun.diffuse[1] * radiance : 0;
            data[62] = sun ? sun.diffuse[2] * radiance : 0;
            data[63] = Math.min(handle.skyDistance, 1e20);
            if (sun) {
                writeWorldLightDirection(data, 64, sun.worldMatrix, sun.direction);
            }
            data[67] = 0;
        },
    };
    return handle;
}
