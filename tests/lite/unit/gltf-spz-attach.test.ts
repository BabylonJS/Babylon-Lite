import { describe, expect, it, vi } from "vitest";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import type { Renderable } from "../../../packages/babylon-lite/src/render/renderable";

const mocks = vi.hoisted(() => ({ attach: vi.fn(), retire: vi.fn() }));
vi.mock("../../../packages/babylon-lite/src/loader-splat/splat-sort-worker.ts?worker&inline", () => ({ default: class {} }));
vi.mock("../../../packages/babylon-lite/src/loader-splat/splat-data", () => ({ buildSplatGeometry: () => ({}) }));
vi.mock("../../../packages/babylon-lite/src/mesh/GaussianSplatting/gaussian-splatting-mesh", () => ({ createGaussianSplattingMesh: () => ({ visible: true }) }));
vi.mock("../../../packages/babylon-lite/src/mesh/GaussianSplatting/gaussian-splatting-pipeline", () => ({ attachGaussianSplattingMesh: mocks.attach }));
vi.mock("../../../packages/babylon-lite/src/engine/gpu-resource-retirement", () => ({ retireGpuResources: mocks.retire }));

describe("attachSpzSplat", () => {
    it("gates draws on visibility and detaches the exact renderable and disposer once", async () => {
        const { attachSpzSplat } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-spz-attach");
        const draw = vi.fn(() => 1);
        const renderable = { bind: () => ({ draw }) } as unknown as Renderable;
        const dispose = vi.fn();
        const other = {} as Renderable;
        const otherDispose = vi.fn();
        const scene = { surface: { engine: {} }, _renderables: [other], _disposables: [otherDispose], _renderableVersion: 0 } as unknown as SceneContext;
        mocks.attach.mockImplementation((s: { _renderables: Renderable[]; _disposables: (() => void)[] }) => {
            s._renderables.push(renderable);
            s._disposables.push(dispose);
        });
        const fragments = [{ id: "spzCompensation" }];

        const { mesh, detach } = await attachSpzSplat(scene, "splat", { data: new ArrayBuffer(0) }, fragments);
        expect(mesh._gsShaderFragments).toBe(fragments);
        const binding = renderable.bind({} as never, {} as never);
        expect(binding.draw({} as never, {} as never)).toBe(1);
        (mesh as { visible?: boolean }).visible = false;
        expect(binding.draw({} as never, {} as never)).toBe(0);
        expect(draw).toHaveBeenCalledOnce();

        const version = scene._renderableVersion;
        detach();
        detach();
        expect(scene._renderables).toEqual([other]);
        expect((scene as unknown as { _disposables: unknown[] })._disposables).toEqual([otherDispose]);
        expect(scene._renderableVersion).toBe(version + 1);
        expect(mocks.retire).toHaveBeenCalledOnce();
        expect(mocks.retire).toHaveBeenCalledWith(scene.surface.engine, dispose);
        expect(dispose).not.toHaveBeenCalled();
    });
});
