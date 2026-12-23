import { expect, test, type Page } from "@playwright/test";

type Rgba = [number, number, number, number];
interface Corners {
    topLeft: Rgba;
    topRight: Rgba;
    bottomLeft: Rgba;
    bottomRight: Rgba;
    size: [number, number];
}
interface Hic {
    supported: boolean;
    probe: boolean;
    single(options?: { invertY?: boolean; premultiplyAlpha?: boolean; autoUpdate?: boolean; alpha?: boolean }): Promise<Corners>;
    captureOnce(): Promise<{ released: boolean }>;
    read(name?: string): Corners;
    recolorTopLeft(color: string): void;
    requestUpdate(name?: string): void;
    frames(count: number): Promise<void>;
    uploads(name?: string): number;
    loseAndRestore(): Promise<{ settledWhileLost: boolean; regionReady: boolean; corners: Corners } | null>;
    atlas(): Promise<{ uv: number[][]; colors: Rgba[]; uploads: number[] }>;
    recolor(name: string, color: string): void;
    atlasColors(): { colors: Rgba[]; uploads: number[] };
    hidden(): Promise<string>;
    paddedCrop(borderBox: boolean): Promise<number[]>;
}

const RED: Rgba = [255, 0, 0, 255];
const GREEN: Rgba = [0, 255, 0, 255];
const BLUE: Rgba = [0, 0, 255, 255];
const WHITE: Rgba = [255, 255, 255, 255];
const YELLOW: Rgba = [255, 255, 0, 255];

async function open(page: Page): Promise<void> {
    await page.goto("/gl/html-in-canvas-test.html");
    await expect(page.locator("#renderCanvas")).toHaveAttribute("data-result", "loaded");
    const { supported, probe } = await page.evaluate(() => {
        const { supported, probe } = (window as unknown as { hic: Hic }).hic;
        return { supported, probe };
    });
    // Compared before skipping, so a detector false positive fails instead of being skipped.
    expect(supported, "isHtmlInCanvasSupported disagrees with the browser capability probe").toBe(probe);
    test.skip(!probe, "HTML-in-Canvas (texElementSubImage2D) is unavailable in this browser");
}

function hic<T>(page: Page, fn: (api: Hic, arg: unknown) => T | Promise<T>, arg?: unknown): Promise<T> {
    return page.evaluate(([source, value]) => new Function("api", "arg", `return (${source})(api, arg);`)((window as unknown as { hic: Hic }).hic, value), [
        fn.toString(),
        arg,
    ] as const);
}

test("uploads an element top-row-first at its default size", async ({ page }) => {
    await open(page);
    const corners = await hic(page, (api) => api.single());
    expect(corners).toEqual({ topLeft: RED, topRight: GREEN, bottomLeft: BLUE, bottomRight: WHITE, size: [32, 16] });
});

test("invertY flips rows and premultiplyAlpha premultiplies", async ({ page }) => {
    await open(page);
    const flipped = await hic(page, (api) => api.single({ invertY: true }));
    expect(flipped).toMatchObject({ topLeft: BLUE, bottomRight: GREEN });
    const straight = await hic(page, (api) => api.single({ alpha: true }));
    expect(straight.topLeft[0]).toBe(255);
    expect(Math.abs(straight.topLeft[3] - 128)).toBeLessThanOrEqual(1);
    const premultiplied = await hic(page, (api) => api.single({ alpha: true, premultiplyAlpha: true }));
    expect(Math.abs(premultiplied.topLeft[0] - 128)).toBeLessThanOrEqual(1);
});

test("autoUpdate re-uploads when the element changes", async ({ page }) => {
    await open(page);
    await hic(page, (api) => api.single());
    await hic(page, (api) => api.recolorTopLeft("rgb(255, 255, 0)"));
    await expect.poll(() => hic(page, (api) => api.read().topLeft)).toEqual(YELLOW);
});

test("manual updates upload only on request", async ({ page }) => {
    await open(page);
    await hic(page, (api) => api.single({ autoUpdate: false }));
    await hic(page, (api) => api.recolorTopLeft("rgb(255, 255, 0)"));
    await hic(page, (api) => api.frames(5));
    expect(await hic(page, (api) => api.read().topLeft)).toEqual(RED);
    await hic(page, (api) => api.requestUpdate());
    await expect.poll(() => hic(page, (api) => api.read().topLeft)).toEqual(YELLOW);
});

test("re-uploads after WEBGL_lose_context loss and restore", async ({ page }) => {
    await open(page);
    await hic(page, (api) => api.single());
    const restored = await hic(page, (api) => api.loseAndRestore());
    test.skip(restored === null, "WEBGL_lose_context is unavailable");
    expect(restored).toEqual({ settledWhileLost: false, regionReady: true, corners: { topLeft: RED, topRight: GREEN, bottomLeft: BLUE, bottomRight: WHITE, size: [32, 16] } });
});

test("captureOnce releases the element and restores pixels from its snapshot", async ({ page }) => {
    await open(page);
    expect(await hic(page, (api) => api.captureOnce())).toEqual({ released: true });
    await hic(page, (api) => api.recolorTopLeft("rgb(255, 255, 0)"));
    await hic(page, (api) => api.frames(3));
    const restored = await hic(page, (api) => api.loseAndRestore());
    test.skip(restored === null, "WEBGL_lose_context is unavailable");
    expect(restored!.corners).toMatchObject({ topLeft: RED, bottomRight: WHITE });
});

test("atlas regions update independently and draw through the sprite renderer", async ({ page }) => {
    await open(page);
    const atlas = await hic(page, (api) => api.atlas());
    expect(atlas.uv).toEqual([
        [0, 0, 16, 16],
        [0.5, 0.5, 16, 16],
    ]);
    expect(atlas.colors).toEqual([RED, BLUE]);
    await hic(page, (api) => api.recolor("b", "rgb(0, 255, 0)"));
    await expect.poll(() => hic(page, (api) => api.atlasColors().colors)).toEqual([RED, GREEN]);
    const { uploads } = await hic(page, (api) => api.atlasColors());
    expect(uploads[0]).toBe(atlas.uploads[0]);
    expect(uploads[1]).toBeGreaterThan(atlas.uploads[1]!);
});

test("readiness rejects while the canvas is visibility:hidden", async ({ page }) => {
    await open(page);
    expect(await hic(page, (api) => api.hidden())).toBe("not-rendered");
});

test("crops scale by the canvas content box, not its padding", async ({ page }) => {
    await open(page);
    for (const borderBox of [false, true]) {
        const [fullWidth, fullHeight, cropWidth, cropHeight] = await hic(page, (api, arg) => api.paddedCrop(arg as boolean), borderBox);
        expect([cropWidth, cropHeight], `box-sizing: ${borderBox ? "border-box" : "content-box"}`).toEqual([fullWidth, fullHeight]);
    }
});
