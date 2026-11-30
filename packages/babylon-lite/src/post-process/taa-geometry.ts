import { getEffectiveAspectRatio, type Camera } from "../camera/camera.js";
import type { GeometryRendererTask } from "../frame-graph/geometry-renderer-task.js";
import type { TaaPostProcessTask } from "./taa.js";

/** @internal Apply an NDC offset to a packed VP without changing depth or W. */
export function _jitterProjection(data: Float32Array, offset: number, x: number, y: number): void {
    for (let i = offset; i < offset + 16; i += 4) {
        data[i] = data[i]! + x * data[i + 3]!;
        data[i + 1] = data[i + 1]! + y * data[i + 3]!;
    }
}

/** @internal Use the TAA sample of this scene, camera and frustum, regardless of pass order. */
export function _applyTaaGeometryProjection(geometry: GeometryRendererTask, data: Float32Array, camera: Camera, aspect: number): void {
    const scene = geometry.scene!;
    const engine = geometry.engine;
    let beforeGeometry = true;
    let selected: TaaPostProcessTask | undefined;
    let index = 0;
    for (const candidate of scene._frameGraph._tasks) {
        if (candidate === geometry) {
            beforeGeometry = false;
        }
        if (!("_halton" in candidate)) {
            continue;
        }
        const taa = candidate as TaaPostProcessTask;
        const color = taa._sourceRenderTask;
        const { cam, cs, rt } = color._config;
        if (
            color.scene !== scene ||
            (cam ?? scene.camera) !== camera ||
            getEffectiveAspectRatio(camera, cs ? engine.canvas.width : rt._width, cs ? engine.canvas.height : rt._height) !== aspect
        ) {
            continue;
        }
        if (taa.executionEnabled === false) {
            if (!taa._firstUpdate) {
                taa._firstUpdate = true;
                engine._device.queue.writeBuffer(color._sceneUBO, 0, color._suData as Float32Array<ArrayBuffer>, 0, 16);
            }
            continue;
        }
        if (selected) {
            throw new Error("Geometry passes cannot share a view with multiple active TAA tasks.");
        }
        selected = taa;
        index = beforeGeometry ? (taa._haltonIndex + taa._halton.length - 2) % taa._halton.length : taa._haltonIndex;
    }
    if (beforeGeometry || !selected || !selected.sourceTexture._width || !selected.sourceTexture._height) {
        return;
    }
    const x = selected._halton[index]! / (selected.sourceTexture._width / 2);
    const y = selected._halton[index + 1]! / (selected.sourceTexture._height / 2);
    const sample = (geometry._taaSample ??= { frame: engine._currentEncoder, taa: selected, x, y });
    sample.frame = engine._currentEncoder;
    sample.taa = selected;
    sample.x = x;
    sample.y = y;
    _jitterProjection(data, 0, x, y);
}
