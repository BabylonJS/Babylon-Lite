import { basisCofactor } from "./basis-cofactor.js";

let conditionedScratch: Float64Array | undefined;

type BasisSource = ArrayLike<number> & { readonly BYTES_PER_ELEMENT?: number };

export function usesFloat32Basis(source: BasisSource, other?: BasisSource): boolean {
    return source.BYTES_PER_ELEMENT === 4 || other?.BYTES_PER_ELEMENT === 4;
}

/** Finite even for subnormal inputs and maximum finite doubles. */
export function basisPowerOfTwoScale(largest: number): number {
    return 2 ** -Math.max(-1023, Math.min(1023, Math.floor(Math.log2(largest))));
}

function scaleBasis(source: ArrayLike<number>, offset: number): Float64Array {
    const basis = (conditionedScratch ??= new Float64Array(12));
    for (let column = 0; column < 3; column++) {
        const i = offset + 4 * column;
        const x = source[i]!,
            y = source[i + 1]!,
            z = source[i + 2]!;
        const scale = basisPowerOfTwoScale(Math.max(Math.abs(x), Math.abs(y), Math.abs(z)));
        const j = 3 * column;
        basis[j] = x * scale;
        basis[j + 1] = y * scale;
        basis[j + 2] = z * scale;
        basis[9 + column] = scale;
    }
    return basis;
}

function scaledDeterminant(basis: Float64Array): number {
    // Choose the scalar triple product with the least cancellation in its sum.
    // In particular an exactly parallel column pair contributes three exact zeros.
    let determinant = 0;
    let magnitude = Infinity;
    for (let column = 0; column < 3; column++) {
        const i = column * 3;
        const x = basis[i]! * basisCofactor(basis, column, 0, 3);
        const y = basis[i + 1]! * basisCofactor(basis, column, 1, 3);
        const z = basis[i + 2]! * basisCofactor(basis, column, 2, 3);
        const sum = Math.abs(x) + Math.abs(y) + Math.abs(z);
        if (sum < magnitude) {
            magnitude = sum;
            determinant = x + y + z;
        }
    }
    return determinant;
}

/** Geometric handedness from the stored columns, independent of inverse safety. */
export function isMirroredBasis(source: ArrayLike<number>, offset = 0): boolean {
    return scaledDeterminant(scaleBasis(source, offset)) < 0;
}

/** Writes the affine inverse if the basis is sufficiently independent and the result is finite. */
export function tryInvertConditionedBasis(source: ArrayLike<number>, inverse: Float64Array, float32 = false): boolean {
    if (source[3] !== 0 || source[7] !== 0 || source[11] !== 0 || source[15] !== 1) {
        return false;
    }
    const basis = scaleBasis(source, 0);
    const determinant = scaledDeterminant(basis);
    let lengthProductSq = 1;
    for (let i = 0; i < 9; i += 3) {
        const x = basis[i]!;
        const y = basis[i + 1]!;
        const z = basis[i + 2]!;
        lengthProductSq *= x * x + y * y + z * z;
    }
    if (!(Math.abs(determinant) > 64 * (float32 ? 2 ** -23 : Number.EPSILON) * Math.sqrt(lengthProductSq))) {
        return false;
    }
    for (let row = 0; row < 3; row++) {
        let translation = 0;
        for (let column = 0; column < 3; column++) {
            const value = (basisCofactor(basis, row, column, 3) / determinant) * basis[9 + row]!;
            if (!Number.isFinite(value)) {
                return false;
            }
            inverse[column * 4 + row] = value;
            translation += value * source[12 + column]!;
        }
        if (!Number.isFinite(translation)) {
            return false;
        }
        inverse[12 + row] = -translation;
    }
    inverse[15] = 1;
    return true;
}
