import type { Camera } from "../camera/camera.js";
import { getEffectiveAspectRatio, getViewMatrix, getViewProjectionMatrix } from "../camera/camera.js";
import { allocateMat4 } from "../math/_matrix-allocator.js";
import { invertMat4ToRefOrIdentity } from "../math/invert-mat4-to-ref-or-identity.js";
import { multiplyMat4IntoBuffer } from "../math/multiply-mat4-into-buffer.js";
import type { Mat4Storage } from "../math/types.js";
import { viewDepthToVolumeSlice, type ViewVolumeGrid } from "../render/volume/view-volume-grid.js";
import type { FogVolume } from "./fog-volume.js";

/** @internal Per-integrator scratch; never stored globally on a reusable volume. */
export function createFogVolumeSpatial() {
    const world = allocateMat4();
    const inverse = allocateMat4();
    return {
        world,
        inverse,
        worldData: world as unknown as Mat4Storage,
        inverseData: inverse as unknown as Mat4Storage,
        bounds: new Float64Array(6),
        local: new Float64Array(6),
        version: -1,
        cameraVersion: -1,
        camera: null as Camera | null,
        cameraSpace: false,
        shape: "",
        minX: 0,
        minY: 0,
        minZ: 0,
        maxX: 0,
        maxY: 0,
        maxZ: 0,
        changed: true,
    };
}

/** @internal Conservative transformed local support; rejects singular transforms explicitly. */
export function updateFogVolumeSpatial(volume: FogVolume, camera: Camera, state: ReturnType<typeof createFogVolumeSpatial>): void {
    let changed = state.version !== volume.worldMatrixVersion || state.cameraSpace !== (volume.space === "camera") || state.shape !== volume.shape;
    const matrixChanged = changed || (volume.space === "camera" && (state.camera !== camera || state.cameraVersion !== camera.worldMatrixVersion));
    for (let i = 0; i < 3; i++) {
        const min = volume.shape === "custom" ? volume.bounds!.min[i]! : -volume.size[i]! / 2;
        const max = volume.shape === "custom" ? volume.bounds!.max[i]! : volume.size[i]! / 2;
        if (state.local[i] !== min || state.local[i + 3] !== max) {
            changed = true;
        }
        state.local[i] = min;
        state.local[i + 3] = max;
    }
    state.changed = changed;
    if (!changed && !matrixChanged) {
        return;
    }
    state.version = volume.worldMatrixVersion;
    state.cameraSpace = volume.space === "camera";
    state.cameraVersion = camera.worldMatrixVersion;
    state.camera = camera;
    state.shape = volume.shape;
    const data = state.worldData;
    if (state.cameraSpace) {
        multiplyMat4IntoBuffer(data, 0, camera.worldMatrix as unknown as Mat4Storage, 0, volume.worldMatrix as unknown as Mat4Storage, 0);
    } else {
        for (let i = 0; i < 16; i++) {
            data[i] = volume.worldMatrix[i]!;
        }
    }
    for (let i = 0; i < 16; i++) {
        if (!Number.isFinite(data[i])) {
            throw new RangeError("Fog volume transform must be finite.");
        }
    }
    const determinant =
        data[0]! * (data[5]! * data[10]! - data[9]! * data[6]!) - data[4]! * (data[1]! * data[10]! - data[9]! * data[2]!) + data[8]! * (data[1]! * data[6]! - data[5]! * data[2]!);
    if (Math.abs(determinant) < 1e-10 || data[3] !== 0 || data[7] !== 0 || data[11] !== 0 || data[15] !== 1) {
        throw new RangeError("Fog volume requires an invertible affine transform.");
    }
    invertMat4ToRefOrIdentity(state.world, state.inverse);
    for (let row = 0; row < 3; row++) {
        let center = data[12 + row]!;
        let extent = 0;
        for (let col = 0; col < 3; col++) {
            center += (data[col * 4 + row]! * (state.local[col]! + state.local[col + 3]!)) / 2;
            extent += (Math.abs(data[col * 4 + row]!) * (state.local[col + 3]! - state.local[col]!)) / 2;
        }
        state.bounds[row] = center - extent;
        state.bounds[row + 3] = center + extent;
    }
}

