/** Cyclic 3×3 minor at (column, row) in a packed, column-major basis. */
export function basisCofactor(m: ArrayLike<number>, column: number, row: number): number {
    const a = ((column + 1) % 3) * 3;
    const b = ((column + 2) % 3) * 3;
    const j = (row + 1) % 3;
    const k = (row + 2) % 3;
    return m[a + j]! * m[b + k]! - m[a + k]! * m[b + j]!;
}
