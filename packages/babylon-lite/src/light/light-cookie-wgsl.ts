import { wgsl, type WgslSource } from "../shader/wgsl.js";

/** @internal Maximum cookies per scene (fixed uniform array length). */
export const LIGHT_COOKIE_MAX = 64;
/** @internal Light-UBO indices addressable by the cookie range table (four per `vec4u`). */
export const LIGHT_COOKIE_MAX_LIGHTS = 64;
/** @internal Side of every texture-array layer, in texels. */
export const LIGHT_COOKIE_RESOLUTION = 512;
/** @internal Floats per packed cookie (five `vec4f`). */
export const LIGHT_COOKIE_FLOATS = 20;
/** @internal Uniform bytes: range table plus the fixed cookie array. */
export const LIGHT_COOKIE_UBO_BYTES = LIGHT_COOKIE_MAX_LIGHTS * 4 + LIGHT_COOKIE_MAX * LIGHT_COOKIE_FLOATS * 4;

/** Struct declarations and the range lookup shared by surfaces and fog. */
function lightCookieCommonWgsl(): WgslSource {
    return wgsl`struct LightCookie{origin:vec4f,u:vec4f,v:vec4f,n:vec4f,color:vec4f,};
struct lightCookiesUniforms{ranges:array<vec4u,${LIGHT_COOKIE_MAX_LIGHTS / 4}>,cookies:array<LightCookie,${LIGHT_COOKIE_MAX}>,};
fn lightCookieRange(index:u32)->vec2u{
if(index>=${LIGHT_COOKIE_MAX_LIGHTS}u){return vec2u(0u);}
let packed=lightCookies.ranges[index>>2u][index&3u];
return vec2u(packed&65535u,packed>>16u);
}`;
}

/** Loop over a light's cookies; `sample` multiplies `tint` once the crossing `uv`, `t`, `s` and `denom` are known.
 *  The segment P + d·t, t in (0, tMax), must cross the rectangle; `s` scales the P→crossing Jacobian. */
function lightCookieLoop(directional: string, sample: WgslSource): WgslSource {
    return wgsl`for(var i=range.x;i<range.x+range.y;i++){
let c=lightCookies.cookies[i];
let denom=dot(d,c.n.xyz);
if(denom==0.0){continue;}
let t=dot(c.origin.xyz-P,c.n.xyz)/denom;
if(t<=0.0||t>=tMax){continue;}
let h=P+d*t-c.origin.xyz;
let uv=vec2f(dot(h,c.u.xyz),dot(h,c.v.xyz));
if(max(abs(uv.x),abs(uv.y))>1.0){continue;}
let s=select(1.0-t,1.0,${directional});
${sample}
}`;
}

/** @internal Fragment-stage helpers: `lightCookieTint(index, vLightData, P, dpdx(P), dpdy(P))`. */
export function lightCookieSurfaceWgsl(): WgslSource {
    return wgsl`${lightCookieCommonWgsl()}
fn lightCookieTint(index:u32,data:vec4f,P:vec3f,dx:vec3f,dy:vec3f)->vec3f{
var tint=vec3f(1.0);
let range=lightCookieRange(index);
if(range.y==0u){return tint;}
let directional=data.w==1.0;
let d=select(data.xyz-P,-normalize(data.xyz),directional);
let tMax=select(1.0,3.0e38,directional);
let k=vec2f(0.5,-0.5);
${lightCookieLoop(
    "directional",
    wgsl`let gx=s*(dx-d*(dot(dx,c.n.xyz)/denom));
let gy=s*(dy-d*(dot(dy,c.n.xyz)/denom));
tint*=textureSampleGrad(lightCookieTexture,lightCookieSampler,uv*k+0.5,i32(c.origin.w),vec2f(dot(gx,c.u.xyz),dot(gx,c.v.xyz))*k,vec2f(dot(gy,c.u.xyz),dot(gy,c.v.xyz))*k).rgb*c.color.rgb;`
)}
return tint;
}`;
}

/** @internal Compute-stage bindings and `lightCookieFog(index, P, d, tMax, footprint)` for fog in-scattering. */
export function lightCookieFogWgsl(binding: number, group = 0): WgslSource {
    return wgsl`@group(${group})@binding(${binding})var<uniform> lightCookies:lightCookiesUniforms;
@group(${group})@binding(${binding + 1})var lightCookieTexture:texture_2d_array<f32>;
@group(${group})@binding(${binding + 2})var lightCookieSampler:sampler;
${lightCookieCommonWgsl()}
fn lightCookieFog(index:u32,P:vec3f,d:vec3f,tMax:f32,footprint:f32)->vec3f{
var tint=vec3f(1.0);
let range=lightCookieRange(index);
${lightCookieLoop(
    "tMax>2.0",
    wgsl`tint*=textureSampleLevel(lightCookieTexture,lightCookieSampler,uv*vec2f(0.5,-0.5)+0.5,i32(c.origin.w),log2(max(footprint*s*c.u.w,1.0))).rgb*c.color.rgb;`
)}
return tint;
}`;
}

const MULTI_ALIAS = /let\s+lightColor\s*=\s*pl0\.specColor\s*;/g;
const MULTI_LOOP = /let\s+sf\s*=\s*shadowFactors\[\s*lightIndex\s*\]\s*;/g;
const SINGLE = /let\s+lightColor\s*=\s*entry\.vLightDiffuse\.rgb\s*;/g;
const GRADIENTS = "input.worldPos,lightCookieDx,lightCookieDy";

function count(source: string, pattern: RegExp): number {
    return source.match(pattern)?.length ?? 0;
}

/** @internal Route each PBR direct light through its cookie tint. Light-free shaders are returned unchanged. */
export function patchLightCookiePbrWgsl(source: string): string {
    const alias = count(source, MULTI_ALIAS);
    const loop = count(source, MULTI_LOOP);
    const single = count(source, SINGLE);
    if (alias === 1 && loop === 1 && single === 0) {
        return source
            .replace(MULTI_ALIAS, `let lightCookie0=lightCookieTint(lightIndex0,entry0.vLightData,${GRADIENTS});let lightColor=pl0.specColor*lightCookie0;`)
            .replace(
                MULTI_LOOP,
                `var lightCookie=lightCookie0;if(li!=0u){lightCookie=lightCookieTint(lightIndex,lights.lights[lightIndex].vLightData,${GRADIENTS});}let sf=shadowFactors[lightIndex]*lightCookie;`
            );
    }
    if (alias === 0 && loop === 0 && single === 1) {
        return source.replace(SINGLE, `let lightColor=entry.vLightDiffuse.rgb*lightCookieTint(mli(0u),entry.vLightData,${GRADIENTS});`);
    }
    if (alias === 0 && loop === 0 && single === 0 && !/\blights\.lights\[/.test(source)) {
        return source;
    }
    throw new Error(`Light cookies could not patch the PBR light block (alias ${alias}, loop ${loop}, single ${single}).`);
}
