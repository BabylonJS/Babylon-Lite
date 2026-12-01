import { expect, it, vi } from "vitest";

import { createArcRotateCamera } from "../../../packages/babylon-lite/src/camera/arc-rotate";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { rebuildRegisteredScenes } from "../../../packages/babylon-lite/src/engine/recovery-rebuild";
import { addClusteredLightContainer, createClusteredLightContainer, createClusteredPointLight } from "../../../packages/babylon-lite/src/light/clustered";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";

function makeDevice() {
    const writeTexture = vi.fn();
    const device = {
        limits: { maxTextureDimension2D: 8192 },
        queue: { writeTexture, writeBuffer: vi.fn() },
        createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
        createTexture: vi.fn(() => ({ createView: () => ({}), destroy: vi.fn() })),
    };
    return { device: device as unknown as GPUDevice, writeTexture };
}

it("replaces scene cluster resources before material builders and fog preload on device recovery", async () => {
    const first = makeDevice();
    const second = makeDevice();
    const engine = { canvas: { width: 64, height: 64 }, _device: first.device } as unknown as EngineContext;
    const surface = { engine, _renderingContexts: [] as SceneContext[] };
    Object.assign(engine, { surfaces: [surface] });
    const scene = {
        _kind: "scene",
        surface,
        camera: createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 }),
        meshes: [],
        lights: [],
        shadowGenerators: [],
        _disposables: [],
        _renderables: [],
        _uniformUpdaters: [],
        _meshDisposables: new Map(),
        _renderableVersion: 0,
    } as unknown as SceneContext;
    surface._renderingContexts.push(scene);
    const container = createClusteredLightContainer({ horizontalTiles: 2, verticalTiles: 2, zSlices: 2 });
    createClusteredPointLight(container, { position: [0, 1, 0], diffuse: [1, 1, 1], range: 8 });
    addClusteredLightContainer(scene, container);
    const shared = scene._clusteredLightGpuState!;
    const oldBuffer = shared.paramsBuffer;
    const oldLights = shared.lightsView;
    const loadState = () => {
        expect(scene._clusteredLightGpuState).toBe(shared);
        expect(shared._device).toBe(second.device);
        expect(shared.paramsBuffer).not.toBe(oldBuffer);
        expect(shared.lightsView).not.toBe(oldLights);
    };
    const buildMaterials = vi.fn(async () => {
        loadState();
        return { renderables: [] };
    });
    const preload = vi.fn(async () => loadState());
    const build = vi.fn();
    Object.assign(scene, { _groups: new Map([[buildMaterials, []]]), _frameGraph: { _tasks: [{ _preload: preload }], build } });

    Object.assign(engine, { _device: second.device });
    await rebuildRegisteredScenes(engine);
    expect(oldBuffer.destroy).toHaveBeenCalledOnce();
    expect(second.writeTexture).toHaveBeenCalled();
    expect(buildMaterials).toHaveBeenCalledOnce();
    expect(preload).toHaveBeenCalledOnce();
    expect(build).toHaveBeenCalledOnce();
});
