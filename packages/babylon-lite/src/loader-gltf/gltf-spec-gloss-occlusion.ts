import { TU } from "../engine/gpu-flags.js";
import { readTexturePixels } from "../texture/read-texture-pixels.js";
import type { Texture2D } from "../texture/texture-2d.js";
import type { GltfMatExtCtx } from "./gltf-material.js";

/** @internal Neutralize the unused ORM channels without replacing the authored sampler or UVs. */
export async function uploadSpecGlossOcclusion(ctx: GltfMatExtCtx, image: ImageBitmap, texInfo: unknown): Promise<Texture2D> {
    const { width, height } = image;
    const device = ctx._engine._device;
    const source = device.createTexture({ size: { width, height }, format: "rgba8unorm", usage: TU.COPY_DST | TU.COPY_SRC | TU.RENDER_ATTACHMENT });
    let pixels: Uint8Array<ArrayBuffer>;
    try {
        // Canvas compositing discards RGB at zero alpha, but glTF occlusion reads red regardless of alpha.
        device.queue.copyExternalImageToTexture({ source: image }, { texture: source, premultipliedAlpha: false }, { width, height });
        pixels = await readTexturePixels(device, source);
    } finally {
        source.destroy();
    }
    for (let i = 0; i < pixels.length; i += 4) {
        pixels[i + 1] = 255;
        pixels[i + 2] = 0;
        pixels[i + 3] = 255;
    }
    const bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(pixels.buffer), width, height), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
    let uploaded = false;
    try {
        const texture = ctx._uploadImage(bitmap, false, texInfo);
        uploaded = true;
        return texture;
    } finally {
        if (!uploaded || !ctx._engine._dlr) {
            bitmap.close();
        }
    }
}
