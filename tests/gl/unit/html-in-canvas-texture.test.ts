import { describe, expect, it } from "vitest";
import { createGLEngine, createHostOwnedGLEngine, disposeGLEngine } from "../../../packages/babylon-lite-gl/src/context";
import {
    createHtmlInCanvasAtlas,
    createHtmlInCanvasTexture,
    disposeHtmlInCanvasTexture,
    isHtmlInCanvasSupported,
    removeHtmlInCanvasAtlasElement,
    requestHtmlInCanvasTextureUpdate,
    setHtmlInCanvasAtlasElement,
    whenHtmlInCanvasTextureReady,
    type GLElementImage,
    type GLHtmlInCanvasError,
} from "../../../packages/babylon-lite-gl/src/html-in-canvas-texture";
import { createMockCanvas, createMockGL, fireLost, fireRestored, type MockCanvas, type MockGL } from "./_lite-gl-mock";

// A mocked WICG HTML-in-Canvas surface: a tiny DOM (parent/child order,
// attributes, `inert`, `checkVisibility`), canvas paint events and the
// `texElementSubImage2D` upload, whose paint-record availability tests control.

class FakeNode {
    nodeType = 1;
    parentNode: FakeNode | null = null;
    children: FakeNode[] = [];
    inert = false;
    visible = true;
    offsetWidth = 10;
    attributes = new Map<string, string>();
    constructor(readonly name: string) {}
    get nextSibling(): FakeNode | null {
        const siblings = this.parentNode?.children ?? [];
        return siblings[siblings.indexOf(this) + 1] ?? null;
    }
    appendChild(child: FakeNode): void {
        this.insertBefore(child, null);
    }
    insertBefore(child: FakeNode, ref: FakeNode | null): void {
        if (ref !== null && ref.parentNode !== this) {
            const error = new Error("The node before which the new node is to be inserted is not a child of this node.");
            error.name = "NotFoundError";
            throw error;
        }
        child.parentNode?.removeChild(child);
        const index = ref === null ? this.children.length : this.children.indexOf(ref);
        this.children.splice(index, 0, child);
        child.parentNode = this;
    }
    removeChild(child: FakeNode): void {
        this.children.splice(this.children.indexOf(child), 1);
        child.parentNode = null;
    }
    contains(node: FakeNode | null): boolean {
        for (let n = node; n !== null; n = n.parentNode) {
            if (n === this) {
                return true;
            }
        }
        return false;
    }
    getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
    }
    setAttribute(name: string, value: string): void {
        this.attributes.set(name, value);
    }
    hasAttribute(name: string): boolean {
        return this.attributes.has(name);
    }
    removeAttribute(name: string): void {
        this.attributes.delete(name);
    }
    checkVisibility(): boolean {
        return this.visible;
    }
}

function invalidState(): Error {
    const error = new Error("No cached paint record for element.");
    error.name = "InvalidStateError";
    return error;
}

interface Harness {
    mock: MockGL;
    canvas: MockCanvas & FakeNode;
    engine: ReturnType<typeof createGLEngine>;
    /** Elements without a paint record; uploads and size queries throw InvalidStateError. */
    noRecord: Set<unknown>;
    sizes: Map<unknown, { width: number; height: number }>;
    paintRequests: () => number;
    paint: (changed?: unknown[]) => void;
    uploads: () => unknown[][];
}

function setup(options: { hostOwned?: boolean; withUpload?: boolean } = {}): Harness {
    const mock = createMockGL();
    const gl = mock.gl as unknown as Record<string, unknown>;
    const noRecord = new Set<unknown>();
    const sizes = new Map<unknown, { width: number; height: number }>();
    gl.texStorage2D = (...args: unknown[]): void => void mock.log.push({ name: "texStorage2D", args });
    if (options.withUpload !== false) {
        gl.texElementSubImage2D = (...args: unknown[]): void => {
            if (noRecord.has(args[4])) {
                throw invalidState();
            }
            mock.log.push({ name: "texElementSubImage2D", args });
        };
    }
    const base = createMockCanvas(mock);
    const node = new FakeNode("canvas");
    let requests = 0;
    const canvas = Object.assign(node, base, {
        style: {},
        requestPaint: () => void requests++,
        getElementImageDefaultSize: (source: unknown) => {
            if (noRecord.has(source)) {
                throw invalidState();
            }
            return sizes.get(source) ?? { width: 8, height: 4 };
        },
        captureElementImage: (element: unknown): GLElementImage => ({ close: () => undefined, element }) as GLElementImage,
    }) as unknown as MockCanvas & FakeNode;
    Object.defineProperty(canvas, "content", {
        get: () => canvas.getAttribute("content") ?? "fallback",
        set: (value: string) => canvas.setAttribute("content", value),
    });
    const engine = options.hostOwned ? createHostOwnedGLEngine(canvas) : createGLEngine(canvas);
    return {
        mock,
        canvas,
        engine,
        noRecord,
        sizes,
        paintRequests: () => requests,
        paint: (changed) => {
            for (const listener of canvas.__listeners.filter((l) => l.type === "paint")) {
                listener.cb({ type: "paint", changedElements: changed ?? [] } as unknown as Event);
            }
        },
        uploads: () => mock.log.filter((c) => c.name === "texElementSubImage2D").map((c) => c.args),
    };
}

