import { gzipSync, gunzipSync } from "node:zlib";

/** Reuse the upstream scene's exact splats, changing only its SPZ training flag. */
export function withSpzAntialiasing(glb: Buffer): Buffer {
    const jsonLength = glb.readUInt32LE(12);
    const json = JSON.parse(glb.subarray(20, 20 + jsonLength).toString()) as {
        buffers: { byteLength: number }[];
        bufferViews: { byteOffset?: number; byteLength: number }[];
    };
    const view = json.bufferViews[0]!;
    const start = 28 + jsonLength + (view.byteOffset ?? 0);
    const raw = gunzipSync(glb.subarray(start, start + view.byteLength));
    if (raw.readUInt32LE(0) !== 0x5053474e || raw.readUInt32LE(4) !== 2 || json.bufferViews.length !== 1) {
        throw new Error("Expected the upstream horned-lizard SPZ V2 fixture");
    }
    raw[14] = raw[14]! | 1;
    const compressed = gzipSync(raw);
    view.byteOffset = 0;
    view.byteLength = json.buffers[0]!.byteLength = compressed.length;
    const jsonBytes = Buffer.from(JSON.stringify(json));
    const paddedJsonLength = (jsonBytes.length + 3) & ~3;
    const paddedBinLength = (compressed.length + 3) & ~3;
    const result = Buffer.alloc(28 + paddedJsonLength + paddedBinLength);
    result.writeUInt32LE(0x46546c67, 0);
    result.writeUInt32LE(2, 4);
    result.writeUInt32LE(result.length, 8);
    result.writeUInt32LE(paddedJsonLength, 12);
    result.writeUInt32LE(0x4e4f534a, 16);
    result.fill(32, 20, 20 + paddedJsonLength);
    jsonBytes.copy(result, 20);
    result.writeUInt32LE(paddedBinLength, 20 + paddedJsonLength);
    result.writeUInt32LE(0x004e4942, 24 + paddedJsonLength);
    compressed.copy(result, 28 + paddedJsonLength);
    return result;
}
