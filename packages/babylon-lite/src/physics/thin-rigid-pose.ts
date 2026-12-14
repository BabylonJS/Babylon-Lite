import { _quatFromRotationBasis } from "../math/create-quat-from-rotation-mat4.js";
import type { Quat } from "../math/types.js";

function snapUnitScale(scale: number, roundoff: number): number {
    return Math.abs(scale - 1) <= roundoff ? 1 : scale;
}

/** Extracts a unit rotation from a thin-instance matrix, optionally recording its signed scales. */
export function extractThinRigidRotation(source: ArrayLike<number>, offset: number, out: Quat, scales?: Float64Array, scaleOffset = 0, storageUnitRoundoff = 0): Quat {
    let x0 = source[offset]!;
    let x1 = source[offset + 1]!;
    let x2 = source[offset + 2]!;
    let y0 = source[offset + 4]!;
    let y1 = source[offset + 5]!;
    let y2 = source[offset + 6]!;
    let z0 = source[offset + 8]!;
    let z1 = source[offset + 9]!;
    let z2 = source[offset + 10]!;
    const sx = Math.hypot(x0, x1, x2);
    const sy = Math.hypot(y0, y1, y2);
    const sz = Math.hypot(z0, z1, z2);
    const determinant = x0 * (y1 * z2 - y2 * z1) + x1 * (y2 * z0 - y0 * z2) + x2 * (y0 * z1 - y1 * z0);
    const signY = determinant < 0 ? -1 : 1;
    if (scales) {
        scales[scaleOffset] = snapUnitScale(sx, storageUnitRoundoff);
        scales[scaleOffset + 1] = signY * snapUnitScale(sy, storageUnitRoundoff);
        scales[scaleOffset + 2] = snapUnitScale(sz, storageUnitRoundoff);
    }

    const xLength = sx || 1;
    const signedYLength = signY * (sy || 1);
    x0 /= xLength;
    x1 /= xLength;
    x2 /= xLength;
    y0 /= signedYLength;
    y1 /= signedYLength;
    y2 /= signedYLength;

    // Independent X and signed Y define the frame even when the authored Z is tiny or zero.
    const cross0 = x1 * y2 - x2 * y1;
    const cross1 = x2 * y0 - x0 * y2;
    const cross2 = x0 * y1 - x1 * y0;
    const length = Math.hypot(cross0, cross1, cross2);
    if (length > 0) {
        z0 = cross0 / length;
        z1 = cross1 / length;
        z2 = cross2 / length;
        y0 = z1 * x2 - z2 * x1;
        y1 = z2 * x0 - z0 * x2;
        y2 = z0 * x1 - z1 * x0;
    } else {
        const zLength = sz || 1;
        z0 /= zLength;
        z1 /= zLength;
        z2 /= zLength;
    }
    _quatFromRotationBasis(x0, y0, z0, x1, y1, z1, x2, y2, z2, out);
    const invLength = 1 / Math.hypot(out.x, out.y, out.z, out.w);
    out.x *= invLength;
    out.y *= invLength;
    out.z *= invLength;
    out.w *= invLength;
    return out;
}