function element(name = "el", parent?: FakeNode): HTMLElement {
    const el = new FakeNode(name);
    parent?.appendChild(el);
    return el as unknown as HTMLElement;
}

async function rejection(promise: Promise<void>): Promise<GLHtmlInCanvasError> {
    try {
        await promise;
    } catch (error) {
        return error as GLHtmlInCanvasError;
    }
    throw new Error("expected the promise to reject");
}

describe("lite-gl: isHtmlInCanvasSupported", () => {
    it("requires the WebGL upload and a paint-capable DOM canvas", () => {
        expect(isHtmlInCanvasSupported(setup().engine)).toBe(true);
        expect(isHtmlInCanvasSupported(setup({ withUpload: false }).engine)).toBe(false);
        const { engine } = setup();
        delete (engine.canvas as unknown as Record<string, unknown>).requestPaint;
        expect(isHtmlInCanvasSupported(engine)).toBe(false);
    });

    it("accepts an OffscreenCanvas only through its ElementImage path", () => {
        const { engine } = setup();
        const canvas = engine.canvas as unknown as Record<string, unknown>;
        delete canvas.style;
        delete canvas.requestPaint;
        expect(isHtmlInCanvasSupported(engine)).toBe(true);
        delete canvas.getElementImageDefaultSize;
        expect(isHtmlInCanvasSupported(engine)).toBe(false);
    });
});

describe("lite-gl: HTML-in-Canvas hosting", () => {
    it("ref-counts the canvas and element opt-ins and restores the DOM exactly", () => {
        const { engine, canvas } = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const sibling = new FakeNode("sibling");
        parent.appendChild(sibling);
        (el as unknown as FakeNode).setAttribute("data-keep", "1");

        const a = createHtmlInCanvasTexture(engine, el);
        const b = createHtmlInCanvasTexture(engine, el);
        expect(canvas.getAttribute("content")).toBe("drawable");
        expect((el as unknown as FakeNode).parentNode).toBe(canvas);
        expect(el.hasAttribute("drawable")).toBe(true);
        expect(el.inert).toBe(true);

        disposeHtmlInCanvasTexture(a);
        expect((el as unknown as FakeNode).parentNode).toBe(canvas);
        expect(canvas.getAttribute("content")).toBe("drawable");

        disposeHtmlInCanvasTexture(b);
        expect(parent.children).toEqual([el, sibling]);
        expect(el.hasAttribute("drawable")).toBe(false);
        expect(el.getAttribute("data-keep")).toBe("1");
        expect(el.inert).toBe(false);
        expect(canvas.getAttribute("content")).toBeNull();
    });

    it("keeps pre-existing drawable, inert and content values", () => {
        const { engine, canvas } = setup();
        canvas.setAttribute("content", "fallback");
        const el = element();
        el.setAttribute("drawable", "");
        el.inert = true;
        disposeHtmlInCanvasTexture(createHtmlInCanvasTexture(engine, el));
        expect(el.hasAttribute("drawable")).toBe(true);
        expect(el.inert).toBe(true);
        expect((el as unknown as FakeNode).parentNode).toBeNull();
        expect(canvas.getAttribute("content")).toBe("fallback");
    });

    it("rejects an element hosted by another canvas without leaking opt-ins", () => {
        const first = setup();
        const second = setup();
        const el = element();
        createHtmlInCanvasTexture(first.engine, el);
        expect(() => createHtmlInCanvasTexture(second.engine, el)).toThrow(/another canvas/);
        expect(second.canvas.getAttribute("content")).toBeNull();
        expect(second.engine._textures.size).toBe(0);
        expect(second.canvas.__listeners.some((l) => l.type === "paint")).toBe(false);

        const atlas = createHtmlInCanvasAtlas(second.engine, 16, 16);
        expect(() => setHtmlInCanvasAtlasElement(atlas, el, 0, 0)).toThrow(/another canvas/);
        expect(atlas.regions).toEqual([]);
    });

    it("restores adjacent hosted siblings in their original order, whatever the release order", () => {
        for (const releaseFirst of ["a", "b"] as const) {
            const { engine } = setup();
            const parent = new FakeNode("parent");
            const a = element("a", parent);
            const b = element("b", parent);
            const c = new FakeNode("c");
            parent.appendChild(c);
            const atlas = createHtmlInCanvasAtlas(engine, 64, 64);
            setHtmlInCanvasAtlasElement(atlas, a, 0, 0);
            setHtmlInCanvasAtlasElement(atlas, b, 16, 0);
            expect(parent.children).toEqual([c]);

            removeHtmlInCanvasAtlasElement(atlas, releaseFirst === "a" ? a : b);
            disposeHtmlInCanvasTexture(atlas);
            expect(parent.children).toEqual([a, b, c]);
        }
    });
});

