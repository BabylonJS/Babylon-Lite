import { decompressGzip, parseSpz } from "../loader-splat/load-spz.js";
import type { ParsedSplat } from "../loader-splat/splat-data.js";
import type { GltfSpzCompressionOptions } from "./gltf-feature-spz-compression.js";

/** @internal glTF-specific reconstruction metadata; standalone SPZ loading is unchanged. */
export interface GltfSpzData extends ParsedSplat {
    trainedWithAntialiasing?: boolean;
}

/** @internal Decode SPZ to glTF LUF, retaining the existing standalone SPZ conventions. */
export async function decodeGltfSpz(bytes: Uint8Array, options: GltfSpzCompressionOptions): Promise<GltfSpzData> {
    const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? await decompressGzip(bytes) : bytes;
    if (raw.byteLength < 16) {
        throw new Error("glTF SPZ: truncated header");
    }
    const header = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const version = header.getUint32(4, true);
    if (header.getUint32(0, true) !== 0x5053474e || version < 2 || version > 4 || (version < 4 && raw[15] !== 0)) {
        throw new Error(`glTF SPZ: invalid or unsupported header (version ${version})`);
    }
    if (version === 4) {
        const url = "spzLibraryUrl" in options ? options.spzLibraryUrl : "https://unpkg.com/@adobe/spz@0.2.2/dist/spz.js";
        if (!url) {
            throw new Error("glTF SPZ: V4 requires a spzLibraryUrl WASM decoder");
        }
        const { decodeSpzWasm } = await import("./gltf-spz-wasm.js");
        return decodeSpzWasm(bytes, url);
    }
    const count = header.getUint32(8, true);
    const degree = raw[12]!;
    const coefficients = (degree + 1) ** 2 - 1;
    if (!count || degree > 4 || raw[13]! > 24 || 16 + count * (19 + (version === 3 ? 1 : 0) + coefficients * 3) > raw.byteLength) {
        throw new Error("glTF SPZ: invalid or truncated splat data");
    }
    const parsed: GltfSpzData = parseSpz(raw.slice().buffer);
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
