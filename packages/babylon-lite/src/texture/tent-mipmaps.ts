import { SS } from "../engine/gpu-flags.js";
import type { EngineContext } from "../engine/engine.js";
import { getBilinearSampler } from "../resource/samplers.js";
import { wgsl } from "../shader/wgsl.js";
import type { PreparedMipmapLevel } from "./mipmap-preparation.js";

/** Downsampling kernel of a generated mip chain. The default (no filter) is the 2×2 box of one bilinear tap per texel. */
export interface MipmapFilter {
    /** @internal Prebuilds the views, bind groups and pass descriptors of the mip levels after 0. */
    _prepare(engine: EngineContext, texture: GPUTexture, face?: number): PreparedMipmapLevel[];
}

// Four bilinear taps 0.75 source texels from the destination texel centre: the separable binomial [1 3 3 1] / 8. `fsPair`
// downsamples two same-sized chains in one pass.
const TENT_SHADER = wgsl`@group(0)@binding(0)var t:texture_2d<f32>;@group(0)@binding(1)var s:sampler;@group(0)@binding(2)var t2:texture_2d<f32>;
struct V{@builtin(position)p:vec4f,@location(0)u:vec2f};
@vertex fn vs(@builtin(vertex_index)i:u32)->V{let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i];return V(vec4f(p,0,1),p*vec2f(.5,-.5)+.5);}
fn tent(t:texture_2d<f32>,u:vec2f,d:vec2f)->vec4f{return(textureSample(t,s,u-d)+textureSample(t,s,u+vec2f(d.x,-d.y))+textureSample(t,s,u+vec2f(-d.x,d.y))+textureSample(t,s,u+d))*.25;}
@fragment fn fs(v:V)->@location(0)vec4f{return tent(t,v.u,.75/vec2f(textureDimensions(t)));}
struct P{@location(0)a:vec4f,@location(1)b:vec4f};
@fragment fn fsPair(v:V)->P{let d=.75/vec2f(textureDimensions(t));return P(tent(t,v.u,d),tent(t2,v.u,d));}`;

let pipelines: Map<string, GPURenderPipeline> | null = null;
let shaderModule: GPUShaderModule | null = null;
let bindGroupLayouts: GPUBindGroupLayout[] | null = null;
let cachedDevice: GPUDevice | null = null;

/** The pipeline and bind group layout that downsample one chain per format (one or two chains). */
function getPipeline(engine: EngineContext, formats: readonly GPUTextureFormat[]): { pipeline: GPURenderPipeline; layout: GPUBindGroupLayout } {
    const device = engine._device;
    if (device !== cachedDevice) {
        pipelines = null;
        shaderModule = null;
        bindGroupLayouts = null;
        cachedDevice = device;
    }
    shaderModule ??= device.createShaderModule({ label: "tent-mipmaps", code: TENT_SHADER });
    const texture = { visibility: SS.FRAGMENT, texture: { sampleType: "float" } } as const;
    bindGroupLayouts ??= [
        device.createBindGroupLayout({
            entries: [
                { binding: 0, ...texture },
                { binding: 1, visibility: SS.FRAGMENT, sampler: {} },
            ],
        }),
        device.createBindGroupLayout({
            entries: [
                { binding: 0, ...texture },
                { binding: 1, visibility: SS.FRAGMENT, sampler: {} },
                { binding: 2, ...texture },
            ],
        }),
    ];
    const layout = bindGroupLayouts[formats.length - 1]!;
    const cache = (pipelines ??= new Map());
    const key = formats.join();
    let pipeline = cache.get(key);
    if (!pipeline) {
        pipeline = device.createRenderPipeline({
            label: "tent-mipmaps",
            layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            vertex: { module: shaderModule, entryPoint: "vs" },
            fragment: { module: shaderModule, entryPoint: formats.length > 1 ? "fsPair" : "fs", targets: formats.map((format) => ({ format })) },
            primitive: { topology: "triangle-list" },
        });
        cache.set(key, pipeline);
    }
    return { pipeline, layout };
}

function prepareTentLevels(engine: EngineContext, textures: readonly GPUTexture[], face?: number): PreparedMipmapLevel[] {
    const first = textures[0]!;
    if (first.mipLevelCount <= 1) {
        return [];
    }
    const device = engine._device;
    const { pipeline, layout } = getPipeline(
        engine,
        textures.map((texture) => texture.format)
    );
    const sampler = getBilinearSampler(engine);
    const viewOptions = face === undefined ? {} : { dimension: "2d" as const, baseArrayLayer: face, arrayLayerCount: 1 };
    const level = (texture: GPUTexture, mip: number): GPUTextureView => texture.createView({ baseMipLevel: mip, mipLevelCount: 1, ...viewOptions });
    const prepared: PreparedMipmapLevel[] = [];
    for (let mip = 1; mip < first.mipLevelCount; mip++) {
        const entries: GPUBindGroupEntry[] = [
            { binding: 0, resource: level(first, mip - 1) },
            { binding: 1, resource: sampler },
        ];
        if (textures[1]) {
            entries.push({ binding: 2, resource: level(textures[1], mip - 1) });
        }
        prepared.push({
            pipeline,
            bindGroup: device.createBindGroup({ layout, entries }),
            descriptor: {
                colorAttachments: textures.map((texture) => ({
                    view: level(texture, mip),
                    loadOp: "clear",
                    storeOp: "store",
                    clearValue: { r: 0, g: 0, b: 0, a: 0 },
                })),
            },
        });
    }
    return prepared;
}

/**
 * Prebuilds a mip chain downsampled by the separable binomial [1 3 3 1] / 8 (four bilinear taps per texel) instead of the
 * 2×2 box. Box levels keep hard edges within one texel, so a level read between texels shows its grid, and content moving
 * by a pixel changes coarse levels abruptly: reflections or blurs read from coarse levels shimmer under camera motion. The
 * binomial kernel attenuates the frequencies a level cannot hold before decimating; reads stay continuous as content moves.
 * Read with trilinear filtering, level `lod` blurs by about σ = 0.62·2^lod level-0 texels (the box chain: 0.5·2^lod).
 * Record with `recordPreparedMipmaps`.
 */
export function prepareTentMipmaps(engine: EngineContext, texture: GPUTexture, face?: number): PreparedMipmapLevel[] {
    return prepareTentLevels(engine, [texture], face);
}

/** @internal Like `prepareTentMipmaps` for two textures of the same size and mip count, downsampled together: one pass
 *  per level writes both. */
export function prepareTentMipmapPair(engine: EngineContext, first: GPUTexture, second: GPUTexture): PreparedMipmapLevel[] {
    return prepareTentLevels(engine, [first, second]);
}

/** Binomial [1 3 3 1] / 8 mip downsampling (`prepareTentMipmaps`) for `createGenerateMipMapsTask`'s `filter`: mip chains that
 *  stay stable under camera motion when coarse levels are read, e.g. by rough screen-space reflections. */
export const tentMipmapFilter: MipmapFilter = { _prepare: prepareTentMipmaps };
