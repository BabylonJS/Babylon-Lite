import type { RenderTaskBase } from "./render-task-base.js";

/** @internal Begin or resume the owning render task, preserving MSAA resolve and depth loads. */
export function beginTaskPass(task: RenderTaskBase, resolveTarget: GPUTextureView | null, sampleCount: number, load: boolean): GPURenderPassEncoder {
    const att = task._colorAttachment;
    const depthLoadOp = load || (task._config.depth ? task._config.depth._eager : task._config.depthClear === false) ? "load" : "clear";
    if (load) {
        att.loadOp = "load";
    }
    const depthAttachment = task._renderPassDescriptor.depthStencilAttachment;
    if (depthAttachment) {
        depthAttachment.depthLoadOp = depthLoadOp;
        if (depthAttachment.stencilLoadOp) {
            depthAttachment.stencilLoadOp = depthLoadOp;
        }
    }
    att.resolveTarget = sampleCount > 1 ? (resolveTarget ?? undefined) : undefined;
    return task.engine._currentEncoder.beginRenderPass(task._renderPassDescriptor);
}
