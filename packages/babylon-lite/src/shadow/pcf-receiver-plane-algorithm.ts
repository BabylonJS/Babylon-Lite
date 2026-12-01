import type { ShadowAlgorithm } from "../shader/fragments/shadow-algorithms.js";
import { shadowAlgorithm as pcf } from "../shader/fragments/shadow-fragment-pcf.js";
import { wgsl, type WgslSource } from "../shader/wgsl.js";

function offsetVector(name: "u" | "v", component: "x" | "y"): WgslSource {
    return wgsl`let ${name} = vec3<f32>((3.0 - 2.0 * st.${component}) / uvw0.${component} - 2.0, (3.0 + st.${component}) / uvw1.${component}, st.${component} / uvw2.${component} + 2.0) * invMapSz;`;
}

/** The ordinary PCF tent kernel with a per-tap receiver-plane comparison depth. It owns its projection because the
 *  UV/depth derivatives must be taken in uniform control flow, before the shadow-frustum early return. */
function receiverPlaneShadowHelper(suffix: string): WgslSource {
    const taps: WgslSource[] = [];
    for (let row = 0; row < 3; row++) {
        for (let column = 0; column < 3; column++) {
            taps.push(
                wgsl`sh += uvw${column}.x * uvw${row}.y * textureSampleCompareLevel(shadowTex${suffix}, shadowComp${suffix}, base + vec2<f32>(u[${column}], v[${row}]), clamp(receiverBase+receiverU[${column}]+receiverV[${row}],minimumReceiverDepth,1.0));`
            );
        }
    }
    return wgsl`
fn computeShadowPCF${suffix}(posFromLight: vec4<f32>, depthMetric: f32, darkness: f32, mapSz: f32, invMapSz: f32) -> f32 {
let clipSpace = posFromLight.xyz / posFromLight.w;
let uv = vec2<f32>(0.5 * clipSpace.x + 0.5, 0.5 - 0.5 * clipSpace.y);
let receiverDx=dpdx(vec3f(uv,clipSpace.z));
let receiverDy=dpdy(vec3f(uv,clipSpace.z));
let determinant=receiverDx.x*receiverDy.y-receiverDx.y*receiverDy.x;
var receiverDepthGradient=vec2f(0.0);
if(abs(determinant)>1e-12){
receiverDepthGradient=vec2f(receiverDy.y*receiverDx.z-receiverDx.y*receiverDy.z,
receiverDx.x*receiverDy.z-receiverDy.x*receiverDx.z)/determinant;
}
if (depthMetric < 0.0 || depthMetric > 1.0 || uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) { return 1.0; }
let depthRef=clipSpace.z-1e-6;
let minimumReceiverDepth=clamp(depthRef-2.0*invMapSz,0.0,1.0);
var tc = uv * mapSz + 0.5;
let st = fract(tc);
let base = (floor(tc) - 0.5) * invMapSz;
let uvw0 = 4.0 - 3.0 * st;
let uvw1 = vec2<f32>(7.0);
let uvw2 = 1.0 + 3.0 * st;
${offsetVector("u", "x")}
${offsetVector("v", "y")}
let receiverBase=depthRef+dot(receiverDepthGradient,base-uv);
let fractionU=fract(u*mapSz);
let fractionV=fract(v*mapSz);
let receiverU=receiverDepthGradient.x*u+min(-receiverDepthGradient.x*fractionU,receiverDepthGradient.x*(vec3f(1.0)-fractionU))*invMapSz;
let receiverV=receiverDepthGradient.y*v+min(-receiverDepthGradient.y*fractionV,receiverDepthGradient.y*(vec3f(1.0)-fractionV))*invMapSz;
var sh = 0.0;
${taps.join("\n")}
sh /= 144.0;
return mix(darkness, 1.0, sh);
}`;
}

/** @internal The corrected receiver shared by every generator that opts in. */
export const pcfReceiverPlaneAlgorithm: ShadowAlgorithm = { ...pcf, shadowHelper: receiverPlaneShadowHelper };
