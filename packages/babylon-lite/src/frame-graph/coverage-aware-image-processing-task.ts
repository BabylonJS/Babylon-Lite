import { BU, SS } from "../engine/gpu-flags.js";
import type { EngineContext } from "../engine/engine.js";
import type { RenderTarget } from "../engine/render-target.js";
import { F32 } from "../engine/typed-arrays.js";
import type { SceneContext } from "../scene/scene-core.js";
import { wgsl } from "../shader/wgsl.js";
import type { Task } from "./task.js";

/** Configuration for an image-processing present that preserves the scene clear outside rendered geometry. */
export interface CoverageAwareImageProcessingTaskConfig {
    name?: string;
    source: RenderTarget;
    coverageDepth: RenderTarget;
}

interface CoverageAwareImageProcessingState {
    pipeline: GPURenderPipeline;
    bindGroup: GPUBindGroup;
    params: GPUBuffer;
}

/**
 * Create an image-processing present that returns the display-space scene clear wherever reverse depth remains clear.
 * This lets linear offscreen chains process covered pixels without transforming the uncovered background.
 */
export function createCoverageAwareImageProcessingTask(config: CoverageAwareImageProcessingTaskConfig, engine: EngineContext, scene: SceneContext): Task {
    let state: CoverageAwareImageProcessingState | null = null;
    const data = new F32(8);
    const task: Task = {
        name: config.name ?? "coverage-aware-image-processing",
        engine,
        scene,
        _passes: [],
        record(): void {
            const color = config.source._colorTexture;
            const depth = config.coverageDepth._depthTexture;
            if (!color || !depth) {
                throw new Error("Coverage-aware image processing inputs must be recorded first");
            }
            const device = engine._device;
            state?.params.destroy();
            const layout = device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: SS.FRAGMENT, buffer: { type: "uniform" } },
                    { binding: 1, visibility: SS.FRAGMENT, texture: { sampleType: "float" } },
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
@fragment fn fs(@builtin(position) q:vec4f)->@location(0) vec4f{let z=textureLoad(d,vec2i(q.xy),0);if(z<=0.0){return p.clr;}return ip(textureLoad(s,vec2i(q.xy),0));}`,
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
                            { binding: 2, resource: depth.createView() },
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
