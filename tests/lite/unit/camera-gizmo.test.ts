import { describe, expect, it, vi } from "vitest";
import { createArcRotateCamera } from "../../../packages/babylon-lite/src/camera/arc-rotate.js";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine.js";
import { attachCameraGizmoToCamera, createCameraGizmo } from "../../../packages/babylon-lite/src/gizmo/camera-gizmo.js";
import type { CameraGizmoOptions } from "../../../packages/babylon-lite/src/gizmo/camera-gizmo.js";
import { createSceneContext } from "../../../packages/babylon-lite/src/scene/scene-core.js";

function setup(options?: CameraGizmoOptions) {
    const engine = {
        canvas: { width: 800, height: 600 },
        _device: {
            createBuffer: ({ size }: GPUBufferDescriptor) => ({
                getMappedRange: () => new ArrayBuffer(size),
                unmap: vi.fn(),
            }),
        },
    } as unknown as EngineContext;
    Object.assign(engine, { engine });
    const scene = createSceneContext(engine, { defaultRenderTask: false });
    const gizmo = createCameraGizmo(engine, { scene, mainScene: scene }, options);
    attachCameraGizmoToCamera(gizmo, createArcRotateCamera(0, Math.PI / 2, 5, { x: 0, y: 0, z: 0 }));
    return { gizmo, meshes: scene.meshes };
}

describe("camera gizmo colors", () => {
    it("preserves the lit gray body and unlit white frustum by default", () => {
        const { gizmo, meshes } = setup();
        expect(gizmo.material).toMatchObject({ diffuseColor: [0.5, 0.5, 0.5], disableLighting: false });
        const wireframe = meshes.find((mesh) => mesh.material !== gizmo.material);
        expect(wireframe?.material).toMatchObject({ diffuseColor: [1, 1, 1], emissiveColor: [1, 1, 1], disableLighting: true });
    });

    it("uses the supplied color for both the lit body and the unlit wireframe", () => {
        const color: [number, number, number] = [0.2, 0.4, 0.8];
        const { gizmo, meshes } = setup({ color });
        expect(gizmo.material).toMatchObject({ diffuseColor: color, disableLighting: false });
        const wireframe = meshes.find((mesh) => mesh.material !== gizmo.material);
        expect(wireframe?.material).toMatchObject({ diffuseColor: color, disableLighting: true });
    });

    it("exposes the wireframe as the active material for a frustum-only gizmo", () => {
        const { gizmo, meshes } = setup({ displayBody: false });
        expect(gizmo.material.disableLighting).toBe(true);
        expect(new Set(meshes.map((mesh) => mesh.material))).toEqual(new Set([gizmo.material]));
    });
});
