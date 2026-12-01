import type { EngineContext } from "../engine/engine.js";
import type { RenderTaskBase } from "./render-task-base.js";

/** @internal Name of the present that transmission appends when no linear-scene feature is installed. */
export const TRANSMISSION_PRESENT = "transmission-image-processing";

/** @internal A feature that shares the task's linear scene color with transmission (volumetric fog). */
export interface TransmissionLinearScene {
    /** @internal Whether transmission already owns the task; its `_executeWithTransmission` may belong to the sharing feature. */
    _installed(task: RenderTaskBase): boolean;
    /** @internal Retarget the task to the shared linear target once, whichever feature comes first. */
    _retarget(task: RenderTaskBase, engine: EngineContext): void;
    /** @internal Present the task's linear scene color through the feature's single shared present. */
    _present(task: RenderTaskBase, engine: EngineContext, name: string): void;
    /** @internal Run the feature's after-opaque work inside the split pass; returns the pass to continue with, or null once ended. */
    _afterOpaque(task: RenderTaskBase, pass: GPURenderPassEncoder, resolveView: GPUTextureView | null, sampleCount: number): [GPURenderPassEncoder | null, number];
}

/** @internal Null unless the sharing feature installs it. Kept apart from `transmission.ts` so that feature does not pull
 *  transmission in, while transmission-only bundles (which never call the installer) fold every use away. */
export let transmissionLinearScene: ((task: RenderTaskBase) => TransmissionLinearScene | undefined) | null = null;

/** @internal Installed only by the feature that shares linear scene color with transmission. */
export function _installTransmissionLinearScene(resolve: NonNullable<typeof transmissionLinearScene>): void {
    transmissionLinearScene = resolve;
}
