import { getEffectiveAspectRatio, getProjectionMatrix, type Camera } from "babylon-lite";

export function scene371CameraFogRange(camera: Camera, width: number, height: number, radial: boolean): number {
    if (!radial || camera.ortho) {
        return camera.farPlane;
    }
    const projection = getProjectionMatrix(camera, getEffectiveAspectRatio(camera, width, height));
    return camera.farPlane * Math.hypot(1, 1 / projection[0]!, 1 / projection[5]!);
}
