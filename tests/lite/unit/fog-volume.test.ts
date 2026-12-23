import { describe, expect, it } from "vitest";
import { createFogVolume } from "../../../packages/babylon-lite/src/volumetric-fog/fog-volume";
import { createFogVolumeNoiseData } from "../../../packages/babylon-lite/src/volumetric-fog/fog-volume-texture";
import { createFogVolumeSpatial, projectFogVolume, updateFogVolumeSpatial } from "../../../packages/babylon-lite/src/volumetric-fog/fog-volume-spatial";
import { createFreeCamera } from "../../../packages/babylon-lite/src/camera/free-camera";
import { createTransformNode } from "../../../packages/babylon-lite/src/scene/transform-node";
import { createViewVolumeGrid } from "../../../packages/babylon-lite/src/render/volume/view-volume-grid";
import type { Texture3D } from "../../../packages/babylon-lite/src/texture/pixels-texture";

const grid = createViewVolumeGrid({
    targetWidth: 128,
    targetHeight: 72,
    tileSize: 8,
    depthSlices: 32,
    nearDepth: 0.1,
    farDepth: 20,
    depthMapping: { kind: "log" },
});

describe("bounded fog volume data and spatial preparation", () => {
    it("uses the scene-node transform contract and derives conservative oriented/nonuniform bounds", () => {
        const volume = createFogVolume({ density: 0.2, size: [2, 4, 6] });
        const camera = createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        const state = createFogVolumeSpatial();
        volume.position.set(1, 2, 7);
        updateFogVolumeSpatial(volume, camera, state);
        expect(Array.from(state.bounds)).toEqual([0, 0, 4, 2, 4, 10]);
        volume.rotation.y = Math.PI / 2;
        volume.scaling.set(2, 1, 1);
        updateFogVolumeSpatial(volume, camera, state);
        expect(state.bounds[0]).toBeCloseTo(-2);
        expect(state.bounds[3]).toBeCloseTo(4);
        expect(state.bounds[2]).toBeCloseTo(5);
        expect(state.bounds[5]).toBeCloseTo(9);
        const parent = createTransformNode("parent", 10);
        volume.parent = parent;
        updateFogVolumeSpatial(volume, camera, state);
        expect(state.bounds[0]).toBeCloseTo(8);
        expect(state.bounds[3]).toBeCloseTo(14);
        updateFogVolumeSpatial(volume, camera, state);
        expect(state.changed).toBe(false);
    });

    it("rejects offscreen/behind/range-excluded support without rejecting a near-plane crossing", () => {
        const volume = createFogVolume({ shape: "ellipsoid", density: 0.2, size: [2, 2, 2] });
        const camera = createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.nearPlane = 0.1;
        camera.farPlane = 20;
        const state = createFogVolumeSpatial();
        for (const [x, z, visible] of [
            [0, 5, true],
            [100, 5, false],
            [0, -5, false],
            [0, 30, false],
            [0, 0, true],
        ] as const) {
            volume.position.set(x, 0, z);
            updateFogVolumeSpatial(volume, camera, state);
            expect(projectFogVolume(state, camera, grid, false, 20)).toBe(visible);
        }
        volume.position.z = 8;
        updateFogVolumeSpatial(volume, camera, state);
        expect(projectFogVolume(state, camera, grid, true, 5)).toBe(false);
    });

    it("supports camera-local bounds through camera movement and camera replacement", () => {
        const volume = createFogVolume({ density: 1, space: "camera" });
        volume.position.z = 4;
        const state = createFogVolumeSpatial();
        const first = createFreeCamera({ x: 10, y: 3, z: 5 }, { x: 10, y: 3, z: 6 });
        updateFogVolumeSpatial(volume, first, state);
        expect(state.bounds[0]).toBeCloseTo(9.5);
        expect(state.bounds[2]).toBeCloseTo(8.5);
        const second = createFreeCamera({ x: 40, y: 3, z: 5 }, { x: 40, y: 3, z: 6 });
        updateFogVolumeSpatial(volume, second, state);
        expect(state.bounds[0]).toBeCloseTo(39.5);
        second.position.x += 2;
        second.target.x += 2;
        updateFogVolumeSpatial(volume, second, state);
        expect(state.bounds[0]).toBeCloseTo(41.5);
    });

    it("rejects invalid media and bounds at the boundary, including singular transforms", () => {
        for (const value of [-1, NaN, Infinity]) expect(() => createFogVolume({ density: value })).toThrow();
        expect(() => createFogVolume({ density: 1, size: [1, 0, 1] })).toThrow();
        expect(() => createFogVolume({ density: 1, size: [1, 1e-50, 1] })).toThrow();
        expect(() => createFogVolume({ density: 1, albedo: [1, 2, 1] })).toThrow();
        expect(() => createFogVolume({ density: 1, shape: "custom" })).toThrow("bounds");
        const volume = createFogVolume({ density: 1 });
        volume.scaling.x = 0;
        expect(() => updateFogVolumeSpatial(volume, createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }), createFogVolumeSpatial())).toThrow("invertible");
    });

    it("validates blend modes, distance fades and density masks at the boundary", () => {
        const texture = { texture: { dimension: "3d" } } as Texture3D;
        const volume = createFogVolume({ density: 1, densityMask: { texture } });
        expect(volume.blendMode).toBe("additive");
        expect(volume.distanceFade).toBeNull();
        expect(volume.densityMask).toEqual({ texture, tiling: [1, 1, 1], offset: [0, 0, 0] });
        expect(() => createFogVolume({ density: 1, blendMode: "screen" as never })).toThrow("blendMode");
        for (const fade of [
            [5, 5],
            [-1, 2],
            [0, NaN],
        ] as const)
            expect(() => createFogVolume({ density: 1, distanceFade: fade })).toThrow("distanceFade");
        expect(() => createFogVolume({ density: 1, densityMask: { texture: { texture: { dimension: "2d" } } as Texture3D } })).toThrow("3D texture");
        expect(() => createFogVolume({ density: 1, densityMask: { texture: { dimension: "3d" } as unknown as Texture3D } })).toThrow("3D texture");
        expect(() => createFogVolume({ density: 1, densityMask: { texture, tiling: [1, 0, 1] } })).toThrow("nonzero");
        expect(() => createFogVolume({ density: 1, densityMask: { texture, offset: [0, Infinity, 0] } })).toThrow("offset");
    });

    it("generates deterministic, seamlessly tiling noise masks", () => {
        const size = 16;
        const data = createFogVolumeNoiseData({ size, frequency: 2, octaves: 3, seed: 7 });
        expect(data).toEqual(createFogVolumeNoiseData({ size, frequency: 2, octaves: 3, seed: 7 }));
        expect(data).not.toEqual(createFogVolumeNoiseData({ size, frequency: 2, octaves: 3, seed: 8 }));
        const at = (x: number, y: number, z: number): number => data[((z % size) * size + (y % size)) * size + (x % size)]!;
        let interior = 0;
        let wrapped = 0;
        for (let z = 0; z < size; z++) {
            for (let y = 0; y < size; y++) {
                interior += Math.abs(at(size - 2, y, z) - at(size - 3, y, z));
                wrapped += Math.abs(at(0, y, z) - at(size - 1, y, z));
            }
        }
        // Across the tile seam neighbours differ no more than ordinary interior neighbours.
        expect(wrapped).toBeLessThan(interior * 2 + size * size);
        expect(Math.max(...data)).toBeGreaterThan(200);
        expect(Math.min(...data)).toBeLessThan(55);
    });
});