describe("lite-gl: HTML-in-Canvas readiness", () => {
    it("sizes storage at the first paint and uploads through the state cache", async () => {
        const h = setup();
        const el = element();
        h.sizes.set(el, { width: 40.2, height: 20 });
        const tex = createHtmlInCanvasTexture(h.engine, el, { invertY: true, premultiplyAlpha: true });
        expect(tex.isReady).toBe(false);
        expect(h.paintRequests()).toBe(1);

        h.paint([el]);
        await whenHtmlInCanvasTextureReady(tex);
        const gl = h.engine.gl;
        expect(h.mock.log.filter((c) => c.name === "texStorage2D").map((c) => c.args)).toEqual([[gl.TEXTURE_2D, 1, gl.RGBA8, 41, 20]]);
        expect(h.uploads()).toEqual([[gl.TEXTURE_2D, 0, 0, 0, el, { width: 41, height: 20 }]]);
        expect(h.mock.log).toContainEqual({ name: "pixelStorei", args: [gl.UNPACK_FLIP_Y_WEBGL, 1] });
        expect(h.mock.log).toContainEqual({ name: "pixelStorei", args: [gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1] });
        expect(h.engine._state.boundTextures[0]).toBe(tex.handle);
        expect(tex.isReady).toBe(true);
        expect(tex.regions[0]).toMatchObject({ width: 41, height: 20, uOffset: 0, vOffset: 0, uSize: 41, vSize: 20, isReady: true });
    });

    it("retries a missing paint record even without autoUpdate", async () => {
        const h = setup();
        const el = element();
        h.noRecord.add(el);
        const tex = createHtmlInCanvasTexture(h.engine, el, { autoUpdate: false });
        const ready = whenHtmlInCanvasTextureReady(tex);
        h.paint();
        h.paint();
        expect(h.paintRequests()).toBe(3);
        h.noRecord.delete(el);
        h.paint();
        await ready;
        expect(h.uploads()).toHaveLength(1);
        h.paint([el]);
        expect(h.uploads()).toHaveLength(1);
        expect(h.paintRequests()).toBe(3);
    });

    it("rejects after a bounded number of attempts and retries on request", async () => {
        const h = setup();
        const el = element();
        h.noRecord.add(el);
        const tex = createHtmlInCanvasTexture(h.engine, el);
        const ready = whenHtmlInCanvasTextureReady(tex);
        for (let i = 0; i < 8; i++) {
            h.paint();
        }
        expect((await rejection(ready)).code).toBe("retry-exhausted");
        expect((await rejection(whenHtmlInCanvasTextureReady(tex))).name).toBe("GLHtmlInCanvasError");

        h.noRecord.delete(el);
        requestHtmlInCanvasTextureUpdate(tex);
        const retried = whenHtmlInCanvasTextureReady(tex);
        h.paint();
        await retried;
    });

    it("rejects at once when the canvas or element is not rendered", async () => {
        const h = setup();
        const el = element();
        h.noRecord.add(el);
        h.canvas.visible = false;
        const tex = createHtmlInCanvasTexture(h.engine, el);
        h.paint();
        expect((await rejection(whenHtmlInCanvasTextureReady(tex))).code).toBe("not-rendered");
    });

    it("rejects pending readiness on disposal", async () => {
        const h = setup();
        const tex = createHtmlInCanvasTexture(h.engine, element());
        const ready = whenHtmlInCanvasTextureReady(tex);
        disposeHtmlInCanvasTexture(tex);
        expect((await rejection(ready)).code).toBe("disposed");
        expect((await rejection(whenHtmlInCanvasTextureReady(tex))).code).toBe("disposed");
        expect(h.canvas.__listeners.some((l) => l.type === "paint")).toBe(false);
    });

    it("settles and unhosts when the engine is disposed under a pending upload", async () => {
        const h = setup();
        const el = element();
        const tex = createHtmlInCanvasTexture(h.engine, el);
        const ready = whenHtmlInCanvasTextureReady(tex);
        disposeGLEngine(h.engine);
        h.paint();
        expect((await rejection(ready)).code).toBe("disposed");
        expect((el as unknown as FakeNode).parentNode).toBeNull();
    });

    it("rejects as unsupported without touching the DOM", async () => {
        const h = setup({ withUpload: false });
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const tex = createHtmlInCanvasTexture(h.engine, el);
        expect((await rejection(whenHtmlInCanvasTextureReady(tex))).code).toBe("unsupported");
        expect((el as unknown as FakeNode).parentNode).toBe(parent);
        expect(h.canvas.getAttribute("content")).toBeNull();
    });
});

