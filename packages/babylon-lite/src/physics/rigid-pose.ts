import { _quatFromRotationBasis } from "../math/create-quat-from-rotation-mat4.js";
import type { Quat } from "../math/types.js";

function snapUnitScale(scale: number, roundoff: number): number {
    return Math.abs(scale - 1) <= roundoff ? 1 : scale;
}

/** Writes a unit rotation and returns whether the basis is mirrored, optionally recording its signed scales. */
export function writeRigidRotation(source: ArrayLike<number>, offset: number, out: Quat, scales?: Float64Array, scaleOffset = 0, storageUnitRoundoff = 0): boolean {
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
    const largest = Math.max(sx, sy, sz) || 1;
    x0 /= largest;
    x1 /= largest;
    x2 /= largest;
    y0 /= largest;
    y1 /= largest;
    y2 /= largest;
    z0 /= largest;
    z1 /= largest;
    z2 /= largest;
    const determinant = x0 * (y1 * z2 - y2 * z1) + x1 * (y2 * z0 - y0 * z2) + x2 * (y0 * z1 - y1 * z0);
    const mirrored = determinant < 0;
    const signY = mirrored ? -1 : 1;
    if (scales) {
        scales[scaleOffset] = snapUnitScale(sx, storageUnitRoundoff);
        scales[scaleOffset + 1] = signY * snapUnitScale(sy, storageUnitRoundoff);
        scales[scaleOffset + 2] = snapUnitScale(sz, storageUnitRoundoff);
    }

    y0 *= signY;
    y1 *= signY;
    y2 *= signY;

    // Frobenius-scaled Newton polar iteration, up to a positive scalar. Normalizing the
    // cofactor instead of the inverse transpose avoids dividing by a small determinant.
    for (let i = 0; i < 6; i++) {
        const cx0 = y1 * z2 - y2 * z1;
        const cx1 = y2 * z0 - y0 * z2;
        const cx2 = y0 * z1 - y1 * z0;
        const cy0 = z1 * x2 - z2 * x1;
        const cy1 = z2 * x0 - z0 * x2;
        const cy2 = z0 * x1 - z1 * x0;
        const cz0 = x1 * y2 - x2 * y1;
        const cz1 = x2 * y0 - x0 * y2;
        const cz2 = x0 * y1 - x1 * y0;
        const cofactorNorm = Math.hypot(cx0, cx1, cx2, cy0, cy1, cy2, cz0, cz1, cz2);
        if (!(cofactorNorm > 0)) {
            out.x = out.y = out.z = 0;
            out.w = 1;
            return mirrored;
        }
        const norm = Math.hypot(x0, x1, x2, y0, y1, y2, z0, z1, z2);
        x0 = x0 / norm + cx0 / cofactorNorm;
        x1 = x1 / norm + cx1 / cofactorNorm;
        x2 = x2 / norm + cx2 / cofactorNorm;
        y0 = y0 / norm + cy0 / cofactorNorm;
        y1 = y1 / norm + cy1 / cofactorNorm;
        y2 = y2 / norm + cy2 / cofactorNorm;
        z0 = z0 / norm + cz0 / cofactorNorm;
        z1 = z1 / norm + cz1 / cofactorNorm;
        z2 = z2 / norm + cz2 / cofactorNorm;
    }
    const scale = 1 / Math.hypot(x0, x1, x2);
    _quatFromRotationBasis(x0 * scale, y0 * scale, z0 * scale, x1 * scale, y1 * scale, z1 * scale, x2 * scale, y2 * scale, z2 * scale, out);
    const invLength = 1 / Math.hypot(out.x, out.y, out.z, out.w);
    out.x *= invLength;
    out.y *= invLength;
    out.z *= invLength;
    out.w *= invLength;
    return mirrored;
}
