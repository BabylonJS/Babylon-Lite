import type { StencilFaceState, StencilState } from "./material.js";

/**
 * @internal
 * Baked stencil pieces for a material: a partial depth-stencil descriptor
 * plus a pipeline-cache-key suffix that distinguishes this stencil configuration so two materials
 * differing only in stencil never share a baked pipeline.
 */
export interface ResolvedStencil {
    /** @internal Partial `GPUDepthStencilState` carrying only the stencil sub-fields. */
    readonly _desc: Partial<GPUDepthStencilState>;
    /** @internal Cache-key suffix folded into pipeline keys. */
    readonly _key: string;
}

function overrideFace(shared: Required<StencilFaceState>, overrides?: StencilFaceState): Required<StencilFaceState> {
    if (!overrides) {
        return shared;
    }
    return {
        compare: overrides.compare ?? shared.compare,
        passOp: overrides.passOp ?? shared.passOp,
        failOp: overrides.failOp ?? shared.failOp,
        depthFailOp: overrides.depthFailOp ?? shared.depthFailOp,
    };
}

function faceKey(face: Required<StencilFaceState>): string {
    return `${face.compare}:${face.passOp}:${face.failOp}:${face.depthFailOp}`;
}

/**
 * @internal
 * Bake a material's {@link StencilState} into a {@link ResolvedStencil}. Lives in its own module so the
 * object-literal construction and default-filling never land in the always-fetched pipeline graph — it is
 * reachable only after `enableMaterialStencil()` installs it into the per-pipeline resolver hooks.
 */
export function _resolveStencil(stencil: StencilState): ResolvedStencil {
    const shared: Required<StencilFaceState> = {
        compare: stencil.compare ?? "always",
        passOp: stencil.passOp ?? "keep",
        failOp: stencil.failOp ?? "keep",
        depthFailOp: stencil.depthFailOp ?? "keep",
    };
    const readMask = stencil.readMask ?? 0xff;
    const writeMask = stencil.writeMask ?? 0xff;
    const front = overrideFace(shared, stencil.stencilFront);
    const back = overrideFace(shared, stencil.stencilBack);
    const frontKey = faceKey(front);
    const backKey = front === back ? frontKey : faceKey(back);
    return {
        _desc: { stencilFront: front, stencilBack: back, stencilReadMask: readMask, stencilWriteMask: writeMask },
        _key: `st:${frontKey}:${readMask}:${writeMask}${frontKey === backKey ? "" : `:${backKey}`}`,
    };
}
