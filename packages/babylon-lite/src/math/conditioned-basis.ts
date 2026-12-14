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

/** Determinant sign, or zero when the basis is singular at storage precision. */
export function conditionedBasisSign(source: ArrayLike<number>, offset = 0, float32 = usesFloat32Basis(source)): -1 | 0 | 1 {
    // Pack the columns, scale factors, and determinant. Independent column scales cancel in the Hadamard ratio.
    const basis = (conditionedScratch ??= new Float64Array(13));
    let lengthProductSq = 1;
    for (let column = 0; column < 3; column++) {
        const i = offset + 4 * column;
        const x = source[i]!,
            y = source[i + 1]!,
            z = source[i + 2]!;
        const scale = basisPowerOfTwoScale(Math.max(Math.abs(x), Math.abs(y), Math.abs(z)));
        const j = 3 * column;
        const sx = (basis[j] = x * scale);
        const sy = (basis[j + 1] = y * scale);
        const sz = (basis[j + 2] = z * scale);
        basis[9 + column] = scale;
        lengthProductSq *= sx * sx + sy * sy + sz * sz;
    }
    let determinant = 0;
    for (let row = 0; row < 3; row++) {
        determinant += basis[row]! * basisCofactor(basis, 0, row, 3);
    }
    const epsilon = float32 ? 2 ** -23 : Number.EPSILON;
    if (Math.abs(determinant) > 64 * epsilon * Math.sqrt(lengthProductSq)) {
        basis[12] = determinant;
        return determinant < 0 ? -1 : 1;
    }
    return 0;
}

/** Writes the affine inverse if the basis is sufficiently independent and the result is finite. */
export function tryInvertConditionedBasis(source: ArrayLike<number>, inverse: Float64Array): boolean {
    if (!conditionedBasisSign(source)) {
        return false;
    }
    const basis = conditionedScratch!;
    const determinant = basis[12]!;
    for (let row = 0; row < 3; row++) {
        let translation = 0;
        for (let column = 0; column < 3; column++) {
            const value = (basisCofactor(basis, row, column, 3) / determinant) * basis[9 + row]!;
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