/** @internal Conservative frustum/range rejection and froxel region, including near-plane crossings. */
export function projectFogVolume(state: ReturnType<typeof createFogVolumeSpatial>, camera: Camera, grid: ViewVolumeGrid, radial: boolean, range: number): boolean {
    const projection = getViewProjectionMatrix(camera, getEffectiveAspectRatio(camera, grid.targetWidth, grid.targetHeight));
    const view = getViewMatrix(camera);
    const b = state.bounds;
    const world = camera.worldMatrix;
    let planes = 63;
    let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
    let near = Infinity,
        far = -Infinity,
        fullScreen = false;
    for (let corner = 0; corner < 8; corner++) {
        const x = b[corner & 1 ? 3 : 0]!;
        const y = b[corner & 2 ? 4 : 1]!;
        const z = b[corner & 4 ? 5 : 2]!;
        const cx = projection[0]! * x + projection[4]! * y + projection[8]! * z + projection[12]!;
        const cy = projection[1]! * x + projection[5]! * y + projection[9]! * z + projection[13]!;
        const cz = projection[2]! * x + projection[6]! * y + projection[10]! * z + projection[14]!;
        const cw = projection[3]! * x + projection[7]! * y + projection[11]! * z + projection[15]!;
        const epsilon = 1e-5 * Math.max(1, Math.abs(cw));
        if (cx >= -cw - epsilon) {
            planes &= ~1;
        }
        if (cx <= cw + epsilon) {
            planes &= ~2;
        }
        if (cy >= -cw - epsilon) {
            planes &= ~4;
        }
        if (cy <= cw + epsilon) {
            planes &= ~8;
        }
        if (cz >= -epsilon) {
            planes &= ~16;
        }
        if (cz <= cw + epsilon) {
            planes &= ~32;
        }
        if (cw <= 1e-5) {
            fullScreen = true;
        } else {
            minX = Math.min(minX, cx / cw);
            maxX = Math.max(maxX, cx / cw);
            minY = Math.min(minY, cy / cw);
            maxY = Math.max(maxY, cy / cw);
        }
        const depth = radial && !camera.ortho ? Math.hypot(x - world[12]!, y - world[13]!, z - world[14]!) : view[2]! * x + view[6]! * y + view[10]! * z + view[14]!;
        near = Math.min(near, depth);
        far = Math.max(far, depth);
    }
    if (planes) {
        return false;
    }
    if (radial && !camera.ortho) {
        let distanceSquared = 0;
        for (let i = 0; i < 3; i++) {
            const d = Math.max(b[i]! - world[12 + i]!, 0, world[12 + i]! - b[i + 3]!);
            distanceSquared += d * d;
        }
        near = Math.sqrt(distanceSquared);
    }
    if (near > grid.farDepth + 1e-5 || far < grid.nearDepth - 1e-5 || near > range + 1e-5) {
        return false;
    }
    state.minX = fullScreen ? 0 : Math.max(0, Math.floor(((minX + 1) * 0.5 * grid.targetWidth) / grid.tileSize) - 1);
    state.maxX = fullScreen ? grid.width : Math.min(grid.width, Math.ceil(((maxX + 1) * 0.5 * grid.targetWidth) / grid.tileSize) + 1);
    state.minY = fullScreen ? 0 : Math.max(0, Math.floor(((1 - maxY) * 0.5 * grid.targetHeight) / grid.tileSize) - 1);
    state.maxY = fullScreen ? grid.height : Math.min(grid.height, Math.ceil(((1 - minY) * 0.5 * grid.targetHeight) / grid.tileSize) + 1);
    state.minZ = Math.max(0, Math.floor(viewDepthToVolumeSlice(grid, near)) - 1);
    state.maxZ = Math.min(grid.depth, Math.ceil(viewDepthToVolumeSlice(grid, far)) + 1);
    return true;
}
