import { describe, expect, it, vi } from "vitest";

import type { EngineContext, RenderTarget, SceneContext } from "../../../packages/babylon-lite/src";
import { createCoverageAwareImageProcessingTask } from "../../../packages/babylon-lite/src/frame-graph/coverage-aware-image-processing-task";

describe("createCoverageAwareImageProcessingTask", () => {
    it("keeps an out-of-range display clear independent of image processing", () => {
        let shader = "";
        let uploaded: Float32Array | undefined;
        const params = { destroy: vi.fn() };
        const pass = { setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() };
        const device = {
            createBindGroupLayout: vi.fn(() => ({})),
            createShaderModule: vi.fn((descriptor: { code: string }) => {
                shader = descriptor.code;
                return {};
            }),
            createPipelineLayout: vi.fn(() => ({})),
            createRenderPipeline: vi.fn(() => ({})),
            createBuffer: vi.fn(() => params),
            createBindGroup: vi.fn(() => ({})),
            queue: { writeBuffer: vi.fn((_buffer, _offset, data: Float32Array) => (uploaded = data.slice())) },
        };
        const texture = { createView: vi.fn(() => ({})) };
        const engine = {
            _device: device,
            _currentEncoder: { beginRenderPass: vi.fn(() => pass) },
            scRT: { _colorView: {} },
            format: "bgra8unorm",
        } as unknown as EngineContext;
        const scene = {
            clearColor: { r: 0, g: 0.9, b: 1, a: 1 },
            imageProcessing: { exposure: 0, contrast: 0.5, toneMappingEnabled: false },
        } as unknown as SceneContext;
        const source = { _colorTexture: texture } as unknown as RenderTarget;
        const coverageDepth = { _depthTexture: texture } as unknown as RenderTarget;
        const task = createCoverageAwareImageProcessingTask({ source, coverageDepth }, engine, scene);

        task.record();
        expect(task.execute?.()).toBe(1);

        expect(shader).toContain("if(z<=0.0){return p.clr;}");
        expect(uploaded![4]).toBe(0);
        expect(uploaded![5]).toBeCloseTo(0.9);
        expect(uploaded![6]).toBe(1);
        expect(uploaded![7]).toBe(1);
        expect(pass.draw).toHaveBeenCalledWith(3);
    });
});
