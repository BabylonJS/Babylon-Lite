import type { EngineContext } from "../engine/engine.js";
import { TU } from "../engine/gpu-flags.js";
import { acquireTexture } from "../resource/texture-acquire.js";
import { getOrCreateSampler } from "../resource/sampler-pool.js";
import type { Texture3D } from "../texture/pixels-texture.js";

/** Upload single-channel 3D density data (row-major x, then y, then z) as an r8unorm mask texture for
 *  `FogVolumeOptions.densityMask`, with a repeating trilinear sampler. Release it with `releaseTexture`. */
export function createFogVolumeDensityTexture(engine: EngineContext, options: { width: number; height: number; depth: number; data: Uint8Array; label?: string }): Texture3D {
    const { width, height, depth, data } = options;
    for (const size of [width, height, depth]) {
        if (!Number.isSafeInteger(size) || size <= 0) {
            throw new RangeError("Fog density textures require positive integer dimensions.");
        }
    }
    if (!(data instanceof Uint8Array) || data.length !== width * height * depth) {
        throw new RangeError("Fog density texture data must hold width * height * depth bytes.");
    }
    const device = engine._device;
    const texture = device.createTexture({
        label: options.label ?? "fog-volume-density",
        size: [width, height, depth],
        dimension: "3d",
        format: "r8unorm",
        usage: TU.TEXTURE_BINDING | TU.COPY_DST,
    });
    device.queue.writeTexture({ texture }, data, { bytesPerRow: width, rowsPerImage: height }, [width, height, depth]);
    const sampler = getOrCreateSampler(engine, { addressModeU: "repeat", addressModeV: "repeat", addressModeW: "repeat", magFilter: "linear", minFilter: "linear" });
    const handle: Texture3D = { texture, view: texture.createView({ dimension: "3d" }), sampler, width, height, depth, _engine: engine };
    acquireTexture(handle);
    return handle;
}

/** Tileable fractal value noise in [0, 1] (cube of `size` voxels), a ready-made cloudy density mask.
 *  `frequency` lattice cells per tile on the first octave; `contrast` sharpens the billows. */
export function createFogVolumeNoiseData(options: { size: number; frequency?: number; octaves?: number; contrast?: number; seed?: number }): Uint8Array {
    const size = options.size;
    const frequency = options.frequency ?? 4;
    const octaves = options.octaves ?? 3;
    const contrast = options.contrast ?? 1.5;
    if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(frequency) || frequency <= 0 || !Number.isSafeInteger(octaves) || octaves <= 0) {
        throw new RangeError("Fog noise requires a positive integer size, frequency and octave count.");
    }
    const seed = (options.seed ?? 1) >>> 0;
    const hash = (x: number, y: number, z: number, period: number): number => {
        let h = Math.imul(((x % period) + period) % period, 374761393) ^ Math.imul(((y % period) + period) % period, 668265263);
        h ^= Math.imul(((z % period) + period) % period, 2147483647) ^ seed;
        h = Math.imul(h ^ (h >>> 13), 1274126177);
        return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
    };
    const smooth = (t: number): number => t * t * (3 - 2 * t);
    const data = new Uint8Array(size * size * size);
    let index = 0;
    for (let z = 0; z < size; z++) {
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                let value = 0;
                let amplitude = 0.5;
                let total = 0;
                for (let octave = 0; octave < octaves; octave++) {
                    const period = frequency << octave;
                    const fx = (x / size) * period;
                    const fy = (y / size) * period;
                    const fz = (z / size) * period;
                    const ix = Math.floor(fx);
                    const iy = Math.floor(fy);
                    const iz = Math.floor(fz);
                    const tx = smooth(fx - ix);
                    const ty = smooth(fy - iy);
                    const tz = smooth(fz - iz);
                    const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
                    const corner = (dx: number, dy: number, dz: number): number => hash(ix + dx, iy + dy, iz + dz, period);
                    const n = lerp(
                        lerp(lerp(corner(0, 0, 0), corner(1, 0, 0), tx), lerp(corner(0, 1, 0), corner(1, 1, 0), tx), ty),
                        lerp(lerp(corner(0, 0, 1), corner(1, 0, 1), tx), lerp(corner(0, 1, 1), corner(1, 1, 1), tx), ty),
                        tz
                    );
                    value += n * amplitude;
                    total += amplitude;
                    amplitude *= 0.5;
                }
                const shaped = Math.min(1, Math.max(0, (value / total - 0.5) * contrast + 0.5));
                data[index++] = Math.round(shaped * 255);
            }
        }
    }
    return data;
}
