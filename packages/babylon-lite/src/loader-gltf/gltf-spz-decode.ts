import { parseSpz } from "../loader-splat/load-spz.js";
import type { ParsedSplat } from "../loader-splat/splat-data.js";
import type { GltfSpzCompressionOptions } from "./gltf-feature-spz-compression.js";

const MAX_SPZ_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const SPZ_MAGIC = 0x5053474e;

/** @internal glTF-specific reconstruction metadata; standalone SPZ loading is unchanged. */
export interface GltfSpzData extends ParsedSplat {
    trainedWithAntialiasing?: boolean;
}

/** @internal Decompress gzip data without buffering an unbounded expansion. */
export async function decompressGltfSpzGzip(bytes: Uint8Array, maxBytes = MAX_SPZ_UNCOMPRESSED_BYTES): Promise<Uint8Array> {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) {
                break;
            }
            length += value.byteLength;
            if (length > maxBytes) {
                await reader.cancel();
                throw new Error(`glTF SPZ: decompressed payload exceeds ${maxBytes} bytes`);
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const output = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return output;
}

function validateV4(data: Uint8Array, header: DataView): void {
    if (data.byteLength < 32) {
        throw new Error("glTF SPZ: truncated V4 header");
    }
    const count = header.getUint32(8, true);
    const degree = data[12]!;
    const streams = data[15]!;
    const tocOffset = header.getUint32(16, true);
    const shBytes = count * (((degree + 1) ** 2 - 1) * 3);
    const expectedStreamSizes = [count * 9, count, count * 3, count * 3, count * 4, ...(degree ? [shBytes] : [])];
    const tocEnd = tocOffset + streams * 16;
    if (!count || degree > 4 || data[13]! > 24 || streams !== expectedStreamSizes.length || tocOffset < 32 || !Number.isSafeInteger(tocEnd) || tocEnd > data.byteLength) {
        throw new Error("glTF SPZ: invalid V4 header or table of contents");
    }
    let compressedBytes = 0;
    let uncompressedBytes = 0;
    for (let i = 0; i < streams; i++) {
        const entry = tocOffset + i * 16;
        const compressedSize = Number(header.getBigUint64(entry, true));
        const uncompressedSize = Number(header.getBigUint64(entry + 8, true));
        if (!Number.isSafeInteger(compressedSize) || !Number.isSafeInteger(uncompressedSize) || compressedSize <= 0 || uncompressedSize !== expectedStreamSizes[i]) {
            throw new Error("glTF SPZ: invalid V4 stream sizes");
        }
        compressedBytes += compressedSize;
        uncompressedBytes += uncompressedSize;
        if (!Number.isSafeInteger(compressedBytes) || !Number.isSafeInteger(uncompressedBytes)) {
            throw new Error("glTF SPZ: invalid V4 stream sizes");
        }
    }
    if (compressedBytes > data.byteLength - tocEnd || uncompressedBytes > MAX_SPZ_UNCOMPRESSED_BYTES) {
        throw new Error("glTF SPZ: V4 payload exceeds its declared bounds");
    }
}

/** @internal Decode SPZ to glTF LUF, retaining the existing standalone SPZ conventions. */
export async function decodeGltfSpz(bytes: Uint8Array, options: GltfSpzCompressionOptions): Promise<GltfSpzData> {
    const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? await decompressGltfSpzGzip(bytes) : bytes;
    if (raw.byteLength < 16) {
        throw new Error("glTF SPZ: truncated header");
    }
    const header = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const version = header.getUint32(4, true);
    if (header.getUint32(0, true) !== SPZ_MAGIC || version < 2 || version > 4 || (version < 4 && raw[15] !== 0)) {
        throw new Error(`glTF SPZ: invalid or unsupported header (version ${version})`);
    }
    if (version === 4) {
        validateV4(raw, header);
        const url = "spzLibraryUrl" in options ? options.spzLibraryUrl : "https://unpkg.com/@adobe/spz@0.2.2/dist/spz.js";
        if (!url) {
            throw new Error("glTF SPZ: V4 requires a spzLibraryUrl WASM decoder");
        }
        const { decodeSpzWasm } = await import("./gltf-spz-wasm.js");
        return decodeSpzWasm(raw, url);
    }
    const count = header.getUint32(8, true);
    const degree = raw[12]!;
    const coefficients = (degree + 1) ** 2 - 1;
    const requiredBytes = 16 + count * (19 + (version === 3 ? 1 : 0) + coefficients * 3);
    if (!count || degree > 4 || raw[13]! > 24 || requiredBytes > raw.byteLength || requiredBytes > MAX_SPZ_UNCOMPRESSED_BYTES) {
        throw new Error("glTF SPZ: invalid or truncated splat data");
    }
    const parsed: GltfSpzData = parseSpz(raw);
    parsed.trainedWithAntialiasing = !!(raw[14]! & 1);
    const floats = new Float32Array(parsed.data);
    const packed = new Uint8Array(parsed.data);
    for (let point = 0; point < count; point++) {
        floats[point * 8] = -floats[point * 8]!;
        floats[point * 8 + 2] = -floats[point * 8 + 2]!;
        packed[point * 32 + 29] = 255 - packed[point * 32 + 29]!;
        packed[point * 32 + 31] = 255 - packed[point * 32 + 31]!;
    }
    if (parsed.sh) {
        for (let coefficient = 0; coefficient < coefficients; coefficient++) {
            const band = Math.floor(Math.sqrt(coefficient + 1));
            const order = coefficient + 1 - band * band - band;
            if (order < 0 ? band % 2 === 0 : band % 2 === 1) {
                for (let point = 0; point < count; point++) {
                    for (let channel = 0; channel < 3; channel++) {
                        const index = point * coefficients * 3 + coefficient * 3 + channel;
                        parsed.sh[index] = Math.min(255, 256 - parsed.sh[index]!);
                    }
                }
            }
        }
    }
    return parsed;
}
