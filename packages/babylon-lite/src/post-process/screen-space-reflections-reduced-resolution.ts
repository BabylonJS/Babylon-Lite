import type { RenderTarget } from "../engine/render-target.js";
import { SS, TU } from "../engine/gpu-flags.js";
import { wgsl, type WgslSource } from "../shader/wgsl.js";
import { ssrCommonWGSL } from "./screen-space-reflection-wgsl.js";
import type { ScreenSpaceReflectionTask, SsrUpsampleInputs } from "./screen-space-reflections.js";

/** Settings returned by {@link enableScreenSpaceReflectionReducedResolution}. Mutable. */
export interface ScreenSpaceReflectionReducedResolutionSettings {
    /** Whether rays and the roughness filter run at the reduced resolution; false traces every pixel again. */
    enabled: boolean;
    /** Tracing resolution relative to the inputs, per axis: 0.5 (default) traces one ray per 2×2 pixels, 0.25 one per
     *  4×4 pixels. A quarter is for rough reflections, which it barely changes at about two thirds of the half-resolution
     *  cost; mirror reflections lose detail finer than four pixels. */
    scale: 0.5 | 0.25;
}

/**
 * @internal Upsample of reduced-resolution reflections to the full input grid. Each reduced texel holds the reflection traced from one input pixel (`ssrInputCoord`); a full-resolution reflective pixel blends the
 * four reduced texels around it with their bilinear weights, keeping those whose pixel lies on its plane (within 1% of its
 * view distance) and whose normal agrees with its own, so reflections neither leak across silhouettes nor onto other
 * surfaces. The plane comes from the depth buffer (on each axis the neighbour nearer in depth, so it does not span a
 * silhouette): shading normals bent by normal maps would reject texels of the same surface. Where none passes (curved
 * surfaces seen at grazing angles leave the tangent plane within a texel), the texels facing the same way blend by their
 * normal similarity alone; a pixel no reduced texel represents (a thin reflective feature between them) resolves to the
 * environment alone. Non-reflective pixels get zero, as in full-resolution output. Each pixel gets its own trace fade
 * (`ssrTraceFade`: roughness and minimum-reflectance fades) in place of its texels': a pixel the tracer would skip gets the
 * environment alone, texels traced from skipped pixels do not count, and where fades differ the texels' are divided out
 * before this pixel's is applied, so a uniform surface is not faded twice.
 */
