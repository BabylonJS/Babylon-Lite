import { wgsl, type WgslSource } from "../shader/wgsl.js";

/** @internal Logarithmic optical-transfer encoding with a finite zero-depth limit. */
export function rayDistanceOpticalTransferWgsl(): WgslSource {
    return wgsl`fn fogOpticalOpacity(tau:f32)->f32{
if(tau<0.01){return tau*(1.0+tau*(-0.5+tau*(0.1666666666666667+tau*(-0.0416666666666667+tau*0.0083333333333333))));}
return 1.0-exp(-tau);
}
fn fogEncodeOpticalTransfer(radiance:vec3f,tau:f32)->vec4f{
let opacity=fogOpticalOpacity(tau);
var scale=1.0;
if(tau>0.0){scale=tau/opacity;}
return vec4f(radiance*scale,tau);
}
fn fogDecodeOpticalTransfer(value:vec4f)->vec4f{
let tau=max(value.a,0.0);
var scale=1.0;
if(tau>0.0){scale=fogOpticalOpacity(tau)/tau;}
return vec4f(value.rgb*scale,exp(-tau));
}`;
}

/** @internal Positive three-tap quadratic B-spline reconstruction in each XY axis. */
export function rayDistanceQuadraticSamplingWgsl(): WgslSource {
    return wgsl`${rayDistanceOpticalTransferWgsl()}
fn fogSampleIntegrated(uv:vec2f,z:f32)->vec4f{
let dimensions=vec2f(textureDimensions(integrated).xy);
let position=uv*dimensions;
let base=floor(position);
let f=fract(position);
let left=0.5*(vec2f(1.0)-f)*(vec2f(1.0)-f);
let middle=vec2f(0.5)+f-f*f;
let right=0.5*f*f;
let lowerWeight=left+middle;
let lower=(base-vec2f(0.5)+middle/lowerWeight)/dimensions;
let upper=(base+vec2f(1.5))/dimensions;
let a=textureSampleLevel(integrated,integratedSampler,vec3f(lower,z),0.0);
let b=textureSampleLevel(integrated,integratedSampler,vec3f(upper.x,lower.y,z),0.0);
let c=textureSampleLevel(integrated,integratedSampler,vec3f(lower.x,upper.y,z),0.0);
let d=textureSampleLevel(integrated,integratedSampler,vec3f(upper,z),0.0);
return mix(mix(a,b,right.x),mix(c,d,right.x),right.y);
}`;
}

/** @internal Center-stored radial transfer lookup shared with material sampling. */
export function rayDistanceCompositeBodyWgsl(): WgslSource {
    return wgsl`if(distance<=fogParams.depth.x){return vec4f(0.0,0.0,0.0,1.0);}
let slice=viewVolumeDepthToSlice(distance,fogParams.depth.x,fogParams.depth.y,fogParams.grid.z);
var encoded=fogSampleIntegrated(volumeUv,(slice-0.8660254037844386)/fogParams.grid.z);
if(slice<0.5){
let firstCenter=viewVolumeSliceToDepth(0.5,fogParams.depth.x,fogParams.depth.y,fogParams.grid.z);
encoded*=clamp((distance-fogParams.depth.x)/(firstCenter-fogParams.depth.x),0.0,1.0);
}
return fogDecodeOpticalTransfer(encoded);`;
}

/** @internal Positive cubic B-spline XY reconstruction with depth-boundary sampling. */
export function volumetricFogCubicSamplingWgsl(): WgslSource {
    return wgsl`fn fogSampleIntegrated(uv:vec2f,z:f32)->vec4f{
let dimensions=vec2f(textureDimensions(integrated).xy);
let texel=uv*dimensions-vec2f(0.5);
let base=floor(texel);
let f=fract(texel);
let f2=f*f;
let f3=f2*f;
let w0=(vec2f(1.0)-3.0*f+3.0*f2-f3)/6.0;
let w1=(vec2f(4.0)-6.0*f2+3.0*f3)/6.0;
let w2=(vec2f(1.0)+3.0*f+3.0*f2-3.0*f3)/6.0;
let w3=f3/6.0;
let lowerWeight=w0+w1;
let upperWeight=w2+w3;
let lower=(base-vec2f(0.5)+w1/lowerWeight)/dimensions;
let upper=(base+vec2f(1.5)+w3/upperWeight)/dimensions;
let a=textureSampleLevel(integrated,integratedSampler,vec3f(lower,z),0.0);
let b=textureSampleLevel(integrated,integratedSampler,vec3f(upper.x,lower.y,z),0.0);
let c=textureSampleLevel(integrated,integratedSampler,vec3f(lower.x,upper.y,z),0.0);
let d=textureSampleLevel(integrated,integratedSampler,vec3f(upper,z),0.0);
return mix(mix(a,b,upperWeight.x),mix(c,d,upperWeight.x),upperWeight.y);
}`;
}