describe("lite-gl: HTML-in-Canvas context loss", () => {
    it("re-creates storage and re-uploads after a restore", async () => {
        const h = setup();
        const el = element();
        const tex = createHtmlInCanvasTexture(h.engine, el, { width: 16, height: 8 });
        h.paint();
        await whenHtmlInCanvasTextureReady(tex);
        const oldHandle = tex.handle;

        fireLost(h.canvas);
        expect(tex.regions[0]!.isReady).toBe(false);
        let settled = false;
        const ready = whenHtmlInCanvasTextureReady(tex).then(() => void (settled = true));
        h.paint([el]);
        expect(h.uploads()).toHaveLength(1);

        h.mock.clear();
        const requests = h.paintRequests();
        fireRestored(h.canvas);
        expect(tex.handle).not.toBe(oldHandle);
        expect(h.mock.log.filter((c) => c.name === "texStorage2D").map((c) => c.args.slice(3))).toEqual([[16, 8]]);
        expect(h.paintRequests()).toBe(requests + 1);
        await Promise.resolve();
        expect(settled).toBe(false);
        h.paint();
        await ready;
        expect(h.uploads()).toHaveLength(1);
        expect(tex.isReady).toBe(true);
    });

    it("rejects with context-lost on a host-owned engine", async () => {
        const h = setup({ hostOwned: true });
        const tex = createHtmlInCanvasTexture(h.engine, element());
        const ready = whenHtmlInCanvasTextureReady(tex);
        (h.canvas.__listeners.find((l) => l.type === "webglcontextlost")!.cb as () => void)();
        expect((await rejection(ready)).code).toBe("context-lost");
    });

    it("replays captureOnce snapshots without re-hosting", async () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const tex = createHtmlInCanvasTexture(h.engine, el, { captureOnce: true });
        h.paint();
        await whenHtmlInCanvasTextureReady(tex);
        expect((el as unknown as FakeNode).parentNode).toBe(parent);
        expect(h.canvas.getAttribute("content")).toBeNull();

        fireLost(h.canvas);
        fireRestored(h.canvas);
        await whenHtmlInCanvasTextureReady(tex);
        const replay = h.uploads().at(-1)!;
        expect((replay[4] as { element: unknown }).element).toBe(el);
        expect((el as unknown as FakeNode).parentNode).toBe(parent);

        requestHtmlInCanvasTextureUpdate(tex);
        expect((el as unknown as FakeNode).parentNode).toBe(h.canvas);
        h.paint();
        expect(h.uploads().at(-1)![4]).toBe(el);
        expect((el as unknown as FakeNode).parentNode).toBe(parent);
    });
});

