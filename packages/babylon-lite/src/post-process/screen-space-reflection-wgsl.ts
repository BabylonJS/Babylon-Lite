import { wgsl, type WgslSource } from "../shader/wgsl.js";
import { _rightHanded } from "#coordinate-system";

/** @internal Three matrices and six vec4s, shared with the task's uniform uploader. */
export const SSR_UNIFORM_FLOATS = 72;

/**
 * @internal Uniforms, fullscreen vertex, G-buffer access and the environment fallback shared by the tracer, the filter and
 * the reduced-resolution upsample; each module declares `ssrDepth` (the full-resolution depth), `ssrNormals`, `ssrReflectivity`, `ssrEnvironment` and `ssrEnvironmentSampler`.
 *
 * `ssrEnvironmentRadiance` reads the prefiltered environment cube along the dominant direction of a reflective pixel's
 * GGX lobe at the lobe's LOD, like the PBR IBL lookup: `log2(cubeSize·α)·scale + offset` with α = roughness² scaled by
 * `roughnessBlur`. The dominant direction leans from the mirror direction toward the normal on rough surfaces, as HDRP
 * reads its sky and reflection probes. The transposed view rotation takes the direction to world space, then it turns
 * around Y. Pixels without a reflective surface, or with the environment disabled (intensity 0), get none.
 */
export function ssrCommonWGSL(): WgslSource {
    // VIEW_NORMAL is Babylon.js-handed; the engine's internal projection/view space is always left-handed.
    const normal = _rightHanded ? "textureLoad(ssrNormals,coord,0)*vec4f(1,1,-1,1)" : "textureLoad(ssrNormals,coord,0)";
    // World to environment-cube direction, like the PBR IBL `rotateY`: a right-handed build also negates z.
    const cubeZ = _rightHanded ? "r.x*s-r.z*c" : "-r.x*s+r.z*c";
    return wgsl`struct SsrParams{projection:mat4x4f,invProjection:mat4x4f,view:mat4x4f,dimensions:vec4f,trace:vec4f,options:vec4f,blur:vec4f,environment:vec4f,reflectance:vec4f}
@group(0)@binding(0)var<uniform> ssr:SsrParams;
@vertex fn ssrVertex(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{
let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i];
return vec4f(p,0,1);
}
fn ssrNormalAt(coord:vec2i)->vec4f{
return ${normal};
}
fn ssrInputCoord(output:vec2i)->vec2i{
return clamp(vec2i((vec2f(output)+vec2f(0.5))/ssr.dimensions.zw*ssr.dimensions.xy),vec2i(0),vec2i(ssr.dimensions.xy)-1);
}
/** Dominant direction of a GGX lobe of roughness α (perceptual roughness²): rough lobes peak off the mirror direction,
 *  toward the normal (Frostbite's fit as HDRP tunes it), easing back to the mirror direction as α² grows. */
fn ssrDominantDirection(n:vec3f,incident:vec3f,alpha:f32)->vec3f{
let a=1-alpha;
let nDotV=dot(n,incident);
let mirror=reflect(incident,n);
return mix(mix(n,mirror,(sqrt(a)+alpha)*saturate(a*a+a*nDotV*nDotV)),mirror,smoothstep(0,1,alpha*alpha));
}
/** Nonzero F0: checked first, it rejects most non-reflective pixels before their depth and normal are read. */
fn ssrSpecular(reflectivity:vec4f)->bool{
return max(max(reflectivity.r,reflectivity.g),reflectivity.b)>0;
}
fn ssrReflective(depth:f32,normal:vec4f,reflectivity:vec4f)->bool{
return depth>0&&normal.a>0.5&&dot(normal.xyz,normal.xyz)>=1e-12&&ssrSpecular(reflectivity);
}
/** View direction toward a view-space point: the camera ray, or +Z in orthographic. */
fn ssrIncident(p:vec3f)->vec3f{
return select(normalize(p),vec3f(0,0,1),ssr.options.w>0.5);
}
/** Confidence weight of a reflective pixel: the roughness fade (0 above maxRoughness) times, with minReflectance, the fade
 *  of its Schlick reflectance at this view angle (n·v), which reaches 1 at twice it. Pixels weighted 0 are not traced. */
fn ssrTraceFade(reflectivity:vec4f,nDotV:f32)->f32{
let roughness=clamp(1-reflectivity.a,0,1);
if(roughness>ssr.options.y){return 0.0;}
var fade=1.0;
if(ssr.options.y>ssr.options.z){fade=1-smoothstep(ssr.options.z,ssr.options.y,roughness);}
if(ssr.reflectance.x>0){
let f0=max(max(reflectivity.r,reflectivity.g),reflectivity.b);
fade*=saturate((f0+(1-f0)*pow(1-saturate(nDotV),5.0))/ssr.reflectance.x-1);
}
return fade;
}
fn ssrEnvironmentRadiance(coord:vec2i)->vec3f{
if(ssr.environment.z<=0){return vec3f(0);}
let reflectivity=textureLoad(ssrReflectivity,coord,0);
if(!ssrSpecular(reflectivity)){return vec3f(0);}
let depth=textureLoad(ssrDepth,coord,0);
let normal=ssrNormalAt(coord);
if(!ssrReflective(depth,normal,reflectivity)){return vec3f(0);}
var incident=vec3f(0,0,1);
if(ssr.options.w<0.5){
let h=ssr.invProjection*vec4f((f32(coord.x)+0.5)/ssr.dimensions.x*2-1,1-(f32(coord.y)+0.5)/ssr.dimensions.y*2,depth,1);
incident=normalize(h.xyz/h.w);
}
let n=normalize(normal.xyz);
let roughness=clamp(1-reflectivity.a,0,1);
let alpha=min(roughness*roughness*ssr.blur.x,1);
let r=(vec4f(ssrDominantDirection(n,incident,alpha),0)*ssr.view).xyz;
let c=cos(ssr.environment.w);
let s=sin(ssr.environment.w);
let direction=vec3f(r.x*c+r.z*s,r.y,${cubeZ});
let lod=log2(max(f32(textureDimensions(ssrEnvironment).x)*alpha,1e-6))*ssr.environment.x+ssr.environment.y;
return textureSampleLevel(ssrEnvironment,ssrEnvironmentSampler,direction,clamp(lod,0,f32(textureNumLevels(ssrEnvironment)-1))).rgb*ssr.environment.z;
}`;
}

