/** Subtract before combining the words so even large timestamps retain nanosecond differences. */
export function gpuTimestampDelta(view: DataView, startIndex: number, endIndex: number): number {
    const start = startIndex * 8;
    const end = endIndex * 8;
    const high = view.getUint32(end + 4, true) - view.getUint32(start + 4, true);
    const low = view.getUint32(end, true) - view.getUint32(start, true);
    return high * 0x1_0000_0000 + low;
}
