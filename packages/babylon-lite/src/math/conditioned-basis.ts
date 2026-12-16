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

/** Writes the affine inverse if the basis is sufficiently independent and the result is finite. */
export function tryInvertConditionedBasis(source: ArrayLike<number>, inverse: Float64Array, float32 = false): boolean {
    if (source[3] !== 0 || source[7] !== 0 || source[11] !== 0 || source[15] !== 1) {
        return false;
    }
    // Scale each basis column independently before evaluating the relative determinant.
    const basis = (conditionedScratch ??= new Float64Array(12));
    let lengthProductSq = 1;
    for (let column = 0; column < 3; column++) {
        const i = 4 * column;
        const x = source[i]!,
            y = source[i + 1]!,
            z = source[i + 2]!;
        const scale = basisPowerOfTwoScale(Math.max(Math.abs(x), Math.abs(y), Math.abs(z)));
        const sx = x * scale;
        const sy = y * scale;
        const sz = z * scale;
        const j = 3 * column;
        basis[j] = sx;
        basis[j + 1] = sy;
        basis[j + 2] = sz;
        basis[9 + column] = scale;
        lengthProductSq *= sx * sx + sy * sy + sz * sz;
    }
    let determinant = 0;
    for (let row = 0; row < 3; row++) {
        determinant += basis[row]! * basisCofactor(basis, 0, row);
    }
    if (!(Math.abs(determinant) > 64 * (float32 ? 2 ** -23 : Number.EPSILON) * Math.sqrt(lengthProductSq))) {
        return false;
    }
    for (let row = 0; row < 3; row++) {
        let translation = 0;
        for (let column = 0; column < 3; column++) {
            const value = (basisCofactor(basis, row, column) / determinant) * basis[9 + row]!;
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
