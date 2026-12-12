import { describe, expect, it, vi } from "vitest";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import type { Renderable } from "../../../packages/babylon-lite/src/render/renderable";

const mocks = vi.hoisted(() => ({ attach: vi.fn(), disposeMesh: vi.fn() }));
vi.mock("../../../packages/babylon-lite/src/loader-splat/splat-sort-worker.ts?worker&inline", () => ({ default: class {} }));
vi.mock("../../../packages/babylon-lite/src/loader-splat/splat-data", () => ({ buildSplatGeometry: () => ({}) }));
vi.mock("../../../packages/babylon-lite/src/mesh/GaussianSplatting/gaussian-splatting-mesh", () => ({
    createGaussianSplattingMesh: () => ({ visible: true }),
    disposeGaussianSplattingMesh: mocks.disposeMesh,
}));
vi.mock("../../../packages/babylon-lite/src/mesh/GaussianSplatting/gaussian-splatting-pipeline", () => ({ attachGaussianSplattingMesh: mocks.attach }));

type SceneLists = { _renderables: Renderable[]; _disposables: (() => void)[] };

function idleScene(renderables: Renderable[] = [], disposables: (() => void)[] = []): SceneContext {
    // An engine that has not rendered: no frame submission will ever flush retirements.
    const engine = { _device: { queue: { onSubmittedWorkDone: () => Promise.resolve() } } };
    return { surface: { engine }, _renderables: renderables, _disposables: disposables, _renderableVersion: 0 } as unknown as SceneContext;
}

async function settle(): Promise<void> {
    for (let i = 0; i < 4; i++) {
        await Promise.resolve();
    }
}

describe("attachSpzSplat", () => {
    it("gates draws on visibility and detaches the exact renderable and disposer once", async () => {
        const { attachSpzSplat } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-spz-attach");
        const draw = vi.fn(() => 1);
        const renderable = { bind: () => ({ draw }) } as unknown as Renderable;
        const dispose = vi.fn();
        const other = {} as Renderable;
        const otherDispose = vi.fn();
        const scene = idleScene([other], [otherDispose]);
        mocks.attach.mockImplementation((s: SceneLists) => {
            s._renderables.push(renderable);
            s._disposables.push(dispose);
        });
        const fragments = [{ id: "spzCompensation" }];

        const { mesh, detach } = await attachSpzSplat(scene, "splat", { data: new ArrayBuffer(0) }, fragments, () => false);
        expect(mesh._gsPickingVariant).toEqual({ fragments, basicKey: "basic:spzCompensation", detailedKey: "detailed:spzCompensation" });
        const binding = renderable.bind({} as never, {} as never);
        expect(binding.draw({} as never, {} as never)).toBe(1);
        (mesh as { visible?: boolean }).visible = false;
        expect(binding.draw({} as never, {} as never)).toBe(0);
        expect(draw).toHaveBeenCalledOnce();

        const version = scene._renderableVersion;
        detach();
        detach();
        expect(scene._renderables).toEqual([other]);
        expect((scene as unknown as SceneLists)._disposables).toEqual([otherDispose]);
        expect(scene._renderableVersion).toBe(version + 1);
        expect(dispose).not.toHaveBeenCalled();
    });

    it("releases a detached splat on an idle engine and keeps scene disposal from releasing it twice", async () => {
        const { attachSpzSplat } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-spz-attach");
        const { retireGpuResources } = await import("../../../packages/babylon-lite/src/engine/gpu-resource-retirement");
        const dispose = vi.fn();
        const queued = vi.fn();
        const scene = idleScene();
        mocks.attach.mockImplementation((s: SceneLists) => {
            s._renderables.push({ bind: () => ({ draw: () => 1 }) } as unknown as Renderable);
            s._disposables.push(dispose);
        });

        const { mesh, detach } = await attachSpzSplat(scene, "splat", { data: new ArrayBuffer(0) }, undefined, () => false);
        expect(mesh._gsPickingVariant).toBeUndefined();
        // Ordinary teardown already deferred to the next frame submission.
        retireGpuResources(scene.surface.engine, queued);
        detach();
        await settle();
        expect(dispose).toHaveBeenCalledOnce();
        expect(queued).not.toHaveBeenCalled();
        expect(scene.surface.engine._retirements).toEqual([queued]);
        for (const disposeScene of (scene as unknown as SceneLists)._disposables) {
            disposeScene();
        }
        expect(dispose).toHaveBeenCalledOnce();
    });

    it("lets engine teardown claim a detached splat whose fence has not resolved", async () => {
        const { attachSpzSplat } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-spz-attach");
        const { disposeGpuResourceRetirements } = await import("../../../packages/babylon-lite/src/engine/gpu-resource-retirement");
        const dispose = vi.fn();
        const scene = idleScene();
        mocks.attach.mockImplementation((s: SceneLists) => {
            s._renderables.push({ bind: () => ({ draw: () => 1 }) } as unknown as Renderable);
            s._disposables.push(dispose);
        });

        const { detach } = await attachSpzSplat(scene, "splat", { data: new ArrayBuffer(0) }, undefined, () => false);
        detach();
        disposeGpuResourceRetirements(scene.surface.engine);
        expect(dispose).toHaveBeenCalledOnce();
        await settle();
        expect(dispose).toHaveBeenCalledOnce();
    });

    it("disposes a cancelled splat without publishing a draw or pick source", async () => {
        const { attachSpzSplat } = await import("../../../packages/babylon-lite/src/loader-gltf/gltf-spz-attach");
        mocks.attach.mockClear();
        const scene = idleScene();

        const { mesh, detach } = await attachSpzSplat(scene, "splat", { data: new ArrayBuffer(0) }, [{ id: "spzCompensation" }], () => true);
        detach();
        expect(mocks.attach).not.toHaveBeenCalled();
        expect(mocks.disposeMesh).toHaveBeenCalledWith(mesh);
        expect(mesh._gsPickingVariant).toBeUndefined();
        expect(scene._renderables).toEqual([]);
        expect(scene._renderableVersion).toBe(0);
    });
});
