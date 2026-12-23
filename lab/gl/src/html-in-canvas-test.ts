/**
 * Browser checks for HTML-in-Canvas element textures. Pixels are verified by
 * drawing texture regions through `createSpriteRenderer` (blending disabled,
 * identity matrices, no inset) into a render target and reading it back, so the
 * page exercises the same public path an application uses.
 */
import {
    bindRenderTarget,
    clearEngine,
    createGLEngine,
    createHtmlInCanvasAtlas,
    createHtmlInCanvasTexture,
    createRawTexture,
    createRenderTarget,
    createSpriteRenderer,
    disposeHtmlInCanvasTexture,
    disposeRenderTarget,
    GLBlendMode,
    isEffectReady,
    isHtmlInCanvasSupported,
    readRenderTargetPixels,
    renderSprites,
    requestHtmlInCanvasTextureUpdate,
    restoreDefaultFramebuffer,
    setHtmlInCanvasAtlasElement,
    setSpriteRendererTexture,
    setViewport,
    whenHtmlInCanvasTextureReady,
    type GLHtmlInCanvasRegion,
    type GLHtmlInCanvasTexture,
    type GLSprite,
} from "babylon-lite-gl";

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
const result = document.getElementById("result") as HTMLParagraphElement;
const engine = createGLEngine(canvas);
const supported = isHtmlInCanvasSupported(engine);
// Independent of the production detector, so a detector regression fails the tests instead of skipping them.
const probe =
    typeof (WebGL2RenderingContext.prototype as unknown as Record<string, unknown>).texElementSubImage2D === "function" &&
    "content" in HTMLCanvasElement.prototype &&
    typeof (HTMLCanvasElement.prototype as unknown as Record<string, unknown>).requestPaint === "function" &&
    typeof (HTMLCanvasElement.prototype as unknown as Record<string, unknown>).getElementImageDefaultSize === "function";
const renderer = createSpriteRenderer(engine, { capacity: 1, texture: createRawTexture(engine, null, 1, 1), epsilon: 0, blendMode: GLBlendMode.DISABLE });

/** Wait until the sprite effect is linked (at load and after a context restore). */
async function spritesReady(): Promise<void> {
    while (!isEffectReady(renderer._effect)) {
        await frame();
    }
}

// Test instrumentation only: count uploads per source element.
const uploadCounts = new Map<unknown, number>();
const gl = engine.gl as unknown as { texElementSubImage2D?: (...args: unknown[]) => void };
const upload = gl.texElementSubImage2D;
if (upload !== undefined) {
    gl.texElementSubImage2D = function (this: unknown, ...args: unknown[]) {
        upload.apply(this, args);
        uploadCounts.set(args[4], (uploadCounts.get(args[4]) ?? 0) + 1);
    };
}

function quadrants(colors: [string, string, string, string]): HTMLElement {
    const el = document.createElement("div");
    el.className = "quad";
    for (const color of colors) {
        const cell = document.createElement("div");
        cell.style.background = color;
        el.appendChild(cell);
    }
    document.body.appendChild(el);
    return el;
}

function solid(color: string): HTMLElement {
    const el = document.createElement("div");
    el.className = "solid";
    el.style.background = color;
    document.body.appendChild(el);
    return el;
}

