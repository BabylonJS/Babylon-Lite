/** Update a linear render-target clear so image processing reproduces the requested display-space clear color. */
export function updateLinearClearColor(
    target: GPUColorDict,
    clearColor: GPUColorDict,
    imageProcessing: { exposure: number; contrast: number; toneMappingEnabled: boolean | number }
): void {
    const toneMapping = imageProcessing.toneMappingEnabled === true;
    target.r = inverseImageProcessedChannel(clearColor.r, imageProcessing.exposure, imageProcessing.contrast, toneMapping);
    target.g = inverseImageProcessedChannel(clearColor.g, imageProcessing.exposure, imageProcessing.contrast, toneMapping);
    target.b = inverseImageProcessedChannel(clearColor.b, imageProcessing.exposure, imageProcessing.contrast, toneMapping);
    target.a = clearColor.a;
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
