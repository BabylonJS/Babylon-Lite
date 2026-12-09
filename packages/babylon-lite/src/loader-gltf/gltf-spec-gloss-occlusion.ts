import type { Texture2D } from "../texture/texture-2d.js";
import type { GltfMatExtCtx } from "./gltf-material.js";

/** @internal Neutralize the unused ORM channels without replacing the authored sampler or UVs. */
export async function uploadSpecGlossOcclusion(ctx: GltfMatExtCtx, image: ImageBitmap, texInfo: unknown): Promise<Texture2D> {
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height);
    for (let i = 0; i < pixels.data.length; i += 4) {
        pixels.data[i + 1] = 255;
        pixels.data[i + 2] = 0;
    }
    context.putImageData(pixels, 0, 0);
    const bitmap = await createImageBitmap(canvas);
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
