import type { Camera } from "../camera/camera.js";
import type { GeometryRendererTask } from "./geometry-renderer-task.js";

type GeometryProjection = (task: GeometryRendererTask, data: Float32Array, camera: Camera, aspect: number) => void;

/** @internal Optional temporal projection modifier for geometry passes. */
export let _geometryProjection: GeometryProjection | undefined;

/** @internal Installed by TAA, absent from bundles that do not use TAA. */
export function _installGeometryProjection(apply: GeometryProjection): void {
    _geometryProjection = apply;
}
