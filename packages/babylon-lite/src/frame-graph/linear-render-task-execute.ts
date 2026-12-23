import type { RenderTaskBase } from "./render-task-base.js";

/** Standard linear-output mode refresh, null unless `enableLinearStandardMaterials` installs it, so other bundles fold it away. */
let refreshStandardMode: ((task: RenderTaskBase, toneMapping: boolean) => number) | null = null;

/** @internal Install the Standard linear-output mode refresh; called only by `enableLinearStandardMaterials`. */
export function _installLinearStandardMode(refresh: NonNullable<typeof refreshStandardMode>): void {
    refreshStandardMode = refresh;
}

/** @internal Install the execution wrapper when a render task is retargeted to linear HDR. Callers retarget a task only
 *  once: `ensureLinearRenderTask` checks `_linearSceneColor`, and transmission retargets before owning the task's pass. */
export function installLinearRenderTaskExecution(task: RenderTaskBase): void {
    task._linearSceneColor = true;
    const execute = task.execute?.bind(task);
    if (!execute) {
        return;
    }
    const scene = task.scene;
    const linearClearColor = { r: 0, g: 0, b: 0, a: 0 };
    task.execute = () => {
        const imageProcessing = scene.imageProcessing as { exposure: number; contrast: number; toneMappingEnabled: boolean | number };
        const toneMappingEnabled = imageProcessing.toneMappingEnabled;
        const toneMapping = toneMappingEnabled === true;
        const mode = refreshStandardMode?.(task, toneMapping) ?? -1;
        // The pass clears with the task's own color when set, else the scene's: convert the effective one.
        const config = task._config;
        const taskClearColor = config.clrColor;
        const clearColor = scene.clearColor;
        const source = taskClearColor ?? clearColor;
        linearClearColor.r = inverseImageProcessedChannel(source.r, imageProcessing.exposure, imageProcessing.contrast, toneMapping);
        linearClearColor.g = inverseImageProcessedChannel(source.g, imageProcessing.exposure, imageProcessing.contrast, toneMapping);
        linearClearColor.b = inverseImageProcessedChannel(source.b, imageProcessing.exposure, imageProcessing.contrast, toneMapping);
        linearClearColor.a = source.a;
        if (taskClearColor) {
            config.clrColor = linearClearColor;
        } else {
            scene.clearColor = linearClearColor;
        }
        imageProcessing.toneMappingEnabled = mode;
        try {
            return execute();
        } finally {
            config.clrColor = taskClearColor;
            scene.clearColor = clearColor;
            imageProcessing.toneMappingEnabled = toneMappingEnabled;
        }
    };
}

function inverseImageProcessedChannel(value: number, exposure: number, contrast: number, toneMapping: boolean): number {
    let color = Math.min(Math.max(value, 0), 1);
    if (contrast < 1) {
        color = contrast > 0 ? Math.min(Math.max((color - 0.5 * (1 - contrast)) / contrast, 0), 1) : 0.5;
    } else if (contrast > 1) {
        const mixAmount = contrast - 1;
        let lo = 0;
        let hi = 1;
        for (let i = 0; i < 16; i++) {
            const mid = (lo + hi) * 0.5;
            const high = mid * mid * (3 - 2 * mid);
            const out = mid + (high - mid) * mixAmount;
            if (out < color) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        color = (lo + hi) * 0.5;
    }
    color **= 2.2;
    if (toneMapping) {
        color = -Math.log2(Math.max(1 - color, 1e-6)) / 1.5905790328979492;
    }
    return exposure > 0 ? color / exposure : color;
}
