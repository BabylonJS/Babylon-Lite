import { describe, expect, it } from "vitest";

import { updateLinearClearColor } from "../../../packages/babylon-lite/src/frame-graph/image-processing-clear-color";

describe("updateLinearClearColor", () => {
    it("inverts exposure, tone mapping, display encoding, and contrast", () => {
        const display = { r: 0.2, g: 0.4, b: 0.7, a: 0.8 };
        const imageProcessing = { exposure: 0.8, contrast: 1.2, toneMappingEnabled: true };
        const linear = { r: 0, g: 0, b: 0, a: 0 };

        updateLinearClearColor(linear, display, imageProcessing);

        expect(forward(linear.r, imageProcessing)).toBeCloseTo(display.r, 4);
        expect(forward(linear.g, imageProcessing)).toBeCloseTo(display.g, 4);
        expect(forward(linear.b, imageProcessing)).toBeCloseTo(display.b, 4);
        expect(linear.a).toBe(display.a);
    });
});

function forward(value: number, imageProcessing: { exposure: number; contrast: number; toneMappingEnabled: boolean }): number {
    let color = value * imageProcessing.exposure;
    if (imageProcessing.toneMappingEnabled) {
        color = 1 - 2 ** (-1.5905790328979492 * color);
    }
    color = Math.min(Math.max(color, 0), 1) ** (1 / 2.2);
    const high = color * color * (3 - 2 * color);
    return imageProcessing.contrast < 1 ? 0.5 + (color - 0.5) * imageProcessing.contrast : color + (high - color) * (imageProcessing.contrast - 1);
}