/**
 * @internal Independent reverse-Z Hi-Z mirror tracer. The output is incident radiance premultiplied by hit confidence,
 * plus the environment fallback weighted by the missing confidence, and the confidence in A.
 *
 * Each mip-0 depth texel is a small plane through its center with the stored view normal, so a ray hits a
 * steep surface where it actually crosses it rather than where it passes a constant-depth step. Texels seen
 * nearly edge-on (`|n·sight| < 0.05`) fall back to the constant-depth step. A ray behind a visible surface by at
 * most `thickness` along the camera ray also hits it. Hits are binary; only the screen-edge and roughness
 * fades scale confidence, and surfaces the roughness fade fully hides are not traced. With `|n·sight| >= 0.05` a texel's plane deviates from its center depth by at most
 * ~20 × 0.71 pixel footprints, so a ray behind the center by more than thickness + 15 footprints cannot hit
 * and skips the texture reads (`ssrReach`). The Hi-Z holds nearest (R) and farthest non-background (G) depth:
 * a coarse cell is skipped when the ray passes in front of its nearest surface or beyond the reach of its farthest
 * one, so passing behind objects is logarithmic too. At mip 0 the tracer stays at the finest level only while the
 * ray is behind the texel within reach. After a descent, the next advance does not immediately re-test the
 * coarser cell it just failed (`climb`), which halves the up/down oscillation along receding surfaces.
 *
 * Rough surfaces trace the same mirror ray and blur its result by the GGX lobe. Reflected directions spread with a
 * median tangent of 2α (α = perceptual roughness²) in the plane of incidence, and by 2α·(N·V) across it, since tilting
 * the microfacet normal sideways turns the reflection by only N·V as much. At the hit distance `d` the lobe is an ellipse
 * of σ·d by σ·(N·V)·d world units: sharp near contact, wide and streaked along the view direction at grazing angles.
 * When the source radiance has a mip chain, the lobe is two Gaussians (`ssrHitColor`): a core of σ = 1.22α and a heavy
 * tail of σ = 3.58α, both read from the mips at the hit (mips downsampled by `tentMipmapFilter` and read trilinearly blur by
 * σ ≈ 0.62·2^lod source pixels; below lod 0 the exact hit texel is read), the core at an isotropic 70% of its narrow axis, which also blurs
 * reflections on receivers too small for the second filter. The rest of the core's variance, or without mips all of a
 * single median-matched Gaussian (σ ≈ 1.7α), goes to a receiver-space filter (`screenSpaceReflectionFilterWGSL`): each
 * traced pixel stores the remaining σ along and across its screen-space ray, projected at its virtual image depth, and
 * the filter gathers neighbours on the same surface over that ellipse, which also softens the binary hit/miss boundaries.
 * The blurred path writes the hits' own premultiplied radiance and confidence (not yet scaled by the receiver's roughness
 * and minimum-reflectance fade), the lobe, and a traced mask for that filter, which applies each pixel's fade once after
 * blending neighbours with other fades; the mirror path applies the fade and resolves the environment fallback itself.
 */
