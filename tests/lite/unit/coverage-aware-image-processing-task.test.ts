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
            scRT: { _descriptor: { format: "bgra8unorm", samples: 1 }, _colorView: {}, _width: 2, _height: 2 },
            format: "bgra8unorm",
        } as unknown as EngineContext;
        const scene = {
            clearColor: { r: 0, g: 0.9, b: 1, a: 1 },
            imageProcessing: { exposure: 0, contrast: 0.5, toneMappingEnabled: false },
        } as unknown as SceneContext;
        const source = {
            _descriptor: { format: "rgba16float", samples: 1 },
            _colorTexture: texture,
            _colorView: {},
            _width: 2,
            _height: 2,
        } as unknown as RenderTarget;
        const coverageDepth = {
            _descriptor: { dFormat: "depth32float", samples: 1 },
            _depthTexture: texture,
            _depthView: {},
            _width: 2,
            _height: 2,
        } as unknown as RenderTarget;
        const task = createCoverageAwareImageProcessingTask({ source, coverageDepth }, engine, scene);

        task.record();
        expect(task.execute?.()).toBe(1);

        expect(shader).toContain("if(z>0.0){return ip(c);}");
        expect(shader).toContain("let v=ip(vec4f(c.rgb/a,a))");
        expect(shader).toContain("mix(p.clr.rgb,v.rgb,a)");
        expect(uploaded![4]).toBe(0);
        expect(uploaded![5]).toBeCloseTo(0.9);
        expect(uploaded![6]).toBe(1);
        expect(uploaded![7]).toBe(1);
        expect(pass.draw).toHaveBeenCalledWith(3);
    });

    it("rejects multisampled or mismatched inputs before creating GPU state", () => {
        const texture = { createView: vi.fn(() => ({})) };
        const device = { createBindGroupLayout: vi.fn() };
        const engine = {
            _device: device,
            scRT: { _descriptor: { format: "bgra8unorm", samples: 1 }, _colorView: {}, _width: 4, _height: 4 },
        } as unknown as EngineContext;
        const scene = {} as SceneContext;
        const target = (samples: number, width: number): RenderTarget =>
            ({
                _descriptor: { format: "rgba16float", dFormat: "depth32float", samples },
                _colorTexture: texture,
                _colorView: {},
                _depthTexture: texture,
                _depthView: {},
                _width: width,
                _height: 4,
            }) as unknown as RenderTarget;

        expect(() => createCoverageAwareImageProcessingTask({ source: target(4, 4), coverageDepth: target(1, 4) }, engine, scene).record()).toThrow(/must be single-sample/);
        expect(() => createCoverageAwareImageProcessingTask({ source: target(1, 2), coverageDepth: target(1, 2) }, engine, scene).record()).toThrow(/same physical dimensions/);
        expect(device.createBindGroupLayout).not.toHaveBeenCalled();
    });

    it("binds unfilterable float color and a depth-only view", () => {
        const colorTexture = { createView: vi.fn(() => ({ color: true })) };
        const depthTexture = { createView: vi.fn(() => ({ depth: true })) };
        const device = {
            createBindGroupLayout: vi.fn(() => ({})),
            createShaderModule: vi.fn(() => ({})),
            createPipelineLayout: vi.fn(() => ({})),
            createRenderPipeline: vi.fn(() => ({})),
            createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
            createBindGroup: vi.fn(() => ({})),
        };
        const engine = {
            _device: device,
            scRT: { _descriptor: { format: "bgra8unorm", samples: 1 }, _colorView: {}, _width: 4, _height: 4 },
            format: "bgra8unorm",
        } as unknown as EngineContext;
        const source = {
            _descriptor: { format: "rgba32float", samples: 1 },
            _colorTexture: colorTexture,
            _colorView: {},
            _width: 4,
            _height: 4,
        } as unknown as RenderTarget;
        const coverageDepth = {
            _descriptor: { dFormat: "depth24plus-stencil8", samples: 1 },
            _depthTexture: depthTexture,
            _depthView: {},
            _width: 4,
            _height: 4,
        } as unknown as RenderTarget;

        createCoverageAwareImageProcessingTask({ source, coverageDepth }, engine, {} as SceneContext).record();

        expect(device.createBindGroupLayout).toHaveBeenCalledWith({
            entries: expect.arrayContaining([expect.objectContaining({ binding: 1, texture: { sampleType: "unfilterable-float" } })]),
        });
        expect(depthTexture.createView).toHaveBeenCalledWith({ aspect: "depth-only" });
    });
});