function frame(): Promise<void> {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/** Draw `region` of `tex` into a region-sized target and return its pixels as
 *  rows from the top (row 0 = top of the drawn sprite). */
function readRegion(tex: GLHtmlInCanvasTexture, region: GLHtmlInCanvasRegion): number[][][] {
    setSpriteRendererTexture(renderer, tex);
    const rt = createRenderTarget(engine, region.width, region.height);
    bindRenderTarget(rt);
    setViewport(engine, { x: 0, y: 0, w: region.width, h: region.height });
    clearEngine(engine, { color: { r: 0, g: 0, b: 0, a: 0 } });
    const sprite: GLSprite = {
        position: { x: 0, y: 0, z: 0 },
        width: 2,
        height: 2,
        angle: 0,
        uOffset: region.uOffset,
        vOffset: region.vOffset,
        uSize: region.uSize,
        vSize: region.vSize,
    };
    renderSprites(renderer, [sprite], 0, IDENTITY, IDENTITY);
    const data = readRenderTargetPixels(rt) as Uint8Array;
    restoreDefaultFramebuffer(engine);
    disposeRenderTarget(rt);
    const rows: number[][][] = [];
    for (let y = region.height - 1; y >= 0; y--) {
        const row: number[][] = [];
        for (let x = 0; x < region.width; x++) {
            const o = (y * region.width + x) * 4;
            row.push([data[o]!, data[o + 1]!, data[o + 2]!, data[o + 3]!]);
        }
        rows.push(row);
    }
    return rows;
}

/** Corner samples (one texel in from each corner) of a region, as [r,g,b,a]. */
function corners(tex: GLHtmlInCanvasTexture, region = tex.regions[0]!) {
    const rows = readRegion(tex, region);
    const w = region.width;
    const h = region.height;
    return { topLeft: rows[1]![1], topRight: rows[1]![w - 2], bottomLeft: rows[h - 2]![1], bottomRight: rows[h - 2]![w - 2], size: [w, h] };
}

const quad: [string, string, string, string] = ["rgb(255, 0, 0)", "rgb(0, 255, 0)", "rgb(0, 0, 255)", "rgb(255, 255, 255)"];
const state: Record<string, GLHtmlInCanvasTexture> = {};
const elements: Record<string, HTMLElement> = {};

const api = {
    supported,
    probe,
    async single(options: { invertY?: boolean; premultiplyAlpha?: boolean; autoUpdate?: boolean; captureOnce?: boolean; alpha?: boolean } = {}) {
        const el = quadrants(options.alpha ? (["rgba(255, 0, 0, 0.5)", ...quad.slice(1)] as typeof quad) : quad);
        const tex = createHtmlInCanvasTexture(engine, el, options);
        state.single = tex;
        elements.single = el;
        await whenHtmlInCanvasTextureReady(tex);
        return corners(tex);
    },
    async captureOnce() {
        await api.single({ captureOnce: true });
        const el = elements.single!;
        return { released: el.parentElement === document.body && !el.hasAttribute("drawable") && !el.inert };
    },
    read(name = "single") {
        return corners(state[name]!);
    },
    recolorTopLeft(color: string) {
        (elements.single!.firstElementChild as HTMLElement).style.background = color;
    },
    requestUpdate(name = "single") {
        requestHtmlInCanvasTextureUpdate(state[name]!);
    },
    async frames(count: number) {
        for (let i = 0; i < count; i++) {
            await frame();
        }
    },
    uploads(name = "single") {
        return uploadCounts.get(elements[name]) ?? 0;
    },
    async loseAndRestore() {
        const ext = engine.gl.getExtension("WEBGL_lose_context");
        if (!ext) {
            return null;
        }
        const lost = new Promise<void>((resolve) => canvas.addEventListener("webglcontextlost", () => resolve(), { once: true }));
        const restored = new Promise<void>((resolve) => canvas.addEventListener("webglcontextrestored", () => resolve(), { once: true }));
        ext.loseContext();
        // `webglcontextlost` is dispatched as a queued task, which a frame callback can precede.
        await lost;
        const tex = state.single!;
        let settled = false;
        const ready = whenHtmlInCanvasTextureReady(tex).then(() => void (settled = true));
        await frame();
        const settledWhileLost = settled;
        ext.restoreContext();
        await restored;
        await ready;
        await spritesReady();
        await frame();
        return { settledWhileLost, regionReady: tex.regions[0]!.isReady, corners: corners(tex) };
    },
    async atlas() {
        const a = solid("rgb(255, 0, 0)");
        const b = solid("rgb(0, 0, 255)");
        elements.a = a;
        elements.b = b;
        const atlas = createHtmlInCanvasAtlas(engine, 64, 32);
        state.atlas = atlas;
        const regionA = setHtmlInCanvasAtlasElement(atlas, a, 0, 0);
        const regionB = setHtmlInCanvasAtlasElement(atlas, b, 32, 16);
        await whenHtmlInCanvasTextureReady(atlas);
        return {
            uv: [regionA, regionB].map((r) => [r.uOffset, r.vOffset, r.uSize, r.vSize]),
            colors: [corners(atlas, regionA).topLeft, corners(atlas, regionB).bottomRight],
            uploads: [api.uploads("a"), api.uploads("b")],
        };
    },
    recolor(name: string, color: string) {
        elements[name]!.style.background = color;
    },
    atlasColors() {
        const atlas = state.atlas!;
        return { colors: atlas.regions.map((r) => corners(atlas, r).topLeft), uploads: [api.uploads("a"), api.uploads("b")] };
    },
    /** Default size of one element and the inferred size of a full-border-box crop of another, on a padded canvas. */
    async paddedCrop(borderBox: boolean) {
        canvas.style.padding = "10px";
        if (borderBox) {
            Object.assign(canvas.style, { boxSizing: "border-box", width: "148px", height: "84px" });
        }
        const full = createHtmlInCanvasTexture(engine, quadrants(quad));
        const crop = createHtmlInCanvasTexture(engine, quadrants(quad), { sourceRect: { x: 0, y: 0, width: 32, height: 16 } });
        try {
            await Promise.all([whenHtmlInCanvasTextureReady(full), whenHtmlInCanvasTextureReady(crop)]);
            return [full.width, full.height, crop.width, crop.height];
        } finally {
            canvas.style.cssText = "";
            disposeHtmlInCanvasTexture(full);
            disposeHtmlInCanvasTexture(crop);
        }
    },
    async hidden() {
        canvas.style.visibility = "hidden";
        const tex = createHtmlInCanvasTexture(engine, quadrants(quad));
        try {
            await whenHtmlInCanvasTextureReady(tex);
            return "resolved";
        } catch (error) {
            return (error as { code: string }).code;
        } finally {
            canvas.style.visibility = "";
            disposeHtmlInCanvasTexture(tex);
        }
    },
};

(window as unknown as { hic: typeof api }).hic = api;
void spritesReady().then(() => {
    canvas.dataset.result = "loaded";
    result.textContent = supported ? "HTML-in-Canvas supported" : "HTML-in-Canvas unsupported";
});
