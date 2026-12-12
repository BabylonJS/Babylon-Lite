import type { GltfSpzData } from "./gltf-spz-decode.js";

interface SpzCloud {
    numPoints: number;
    shDegree: number;
    positions: Float32Array;
    scales: Float32Array;
    colors: Float32Array;
    alphas: Float32Array;
    rotations: Float32Array;
    sh: Float32Array;
    antialiased: boolean;
}

interface SpzModule {
    CoordinateSystem: { LUF: number };
    loadSpzFromBuffer(bytes: Uint8Array, options: { to: number }): SpzCloud;
}

let moduleUrl: string | undefined;
let modulePromise: Promise<SpzModule> | undefined;

const byte = (value: number): number => Math.max(0, Math.min(255, Math.floor(value + 0.5)));

async function importSpzModule(url: string): Promise<SpzModule> {
    const module = (await import(/* @vite-ignore */ /* webpackIgnore: true */ url)) as { default: () => Promise<SpzModule> };
    return module.default();
}

/** @internal Cache codec initialization and evict only the promise that failed. */
export function _loadSpzModule(url: string, load: (url: string) => Promise<SpzModule> = importSpzModule): Promise<SpzModule> {
    if (!modulePromise || moduleUrl !== url) {
        moduleUrl = url;
        const pending = load(url);
        modulePromise = pending;
        void pending.catch(() => {
            if (modulePromise === pending) {
                modulePromise = undefined;
                moduleUrl = undefined;
            }
        });
    }
    return modulePromise;
}

/** @internal Pack an already-LUF WASM cloud, without applying the fallback decoder's rotation twice. */
export function packSpzCloud(cloud: SpzCloud): GltfSpzData {
    const count = cloud.numPoints;
    const degree = cloud.shDegree;
    const components = ((degree + 1) ** 2 - 1) * 3;
    if (
        !Number.isSafeInteger(count) ||
        count <= 0 ||
        !Number.isInteger(degree) ||
        degree < 0 ||
        degree > 4 ||
        [cloud.positions, cloud.scales, cloud.colors].some((array) => array.length !== count * 3) ||
        cloud.alphas.length !== count ||
        cloud.rotations.length !== count * 4 ||
        cloud.sh.length !== count * components
    ) {
        throw new Error("glTF SPZ: invalid WASM cloud");
    }
    const data = new ArrayBuffer(count * 32);
    const floats = new Float32Array(data);
    const packed = new Uint8Array(data);
    for (let point = 0; point < count; point++) {
        for (let axis = 0; axis < 3; axis++) {
            floats[point * 8 + axis] = cloud.positions[point * 3 + axis]!;
            floats[point * 8 + 3 + axis] = Math.exp(cloud.scales[point * 3 + axis]!);
            packed[point * 32 + 24 + axis] = byte((0.5 + 0.28209479177387814 * cloud.colors[point * 3 + axis]!) * 255);
        }
        packed[point * 32 + 27] = byte(255 / (1 + Math.exp(-cloud.alphas[point]!)));
        for (let component = 0; component < 4; component++) {
            packed[point * 32 + 28 + component] = byte(127.5 * (1 + cloud.rotations[point * 4 + ((component + 3) % 4)]!));
        }
    }
    return {
        data,
        trainedWithAntialiasing: cloud.antialiased,
        ...(degree ? { shDegree: degree, sh: Uint8Array.from(cloud.sh, (value) => byte(value * 128 + 128)) } : {}),
    };
}

/** @internal Load the optional V4 codec only when the asset actually requires it. */
export async function decodeSpzWasm(bytes: Uint8Array, url: string): Promise<GltfSpzData> {
    if (typeof WebAssembly !== "object") {
        throw new Error("glTF SPZ: V4 requires WebAssembly");
    }
    const module = await _loadSpzModule(url);
    return packSpzCloud(module.loadSpzFromBuffer(bytes, { to: module.CoordinateSystem.LUF }));
}