export function screenSpaceReflectionWGSL(): WgslSource {
    return wgsl`${ssrCommonWGSL()}
@group(0)@binding(1)var ssrHiZ:texture_2d<f32>;
@group(0)@binding(2)var ssrNormals:texture_2d<f32>;
@group(0)@binding(3)var ssrReflectivity:texture_2d<f32>;
@group(0)@binding(4)var ssrColor:texture_2d<f32>;
@group(0)@binding(5)var ssrColorSampler:sampler;
@group(0)@binding(6)var ssrEnvironment:texture_cube<f32>;
@group(0)@binding(7)var ssrEnvironmentSampler:sampler;
@group(0)@binding(8)var ssrDepth:texture_depth_2d;
fn ssrView(p:vec3f)->vec3f{
let h=ssr.invProjection*vec4f(p.x*2-1,1-p.y*2,p.z,1);
return h.xyz/h.w;
}
fn ssrScreen(h:vec4f)->vec3f{
let n=h.xyz/h.w;
return vec3f(n.x*0.5+0.5,0.5-n.y*0.5,n.z);
}
fn ssrInScreen(p:vec2f)->bool{
return all(p>=vec2f(0))&&all(p<vec2f(1));
}
fn ssrBaseCoord(uv:vec2f)->vec2i{
return clamp(vec2i(floor(uv*ssr.dimensions.xy)),vec2i(0),vec2i(ssr.dimensions.xy)-1);
}
fn ssrClip(a:vec4f,b:vec4f)->vec2f{
let da=array<f32,6>(a.x+a.w,a.w-a.x,a.y+a.w,a.w-a.y,a.z,a.w-a.z);
let db=array<f32,6>(b.x+b.w,b.w-b.x,b.y+b.w,b.w-b.y,b.z,b.w-b.z);
var interval=vec2f(0,1);
for(var i=0u;i<6u;i++){
let slope=db[i]-da[i];
if(abs(slope)<1e-20){
if(da[i]<0){return vec2f(1,0);}
}else{
let t=-da[i]/slope;
if(slope>0){interval.x=max(interval.x,t);}else{interval.y=min(interval.y,t);}
}
if(interval.x>interval.y){return vec2f(1,0);}
}
return interval;
}
/** Size of a pyramid level: the pyramid's mip 0 matches the inputs, and each level halves it (rounded down). */
fn ssrMipSize(mip:i32)->vec2i{
return max(vec2i(ssr.dimensions.xy)>>vec2u(u32(mip)),vec2i(1));
}
fn ssrCell(p:vec2f,mip:i32,size:vec2i)->vec2i{
return min(ssrBaseCoord(p)>>vec2u(u32(mip)),size-1);
}
/** Ray parameter where the ray leaves the cell; inverse holds 1 / the screen direction, 0 on axes it does not move along. */
fn ssrCellExit(origin:vec3f,direction:vec3f,inverse:vec2f,cell:vec2i,mip:i32,size:vec2i)->f32{
let texel=f32(1u<<u32(mip))/ssr.dimensions.xy;
let upper=select(vec2f(cell+1)*texel,vec2f(1),cell==size-1);
let boundary=select(vec2f(cell)*texel,upper,direction.xy>=vec2f(0));
let t=select(vec2f(1e30),(boundary-origin.xy)*inverse,inverse!=vec2f(0));
return min(t.x,t.y);
}
fn ssrEdgeConfidence(uv:vec2f)->f32{
if(ssr.options.x<=0){return 1.0;}
let edge=min(min(uv.x,1-uv.x),min(uv.y,1-uv.y));
return smoothstep(0,ssr.options.x,edge);
}
fn ssrRayView(ray:array<vec4f,2>,t:f32)->vec3f{
let h=ray[0]+ray[1]*t;
return h.xyz/h.w;
}
fn ssrViewZ(depth:f32)->f32{
let inverse=ssr.invProjection;
return (inverse[2].z*depth+inverse[3].z)/(inverse[2].w*depth+inverse[3].w);
}
/** Pixel footprint per unit of clip w, times the 15 footprints a texel's plane may deviate from its center depth. */
fn ssrReachScale()->f32{
return 15*max(2/(ssr.dimensions.x*ssr.projection[0].x),2/(ssr.dimensions.y*ssr.projection[1].y));
}
fn ssrReach(z:f32,scale:f32)->f32{
return z+ssr.trace.z+scale*(ssr.projection[2].w*z+ssr.projection[3].w);
}
fn ssrTexelHit(origin:vec3f,direction:vec3f,ray:array<vec4f,2>,t0:f32,t1:f32,coord:vec2i,depth:f32,receiver:vec2i,rayDirection:vec3f,reachScale:f32)->vec2f{
if(all(abs(coord-receiver)<vec2i(2))){return vec2f(0);}
let texelUv=(vec2f(coord)+vec2f(0.5))/ssr.dimensions.xy;
let entry=ssrRayView(ray,t0);
let centerZ=ssrViewZ(depth);
if(entry.z>ssrReach(centerZ,reachScale)){return vec2f(0);}
let roundoff=min(ssr.trace.z*0.01,1e-5*max(abs(centerZ),1));
let normal=ssrNormalAt(coord);
if(normal.a<=0.5||dot(normal.xyz,normal.xyz)<1e-12){return vec2f(0);}
let n=normalize(normal.xyz);
let surface=ssrView(vec3f(texelUv,depth));
let a=origin+direction*t0;
var sight=normalize(entry);
if(ssr.options.w>0.5){sight=vec3f(0,0,1);}
let facing=dot(n,sight);
var hit=false;
var tHit=t0;
if(facing<-0.05){
let s0=dot(n,entry-surface);
if(s0>roundoff){
let s1=dot(n,ssrRayView(ray,t1)-surface);
hit=s1<=roundoff;
// Where the ray crosses the texel's plane, so the hit distance varies continuously from one receiver to the next. The
// view-space distance to the plane is not linear in the screen-space parameter, its product with the ray's homogeneous w is.
let u0=s0*(ray[0].w+ray[1].w*t0);
let u1=s1*(ray[0].w+ray[1].w*t1);
tHit=mix(t0,t1,saturate(u0/select(u0-u1,1e-12,abs(u0-u1)<1e-12)));
}else{
hit=s0/facing<=ssr.trace.z&&dot(rayDirection,n)<0;
}
}else if(dot(rayDirection,n)<0){
let step=ssrView(vec3f(a.xy,depth));
if(entry.z>=step.z-roundoff){
hit=distance(entry,step)<=ssr.trace.z;
}else{
hit=origin.z+direction.z*t1<=depth;
}
}
if(!hit){return vec2f(0);}
return vec2f(ssrEdgeConfidence(texelUv),tHit);
}
fn ssrSourceAt(coord:vec2i,sigma:f32)->vec3f{
let lod=min(log2(max(sigma,1e-6)*1.6),ssr.blur.y);
if(lod<=0){return textureLoad(ssrColor,coord,0).rgb;}
return textureSampleLevel(ssrColor,ssrColorSampler,(vec2f(coord)+vec2f(0.5))/ssr.dimensions.xy,lod).rgb;
}
/** In-plane σ (radians) of the lobe part the receiver filter carries, for perceptual roughness α²; 0 disables blurring.
 *  With source mips it is the core of the two-Gaussian GGX lobe below; without them, the single median-matched Gaussian. */
fn ssrLobeAngle(alpha:f32)->f32{
return select(select(1.7,1.22,ssr.blur.y>0)*alpha*ssr.blur.x,0.0,ssr.blur.x<=0);
}
/** GGX's reflected directions (radial CDF r²/(4α² + r²)) as two Gaussians fitted to its quantiles: a core of σ = 1.22α
 *  holding 61% of the energy and a tail of σ = 3.58α. The core is read at 70% of its narrow axis and the receiver filter
 *  adds the rest; the tail, which that filter does not carry, is read at its full narrow axis (3.58 / 1.22 / 0.7 = 4.19). */
fn ssrHitColor(coord:vec2i,hit:vec3f,travelled:f32,angle:f32,cosine:f32)->vec3f{
if(angle<=0||ssr.blur.y<=0){return textureLoad(ssrColor,coord,0).rgb;}
let sigma=0.7*angle*cosine*travelled*ssr.projection[1].y*ssr.dimensions.y*0.5/(ssr.projection[2].w*hit.z+ssr.projection[3].w);
return mix(ssrSourceAt(coord,sigma*4.19),ssrSourceAt(coord,sigma),0.61);
}
/** A trace's hit radiance and confidence (A: the hit's own, edge fade included; -1 when the pixel is not traced), its
 *  receiver lobe, and the receiver's trace fade (ssrTraceFade), which the final pass applies once. */
struct SsrTraceResult{color:vec4f,lobe:vec4f,fade:f32}
/** Receiver-filter σ (output pixels) along and across the screen-space ray, after the source mips' isotropic share. */
fn ssrReceiverLobe(angle:f32,cosine:f32,travelled:f32,receiverZ:f32,direction:vec2f)->vec4f{
if(angle<=0){return vec4f(0,0,direction);}
let along=angle*travelled*ssr.projection[1].y*ssr.dimensions.w*0.5/(ssr.projection[2].w*(receiverZ+travelled)+ssr.projection[3].w);
let across=along*cosine;
let isotropic=select(0.0,0.49*across*across,ssr.blur.y>0);
return vec4f(sqrt(max(along*along-isotropic,0)),sqrt(max(across*across-isotropic,0)),direction);
}
fn ssrTrace(position:vec4f)->SsrTraceResult{
let coord=ssrBaseCoord(position.xy/ssr.dimensions.zw);
let uv=(vec2f(coord)+vec2f(0.5))/ssr.dimensions.xy;
let reflectivity=textureLoad(ssrReflectivity,coord,0);
if(!ssrSpecular(reflectivity)){return SsrTraceResult(vec4f(0,0,0,-1),vec4f(-1,0,0,0),0);}
let depth=textureLoad(ssrDepth,coord,0);
let normal=ssrNormalAt(coord);
let roughness=clamp(1-reflectivity.a,0,1);
if(!ssrReflective(depth,normal,reflectivity)||roughness>ssr.options.y){return SsrTraceResult(vec4f(0,0,0,-1),vec4f(-1,0,0,0),0);}
let viewPosition=ssrView(vec3f(uv,depth));
let angle=ssrLobeAngle(roughness*roughness);
let incident=ssrIncident(viewPosition);
let n=normalize(normal.xyz);
// Pixels the roughness fade hides, or whose Schlick reflectance at this angle stays below minReflectance, are not traced.
let fade=ssrTraceFade(reflectivity,dot(n,-incident));
if(fade<=0){return SsrTraceResult(vec4f(0,0,0,-1),vec4f(-1,0,0,0),0);}
let reflected=normalize(reflect(incident,n));
let cosine=max(dot(n,-incident),0.1);
let viewOrigin=viewPosition+n*ssr.trace.w;
let h0=ssr.projection*vec4f(viewOrigin,1);
let h1=ssr.projection*vec4f(viewOrigin+reflected*ssr.trace.x,1);
let interval=ssrClip(h0,h1);
if(interval.x>=interval.y){return SsrTraceResult(vec4f(0),vec4f(0),fade);}
let clipped0=mix(h0,h1,interval.x);
let clipped1=mix(h0,h1,interval.y);
if(clipped0.w<=0||clipped1.w<=0){return SsrTraceResult(vec4f(0),vec4f(0),fade);}
let origin=ssrScreen(clipped0);
let direction=ssrScreen(clipped1)-origin;
let pixelLength=max(abs(direction.x)*ssr.dimensions.x,abs(direction.y)*ssr.dimensions.y);
if(pixelLength<=1){return SsrTraceResult(vec4f(0),vec4f(0),fade);}
let screenDirection=normalize(direction.xy*ssr.dimensions.zw);
let epsilon=max(1e-6,1e-4/pixelLength);
let ray=array<vec4f,2>(ssr.invProjection*vec4f(origin.x*2-1,1-origin.y*2,origin.z,1),ssr.invProjection*vec4f(direction.x*2,-direction.y*2,direction.z,0));
let inverse=select(vec2f(0),1/direction.xy,abs(direction.xy)>vec2f(1e-20));
let reachScale=ssrReachScale();
let baseSize=ssrMipSize(0);
var t=max(0,ssrCellExit(origin,direction,inverse,ssrCell(origin.xy,0,baseSize),0,baseSize))+epsilon;
var mip=0;
var climb=1;
// The pyramid starts at half resolution (its level k is mip k + 1); mip 0 is the depth itself.
let lastMip=i32(textureNumLevels(ssrHiZ));
for(var iteration=0u;iteration<u32(ssr.trace.y);iteration++){
if(t>=1){break;}
let p=origin+direction*t;
if(!ssrInScreen(p.xy)){break;}
let size=ssrMipSize(mip);
let cell=ssrCell(p.xy,mip,size);
// Both levels are read every iteration and selected: a branch would issue the two loads one after the other in warps
// whose rays sit at different levels. An out-of-range coordinate only reads a value the select discards.
let fine=textureLoad(ssrDepth,cell,0);
let coarse=textureLoad(ssrHiZ,cell,max(mip-1,0)).rg;
let bounds=select(coarse,vec2f(fine),mip==0);
let cellDepth=bounds.x;
let exitT=max(t,ssrCellExit(origin,direction,inverse,cell,mip,size));
if(mip==0){
if(cellDepth>0){
let texelHit=ssrTexelHit(origin,direction,ray,t,min(exitT,1),cell,cellDepth,coord,reflected,reachScale);
if(texelHit.x>0){
let hit=ssrRayView(ray,texelHit.y);
let travelled=distance(hit,viewPosition);
return SsrTraceResult(vec4f(ssrHitColor(cell,hit,travelled,angle,cosine),texelHit.x),ssrReceiverLobe(angle,cosine,travelled,viewPosition.z,screenDirection),fade);
}
}
let behind=cellDepth>0&&origin.z+direction.z*min(exitT,1)<cellDepth&&ssrRayView(ray,min(exitT,1)).z<=ssrReach(ssrViewZ(cellDepth),reachScale);
t=exitT+epsilon;
if(behind){continue;}
mip=min(climb,lastMip);
climb=1;
continue;
}
let depthRoundoff=4e-7*max(abs(cellDepth),abs(p.z));
if(cellDepth<=0||p.z>cellDepth+depthRoundoff){
if(cellDepth>0&&direction.z<0){
let planeT=(cellDepth-origin.z)/direction.z;
if(planeT>=t&&planeT<=exitT){
t=planeT;
mip--;
climb=0;
continue;
}
}
t=exitT+epsilon;
mip=min(mip+climb,lastMip);
climb=1;
}else if(min(ssrRayView(ray,t).z,ssrRayView(ray,min(exitT,1)).z)>ssrReach(ssrViewZ(bounds.y),reachScale)){
t=exitT+epsilon;
mip=min(mip+1,lastMip);
climb=1;
}else{
mip--;
climb=0;
}
}
// A miss blurs over the distance the ray travelled on screen, so its neighbours' hits soften the hit/miss boundary.
return SsrTraceResult(vec4f(0),ssrReceiverLobe(angle,cosine,distance(ssrRayView(ray,clamp(t,0,1)),viewPosition),viewPosition.z,screenDirection),fade);
}
@fragment fn ssrFragment(@builtin(position)position:vec4f)->@location(0)vec4f{
let result=ssrTrace(position);
let confidence=max(result.color.a,0)*result.fade;
return vec4f(result.color.rgb*confidence+ssrEnvironmentRadiance(ssrBaseCoord(position.xy/ssr.dimensions.zw))*(1-confidence),confidence);
}
struct SsrResolveOutput{@location(0)color:vec4f,@location(1)lobe:vec4f,@location(2)spread:vec4f}
// The blurred path writes the hits' own radiance and confidence: the filter blends them over neighbours with other
// fades, then applies this pixel's fade once.
@fragment fn ssrResolveFragment(@builtin(position)position:vec4f)->SsrResolveOutput{
let result=ssrTrace(position);
let confidence=max(result.color.a,0);
let traced=result.lobe.x>=0;
return SsrResolveOutput(vec4f(result.color.rgb*confidence,confidence),result.lobe,select(vec4f(0),vec4f(1,min(result.lobe.xy,vec2f(ssr.blur.z)),0),traced));
}`;
}
/**
 * @internal Receiver-space roughness filter, one pass when rough reflections are blurred. Each traced pixel stores the
 * lobe's remaining σ along and across its screen-space ray (`ssrReceiverLobe`, capped at `blur.z`) and that direction.
 * On a planar receiver, a neighbour's reflection reaches this pixel when the angle between their reflected rays is within
 * the lobe; that angle grows with the screen distance and shrinks with the neighbour's hit distance, so every neighbour
 * spreads by its OWN footprint (a scatter-as-gather, like depth-of-field gathers): far hits blur widely, near ones stay
 * sharp, and a silhouette blends from both sides. The gather reaches as far as the neighbourhood's footprints: a coarse
 * mean footprint, then the mean at twice that scale, never the pixel's own, so the tap layout varies continuously from
 * one receiver to the next even where the own footprint jumps (a ray that misses stores the lobe of its travelled
 * distance, unrelated to its hitting neighbour's).
 * The trace's premultiplied radiance and confidence, and its spread (traced mask, mask × σ along, mask × σ across), have
 * mip chains downsampled by the binomial [1 3 3 1] / 8 (`prepareTentMipmaps`) and read trilinearly: a level blurs by
 * σ ≈ 0.62·2^lod pixels. Box mips would keep each level's texel grid in the result (staircases along hit/miss edges)
 * and change abruptly as content moves by a pixel, so rough reflections shimmered under camera motion. Up to 13 taps along the ray carry the along
 * spread, every 2 pixels up to ±2·reach (spaced wider beyond 6 per side), the outermost pair weighted by the fractional
 * tap count; each off-centre tap reads the mips blurred by at least the tap spacing and by the across reach. A tap weighs
 * its footprint's normalized Gaussian, exp(−½·(offset/σ_along)²) / (σ_along·max(σ_across, tap blur)), times the
 * similarity of its pixel's plane and normal to the receiver's. Numerator and denominator both carry the footprint's
 * traced coverage (a normalized convolution): untraced pixels neither receive nor contribute, and misses count with zero
 * confidence. Every weight varies continuously from one receiver to the next; taps past the screen edge clamp to it,
 * since dropping them, or weighting a partly traced footprint as a fully traced one, would step the weights between
 * neighbouring rows (banding). The gathered signals are the hits' own: the pixel's trace fade (roughness and minimum
 * reflectance) scales the result once, so neighbours with other fades neither raise nor lower it. The environment
 * fallback is added, weighted by the missing confidence.
 */
