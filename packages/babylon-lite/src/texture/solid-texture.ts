/** Create a 1×1 solid-color texture for flat-color PBR materials.
 *  Avoids loading an image — just writes 4 bytes to a tiny GPU texture. */

import { U8 } from "../engine/typed-arrays.js";
import { TU } from "../engine/gpu-flags.js";
import type { Texture2D } from "./texture-2d.js";
import type { EngineContext } from "../engine/engine.js";
import { getBilinearSampler } from "../resource/samplers.js";
import { acquireTexture } from "../resource/texture-acquire.js";

/** Create a 1×1 solid-color `Texture2D` from straight RGBA components in [0, 1].
 *  @param engine - Engine context.
 *  @param r - Red channel (0–1).
 *  @param g - Green channel (0–1).
 *  @param b - Blue channel (0–1).
 *  @param a - Alpha channel (0–1). Default 1.0.
 *  @returns A bilinear-sampled `Texture2D` backed by a tiny GPU texture. */
export function createSolidTexture2D(engine: EngineContext, r: number, g: number, b: number, a: number = 1.0): Texture2D {
    const device = engine._device;
    const texture = device.createTexture({
        size: { width: 1, height: 1 },
        format: "rgba8unorm",
        usage: TU.TEXTURE_BINDING | TU.COPY_DST,
    });

    const data = new U8([Math.round(r * 255), Math.round(g * 255), Math.round(b * 255), Math.round(a * 255)]);
    device.queue.writeTexture({ texture }, data, { bytesPerRow: 4, rowsPerImage: 1 }, { width: 1, height: 1 });

    const sampler = getBilinearSampler(engine);

    const tex: Texture2D = { texture, view: texture.createView(), sampler, width: 1, height: 1, _engine: engine };
    engine._dlr?.s(tex, r, g, b, a);
    // Creation-time ownership ref, as every other texture factory takes. Without it the
    // ref count starts at 0 instead of 1, so the FIRST `releaseTexture` — a single mesh
    // leaving the scene — destroys a texture the material still points at, and every
    // later frame submits the dead texture.
    acquireTexture(tex);
    return tex;
}
