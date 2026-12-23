import { basisCofactor } from "../math/basis-cofactor.js";
import { basisPowerOfTwoScale, usesFloat32Basis } from "../math/conditioned-basis.js";
import { mat4Determinant3 } from "../math/mat4-determinant3.js";
import type { Quat } from "../math/types.js";

let polarScratch: Float64Array | undefined;

function rigidColumnLength(x: number, y: number, z: number): number {
    const squared = x * x + y * y + z * z;
    if (squared >= 2 ** -1022 && squared < Infinity) {
        return Math.sqrt(squared);
    }
    const largest = Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
    return Number.isFinite(largest) ? Math.min(Number.MAX_VALUE, Math.hypot(Math.hypot(x, y), z)) : 0;
}

/** Writes a unit rotation and returns whether the basis is mirrored, optionally recording its signed scales. */
export function writeRigidRotation(source: ArrayLike<number>, offset: number, out: Quat, scales?: Float64Array, scaleOffset = 0, float32 = usesFloat32Basis(source)): boolean {
    // Two packed 3×3 matrices: the iterate and its cofactor.
    const q = (polarScratch ??= new Float64Array(18));
    if (offset) {
        // Present the selected instance's strided basis to the renderer's determinant helper.
        for (let i = 0; i < 11; i++) {
            q[i] = source[offset + i]!;
        }
    }
    const mirrored = mat4Determinant3(offset ? q : source) < 0;
    const scaleRoundoff = float32 ? 2 ** -23 : 4 * Number.EPSILON;
    let largest = 0;
    for (let column = 0; column < 3; column++) {
        const i = column * 3;
        const j = offset + column * 4;
        const x = source[j]!,
            y = source[j + 1]!,
            z = source[j + 2]!;
        const sign = column === 1 && mirrored ? -1 : 1;
        largest = Math.max(largest, Math.abs(x), Math.abs(y), Math.abs(z));
        if (scales) {
            const length = rigidColumnLength(x, y, z);
            scales[scaleOffset + column] = sign * (Math.abs(length - 1) <= scaleRoundoff ? 1 : length);
        }
        q[i] = sign * x;
        q[i + 1] = sign * y;
        q[i + 2] = sign * z;
    }
    const normalization = basisPowerOfTwoScale(largest);
    for (let i = 0; i < 9; i++) {
        q[i] = q[i]! * normalization;
    }

    // Frobenius-scaled Newton polar iteration, up to a positive scalar. Normalizing the
    // cofactor instead of the inverse transpose avoids dividing by a small determinant.
    for (let i = 0; i < 6; i++) {
        let normSq = 0,
            cofactorNormSq = 0;
        for (let j = 0; j < 9; j++) {
            const x = q[j]!;
            const cofactor = basisCofactor(q, Math.floor(j / 3), j % 3);
            q[j + 9] = cofactor;
            normSq += x * x;
            cofactorNormSq += cofactor * cofactor;
        }
        // The iterates are bounded; rescale very small cofactors so even subnormals square safely.
        if (cofactorNormSq < 2 ** -1000) {
            cofactorNormSq = 0;
            for (let j = 9; j < 18; j++) {
                const cofactor = q[j]! * 2 ** 600;
                q[j] = cofactor;
                cofactorNormSq += cofactor * cofactor;
            }
        }
        if (!(cofactorNormSq > 0 && cofactorNormSq < Infinity)) {
            out.x = out.y = out.z = 0;
            out.w = 1;
            return mirrored;
        }
        const norm = Math.sqrt(normSq);
        const cofactorNorm = Math.sqrt(cofactorNormSq);
        for (let j = 0; j < 9; j++) {
            q[j] = q[j]! / norm + q[j + 9]! / cofactorNorm;
        }
    }
    writePolarQuaternion(q, out);
    return mirrored;
}

function writePolarQuaternion(q: Float64Array, out: Quat): void {
    // Shepperd's trace branches up to a common factor. Keep the iterate's uniform scale
    // in the diagonal terms so only the final quaternion needs to be normalized.
    const scale = Math.sqrt(q[0]! * q[0]! + q[1]! * q[1]! + q[2]! * q[2]!);
    const xx = q[0]!,
        yy = q[4]!,
        zz = q[8]!;
    const trace = xx + yy + zz;
    const wx = q[5]! - q[7]!;
    const wy = q[6]! - q[2]!;
    const wz = q[1]! - q[3]!;
    if (trace > 0) {
        out.x = wx;
        out.y = wy;
        out.z = wz;
        out.w = scale + trace;
    } else if (xx > yy && xx > zz) {
        out.x = scale + xx - yy - zz;
        out.y = q[3]! + q[1]!;
        out.z = q[6]! + q[2]!;
        out.w = wx;
    } else if (yy > zz) {
        out.x = q[3]! + q[1]!;
        out.y = scale + yy - xx - zz;
        out.z = q[7]! + q[5]!;
        out.w = wy;
    } else {
        out.x = q[6]! + q[2]!;
        out.y = q[7]! + q[5]!;
        out.z = scale + zz - xx - yy;
        out.w = wz;
    }
    const invLength = 1 / Math.sqrt(out.x * out.x + out.y * out.y + out.z * out.z + out.w * out.w);
    if (invLength < Infinity) {
        out.x *= invLength;
        out.y *= invLength;
        out.z *= invLength;
        out.w *= invLength;
    } else {
        out.x = out.y = out.z = 0;
        out.w = 1;
    }
}
