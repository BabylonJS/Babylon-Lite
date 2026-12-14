/** Cyclic 3×3 minor at (column, row), on either a packed basis or the first rows of an affine matrix. */
export function basisCofactor(m: ArrayLike<number>, column: number, row: number, stride: number): number {
    const a = ((column + 1) % 3) * stride;
    const b = ((column + 2) % 3) * stride;
    const j = (row + 1) % 3;
    const k = (row + 2) % 3;
    return m[a + j]! * m[b + k]! - m[a + k]! * m[b + j]!;
}