export function screenSpaceReflectionUpsampleWGSL(): WgslSource {
    return wgsl`${ssrCommonWGSL()}
@group(0)@binding(1)var ssrDepth:texture_depth_2d;
@group(0)@binding(2)var ssrNormals:texture_2d<f32>;
@group(0)@binding(3)var ssrReflectivity:texture_2d<f32>;
@group(0)@binding(4)var ssrReduced:texture_2d<f32>;
@group(0)@binding(6)var ssrEnvironment:texture_cube<f32>;
@group(0)@binding(7)var ssrEnvironmentSampler:sampler;
fn ssrViewAt(coord:vec2i,depth:f32)->vec3f{
let h=ssr.invProjection*vec4f((f32(coord.x)+0.5)/ssr.dimensions.x*2-1,1-(f32(coord.y)+0.5)/ssr.dimensions.y*2,depth,1);
return h.xyz/h.w;
}
/** Surface tangent along o: the step to the neighbour nearer in depth (ignoring the background and the screen edge). */
fn ssrTangent(c:vec2i,o:vec2i,p:vec3f)->vec3f{
let last=vec2i(ssr.dimensions.xy)-1;
let a=clamp(c+o,vec2i(0),last);
let b=clamp(c-o,vec2i(0),last);
let da=textureLoad(ssrDepth,a,0);
let db=textureLoad(ssrDepth,b,0);
let ta=select(vec3f(1e30),ssrViewAt(a,da)-p,da>0&&any(a!=c));
let tb=select(vec3f(1e30),p-ssrViewAt(b,db),db>0&&any(b!=c));
return select(tb,ta,abs(ta.z)<=abs(tb.z));
}
@fragment fn ssrUpsampleFragment(@builtin(position)position:vec4f)->@location(0)vec4f{
let c=vec2i(position.xy);
let reflectivity=textureLoad(ssrReflectivity,c,0);
if(!ssrSpecular(reflectivity)){return vec4f(0);}
let depth=textureLoad(ssrDepth,c,0);
let normal=ssrNormalAt(c);
if(!ssrReflective(depth,normal,reflectivity)){return vec4f(0);}
let p=ssrViewAt(c,depth);
let n=normalize(normal.xyz);
// A pixel the full-resolution tracer would skip (rougher than maxRoughness, reflecting less than minReflectance) gets the
// environment alone, whatever its neighbours hit.
let fade=ssrTraceFade(reflectivity,dot(n,-ssrIncident(p)));
if(fade<=0){return vec4f(ssrEnvironmentRadiance(c),0);}
let g=cross(ssrTangent(c,vec2i(1,0),p),ssrTangent(c,vec2i(0,1),p));
let g2=dot(g,g);
let plane=select(n,g*inverseSqrt(g2),g2>1e-30&&g2<1e30);
let tolerance=0.01*max(length(p),1e-6);
let f=(vec2f(c)+vec2f(0.5))*ssr.dimensions.zw/ssr.dimensions.xy-vec2f(0.5);
let base=vec2i(floor(f));
let t=f-floor(f);
let last=vec2i(ssr.dimensions.zw)-1;
// Weighted sums of the texels, and of their weights alone (x) and times each texel's own fade (y).
var sum=vec4f(0);
var total=vec2f(0);
var facingSum=vec4f(0);
var facingTotal=vec2f(0);
for(var k=0;k<4;k++){
let o=vec2i(k&1,k>>1);
let q=clamp(base+o,vec2i(0),last);
let r=ssrInputCoord(q);
let rd=textureLoad(ssrDepth,r,0);
let rn=ssrNormalAt(r);
let rr=textureLoad(ssrReflectivity,r,0);
if(!ssrReflective(rd,rn,rr)){continue;}
let rp=ssrViewAt(r,rd);
let rnn=normalize(rn.xyz);
// A texel traced from a pixel the tracer skipped holds that pixel's environment, not a reflection of this surface.
let tapFade=ssrTraceFade(rr,dot(rnn,-ssrIncident(rp)));
if(tapFade<=0){continue;}
// A floor keeps a little weight so a texel on this pixel's surface still counts where the bilinear weight vanishes.
let bilinear=max(select(1-t.x,t.x,o.x==1)*select(1-t.y,t.y,o.y==1),1e-3);
let distance=abs(dot(plane,rp-p))/tolerance;
let facing=dot(n,rnn);
let value=textureLoad(ssrReduced,q,0);
let w=bilinear*saturate(1-distance)*pow(saturate(facing),8.0);
sum+=value*w;
total+=vec2f(w,w*tapFade);
let similar=bilinear*pow(saturate(facing*2-1),8.0);
facingSum+=value*similar;
facingTotal+=vec2f(similar,similar*tapFade);
}
var blended=sum;
var weights=total;
if(weights.x<=0){
blended=facingSum;
weights=facingTotal;
}
if(weights.x<=0){return vec4f(ssrEnvironmentRadiance(c),0);}
// Unfaded texels around an unfaded pixel: the blend is already its reflection.
if(fade>=1&&weights.y>=weights.x){return blended/weights.x;}
// Otherwise apply this pixel's fade instead of the texels' own: each texel is hit·c·tapFade plus the environment weighted
// by one minus its confidence (this pixel's environment stands for its neighbours' on the same surface), so dividing the
// environment-free sums by the fade-weighted total gives the unfaded hit and confidence, faded here as the tracer would.
let environment=ssrEnvironmentRadiance(c);
let confidence=min(blended.a/weights.y,1);
let hit=max(blended.rgb-environment*(weights.x-blended.a),vec3f(0))/weights.y;
let faded=fade*confidence;
return vec4f(fade*hit+environment*(1-faded),faded);
}`;
}

let _settings: WeakMap<ScreenSpaceReflectionTask, ScreenSpaceReflectionReducedResolutionSettings> | null = null;

/**
 * Opt into reduced-resolution screen-space reflections, half by default: the task traces one ray per 2×2 pixels (each from
 * one of their input pixels; one per 4×4 at scale 0.25) and runs its roughness filter at that size, then a plane- and
 * normal-aware upsample writes its full-resolution output, so reflections stay on their own surface. Half is about two to
 * five times faster than full resolution depending on the scene (fewer rays, smaller filter chains, one full-resolution
 * pass); rough reflections are nearly unchanged, while mirror reflections lose detail finer than two pixels. Returns the
 * same mutable settings when called again for the task.
 */
