import { basisCofactor } from "../math/basis-cofactor.js";
import { _quatFromRotationBasis } from "../math/create-quat-from-rotation-mat4.js";
import { robustBasisDeterminant } from "../math/robust-basis-determinant.js";
import type { Quat } from "../math/types.js";

let polarScratch: Float64Array | undefined;

/** Writes a unit rotation and returns whether the basis is mirrored, optionally recording its signed scales. */
export function writeRigidRotation(source: ArrayLike<number>, offset: number, out: Quat, scales?: Float64Array, scaleOffset = 0, storageUnitRoundoff = 0): boolean {
    const mirrored = robustBasisDeterminant(source, offset) < 0;
    // Two packed 3×3 matrices: the iterate and its cofactor.
    const q = (polarScratch ??= new Float64Array(18));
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
            const length = Math.hypot(x, y, z);
            scales[scaleOffset + column] = sign * (Math.abs(length - 1) <= storageUnitRoundoff ? 1 : length);
        }
        q[i] = sign * x;
        q[i + 1] = sign * y;
        q[i + 2] = sign * z;
    }
    if (largest) {
        for (let i = 0; i < 9; i++) {
            q[i] = q[i]! / largest;
        }
    }

    // Frobenius-scaled Newton polar iteration, up to a positive scalar. Normalizing the
    // cofactor instead of the inverse transpose avoids dividing by a small determinant.
    for (let i = 0; i < 6; i++) {
        let normSq = 0,
            cofactorNormSq = 0;
        for (let j = 0; j < 9; j++) {
            const x = q[j]!;
            const cofactor = basisCofactor(q, Math.floor(j / 3), j % 3, 3);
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
        if (!(cofactorNormSq > 0)) {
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
    const scale = 1 / Math.hypot(q[0]!, q[1]!, q[2]!);
    _quatFromRotationBasis(q[0]! * scale, q[3]! * scale, q[6]! * scale, q[1]! * scale, q[4]! * scale, q[7]! * scale, q[2]! * scale, q[5]! * scale, q[8]! * scale, out);
    const invLength = 1 / Math.hypot(out.x, out.y, out.z, out.w);
    out.x *= invLength;
    out.y *= invLength;
    out.z *= invLength;
    out.w *= invLength;
    return mirrored;
}
