import { describe, expect, it, vi } from "vitest";

vi.mock("../../../packages/babylon-lite/src/frame-graph/post-process-task", () => ({
    createPostProcessTask: () => ({ record() {}, execute: () => 0, updateUniforms() {}, dispose() {} }),
}));

import { _cameraChangeKey, type Camera } from "../../../packages/babylon-lite/src/camera/camera";
import { createFreeCamera } from "../../../packages/babylon-lite/src/camera/free-camera";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { createRenderTarget } from "../../../packages/babylon-lite/src/engine/render-target";
import { _geometryProjection } from "../../../packages/babylon-lite/src/frame-graph/geometry-projection";
import type { GeometryRendererTask } from "../../../packages/babylon-lite/src/frame-graph/geometry-renderer-task";
import type { RenderTask } from "../../../packages/babylon-lite/src/frame-graph/render-task";
import type { Task } from "../../../packages/babylon-lite/src/frame-graph/task";
import { createTaaPostProcessTask, getTaaJitterToRef } from "../../../packages/babylon-lite/src/post-process/taa";

function equalVersionCameras(): [Camera, Camera, Camera] {
    const a = createFreeCamera({ x: 100, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });
    const b = createFreeCamera({ x: -250, y: 40, z: 75 }, { x: 0, y: 0, z: 0 });
    const c = createFreeCamera({ x: 0, y: 300, z: -20 }, { x: 0, y: 0, z: 0 });
    expect(_cameraChangeKey(b)).toBe(_cameraChangeKey(a));
    expect(_cameraChangeKey(c)).toBe(_cameraChangeKey(a));
    return [a, b, c];
}

/** A TAA task over a source render task whose `cam` override differs from the scene camera. The
 *  sub-passes are stubbed and the source texture is unsized, so `execute` only runs the camera
 *  tracking and the blend-factor choice. */
function taaOverOverride(override: Camera, sceneCamera: Camera) {
    const scene = { camera: sceneCamera, _frameGraph: { _tasks: [] as Task[] } };
    const write = vi.fn();
    const engine = {
        _currentEncoder: {},
        _device: { queue: { writeBuffer: write } },
        scRT: createRenderTarget({ lbl: "sc", format: "rgba8unorm", samples: 1, size: { width: 4, height: 4 } }),
    } as unknown as EngineContext;
    const sourceTexture = createRenderTarget({ lbl: "src", format: "rgba8unorm", samples: 1, size: { width: 4, height: 4 } });
    const source = { scene, engine, _config: { cam: override, rt: sourceTexture }, _suData: new Float32Array(16), _sceneUBO: {} } as unknown as RenderTask;
    const taa = createTaaPostProcessTask({ sourceTexture, sourceRenderTask: source }, engine);
    const factor = () => (taa as unknown as { _factor: number })._factor;
    const frame = () => {
        taa.execute!();
        return factor();
    };
    return { scene, source, frame, engine, taa, write };
}

describe("TAA tracks the source task's effective camera", () => {
    it("keeps history when only the scene camera behind a fixed cam override is replaced", () => {
        const [override, a, b] = equalVersionCameras();
        const { scene, frame } = taaOverOverride(override, a);

        expect(frame()).toBe(1);
        expect(frame()).toBe(0.05);

        scene.camera = b;
        expect(frame()).toBe(0.05);
    });

    it("resets history when the cam override itself is replaced", () => {
        const [override, a, replacement] = equalVersionCameras();
        const { source, frame } = taaOverOverride(override, a);

        expect(frame()).toBe(1);
        expect(frame()).toBe(0.05);

        (source._config as { cam?: Camera }).cam = replacement;
        expect(frame()).toBe(1);
        expect(frame()).toBe(0.05);
    });

    it("shares the sample with same-view geometry passes before and after TAA without SSAO", () => {
        const [camera, other] = equalVersionCameras();
        const { scene, source, engine, taa, frame, write } = taaOverOverride(camera, other);
        taa.sourceTexture._width = 64;
        taa.sourceTexture._height = 48;
        const geometry = () => ({ scene, engine }) as unknown as GeometryRendererTask;
        const pre = geometry();
        const post = geometry();
        scene._frameGraph._tasks.push(pre, source, taa, post);
        source._suData[15] = 1;
        const projection = (task: GeometryRendererTask, cam = camera, aspect = 64 / 48) => {
            const data = source._suData.slice();
            _geometryProjection!(task, data, cam, aspect);
            return data;
        };
        expect(projection(pre, other)).toEqual(source._suData);
        expect(projection(pre, camera, 1)).toEqual(source._suData);

        const before = projection(pre);
        expect(before[13]).not.toBe(0);
        frame();
        expect(write).toHaveBeenLastCalledWith(source._sceneUBO, 0, before);
        expect(projection(post)).toEqual(before);
        expect(projection(pre)[12]).not.toBe(before[12]);

        taa.executionEnabled = false;
        expect(projection(pre)).toEqual(source._suData);
        expect(projection(post)).toEqual(source._suData);
        expect(write).toHaveBeenCalledTimes(2);
        expect(write).toHaveBeenLastCalledWith(source._sceneUBO, 0, source._suData, 0, 16);
    });

    it("reads the jitter actually uploaded for the frame, on either side of TAA and across sequence wrap", () => {
        const [camera, other] = equalVersionCameras();
        const { taa, source, frame, write } = taaOverOverride(camera, other);
        const before = { x: 1, y: 1 };
        const after = { x: 0, y: 0 };
        getTaaJitterToRef(taa, before);
        expect(before).toEqual({ x: 0, y: 0 });

        taa.sourceTexture._width = 64;
        taa.sourceTexture._height = 48;
        source._suData[15] = 1;
        getTaaJitterToRef(taa, before);
        const first = { ...before };
        expect(first.y).toBeCloseTo(-1 / (3 * 48), 8);

        for (let i = 0; i < taa.samples; i++) {
            getTaaJitterToRef(taa, before);
            getTaaJitterToRef(taa, after);
            expect(before).toEqual(after);
            frame();
            getTaaJitterToRef(taa, after, "after");
            const matrix = write.mock.lastCall![2] as Float32Array;
            expect(after).toEqual(before);
            expect([Math.fround(after.x), Math.fround(after.y)]).toEqual([matrix[12], matrix[13]]);
        }
        getTaaJitterToRef(taa, before);
        expect(before).toEqual(first);

        taa.executionEnabled = false;
        getTaaJitterToRef(taa, before);
        getTaaJitterToRef(taa, after, "after");
        expect(before).toEqual({ x: 0, y: 0 });
        expect(after).toEqual(before);
    });
});
