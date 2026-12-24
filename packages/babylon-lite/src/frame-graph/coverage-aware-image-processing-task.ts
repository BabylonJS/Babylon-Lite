import { BU, SS } from "../engine/gpu-flags.js";
import type { EngineContext } from "../engine/engine.js";
import type { RenderTarget } from "../engine/render-target.js";
import { F32 } from "../engine/typed-arrays.js";
import type { SceneContext } from "../scene/scene-core.js";
import { wgsl } from "../shader/wgsl.js";
import type { Task } from "./task.js";

/** Configuration for an image-processing present that preserves the scene clear through rendered color coverage. */
export interface CoverageAwareImageProcessingTaskConfig {
    name?: string;
    /**
     * Single-sample color input. Where `coverageDepth` is clear, RGB must be alpha-weighted and alpha must contain accumulated source-over opacity;
     * zero alpha means no color draw contributed.
     */
    source: RenderTarget;
    /** Single-sample depth input matching `source`; depth covers opaque draws while source alpha covers color-only blended draws. */
    coverageDepth: RenderTarget;
}

interface CoverageAwareImageProcessingState {
    pipeline: GPURenderPipeline;
    bindGroup: GPUBindGroup;
    params: GPUBuffer;
}

function validateInputs(name: string, source: RenderTarget, coverageDepth: RenderTarget, output: RenderTarget): void {
    if ((source._descriptor.samples ?? 1) !== 1 || (coverageDepth._descriptor.samples ?? 1) !== 1 || (output._descriptor.samples ?? 1) !== 1) {
        throw new Error(`CoverageAwareImageProcessingTask "${name}": source, coverageDepth, and output must be single-sample.`);
    }
    const sourceFormat = source._descriptor.format;
    if (!sourceFormat || /depth|stencil|uint|sint/.test(sourceFormat)) {
        throw new Error(`CoverageAwareImageProcessingTask "${name}": source must be a sampleable color target.`);
    }
    const depthFormat = coverageDepth._descriptor.dFormat;
    if (!depthFormat?.startsWith("depth")) {
        throw new Error(`CoverageAwareImageProcessingTask "${name}": coverageDepth must be a depth target.`);
    }
    if (!source._colorTexture || !source._colorView || !coverageDepth._depthTexture || !coverageDepth._depthView || !output._colorView) {
        throw new Error(`CoverageAwareImageProcessingTask "${name}": source, coverageDepth, and output must be built before record().`);
    }
    if (
        source._width < 1 ||
        source._height < 1 ||
        source._width !== coverageDepth._width ||
        source._height !== coverageDepth._height ||
        source._width !== output._width ||
        source._height !== output._height
    ) {
        throw new Error(`CoverageAwareImageProcessingTask "${name}": source, coverageDepth, and output must have the same physical dimensions.`);
    }
}

/**
 * Create an image-processing present that returns the display-space scene clear wherever reverse depth and source alpha remain clear,
 * and composites color-only blended pixels over that clear after image processing. Depth-clear source pixels must use alpha-weighted RGB with accumulated
 * source-over opacity.
 */
export function createCoverageAwareImageProcessingTask(config: CoverageAwareImageProcessingTaskConfig, engine: EngineContext, scene: SceneContext): Task {
    let state: CoverageAwareImageProcessingState | null = null;
    const data = new F32(8);
    const name = config.name ?? "coverage-aware-image-processing";
    const task: Task = {
        name,
        engine,
        scene,
        _passes: [],
        record(): void {
            validateInputs(name, config.source, config.coverageDepth, engine.scRT);
            const color = config.source._colorTexture!;
            const depth = config.coverageDepth._depthTexture!;
            const device = engine._device;
            state?.params.destroy();
            const layout = device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: SS.FRAGMENT, buffer: { type: "uniform" } },
                    { binding: 1, visibility: SS.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
                    { binding: 2, visibility: SS.FRAGMENT, texture: { sampleType: "depth" } },
                ],
            });
            const module = device.createShaderModule({
                code: wgsl`struct P{e:f32,c:f32,t:f32,p:f32,clr:vec4f}
@group(0)@binding(0)var<uniform> p:P;
@group(0)@binding(1)var s:texture_2d<f32>;
@group(0)@binding(2)var d:texture_depth_2d;
@vertex fn vs(@builtin(vertex_index)i:u32)->@builtin(position) vec4f{var a=array<vec2f,3>(vec2f(-1,-3),vec2f(3,1),vec2f(-1,1));return vec4f(a[i],0,1);}
fn ip(r:vec4f)->vec4f{var c=r.rgb*p.e;
if(p.t>0.5){c=1.0-exp2(-1.590579*c);}
c=clamp(pow(max(c,vec3f(0)),vec3f(1/2.2)),vec3f(0),vec3f(1));
let h=c*c*(3.0-2.0*c);
if(p.c<1.0){c=mix(vec3f(0.5),c,p.c);}else{c=mix(c,h,p.c-1.0);}
return vec4f(max(c,vec3f(0)),r.a);}
@fragment fn fs(@builtin(position) q:vec4f)->@location(0) vec4f{let c=textureLoad(s,vec2i(q.xy),0);let z=textureLoad(d,vec2i(q.xy),0);if(z>0.0){return ip(c);}let a=clamp(c.a,0.0,1.0);if(a<=0.0){return p.clr;}let v=ip(vec4f(c.rgb/a,a));return vec4f(mix(p.clr.rgb,v.rgb,a),a+p.clr.a*(1.0-a));}`,
            });
            const pipeline = device.createRenderPipeline({
                layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
                vertex: { module, entryPoint: "vs" },
                fragment: { module, entryPoint: "fs", targets: [{ format: engine.format }] },
                primitive: { topology: "triangle-list" },
            });
            const params = device.createBuffer({ size: data.byteLength, usage: BU.UNIFORM | BU.COPY_DST });
            try {
                state = {
                    pipeline,
                    params,
                    bindGroup: device.createBindGroup({
                        layout,
                        entries: [
                            { binding: 0, resource: { buffer: params } },
                            { binding: 1, resource: color.createView() },
                            { binding: 2, resource: depth.createView({ aspect: "depth-only" }) },
                        ],
                    }),
                };
            } catch (error) {
                params.destroy();
                throw error;
            }
        },
        execute(): number {
            if (!state) {
                return 0;
            }
            const imageProcessing = scene.imageProcessing as { exposure: number; contrast: number; toneMappingEnabled: boolean | number };
            data[0] = imageProcessing.exposure;
            data[1] = imageProcessing.contrast;
            data[2] = imageProcessing.toneMappingEnabled === true ? 1 : 0;
            data[4] = scene.clearColor.r;
            data[5] = scene.clearColor.g;
            data[6] = scene.clearColor.b;
            data[7] = scene.clearColor.a;
            engine._device.queue.writeBuffer(state.params, 0, data);
            const pass = engine._currentEncoder.beginRenderPass({
                colorAttachments: [{ view: engine.scRT._colorView!, loadOp: "clear", storeOp: "store", clearValue: scene.clearColor }],
            });
            pass.setPipeline(state.pipeline);
            pass.setBindGroup(0, state.bindGroup);
            pass.draw(3);
            pass.end();
            return 1;
        },
        dispose(): void {
            state?.params.destroy();
            state = null;
            this._passes.length = 0;
        },
    };
    return task;
}
