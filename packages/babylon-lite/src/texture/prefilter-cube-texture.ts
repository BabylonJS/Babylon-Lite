/** GGX prefiltering of a loaded cube texture, for roughness-dependent environment reflections. */
import { releaseGPUTexture } from "../resource/gpu-texture-release.js";
import type { EngineContext } from "../engine/engine.js";
import { TU } from "../engine/gpu-flags.js";
import { F32 } from "../engine/typed-arrays.js";
import { getTrilinearSampler } from "../resource/samplers.js";
import { createUniformBuffer } from "../resource/uniform-buffer.js";
import { wgsl } from "../shader/wgsl.js";
import type { CubeTexture } from "./cube-texture.js";
import { mipLevelCount } from "./mip-count.js";

/** Babylon.js's mapping between GGX alpha and prefiltered cube LOD: `lod = log2(size·α)·scale`. */
export const PREFILTER_LOD_GENERATION_SCALE = 0.8;

let _extraUsage = 0;
/** @internal Let opt-in local probe arrays copy environments: cubes prefiltered afterwards get COPY_SRC. */
export function _enablePrefilteredCubeCopySource(): void {
    _extraUsage = TU.COPY_SRC;
}

/**
 * One output mip per dispatch. Texels are addressed in the WebGPU cube-face convention, so any cube the hardware samples
 * correctly prefilters correctly. Each texel importance-samples the GGX lobe with N = V = R and reads the source mip
 * whose texel solid angle matches each sample's share of the lobe (filtered importance sampling); mip 0 is a copy.
 * Radiance is linearized before filtering when the faces are gamma-encoded.
 */
const PREFILTER_WGSL = wgsl`struct Params{size:f32,sourceSize:f32,sourceLods:f32,alpha:f32,gamma:f32,samples:f32}
@group(0)@binding(0)var source:texture_cube<f32>;
@group(0)@binding(1)var sourceSampler:sampler;
@group(0)@binding(2)var prefiltered:texture_storage_2d_array<rgba16float,write>;
@group(0)@binding(3)var<uniform> params:Params;
const PI=3.14159265359;
fn faceDirection(face:u32,uv:vec2f)->vec3f{
let s=uv.x*2-1;
let t=uv.y*2-1;
switch face{
case 0u:{return normalize(vec3f(1,-t,-s));}
case 1u:{return normalize(vec3f(-1,-t,s));}
case 2u:{return normalize(vec3f(s,1,t));}
case 3u:{return normalize(vec3f(s,-1,-t));}
case 4u:{return normalize(vec3f(s,-t,1));}
default:{return normalize(vec3f(-s,-t,-1));}
}
}
fn radiance(direction:vec3f,lod:f32)->vec3f{
return pow(max(textureSampleLevel(source,sourceSampler,direction,lod).rgb,vec3f(0)),vec3f(params.gamma));
}
@compute @workgroup_size(8,8,1)
fn prefilterMain(@builtin(global_invocation_id)id:vec3u){
let size=u32(params.size);
if(id.x>=size||id.y>=size||id.z>=6u){return;}
let n=faceDirection(id.z,(vec2f(id.xy)+0.5)/params.size);
if(params.alpha<=0){
textureStore(prefiltered,vec2i(id.xy),i32(id.z),vec4f(radiance(n,0),1));
return;
}
let up=select(vec3f(1,0,0),vec3f(0,0,1),abs(n.z)<0.999);
let tangentX=normalize(cross(up,n));
let tangentY=cross(n,tangentX);
let a2=params.alpha*params.alpha;
let texelSolidAngle=4*PI/(6*params.sourceSize*params.sourceSize);
var sum=vec3f(0);
var weight=0.0;
for(var i=0u;i<u32(params.samples);i++){
let phi=2*PI*f32(i)/params.samples;
let xi=f32(reverseBits(i))*2.3283064365386963e-10;
let cosTheta=sqrt((1-xi)/(1+(a2-1)*xi));
let sinTheta=sqrt(1-cosTheta*cosTheta);
let h=tangentX*(cos(phi)*sinTheta)+tangentY*(sin(phi)*sinTheta)+n*cosTheta;
let l=2*cosTheta*h-n;
let nDotL=dot(n,l);
if(nDotL>0){
let d=cosTheta*cosTheta*(a2-1)+1;
let pdf=a2/(PI*d*d)*0.25;
let lod=clamp(0.5*log2(1/(params.samples*pdf*texelSolidAngle))+1,0,params.sourceLods);
sum+=radiance(l,lod)*nDotL;
weight+=nDotL;
}
}
textureStore(prefiltered,vec2i(id.xy),i32(id.z),vec4f(sum/max(weight,1e-6),1));
}`;

