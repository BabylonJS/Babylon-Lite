import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { decodeEnvFaces, joinOwned, loadBrdfImage } from "../../../packages/babylon-lite/src/loader-env/env-helpers";

describe("loadBrdfImage", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("loads the byte-identical bundled PNG without an application asset URL", async () => {
        const image = { close: vi.fn() } as unknown as ImageBitmap;
        const decode = vi.fn(async (_blob: Blob, _options: ImageBitmapOptions) => image);
        vi.stubGlobal("createImageBitmap", decode);
        // A `connect-src 'self'` CSP blocks `fetch(data:...)`, so the default must never be fetched.
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        await expect(loadBrdfImage()).resolves.toBe(image);
        expect(fetchMock).not.toHaveBeenCalled();

        const [blob, options] = decode.mock.calls[0]!;
        expect(blob.type).toBe("image/png");
        expect(Buffer.from(await blob.arrayBuffer())).toEqual(readFileSync(resolve(__dirname, "../../../packages/babylon-lite/assets/brdf-lut.png")));
        expect(options).toEqual({ premultiplyAlpha: "none", colorSpaceConversion: "none" });
        expect(image.close).not.toHaveBeenCalled();
    });

    it("fetches an explicit empty override instead of substituting the bundled default", async () => {
        const fetchMock = vi.fn(async () => new Response("not found", { status: 404 }));
        vi.stubGlobal("fetch", fetchMock);

        await expect(loadBrdfImage("")).rejects.toThrow(/BRDF LUT '' is not an image \(404/);
        expect(fetchMock).toHaveBeenCalledWith("");
    });

    it("reports a clear error when an SPA fallback returns HTML for the BRDF LUT", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }))
        );

        await expect(loadBrdfImage("/brdf-lut.png")).rejects.toThrow(/BRDF LUT '\/brdf-lut\.png' is not an image \(200 text\/html/);
    });

    it("reports a clear error when the BRDF LUT is missing outright", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("not found", { status: 404, headers: { "content-type": "text/plain" } }))
        );

        await expect(loadBrdfImage("/brdf-lut.png")).rejects.toThrow(/BRDF LUT '\/brdf-lut\.png' is not an image \(404 /);
    });

    it("allows image data served with a generic binary content type", async () => {
        const image = {} as ImageBitmap;
        const createImageBitmapMock = vi.fn(async () => image);
        vi.stubGlobal("createImageBitmap", createImageBitmapMock);
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "application/octet-stream" } }))
        );

        await expect(loadBrdfImage("https://cdn.example.com/brdf.png")).resolves.toBe(image);
        expect(createImageBitmapMock).toHaveBeenCalledOnce();
    });

    it("reports a clear error when a 200 response is not a decodable image", async () => {
        vi.stubGlobal(
            "createImageBitmap",
            vi.fn(async () => {
                throw new DOMException("The source image could not be decoded", "InvalidStateError");
            })
        );
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } }))
        );

        await expect(loadBrdfImage("/brdf-lut.png")).rejects.toThrow(/BRDF LUT '\/brdf-lut\.png' is not an image \(200 image\/png/);
    });

    it("rejects a non-OK response even when its body decodes as an image", async () => {
        const createImageBitmapMock = vi.fn(async () => ({}) as ImageBitmap);
        vi.stubGlobal("createImageBitmap", createImageBitmapMock);
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 404, headers: { "content-type": "image/png" } }))
        );

        await expect(loadBrdfImage("/brdf-lut.png")).rejects.toThrow(/BRDF LUT '\/brdf-lut\.png' is not an image \(404 image\/png/);
        expect(createImageBitmapMock).not.toHaveBeenCalled();
    });
});

describe("joinOwned", () => {
    it("rejects with the first failure and releases a sibling that succeeds later", async () => {
        const failure = new Error("first");
        let resolveLater!: (value: string) => void;
        const later = new Promise<string>((resolve) => {
            resolveLater = resolve;
        });
        const release = vi.fn();

        await expect(joinOwned(Promise.reject(failure), later, vi.fn(), release)).rejects.toBe(failure);
        expect(release).not.toHaveBeenCalled();
        resolveLater("bitmap");
        await later;
        await Promise.resolve();
        expect(release).toHaveBeenCalledWith("bitmap");
    });
});

describe("decodeEnvFaces", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("rejects on the first failed face without waiting for a pending sibling, then closes every bitmap", async () => {
        const decoded = { close: vi.fn() } as unknown as ImageBitmap;
        const late = { close: vi.fn() } as unknown as ImageBitmap;
        let resolveLate!: (bitmap: ImageBitmap) => void;
        const failure = new Error("corrupt face");
        const results = [Promise.resolve(decoded), Promise.reject(failure), new Promise<ImageBitmap>((resolve) => (resolveLate = resolve))];
        vi.stubGlobal(
            "createImageBitmap",
            vi.fn(() => results.shift()!)
        );

        await expect(decodeEnvFaces([new Blob(), new Blob(), new Blob()])).rejects.toBe(failure);
        await Promise.resolve();
        expect(decoded.close).toHaveBeenCalledOnce();
        expect(late.close).not.toHaveBeenCalled();

        resolveLate(late);
        await Promise.resolve();
        await Promise.resolve();
        expect(late.close).toHaveBeenCalledOnce();
    });
});