describe("lite-gl: HTML-in-Canvas atlas", () => {
    it("uploads regions at their offsets and re-uploads only changed ones", async () => {
        const h = setup();
        const a = element("a");
        const b = element("b");
        const child = new FakeNode("child");
        (a as unknown as FakeNode).appendChild(child);
        const atlas = createHtmlInCanvasAtlas(h.engine, 64, 32);
        expect(atlas.isReady).toBe(true);
        const regionA = setHtmlInCanvasAtlasElement(atlas, a, 0, 0);
        const regionB = setHtmlInCanvasAtlasElement(atlas, b, 16, 8, { width: 32, height: 16 });
        expect(regionB).toMatchObject({ uOffset: 0.25, vOffset: 0.25, uSize: 32, vSize: 16 });

        h.paint([a, b]);
        await whenHtmlInCanvasTextureReady(atlas);
        expect(regionA).toMatchObject({ width: 8, height: 4, uOffset: 0, vOffset: 0, uSize: 8, vSize: 4 });
        expect(h.uploads().map((args) => args.slice(2, 6))).toEqual([
            [0, 0, a, { width: 8, height: 4 }],
            [16, 8, b, { width: 32, height: 16 }],
        ]);

        h.mock.clear();
        h.paint([child]);
        expect(h.uploads().map((args) => args[4])).toEqual([a]);

        removeHtmlInCanvasAtlasElement(atlas, a);
        expect(atlas.regions).toEqual([regionB]);
        expect((a as unknown as FakeNode).parentNode).toBeNull();
    });

    it("rejects regions that do not fit", async () => {
        const h = setup();
        const atlas = createHtmlInCanvasAtlas(h.engine, 16, 16);
        expect(() => setHtmlInCanvasAtlasElement(atlas, element(), 8, 8, { width: 16, height: 8 })).toThrow(RangeError);
        expect(atlas.regions).toEqual([]);
        await whenHtmlInCanvasTextureReady(atlas);
        const el = element();
        setHtmlInCanvasAtlasElement(atlas, el, 12, 0);
        h.paint();
        expect((await rejection(whenHtmlInCanvasTextureReady(atlas, el))).code).toBe("out-of-bounds");

        // A retry must not upload out of range.
        requestHtmlInCanvasTextureUpdate(atlas, el);
        h.paint([el]);
        expect((await rejection(whenHtmlInCanvasTextureReady(atlas, el))).code).toBe("out-of-bounds");
        expect(h.uploads()).toEqual([]);
    });

    it("clears a previous failure when a region is moved", async () => {
        const h = setup();
        const atlas = createHtmlInCanvasAtlas(h.engine, 16, 16, { autoUpdate: false });
        const el = element();
        setHtmlInCanvasAtlasElement(atlas, el, 12, 0);
        h.paint();
        expect((await rejection(whenHtmlInCanvasTextureReady(atlas, el))).code).toBe("out-of-bounds");

        setHtmlInCanvasAtlasElement(atlas, el, 0, 0);
        h.paint();
        await whenHtmlInCanvasTextureReady(atlas, el);
        expect(h.uploads().map((args) => args.slice(2, 4))).toEqual([[0, 0]]);
    });

    it("passes source rects and regenerates mipmaps", async () => {
        const h = setup();
        const el = element();
        h.sizes.set(el, { width: 20, height: 10 });
        const atlas = createHtmlInCanvasAtlas(h.engine, 64, 64, { mipMaps: true });
        const gl = h.engine.gl;
        expect(h.mock.log.find((c) => c.name === "texStorage2D")!.args).toEqual([gl.TEXTURE_2D, 7, gl.RGBA8, 64, 64]);
        expect(h.mock.log).toContainEqual({ name: "texParameteri", args: [gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR] });
        setHtmlInCanvasAtlasElement(atlas, el, 0, 0, { sourceRect: { x: -2, y: -2, width: 14, height: 9 } });
        h.paint();
        await whenHtmlInCanvasTextureReady(atlas);
        expect(h.uploads()[0]![5]).toEqual({ sx: -2, sy: -2, swidth: 14, sheight: 9, width: 28, height: 18 });
        expect(h.mock.count("generateMipmap")).toBe(1);
    });

    it("uploads ElementImage snapshots immediately and replays them on restore", async () => {
        const h = setup();
        const image: GLElementImage = { close: () => undefined };
        const atlas = createHtmlInCanvasAtlas(h.engine, 32, 32);
        const region = setHtmlInCanvasAtlasElement(atlas, image, 4, 4);
        await whenHtmlInCanvasTextureReady(atlas, image);
        expect(region.isReady).toBe(true);
        expect(h.paintRequests()).toBe(0);
        fireLost(h.canvas);
        fireRestored(h.canvas);
        expect(h.uploads().map((args) => args[4])).toEqual([image, image]);
    });
});
