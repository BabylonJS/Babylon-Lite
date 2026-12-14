let floatBits: DataView | undefined;

function binaryInteger(value: number): bigint {
    const view = (floatBits ??= new DataView(new ArrayBuffer(8)));
    view.setFloat64(0, value);
    const bits = view.getBigInt64(0);
    const exponent = (bits >> 52n) & 2047n;
    const leadingBit = 1n << 52n;
    const fraction = bits & (leadingBit - 1n);
    // Express each IEEE-754 value in units of 2^-1074 (the least positive subnormal).
    const integer = exponent ? (fraction | leadingBit) << (exponent - 1n) : fraction;
    return bits < 0n ? -integer : integer;
}

/** Determinant of the original column-major basis, with an exact sign for finite entries. */
export function robustBasisDeterminant(m: ArrayLike<number>, offset = 0): number {
    let determinant = 0;
    let permanent = 0;
    let sumAbsX = 1;
    for (let i = 0; i < 3; i++) {
        const j = offset + ((i + 1) % 3);
        const k = offset + ((i + 2) % 3);
        const x = m[offset + i]!;
        const weight = Math.abs(x);
        const a = m[j + 4]! * m[k + 8]!;
        const b = m[k + 4]! * m[j + 8]!;
        determinant += x * (a - b);
        permanent += weight * (Math.abs(a) + Math.abs(b));
        sumAbsX += weight;
    }
    // Include rounding in the minors as well as the final sum; the additive term covers subnormal products.
    if (Math.abs(determinant) > 4 * Number.EPSILON * permanent + 16 * Number.MIN_VALUE * sumAbsX) {
        return determinant;
    }
    const values = [0, 1, 2, 4, 5, 6, 8, 9, 10].map((i) => m[offset + i]!);
    if (!values.every(Number.isFinite)) {
        return NaN;
    }
    const [x0, x1, x2, y0, y1, y2, z0, z1, z2] = values.map(binaryInteger) as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];
    const exact = x0 * (y1 * z2 - y2 * z1) + x1 * (y2 * z0 - y0 * z2) + x2 * (y0 * z1 - y1 * z0);
    if (!exact) {
        return 0;
    }
    const negative = exact < 0n;
    const magnitude = negative ? -exact : exact;
    const shift = magnitude.toString(2).length - 53;
    // Restore the three operands' units without overflowing the significand conversion, preserving the sign even on underflow.
    const scale = 2 ** ((shift - 3222) >> 1);
    const rounded = Math.max(Number.MIN_VALUE, Number(magnitude >> BigInt(shift)) * (1 + (shift & 1)) * scale * scale);
    return negative ? -rounded : rounded;
}
