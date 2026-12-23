import { wgsl } from "../shader/wgsl.js";
import type { FogTemporalSampling } from "./volumetric-fog-wgsl.js";

/** @internal Seven coherent, opposite-paired lighting offsets in a rotated hexagonal footprint. */
export function rayDistanceTemporalJitter(phase: number): readonly [number, number, number] {
    const index = Math.max(0, Math.floor(phase)) % 7;
    const radius = Math.fround(0.5 / (1 + 2 * Math.cos(Math.PI / 12)));
    const diameter = Math.fround(2 * radius);
    const height = Math.fround(radius * Math.fround(Math.sqrt(3)));
    const cos = Math.fround(Math.cos(Math.PI / 12));
    const sin = Math.fround(Math.sin(Math.PI / 12));
    const points = [
        [0, 0],
        [-diameter, 0],
        [diameter, 0],
        [-radius, -height],
        [radius, height],
        [radius, -height],
        [-radius, height],
    ];
    const [x, y] = points[index]!;
    const depths = [7, 3, 11, 5, 9, 1, 13];
    return [Math.fround(Math.fround(x! * cos) - Math.fround(y! * sin)), Math.fround(Math.fround(x! * sin) + Math.fround(y! * cos)), Math.fround(depths[index]! / 14)];
}

/** @internal Transmittance-PDF sample, including the finite uniform limit. */
export function homogeneousImportanceOffset(extinction: number, distance: number, fraction: number): number {
    if (!Number.isFinite(extinction) || extinction < 0 || !Number.isFinite(distance) || distance < 0 || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        throw new RangeError("Fog importance sampling requires finite nonnegative extinction/distance and a fraction in [0,1].");
    }
    if (extinction === 0) {
        return fraction * distance;
    }
    return Math.min(distance, Math.max(0, -Math.log1p(fraction * Math.expm1(-extinction * distance)) / extinction));
}

/** @internal Stable density with independently jittered, importance-sampled lighting. */
export function createRayDistanceTemporalSampling(): FogTemporalSampling {
    const offsets = Array.from({ length: 7 }, (_, phase) => {
        const [x, y, z] = rayDistanceTemporalJitter(phase);
        return `vec3f(${x},${y},${z})`;
    });
    return {
        phaseCount: 7,
        jitter: rayDistanceTemporalJitter,
        injectionSampling: wgsl`fn fogFroxelUv(id:vec2u)->vec2f{
return clamp((vec2f(id)+vec2f(0.5))*fogParams.grid.w/fogParams.screen.xy,vec2f(0.0),vec2f(1.0));
}
fn fogLightingJitter()->vec3f{
let offsets=array<vec3f,7>(${offsets.join(",")});
return offsets[u32(fogParams.ambient.w)%7u];
}
fn fogLightingHash(seed:u32)->u32{
var value=seed;
value+=value<<10u;value^=value>>6u;
value+=value<<3u;value^=value>>11u;
value+=value<<15u;
return value;
}
fn fogLightingRandom(id:vec2u)->f32{
let bits=fogLightingHash(id.x^fogLightingHash(id.y));
return f32(bits&8388607u)/8388608.0;
}
fn fogLightingImportanceOffset(extinction:f32,travel:f32,fraction:f32)->f32{
let tau=extinction*travel;
var opacity=1.0-exp(-tau);
if(tau<0.01){opacity=tau*(1.0+tau*(-0.5+tau*(0.1666666666666667+tau*(-0.0416666666666667+tau*0.0083333333333333))));}
let q=fraction*opacity;
var opticalTravel=-log(1.0-q);
if(q<0.01){opticalTravel=q*(1.0+q*(0.5+q*(0.3333333333333333+q*(0.25+q*0.2))));}
return clamp(opticalTravel/extinction,0.0,travel);
}`,
        lightingSetup: wgsl`let jitter=fogLightingJitter();
let nearDistance=viewVolumeSliceToDepth(f32(id.z),fogParams.depth.x,fogParams.depth.y,fogParams.grid.z);
let farDistance=viewVolumeSliceToDepth(f32(id.z)+1.0,fogParams.depth.x,fogParams.depth.y,fogParams.grid.z);
let fraction=fract(fogLightingRandom(id.xy)+jitter.z);
let lightingDistance=nearDistance+fogLightingImportanceOffset(density,farDistance-nearDistance,fraction);
var lightingRay=worldRay;
var lightingOrigin=fogParams.cameraWorld[3].xyz;
if(fogParams.screen.w<=0.0){
let left=normalize(cross(worldRay,fogParams.cameraWorld[1].xyz));
let up=cross(left,worldRay);
let spacing=2.0*viewRay.z*viewRay.z/(abs(fogParams.depth.w)*fogParams.grid.y);
lightingRay=normalize(worldRay+(left*jitter.x+up*jitter.y)*spacing);
}else{
let ndc=vec2f(uv.x*2.0-1.0,1.0-uv.y*2.0);
let origin=(ndc-fogParams.projection.xy)/fogParams.depth.zw;
let delta=vec2f(-2.0*jitter.x/(fogParams.depth.z*fogParams.grid.x),2.0*jitter.y/(fogParams.depth.w*fogParams.grid.y));
lightingOrigin=(fogParams.cameraWorld*vec4f(origin+delta,0.0,1.0)).xyz;
}
let lightingPosition=lightingOrigin+lightingRay*lightingDistance;
let lightingViewZ=dot(lightingPosition-fogParams.cameraWorld[3].xyz,fogParams.cameraWorld[2].xyz);`,
    };
}