export function screenSpaceReflectionFilterWGSL(): WgslSource {
    return wgsl`${ssrCommonWGSL()}
@group(0)@binding(1)var ssrDepth:texture_depth_2d;
@group(0)@binding(2)var ssrNormals:texture_2d<f32>;
@group(0)@binding(3)var ssrRaw:texture_2d<f32>;
@group(0)@binding(4)var ssrLobe:texture_2d<f32>;
@group(0)@binding(5)var ssrReflectivity:texture_2d<f32>;
@group(0)@binding(6)var ssrEnvironment:texture_cube<f32>;
@group(0)@binding(7)var ssrEnvironmentSampler:sampler;
@group(0)@binding(8)var ssrSpread:texture_2d<f32>;
@group(0)@binding(9)var ssrFilterSampler:sampler;
fn ssrSurface(output:vec2i)->vec4f{
let c=ssrInputCoord(output);
let depth=textureLoad(ssrDepth,c,0);
let h=ssr.invProjection*vec4f((f32(c.x)+0.5)/ssr.dimensions.x*2-1,1-(f32(c.y)+0.5)/ssr.dimensions.y*2,depth,1);
return vec4f(h.xyz/h.w,depth);
}
fn ssrSurfaceNormal(output:vec2i)->vec3f{
let n=ssrNormalAt(ssrInputCoord(output)).xyz;
return n*inverseSqrt(max(dot(n,n),1e-12));
}
fn ssrLod(blur:f32)->f32{
return clamp(log2(max(blur,1e-6)*1.6),0,ssr.blur.w);
}
@fragment fn ssrFilterFragment(@builtin(position)position:vec4f)->@location(0)vec4f{
let c=vec2i(position.xy);
let environment=ssrEnvironmentRadiance(ssrInputCoord(c));
let lobe=textureLoad(ssrLobe,c,0);
if(lobe.x<0){return vec4f(environment,0);}
let dims=ssr.dimensions.zw;
let center=vec2f(c)+vec2f(0.5);
let own=vec2f(min(lobe.x,ssr.blur.z),min(lobe.y,min(lobe.x,ssr.blur.z)));
// The gather reaches the neighbours whose footprints reach this pixel. It follows their mean footprint, never this pixel's
// own (which jumps at hit/miss and near/far boundaries and stepped the result there): a coarse mean, then the mean at twice
// that scale, widened to the coarse one.
let coarse=textureSampleLevel(ssrSpread,ssrFilterSampler,center/dims,ssrLod(ssr.blur.z*0.125));
let near=textureSampleLevel(ssrSpread,ssrFilterSampler,center/dims,ssrLod(2*select(own.x,coarse.y/coarse.x,coarse.x>1e-3)));
let reach=select(own,max(near.yz/near.x,select(vec2f(0),coarse.yz/coarse.x,coarse.x>1e-3)),near.x>1e-3);
// A tap every 2 pixels up to ±2·reach (at most 6 per side, spaced wider beyond); the outermost pair fades in with the
// fractional count, so the taps change continuously with the reach.
let spacing=max(2.0,reach.x/3);
let count=2*reach.x/spacing;
let taps=select(i32(ceil(count)),0,reach.x<0.5);
let p=ssrSurface(c);
let n=ssrSurfaceNormal(c);
let tolerance=0.01*max(length(p.xyz),1e-6);
var sum=vec4f(0);
var total=0.0;
for(var k=-taps;k<=taps;k++){
let offset=f32(k)*spacing;
let q=clamp(center+lobe.zw*offset,vec2f(0.5),dims-0.5);
let blur=select(max(reach.y,spacing),own.y,k==0);
var w=saturate(count+1-f32(abs(k)));
if(k!=0){
let qi=vec2i(q);
let s=ssrSurface(qi);
if(s.w<=0){continue;}
w*=saturate(1-abs(dot(n,s.xyz-p.xyz))/tolerance)*pow(saturate(dot(n,ssrSurfaceNormal(qi))),8.0);
if(w<=0){continue;}
}
let uv=q/dims;
let lod=ssrLod(blur);
let spread=textureSampleLevel(ssrSpread,ssrFilterSampler,uv,lod);
if(spread.x<=1e-3){continue;}
let along=max(spread.y/spread.x,0.5);
let across=max(spread.z/spread.x,0.5);
w*=exp(-0.5*offset*offset/(along*along))/(along*max(across,blur));
sum+=textureSampleLevel(ssrRaw,ssrFilterSampler,uv,lod)*w;
total+=spread.x*w;
}
let filtered=select(vec4f(0),sum/total,total>0);
// The gathered hits are unfaded: apply this pixel's own trace fade once.
let fade=ssrTraceFade(textureLoad(ssrReflectivity,ssrInputCoord(c),0),dot(n,-ssrIncident(p.xyz)));
let confidence=clamp(filtered.a,0,1)*fade;
return vec4f(max(filtered.rgb,vec3f(0))*fade+environment*(1-confidence),confidence);
}`;
}