/** Options of {@link prefilterCubeTexture}. */
export interface PrefilterCubeTextureOptions {
    /** Whether the faces hold gamma-encoded colors (8-bit images), decoded with gamma 2.2 like Babylon.js before
     *  filtering. Default true. */
    gammaSpace?: boolean;
}

/** Convolve `cube` with the GGX lobe into a new linear rgba16float cube of the same size with a full mip chain: mip
 *  `m` holds GGX α = min(2^(m/0.8) / size, 1), Babylon.js's LOD mapping (scale 0.8), and mip 0 a copy (exact when the
 *  source is linear rgba16float with COPY_SRC usage). Pass it where a prefiltered environment is expected, e.g.
 *  `createScreenSpaceReflectionTask`'s `environment`. Sparse samples read the source's mips, so a mipmapped cube such as
 *  `loadCubeTexture` returns filters best; a source without mips takes twice the samples. The work is queued
 *  immediately; the source may be destroyed once this returns. */
export function prefilterCubeTexture(cube: CubeTexture, options?: PrefilterCubeTextureOptions): CubeTexture;
/** @deprecated Use prefilterCubeTexture(cube, ...) instead. */
export function prefilterCubeTexture(engine: EngineContext, cube: CubeTexture, options?: PrefilterCubeTextureOptions): CubeTexture;
export function prefilterCubeTexture(
    engineOrReceiver: EngineContext | CubeTexture,
    second?: CubeTexture | PrefilterCubeTextureOptions,
    third?: PrefilterCubeTextureOptions
): CubeTexture {
    const legacy = "_device" in engineOrReceiver;
    const cube = (legacy ? second : engineOrReceiver) as CubeTexture;
    const engine = legacy ? engineOrReceiver : cube._engine!;
    const options = (legacy ? third : second) as PrefilterCubeTextureOptions | undefined;
    const device = engine._device;
    const source = cube._texture;
    const size = source.width;
    const mips = mipLevelCount(size, size);
    const texture = device.createTexture({
        label: "prefiltered-cube",
        size: { width: size, height: size, depthOrArrayLayers: 6 },
        mipLevelCount: mips,
        format: "rgba16float",
        usage: TU.TEXTURE_BINDING | TU.STORAGE_BINDING | TU.COPY_DST | _extraUsage,
    });
    const pipeline = device.createComputePipeline({
        label: "prefilter-cube",
        layout: "auto",
        compute: { module: device.createShaderModule({ label: "prefilter-cube", code: PREFILTER_WGSL }), entryPoint: "prefilterMain" },
    });
    const sourceView = cube._view;
    const sampler = getTrilinearSampler(engine);
    const gamma = options?.gammaSpace === false ? 1 : 2.2;
    const samples = source.mipLevelCount > 1 ? 512 : 1024;
    const encoder = device.createCommandEncoder({ label: "prefilter-cube" });
    const copy = gamma === 1 && source.format === texture.format && (source.usage & TU.COPY_SRC) !== 0;
    if (copy) {
        encoder.copyTextureToTexture({ texture: source }, { texture }, { width: size, height: size, depthOrArrayLayers: 6 });
    }
    const buffers: GPUBuffer[] = [];
    for (let mip = copy ? 1 : 0; mip < mips; mip++) {
        const mipSize = Math.max(1, size >> mip);
        const alpha = mip === 0 ? 0 : Math.min(2 ** (mip / PREFILTER_LOD_GENERATION_SCALE) / size, 1);
        const params = createUniformBuffer(engine, new F32([mipSize, size, source.mipLevelCount - 1, alpha, gamma, samples]), "prefilter-cube");
        buffers.push(params);
        const pass = encoder.beginComputePass({ label: "prefilter-cube" });
        pass.setPipeline(pipeline);
        pass.setBindGroup(
            0,
            device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: sourceView },
                    { binding: 1, resource: sampler },
                    { binding: 2, resource: texture.createView({ dimension: "2d-array", baseMipLevel: mip, mipLevelCount: 1 }) },
                    { binding: 3, resource: { buffer: params } },
                ],
            })
        );
        pass.dispatchWorkgroups(Math.ceil(mipSize / 8), Math.ceil(mipSize / 8), 6);
        pass.end();
    }
    device.queue.submit([encoder.finish()]);
    // Submitted work keeps its buffers alive.
    for (const buffer of buffers) {
        buffer.destroy();
    }
    return {
        _texture: texture,
        _engine: engine,
        _view: texture.createView({ dimension: "cube" }),
        _sampler: sampler,
    } as CubeTexture;
}

/** Release the GPU memory of a cube returned by {@link prefilterCubeTexture}, once nothing renders with it (e.g. after
 *  replacing an SSR task's `environment`). Never pass a `loadCubeTexture` result: those are cached and shared. */
export function disposePrefilteredCubeTexture(cube: CubeTexture): void {
    releaseGPUTexture(cube._texture);
}