export function enableScreenSpaceReflectionReducedResolution(task: ScreenSpaceReflectionTask): ScreenSpaceReflectionReducedResolutionSettings {
    const settings = (_settings ??= new WeakMap());
    const existing = settings.get(task);
    if (existing) {
        return existing;
    }
    if (task._resolution) {
        throw new Error(`"${task.name}": an SSR resolution adapter is already installed.`);
    }
    const state: ScreenSpaceReflectionReducedResolutionSettings = { enabled: true, scale: 0.5 };
    let reduced: GPUTexture | null = null;
    let reducedView: GPUTextureView | null = null;
    let device: GPUDevice | null = null;
    let layout: GPUBindGroupLayout | null = null;
    let pipeline: GPURenderPipeline | null = null;
    let group: GPUBindGroup | null = null;
    let groupView: GPUTextureView | null = null;
    let version = -1;
    const attachment: GPURenderPassColorAttachment = { view: undefined!, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } };
    const pass: GPURenderPassDescriptor = { label: `${task.name}-upsample`, colorAttachments: [attachment] };
    const releaseTarget = (): void => {
        reduced?.destroy();
        reduced = reducedView = null;
    };
    const dispose = (): void => {
        releaseTarget();
        device = layout = pipeline = group = groupView = null;
        version = -1;
    };
    task._resolution = {
        _scale(): number {
            if (!state.enabled) {
                releaseTarget();
                return 1;
            }
            if (state.scale !== 0.5 && state.scale !== 0.25) {
                throw new Error(`"${task.name}": the reduced SSR resolution scale must be 0.5 or 0.25.`);
            }
            return state.scale;
        },
        _target(gpu: GPUDevice, width: number, height: number): GPUTextureView {
            if (gpu !== device) {
                dispose();
                device = gpu;
            }
            if (!reduced || reduced.width !== width || reduced.height !== height) {
                releaseTarget();
                reduced = gpu.createTexture({
                    label: `${task.name}-reduced`,
                    size: { width, height },
                    format: "rgba16float",
                    usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING,
                });
                reducedView = reduced.createView();
            }
            return reducedView!;
        },
        _upsample(encoder: GPUCommandEncoder, gpu: GPUDevice, inputs: SsrUpsampleInputs, output: RenderTarget): number {
            if (!pipeline) {
                const unfilterable = { sampleType: "unfilterable-float" } as const;
                layout = gpu.createBindGroupLayout({
                    entries: [
                        { binding: 0, visibility: SS.FRAGMENT, buffer: { type: "uniform" } },
                        { binding: 1, visibility: SS.FRAGMENT, texture: { sampleType: "depth" } },
                        { binding: 2, visibility: SS.FRAGMENT, texture: unfilterable },
                        { binding: 3, visibility: SS.FRAGMENT, texture: unfilterable },
                        { binding: 4, visibility: SS.FRAGMENT, texture: unfilterable },
                        { binding: 6, visibility: SS.FRAGMENT, texture: { sampleType: "float", viewDimension: "cube" } },
                        { binding: 7, visibility: SS.FRAGMENT, sampler: { type: "filtering" } },
                    ],
                });
                const module = gpu.createShaderModule({ label: `${task.name}-upsample`, code: screenSpaceReflectionUpsampleWGSL() });
                pipeline = gpu.createRenderPipeline({
                    label: `${task.name}-upsample`,
                    layout: gpu.createPipelineLayout({ bindGroupLayouts: [layout] }),
                    vertex: { module, entryPoint: "ssrVertex" },
                    fragment: { module, entryPoint: "ssrUpsampleFragment", targets: [{ format: "rgba16float" }] },
                    primitive: { topology: "triangle-list" },
                });
            }
            if (!group || version !== inputs.version || groupView !== reducedView) {
                group = gpu.createBindGroup({
                    label: `${task.name}-upsample`,
                    layout: layout!,
                    entries: [
                        { binding: 0, resource: { buffer: inputs.uniform } },
                        { binding: 1, resource: inputs.depth },
                        { binding: 2, resource: inputs.normal.createView() },
                        { binding: 3, resource: inputs.reflectivity.createView() },
                        { binding: 4, resource: reducedView! },
                        { binding: 6, resource: inputs.environment },
                        { binding: 7, resource: inputs.environmentSampler },
                    ],
                });
                version = inputs.version;
                groupView = reducedView;
            }
            attachment.view = output._colorView!;
            const upsample = encoder.beginRenderPass(pass);
            upsample.setPipeline(pipeline);
            upsample.setBindGroup(0, group);
            upsample.draw(3);
            upsample.end();
            return 1;
        },
        _dispose: dispose,
    };
    settings.set(task, state);
    return state;
}
