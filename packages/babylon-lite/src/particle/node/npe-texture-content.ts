import type { NpeTextureContent, NpeTextureValue } from "./npe-value.js";
import type { NpeBuildContext } from "./npe-build.js";

/** @internal Install decoded pixels immediately on replay, or await the shared decode on the initial build. */
export function prepareNpeTexture(ctx: NpeBuildContext, source: NpeTextureValue, install: (content: NpeTextureContent) => void): void {
    if (source._pixels !== undefined) {
        if (source._pixels) {
            install(source._pixels);
        }
        return;
    }
    ctx.addBuildPromise(
        loadNpeTextureContent(source).then(
            (content) => {
                source._pixels = content;
                if (content) {
                    install(content);
                }
            },
            () => {
                // As for the original system, unavailable CPU maps leave the update disabled.
                source._pixels = null;
            }
        )
    );
}

/** Decode and cache the CPU RGBA content of a texture-valued NPE source. URLs with non-fetchable schemes resolve to null. */
export function loadNpeTextureContent(source: NpeTextureValue): Promise<NpeTextureContent | null> {
    if (!source._content) {
        const url = source.url;
        source._content = url && !/^(?!https?:|data:|blob:)[a-z][a-z\d+.-]*:/i.test(url) ? decodeTexture(source) : Promise.resolve(null);
    }
    return source._content;
}

async function decodeTexture(source: NpeTextureValue): Promise<NpeTextureContent> {
    const response = await fetch(source.url);
    if (!response.ok) {
        throw new Error(`NodeParticle: failed to load texture "${source.url}"`);
    }
    const bitmap = await createImageBitmap(await response.blob(), {
        premultiplyAlpha: "none",
        colorSpaceConversion: "none",
    });

    try {
        let context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
        if (typeof OffscreenCanvas !== "undefined") {
            context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d", { willReadFrequently: true });
        } else {
            const canvas = document.createElement("canvas");
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            context = canvas.getContext("2d", { willReadFrequently: true });
        }
        if (!context) {
            throw new Error("NodeParticle: unable to decode texture content");
        }

        if (source.invertY) {
            context.setTransform(1, 0, 0, -1, 0, bitmap.height);
        }
        context.drawImage(bitmap, 0, 0);
        const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
        return { width: bitmap.width, height: bitmap.height, data };
    } finally {
        bitmap.close();
    }
}
