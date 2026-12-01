/** Tone-mapping-aware MSAA colour resolve task. See docs/lite/architecture/59-linear-scene-tasks.md. */
import type { EngineContext } from "../engine/engine.js";
import { SS } from "../engine/gpu-flags.js";
import { buildRenderTarget, createRenderTarget, disposeRenderTarget, type RenderTarget } from "../engine/render-target.js";
import type { SceneContext } from "../scene/scene-core.js";
import { wgsl } from "../shader/wgsl.js";
import { createDepthResolveTask } from "./depth-resolve-task.js";
import type { Task } from "./task.js";

/** Configuration for `createMsaaResolveTask`. */
export interface MsaaResolveTaskConfig {
    name?: string;
    /** Multisampled colour render target to resolve. */
    sourceTexture: RenderTarget;
    /** Also resolve the source's depth attachment (sample 0) into `depthTexture`. Default false. */
    depth?: boolean;
}

/** Resolves a multisampled colour target, and optionally its depth, into single-sample targets it owns. */
export interface MsaaResolveTask extends Task {
    readonly sourceTexture: RenderTarget;
    /** Single-sample colour, same format and size as the source. */
    readonly outputTexture: RenderTarget;
    /** Single-sample `depth32float` target holding the source depth (sample 0), or null. */
    readonly depthTexture: RenderTarget | null;
}

/** @internal Average the samples in a compressed space, then expand: keeps antialiased edges against very bright samples. */
export const MSAA_RESOLVE_WGSL = wgsl`@group(0)@binding(0)var s:texture_multisampled_2d<f32>;
@vertex fn vs(@builtin(vertex_index)i:u32)->@builtin(position) vec4f{var a=array<vec2f,3>(vec2f(-1,-3),vec2f(3,1),vec2f(-1,1));return vec4f(a[i],0,1);}
@fragment fn fs(@builtin(position) q:vec4f)->@location(0) vec4f{let x=vec2i(q.xy);let n=textureNumSamples(s);var t=vec4f(0);
for(var i=0u;i<n;i++){let c=textureLoad(s,x,i);t+=vec4f(c.rgb/(1.0+max(c.r,max(c.g,c.b))),c.a);}
t/=f32(n);
return vec4f(t.rgb/max(1.0-max(t.r,max(t.g,t.b)),1e-4),t.a);}`;

let cacheDevice: GPUDevice | null = null;
let cacheLayout: GPUBindGroupLayout | null = null;
let cachePipelines: Map<GPUTextureFormat, GPURenderPipeline> | null = null;

function getPipeline(device: GPUDevice, format: GPUTextureFormat): GPURenderPipeline {
    if (cacheDevice !== device) {
        cacheDevice = device;
        cacheLayout = device.createBindGroupLayout({
            label: "msaa-resolve",
            entries: [{ binding: 0, visibility: SS.FRAGMENT, texture: { sampleType: "unfilterable-float", multisampled: true } }],
        });
        cachePipelines = new Map();
    }
    let pipeline = cachePipelines!.get(format);
    if (!pipeline) {
        const module = device.createShaderModule({ label: "msaa-resolve", code: MSAA_RESOLVE_WGSL });
        pipeline = device.createRenderPipeline({
            label: `msaa-resolve-${format}`,
            layout: device.createPipelineLayout({ bindGroupLayouts: [cacheLayout!] }),
            vertex: { module, entryPoint: "vs" },
            fragment: { module, entryPoint: "fs", targets: [{ format }] },
            primitive: { topology: "triangle-list" },
        });
        cachePipelines!.set(format, pipeline);
    }
    return pipeline;
}

/**
 * Create a task that resolves a multisampled colour target, and optionally its depth, into single-sample targets
 * for post-process and screen-space tasks. The colour is averaged in a tone-mapped space, which suits linear HDR colour.
 * @param config - Source target, and whether to resolve its depth too.
 * @param engine - The owning engine.
 * @param scene - Optional owning scene.
 * @returns The resolve task; add it after the tasks that render into the source.
 */
export function createMsaaResolveTask(config: MsaaResolveTaskConfig, engine: EngineContext, scene?: SceneContext): MsaaResolveTask {
    const name = config.name ?? "msaa-resolve";
    const source = config.sourceTexture;
    const descriptor = source._descriptor;
    const format = descriptor.format;
    if (!format || (descriptor.samples ?? 1) < 2) {
        throw new Error(`MsaaResolveTask "${name}": sourceTexture must be a multisampled color render target.`);
    }
    if (config.depth && !descriptor.dFormat) {
        throw new Error(`MsaaResolveTask "${name}": sourceTexture has no depth attachment to resolve.`);
    }
    const outputTexture = createRenderTarget({ lbl: `${name}-color`, format, samples: 1, size: descriptor.size });
    // Depth only: a stencil aspect would need stencil load/store operations in the resolve pass, and nobody samples it.
    const depthTexture = config.depth ? createRenderTarget({ lbl: `${name}-depth`, dFormat: "depth32float", samples: 1, size: descriptor.size }) : null;
    const depthResolve = depthTexture ? createDepthResolveTask({ name: `${name}-depth`, sourceTexture: source, targetTexture: depthTexture }, engine, scene!) : null;
    const attachment: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, loadOp: "clear", storeOp: "store" };
    const passDescriptor: GPURenderPassDescriptor = { label: name, colorAttachments: [attachment] };
    let pipeline: GPURenderPipeline | null = null;
    let bindGroup: GPUBindGroup | null = null;
    let bound: GPUTexture | null = null;
    const bind = (): void => {
        if (!source._colorTexture || !source._colorView || !outputTexture._colorView) {
            throw new Error(`MsaaResolveTask "${name}": sourceTexture is not built.`);
        }
        pipeline = getPipeline(engine._device, format);
        bindGroup = engine._device.createBindGroup({ label: name, layout: cacheLayout!, entries: [{ binding: 0, resource: source._colorView }] });
        attachment.view = outputTexture._colorView;
        bound = source._colorTexture;
    };
    return {
        name,
        engine,
        scene,
        _passes: [],
        sourceTexture: source,
        outputTexture,
        depthTexture,
        record(): void {
            buildRenderTarget(outputTexture, engine);
            depthResolve?.record();
            bind();
        },
        execute(): number {
            if (bound !== source._colorTexture) {
                bind();
            }
            const pass = engine._currentEncoder.beginRenderPass(passDescriptor);
            pass.setPipeline(pipeline!);
            pass.setBindGroup(0, bindGroup!);
            pass.draw(3);
            pass.end();
            return 1 + (depthResolve?.execute?.() ?? 0);
        },
        dispose(): void {
            depthResolve?.dispose();
            disposeRenderTarget(outputTexture);
            disposeRenderTarget(depthTexture);
            pipeline = bindGroup = bound = null;
        },
    };
}
