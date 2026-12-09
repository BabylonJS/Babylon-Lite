import { buildRenderTarget, type RenderTarget } from "../engine/render-target.js";
import type { SurfaceContext } from "../engine/surface.js";
import { getBilinearSampler } from "../resource/samplers.js";
import { _getOrCreateCopyPipeline, _resetCopyPipelineCache } from "./copy-to-texture-task.js";
import type { Task } from "./task.js";

/** Blits one source to the current swapchain view of its destination surface. */
export interface PresentRenderTargetTask extends Task {
    /** Borrowed source; the producing task must build it before presentation. */
    readonly sourceTexture: RenderTarget;
    /** Destination surface's swapchain render target. */
    readonly outputTexture: RenderTarget;
}

/**
 * Create the frame-graph equivalent of lite-gl `presentRenderTarget`: a whole-output blit
 * from a borrowed offscreen render target to the surface's current swapchain view.
 * Add the task after the producers in a graph for the supplied surface. This only records
 * into the graph's frame, not an immediate submission. Use a float-sampleable color source;
 * single-sample sources must be filterable. The task overwrites the canvas contents and
 * rebinds automatically if the source's view was replaced by a resize. The source
 * and destination must belong to the same engine.
 */
export function presentRenderTarget(surface: SurfaceContext, rt: RenderTarget): PresentRenderTargetTask {
    const engine = surface.engine;
    function assertSourceEngine(): void {
        if (rt._engine && rt._engine !== engine) {
            throw new Error("presentRenderTarget: source render target belongs to another engine.");
        }
    }
    assertSourceEngine();
    if (engine.scRT === rt || engine.surfaces?.some((candidate) => candidate.scRT === rt)) {
        throw new Error("presentRenderTarget: expected an offscreen render target on the surface's engine.");
    }
    const name = "present-render-target";
    const attachment: GPURenderPassColorAttachment = { view: null!, loadOp: "clear", clearValue: [0, 0, 0, 0], storeOp: "store" };
    const descriptor: GPURenderPassDescriptor = { label: name, colorAttachments: [attachment] };
    let view: GPUTextureView | null | undefined;
    let device: GPUDevice | undefined;
    let pipeline: GPURenderPipeline;
    let bindGroup: GPUBindGroup | undefined;
    const record = (): void => {
        assertSourceEngine();
        if (rt._syncEager) {
            buildRenderTarget(rt, engine);
        }
        const source = rt._colorSamplingView ?? rt._colorView;
        if (!source || !rt._colorTexture) {
            throw new Error("presentRenderTarget: the source color attachment must be built before presentation.");
        }
        const multisampled = (rt._descriptor.samples ?? 1) > 1;
        const currentDevice = engine._device;
        _resetCopyPipelineCache(currentDevice);
        const nextPipeline = _getOrCreateCopyPipeline(engine, surface.format, 1, multisampled, 0);
        const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: source }];
        if (!multisampled) {
            entries.push({ binding: 1, resource: getBilinearSampler(engine) });
        }
        bindGroup = currentDevice.createBindGroup({ label: `${name}-bg`, layout: nextPipeline.getBindGroupLayout(0), entries });
        device = currentDevice;
        pipeline = nextPipeline;
        view = source;
    };
    return {
        name,
        engine,
        sourceTexture: rt,
        outputTexture: surface.scRT,
        _passes: [],
        record,
        execute(): number {
            assertSourceEngine();
            if (!bindGroup || device !== engine._device || view !== (rt._colorSamplingView ?? rt._colorView)) {
                record();
            }
            attachment.view = surface.scRT._colorView!;
            const pass = engine._currentEncoder.beginRenderPass(descriptor);
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup!);
            pass.draw(3);
            pass.end();
            return 1;
        },
        dispose(): void {
            bindGroup = undefined;
            view = undefined;
            attachment.view = null!;
        },
    };
}
