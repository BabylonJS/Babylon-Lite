export function createSpecGlossOcclusionKtx2(): Buffer {
    // Basis Universal 1.16.3 UASTC blocks for solid, straight RGBA pixels.
    const baseBlock = Buffer.alloc(16);
    baseBlock.set([0x97, 0xfb, 0x63, 0x0b, 0x20, 0xeb, 0xa6, 0x01]); // (220, 31, 91, 0)
    const lowerBlock = Buffer.alloc(16);
    lowerBlock.set([0xb7, 0x66, 0x75, 0x0b, 0xa0, 0x50, 0xf8, 0x01]); // (53, 171, 91, 0)

    const blockSize = 16;
    const baseSize = 4 * blockSize; // 8×8 pixels, four 4×4 blocks
    const lowerSize = blockSize; // 4×4 pixels, one block
    const headerSize = 80;
    const levelIndexEntrySize = 24;
    const levelCount = 2;
    const dfdOffset = headerSize + levelCount * levelIndexEntrySize;
    const descriptorSize = 24 + 16; // Basic format descriptor + one sample
    const dfdSize = 4 + descriptorSize;
    const kvdOffset = dfdOffset + dfdSize;
    const writerEntry = Buffer.from("KTXwriter\0Basis Universal 1.16\0");
    const kvdSize = 4 + Math.ceil(writerEntry.length / 4) * 4;
    const lowerOffset = Math.ceil((kvdOffset + kvdSize) / blockSize) * blockSize;
    const baseOffset = lowerOffset + lowerSize;
    const bytes = Buffer.alloc(baseOffset + baseSize);

    bytes.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]); // KTX 2.0 identifier
    // Zeroed fields: VK_FORMAT_UNDEFINED, no depth/array layers, no supercompression or global data.
    bytes.writeUInt32LE(1, 16); // typeSize
    bytes.writeUInt32LE(8, 20); // pixelWidth
    bytes.writeUInt32LE(8, 24); // pixelHeight
    bytes.writeUInt32LE(1, 36); // faceCount
    bytes.writeUInt32LE(levelCount, 40);
    bytes.writeUInt32LE(dfdOffset, 48);
    bytes.writeUInt32LE(dfdSize, 52);
    bytes.writeUInt32LE(kvdOffset, 56);
    bytes.writeUInt32LE(kvdSize, 60);

    // The index starts at the base level; the payload starts with the smallest mip.
    for (const [level, offset, size] of [
        [0, baseOffset, baseSize],
        [1, lowerOffset, lowerSize],
    ] as const) {
        const entry = headerSize + level * levelIndexEntrySize;
        bytes.writeBigUInt64LE(BigInt(offset), entry);
        bytes.writeBigUInt64LE(BigInt(size), entry + 8);
        bytes.writeBigUInt64LE(BigInt(size), entry + 16); // Uncompressed byte length
    }

    bytes.writeUInt32LE(dfdSize, dfdOffset);
    const descriptor = dfdOffset + 4; // Khronos vendor and basic descriptor type (both zero)
    bytes.writeUInt16LE(2, descriptor + 4); // Version
    bytes.writeUInt16LE(descriptorSize, descriptor + 6);
    bytes.set([166, 1, 1, 0], descriptor + 8); // UASTC, BT.709 primaries, linear, straight alpha
    bytes.set([3, 3, 0, 0], descriptor + 12); // Texel block dimensions minus one
    bytes[descriptor + 16] = blockSize; // bytesPlane0
    const sample = descriptor + 24;
    bytes[sample + 2] = blockSize * 8 - 1; // Sample bit length minus one
    bytes[sample + 3] = 3; // UASTC RGBA channel
    bytes.writeUInt32LE(0xffffffff, sample + 12); // Sample upper bound

    bytes.writeUInt32LE(writerEntry.length, kvdOffset);
    bytes.set(writerEntry, kvdOffset + 4);
    bytes.set(lowerBlock, lowerOffset);
    bytes.fill(baseBlock, baseOffset);
    return bytes;
}
