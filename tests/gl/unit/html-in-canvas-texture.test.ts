import { afterEach, describe, expect, it, vi } from "vitest";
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
import { GLSamplingMode, updateTextureSamplingPreset } from "../../../packages/babylon-lite-gl/src/texture";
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
    offsetHeight = 5;
    attributes = new Map<string, string>();
    ownerDocument = { createComment: () => Object.assign(new FakeNode("#comment"), { nodeType: 8 }) };
    /** Stand-in for a custom element's `connectedCallback`. */
    connected?: (parent: FakeNode) => void;
    /** Stand-in for a custom element's `attributeChangedCallback`. */
    attributeChanged?: (name: string) => void;
    constructor(readonly name: string) {}
    get nextSibling(): FakeNode | null {
        const siblings = this.parentNode?.children ?? [];
        return siblings[siblings.indexOf(this) + 1] ?? null;
    }
    appendChild(child: FakeNode): void {
        this.insertBefore(child, null);
    }
    insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
        if (child.contains(this)) {
            const error = new Error("The new child element contains the parent.");
            error.name = "HierarchyRequestError";
            throw error;
        }
        if (ref !== null && ref.parentNode !== this) {
            const error = new Error("The node before which the new node is to be inserted is not a child of this node.");
            error.name = "NotFoundError";
            throw error;
        }
        child.parentNode?.removeChild(child);
        const index = ref === null ? this.children.length : this.children.indexOf(ref);
        this.children.splice(index, 0, child);
        child.parentNode = this;
        child.connected?.(this);
        return child;
    }
    replaceChild(child: FakeNode, old: FakeNode): void {
        this.insertBefore(child, old);
        this.removeChild(old);
    }
    remove(): void {
        this.parentNode?.removeChild(this);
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
        this.attributeChanged?.(name);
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

afterEach(() => {
    vi.unstubAllGlobals();
});

/**
 * Sets the canvas grid to `sx`×`sy` grid pixels per CSS pixel of a 100×100 CSS px content box,
 * with optional uniform `padding` (CSS px) and `box-sizing`.
 */
function grid(h: Harness, sx: number, sy: number, padding = 0, boxSizing = "content-box"): void {
    const outer = boxSizing === "border-box" ? 2 * padding : 0;
    const values: Record<string, string> = { width: `${100 + outer}px`, height: `${100 + outer}px` };
    for (const side of ["left", "right", "top", "bottom"]) {
        values[`padding-${side}`] = `${padding}px`;
        values[`border-${side}-width`] = "0px";
    }
    Object.assign(h.canvas, { clientWidth: 100 + 2 * padding, clientHeight: 100 + 2 * padding, width: 100 * sx, height: 100 * sy });
    vi.stubGlobal("getComputedStyle", () => ({ boxSizing, getPropertyValue: (name: string) => values[name] ?? "" }));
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
            expect(parent.children.filter((n) => n.nodeType === 1)).toEqual([c]);

            removeHtmlInCanvasAtlasElement(atlas, releaseFirst === "a" ? a : b);
            disposeHtmlInCanvasTexture(atlas);
            expect(parent.children).toEqual([a, b, c]);
        }
    });

    it("restores sibling order whatever order the siblings were hosted in", () => {
        for (const releaseFirst of ["a", "b"] as const) {
            const { engine } = setup();
            const parent = new FakeNode("parent");
            const a = element("a", parent);
            const b = element("b", parent);
            const c = new FakeNode("c");
            parent.appendChild(c);
            const atlas = createHtmlInCanvasAtlas(engine, 64, 64);
            setHtmlInCanvasAtlasElement(atlas, b, 16, 0);
            setHtmlInCanvasAtlasElement(atlas, a, 0, 0);
            removeHtmlInCanvasAtlasElement(atlas, releaseFirst === "a" ? a : b);
            disposeHtmlInCanvasTexture(atlas);
            expect(parent.children).toEqual([a, b, c]);
        }
    });

    it("rejects an element that contains the canvas without changing the DOM", () => {
        const { engine, canvas } = setup();
        const container = new FakeNode("container");
        container.appendChild(canvas);
        const sibling = new FakeNode("sibling");
        container.appendChild(sibling);
        const source = container as unknown as HTMLElement;
        expect(() => createHtmlInCanvasTexture(engine, source)).toThrow(/contains the rendering canvas/);
        expect(container.inert).toBe(false);
        expect(container.hasAttribute("drawable")).toBe(false);
        expect(canvas.getAttribute("content")).toBeNull();
        expect(container.children).toEqual([canvas, sibling]);
        expect(engine._textures.size).toBe(0);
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

    it("keeps disposing the engine when restoring one element throws", async () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const bad = element("bad", parent);
        const good = element("good", parent);
        const failing = createHtmlInCanvasTexture(h.engine, bad);
        const other = createHtmlInCanvasTexture(h.engine, good);
        const ready = whenHtmlInCanvasTextureReady(failing);
        (bad as unknown as FakeNode).removeAttribute = () => {
            throw new Error("attribute callback failed");
        };
        const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            expect(() => disposeGLEngine(h.engine)).not.toThrow();
            expect(report).toHaveBeenCalledTimes(1);
        } finally {
            report.mockRestore();
        }
        expect((await rejection(ready)).code).toBe("disposed");
        expect(parent.children).toEqual([bad, good]);
        expect(good.inert).toBe(false);
        expect(good.hasAttribute("drawable")).toBe(false);
        expect(h.canvas.getAttribute("content")).toBeNull();
        const deleted = h.mock.log.filter((c) => c.name === "deleteTexture").map((c) => c.args[0]);
        expect(deleted).toEqual([failing.handle, other.handle]);
    });

    it("releases a captureOnce element's references once when restoring it throws during paint", async () => {
        const h = setup();
        const bad = element("bad");
        const good = element("good");
        const once = createHtmlInCanvasTexture(h.engine, bad, { captureOnce: true });
        const live = createHtmlInCanvasTexture(h.engine, good);
        (bad as unknown as FakeNode).removeAttribute = () => {
            throw new Error("attribute callback failed");
        };
        const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            h.paint();
            expect(report).toHaveBeenCalledTimes(1);
        } finally {
            report.mockRestore();
        }
        await whenHtmlInCanvasTextureReady(once);
        await whenHtmlInCanvasTextureReady(live);

        disposeHtmlInCanvasTexture(once);
        expect(h.canvas.getAttribute("content")).toBe("drawable");
        h.mock.clear();
        requestHtmlInCanvasTextureUpdate(live);
        h.paint();
        expect(h.uploads().map((args) => args[4])).toEqual([good]);
        disposeHtmlInCanvasTexture(live);
        expect(h.canvas.getAttribute("content")).toBeNull();
    });

    it("releases the reference when a callback removes a deferred placement during attachment", async () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const first = createHtmlInCanvasAtlas(h.engine, 32, 32);
        const second = createHtmlInCanvasAtlas(h.engine, 32, 32);
        setHtmlInCanvasAtlasElement(first, el, 0, 0);
        let placed = false;
        let removed = false;
        (el as unknown as FakeNode).connected = (to) => {
            if (to === parent && !placed) {
                placed = true;
                setHtmlInCanvasAtlasElement(second, el, 0, 0);
            } else if (to === h.canvas && placed && !removed) {
                removed = true;
                removeHtmlInCanvasAtlasElement(second, el);
            }
        };
        removeHtmlInCanvasAtlasElement(first, el);
        await Promise.resolve();
        expect(removed).toBe(true);
        expect(parent.children).toEqual([el]);
        expect(el.inert).toBe(false);
        expect(el.hasAttribute("drawable")).toBe(false);
        expect(h.canvas.getAttribute("content")).toBeNull();
        disposeHtmlInCanvasTexture(first);
        disposeHtmlInCanvasTexture(second);
        expect(parent.children).toEqual([el]);
    });

    it("releases an initial placement whose attachment callback disposes the atlas", () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const atlas = createHtmlInCanvasAtlas(h.engine, 32, 32);
        (el as unknown as FakeNode).connected = (to) => {
            if (to === h.canvas) {
                (el as unknown as FakeNode).connected = undefined;
                disposeHtmlInCanvasTexture(atlas);
            }
        };
        setHtmlInCanvasAtlasElement(atlas, el, 0, 0);
        expect(atlas.regions).toEqual([]);
        expect(parent.children).toEqual([el]);
        expect(el.inert).toBe(false);
        expect(el.hasAttribute("drawable")).toBe(false);
        expect(h.canvas.getAttribute("content")).toBeNull();
    });

    it("takes one hosting reference when a refresh is requested during attachment", async () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const first = createHtmlInCanvasAtlas(h.engine, 32, 32);
        const second = createHtmlInCanvasAtlas(h.engine, 32, 32);
        setHtmlInCanvasAtlasElement(first, el, 0, 0);
        let placed = false;
        let refreshed = false;
        (el as unknown as FakeNode).connected = (to) => {
            if (to === parent && !placed) {
                placed = true;
                setHtmlInCanvasAtlasElement(second, el, 0, 0);
            } else if (to === h.canvas && placed && !refreshed) {
                refreshed = true;
                requestHtmlInCanvasTextureUpdate(second, el);
            }
        };
        removeHtmlInCanvasAtlasElement(first, el);
        await Promise.resolve();
        expect(refreshed).toBe(true);
        expect((el as unknown as FakeNode).parentNode).toBe(h.canvas);
        (el as unknown as FakeNode).connected = undefined;
        removeHtmlInCanvasAtlasElement(second, el);
        expect(parent.children).toEqual([el]);
        expect(el.inert).toBe(false);
        expect(el.hasAttribute("drawable")).toBe(false);
        expect(h.canvas.getAttribute("content")).toBeNull();
    });

    it("skips a region removed by an earlier entry's callback during a batch update", async () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const removed: GLElementImage = { close: () => undefined };
        const replacement: GLElementImage = { close: () => undefined };
        const atlas = createHtmlInCanvasAtlas(h.engine, 64, 64, { captureOnce: true });
        setHtmlInCanvasAtlasElement(atlas, el, 0, 0);
        setHtmlInCanvasAtlasElement(atlas, removed, 32, 0);
        h.paint();
        await whenHtmlInCanvasTextureReady(atlas);
        (el as unknown as FakeNode).connected = (to) => {
            if (to === h.canvas) {
                (el as unknown as FakeNode).connected = undefined;
                removeHtmlInCanvasAtlasElement(atlas, removed);
                setHtmlInCanvasAtlasElement(atlas, replacement, 32, 0);
            }
        };
        h.mock.clear();
        requestHtmlInCanvasTextureUpdate(atlas);
        expect(h.uploads().map((args) => args[4])).toEqual([replacement]);
        await whenHtmlInCanvasTextureReady(atlas, replacement);
    });

    it("keeps a waiter pending when the captureOnce hand-back moves the region", async () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const atlas = createHtmlInCanvasAtlas(h.engine, 64, 64, { captureOnce: true });
        const region = setHtmlInCanvasAtlasElement(atlas, el, 0, 0);
        let moved: Promise<void> | undefined;
        (el as unknown as FakeNode).connected = (to) => {
            if (to === parent) {
                (el as unknown as FakeNode).connected = undefined;
                setHtmlInCanvasAtlasElement(atlas, el, 16, 0);
                moved = whenHtmlInCanvasTextureReady(atlas, el);
            }
        };
        h.paint();
        let settled = false;
        void moved!.then(() => (settled = true));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(settled).toBe(false);
        expect(region.isReady).toBe(false);
        h.paint();
        await moved;
        expect(region.isReady).toBe(true);
        expect(h.uploads().at(-1)!.slice(2, 4)).toEqual([16, 0]);
    });

    it("still uploads later regions when a captureOnce hand-back removes an earlier one", async () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const a = element("a", parent);
        const b = element("b", parent);
        const atlas = createHtmlInCanvasAtlas(h.engine, 64, 64, { captureOnce: true });
        setHtmlInCanvasAtlasElement(atlas, a, 0, 0);
        const regionB = setHtmlInCanvasAtlasElement(atlas, b, 32, 0);
        (a as unknown as FakeNode).connected = (to) => {
            if (to === parent) {
                (a as unknown as FakeNode).connected = undefined;
                removeHtmlInCanvasAtlasElement(atlas, a);
            }
        };
        h.paint();
        expect(h.uploads().map((args) => args[4])).toEqual([a, b]);
        expect(regionB.isReady).toBe(true);
        await whenHtmlInCanvasTextureReady(atlas, b);
    });

    it("restores the canvas opt-in when its content write removes the region", () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const atlas = createHtmlInCanvasAtlas(h.engine, 32, 32);
        let writes = 0;
        h.canvas.attributeChanged = (name) => {
            if (name === "content" && h.canvas.getAttribute("content") === "drawable" && writes++ === 0) {
                removeHtmlInCanvasAtlasElement(atlas, el);
            }
        };
        setHtmlInCanvasAtlasElement(atlas, el, 0, 0);
        expect(atlas.regions).toEqual([]);
        expect(parent.children).toEqual([el]);
        expect(el.hasAttribute("drawable")).toBe(false);
        expect(h.canvas.getAttribute("content")).toBeNull();
        // The host reference was released, so the next placement opts the canvas in again.
        setHtmlInCanvasAtlasElement(atlas, el, 0, 0);
        expect(writes).toBe(2);
        expect(el.parentNode).toBe(h.canvas);
    });

    it("stops attaching when an attribute callback removes the region", async () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const atlas = createHtmlInCanvasAtlas(h.engine, 32, 32);
        (el as unknown as FakeNode).attributeChanged = (name) => {
            if (name === "drawable") {
                (el as unknown as FakeNode).attributeChanged = undefined;
                removeHtmlInCanvasAtlasElement(atlas, el);
            }
        };
        setHtmlInCanvasAtlasElement(atlas, el, 0, 0);
        expect(atlas.regions).toEqual([]);
        expect(parent.children).toEqual([el]);
        expect(el.inert).toBe(false);
        expect(el.hasAttribute("drawable")).toBe(false);
        expect(h.canvas.getAttribute("content")).toBeNull();
        disposeHtmlInCanvasTexture(atlas);
        expect(parent.children).toEqual([el]);
    });

    it("rejects a waiter created during an attachment that then fails", async () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const atlas = createHtmlInCanvasAtlas(h.engine, 32, 32);
        let waiter: Promise<void> | undefined;
        const failure = new Error("attach failed");
        (el as unknown as FakeNode).attributeChanged = (name) => {
            if (name === "drawable") {
                (el as unknown as FakeNode).attributeChanged = undefined;
                waiter = whenHtmlInCanvasTextureReady(atlas, el);
                h.canvas.appendChild = () => {
                    throw failure;
                };
            }
        };
        expect(() => setHtmlInCanvasAtlasElement(atlas, el, 0, 0)).toThrow(failure);
        const rejected = await rejection(waiter!);
        expect(rejected.code).toBe("upload-failed");
        expect(rejected.cause).toBe(failure);
        expect(atlas.regions).toEqual([]);
        expect(parent.children).toEqual([el]);
        expect(el.hasAttribute("drawable")).toBe(false);
        expect(h.canvas.getAttribute("content")).toBeNull();
    });

    it("gives a fresh region to an element placed back into the same atlas during its removal", async () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const atlas = createHtmlInCanvasAtlas(h.engine, 32, 32);
        const old = setHtmlInCanvasAtlasElement(atlas, el, 0, 0);
        let again: unknown;
        (el as unknown as FakeNode).connected = (to) => {
            if (to === parent && again === undefined) {
                again = setHtmlInCanvasAtlasElement(atlas, el, 0, 0);
            }
        };
        removeHtmlInCanvasAtlasElement(atlas, el);
        expect(again).not.toBe(old);
        expect(atlas.regions).toEqual([again]);
        await Promise.resolve();
        h.paint();
        await whenHtmlInCanvasTextureReady(atlas, el);
        disposeHtmlInCanvasTexture(atlas);
        expect(parent.children).toEqual([el]);
        expect(el.inert).toBe(false);
    });

    it("rejects a deferred placement whose element another canvas took before hosting", async () => {
        const h = setup();
        const other = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const first = createHtmlInCanvasAtlas(h.engine, 32, 32);
        const second = createHtmlInCanvasAtlas(h.engine, 32, 32);
        setHtmlInCanvasAtlasElement(first, el, 0, 0);
        (el as unknown as FakeNode).connected = (to) => {
            if (to === parent) {
                (el as unknown as FakeNode).connected = undefined;
                expect(() => setHtmlInCanvasAtlasElement(second, el, 0, 0)).not.toThrow();
            }
        };
        removeHtmlInCanvasAtlasElement(first, el);
        // Another canvas takes the element after the hand-back, before the deferred hosting runs.
        createHtmlInCanvasTexture(other.engine, el);
        const failure = await rejection(whenHtmlInCanvasTextureReady(second, el));
        expect(failure.code).toBe("upload-failed");
        expect(String((failure.cause as Error).message)).toMatch(/another canvas/);
        expect(h.canvas.getAttribute("content")).toBeNull();
        expect((el as unknown as FakeNode).parentNode).toBe(other.canvas);
    });

    it("waits for the hand-back to finish before re-hosting an element that asks for a refresh on reconnection", async () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const tex = createHtmlInCanvasTexture(h.engine, el, { captureOnce: true });
        let asked = false;
        (el as unknown as FakeNode).connected = (to) => {
            if (to === parent && !asked) {
                asked = true;
                requestHtmlInCanvasTextureUpdate(tex);
            }
        };
        h.paint();
        await whenHtmlInCanvasTextureReady(tex);
        expect(asked).toBe(true);
        await Promise.resolve();
        expect((el as unknown as FakeNode).parentNode).toBe(h.canvas);
        expect(el.inert).toBe(true);

        disposeHtmlInCanvasTexture(tex);
        expect(parent.children).toEqual([el]);
        expect(el.inert).toBe(false);
        expect(el.hasAttribute("drawable")).toBe(false);
        expect(h.canvas.getAttribute("content")).toBeNull();
    });

    it("rejects readiness when a ready captureOnce region cannot be re-captured", async () => {
        const h = setup();
        const other = setup();
        const el = element();
        const tex = createHtmlInCanvasTexture(h.engine, el, { captureOnce: true });
        h.paint();
        await whenHtmlInCanvasTextureReady(tex);
        createHtmlInCanvasTexture(other.engine, el);
        expect(() => requestHtmlInCanvasTextureUpdate(tex)).not.toThrow();
        expect(tex.regions[0]!.isReady).toBe(true);
        expect((await rejection(whenHtmlInCanvasTextureReady(tex, el))).code).toBe("upload-failed");
    });

    it("settles and unhosts synchronously when the engine is disposed, with no paint", async () => {
        for (const pending of [true, false]) {
            const h = setup();
            const parent = new FakeNode("parent");
            const el = element("el", parent);
            const tex = createHtmlInCanvasTexture(h.engine, el);
            if (!pending) {
                h.paint();
                await whenHtmlInCanvasTextureReady(tex);
            }
            const ready = whenHtmlInCanvasTextureReady(tex);
            disposeGLEngine(h.engine);
            expect(parent.children).toEqual([el]);
            expect(el.inert).toBe(false);
            expect(el.hasAttribute("drawable")).toBe(false);
            expect(h.canvas.getAttribute("content")).toBeNull();
            expect(h.canvas.__listeners.some((l) => l.type === "paint")).toBe(false);
            if (pending) {
                expect((await rejection(ready)).code).toBe("disposed");
            } else {
                await ready;
            }
            expect((await rejection(whenHtmlInCanvasTextureReady(tex))).code).toBe("disposed");
        }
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
    it("releases the DOM and pending readiness when the engine is disposed during a loss", async () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const tex = createHtmlInCanvasTexture(h.engine, el);
        h.paint();
        await whenHtmlInCanvasTextureReady(tex);
        fireLost(h.canvas);
        const ready = whenHtmlInCanvasTextureReady(tex);
        disposeGLEngine(h.engine);
        expect(parent.children).toEqual([el]);
        expect(el.inert).toBe(false);
        expect(h.canvas.getAttribute("content")).toBeNull();
        expect((await rejection(ready)).code).toBe("disposed");
    });

    it("isolates a region that cannot be re-hosted during restore", async () => {
        const h = setup();
        const other = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const image: GLElementImage = { close: () => undefined };
        const atlas = createHtmlInCanvasAtlas(h.engine, 64, 64, { captureOnce: true, mipMaps: true });
        setHtmlInCanvasAtlasElement(atlas, el, 0, 0);
        h.paint();
        setHtmlInCanvasAtlasElement(atlas, image, 32, 0);
        await whenHtmlInCanvasTextureReady(atlas);

        fireLost(h.canvas);
        requestHtmlInCanvasTextureUpdate(atlas, el); // drops the snapshot: el must be re-hosted on restore
        createHtmlInCanvasTexture(other.engine, el); // another canvas takes el meanwhile
        h.mock.clear();
        expect(() => fireRestored(h.canvas)).not.toThrow();

        const failure = await rejection(whenHtmlInCanvasTextureReady(atlas, el));
        expect(failure.code).toBe("upload-failed");
        expect(String((failure.cause as Error).message)).toMatch(/another canvas/);
        await whenHtmlInCanvasTextureReady(atlas, image);
        expect(h.uploads().map((args) => args[4])).toEqual([image]);
        expect(h.mock.count("generateMipmap")).toBe(1);
    });

    it("re-captures a captureOnce element requested during a loss instead of replaying its old snapshot", async () => {
        const h = setup();
        const parent = new FakeNode("parent");
        const el = element("el", parent);
        const tex = createHtmlInCanvasTexture(h.engine, el, { captureOnce: true });
        h.paint();
        await whenHtmlInCanvasTextureReady(tex);
        fireLost(h.canvas);
        requestHtmlInCanvasTextureUpdate(tex);
        fireRestored(h.canvas);
        expect((el as unknown as FakeNode).parentNode).toBe(h.canvas);
        h.paint();
        await whenHtmlInCanvasTextureReady(tex);
        expect(h.uploads().map((args) => args[4])).toEqual([el, el]);
    });

    it("keeps a captureOnce element hosted when no snapshot can be captured", async () => {
        for (const capture of ["missing", "throws"] as const) {
            const h = setup();
            const canvas = h.canvas as unknown as Record<string, unknown>;
            if (capture === "missing") {
                delete canvas.captureElementImage;
            } else {
                canvas.captureElementImage = () => {
                    throw new Error("capture failed");
                };
            }
            const el = element();
            const tex = createHtmlInCanvasTexture(h.engine, el, { captureOnce: true });
            h.paint();
            await whenHtmlInCanvasTextureReady(tex);
            expect(tex.regions[0]!.isReady).toBe(true);
            expect((el as unknown as FakeNode).parentNode).toBe(h.canvas);
            h.mock.clear();
            fireLost(h.canvas);
            fireRestored(h.canvas);
            h.paint();
            expect(h.uploads().map((args) => args[4])).toEqual([el]);
        }
    });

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

    it("validates sizes and positions before allocating or publishing UVs", async () => {
        const h = setup();
        for (const [w, ht] of [
            [-1, 16],
            [16.5, 16],
            [4097, 16],
        ]) {
            expect(() => createHtmlInCanvasAtlas(h.engine, w!, ht!)).toThrow(RangeError);
            expect(() => createHtmlInCanvasTexture(h.engine, element(), { width: w, height: ht })).toThrow(RangeError);
        }
        expect(() => createHtmlInCanvasAtlas(h.engine, 0, 16)).toThrow(RangeError);
        expect(h.mock.count("texStorage2D")).toBe(0);
        const atlas = createHtmlInCanvasAtlas(h.engine, 16, 16);
        expect(() => setHtmlInCanvasAtlasElement(atlas, element(), 1.5, 0)).toThrow(RangeError);
        expect(() => setHtmlInCanvasAtlasElement(atlas, element(), -1, 0)).toThrow(RangeError);
        expect(() => setHtmlInCanvasAtlasElement(atlas, element(), 0, 0, { width: 4.5, height: 4 })).toThrow(RangeError);
        expect(atlas.regions).toEqual([]);

        const big = element();
        h.sizes.set(big, { width: 5000, height: 10 });
        const single = createHtmlInCanvasTexture(h.engine, big);
        h.mock.clear();
        h.paint();
        expect((await rejection(whenHtmlInCanvasTextureReady(single))).code).toBe("out-of-bounds");
        expect(h.mock.count("texStorage2D")).toBe(0);
        expect(single.isReady).toBe(false);
    });

    it("keeps a failure terminal on later matching paints", async () => {
        const h = setup();
        const atlas = createHtmlInCanvasAtlas(h.engine, 16, 16);
        const el = element();
        setHtmlInCanvasAtlasElement(atlas, el, 12, 0);
        h.paint([el]);
        const first = await rejection(whenHtmlInCanvasTextureReady(atlas, el));
        h.paint([el]);
        h.paint();
        expect(await rejection(whenHtmlInCanvasTextureReady(atlas, el))).toBe(first);
    });

    it("rejects a wait for a removed source and clears its readiness", async () => {
        const h = setup();
        const atlas = createHtmlInCanvasAtlas(h.engine, 16, 16);
        const el = element();
        const region = setHtmlInCanvasAtlasElement(atlas, el, 0, 0);
        h.paint();
        await whenHtmlInCanvasTextureReady(atlas, el);
        removeHtmlInCanvasAtlasElement(atlas, el);
        expect(region.isReady).toBe(false);
        expect((await rejection(whenHtmlInCanvasTextureReady(atlas, el))).code).toBe("disposed");
        await whenHtmlInCanvasTextureReady(atlas);
    });

    it("shares mipmap state with the generic texture APIs and regenerates once per snapshot batch", async () => {
        const h = setup();
        const atlas = createHtmlInCanvasAtlas(h.engine, 32, 32, { mipMaps: true });
        expect(atlas._hasMipMaps).toBe(true);
        const gl = h.engine.gl;
        h.mock.clear();
        updateTextureSamplingPreset(atlas, GLSamplingMode.TRILINEAR);
        expect(h.mock.log).toContainEqual({ name: "texParameteri", args: [gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR] });

        const images: GLElementImage[] = [{ close: () => undefined }, { close: () => undefined }];
        images.forEach((image, i) => setHtmlInCanvasAtlasElement(atlas, image, i * 16, 0));
        h.mock.clear();
        requestHtmlInCanvasTextureUpdate(atlas);
        expect(h.mock.count("generateMipmap")).toBe(1);
        h.mock.clear();
        fireLost(h.canvas);
        fireRestored(h.canvas);
        expect(h.uploads()).toHaveLength(2);
        expect(h.mock.count("generateMipmap")).toBe(1);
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
        grid(h, 2, 2);
        setHtmlInCanvasAtlasElement(atlas, el, 0, 0, { sourceRect: { x: -2, y: -2, width: 14, height: 9 } });
        h.paint();
        await whenHtmlInCanvasTextureReady(atlas);
        expect(h.uploads()[0]![5]).toEqual({ sx: -2, sy: -2, swidth: 14, sheight: 9, width: 28, height: 18 });
        expect(h.mock.count("generateMipmap")).toBe(1);
    });

    it("scales source rects per axis by the canvas grid", async () => {
        const h = setup();
        const el = element();
        grid(h, 2, 1);
        h.sizes.set(el, { width: 20, height: 10 });
        const atlas = createHtmlInCanvasAtlas(h.engine, 20, 10);
        const region = setHtmlInCanvasAtlasElement(atlas, el, 0, 0, { sourceRect: { x: 0, y: 0, width: 10, height: 10 } });
        h.paint();
        await whenHtmlInCanvasTextureReady(atlas);
        expect([region.width, region.height]).toEqual([20, 10]);
    });

    it("scales crops of fractional-height elements by the canvas grid, not the rounded offset height", async () => {
        const h = setup();
        const el = element();
        grid(h, 4, 4);
        // A 1.25 CSS px tall border box: 5 grid texels, but offsetHeight rounds to 1.
        (el as unknown as FakeNode).offsetHeight = 1;
        h.sizes.set(el, { width: 40, height: 5 });
        const atlas = createHtmlInCanvasAtlas(h.engine, 64, 40);
        const region = setHtmlInCanvasAtlasElement(atlas, el, 0, 0, { sourceRect: { x: 0, y: 0, width: 10, height: 10 } });
        h.paint();
        await whenHtmlInCanvasTextureReady(atlas);
        expect([region.width, region.height]).toEqual([40, 40]);
    });

    it("scales crops by the canvas content box, excluding padding", async () => {
        for (const boxSizing of ["content-box", "border-box"]) {
            const h = setup();
            const el = element();
            grid(h, 4, 4, 10, boxSizing);
            const atlas = createHtmlInCanvasAtlas(h.engine, 64, 64);
            const region = setHtmlInCanvasAtlasElement(atlas, el, 0, 0, { sourceRect: { x: 0, y: 0, width: 10, height: 5 } });
            h.paint();
            await whenHtmlInCanvasTextureReady(atlas);
            expect([region.width, region.height], boxSizing).toEqual([40, 20]);
        }
    });

    it("uploads an exact-fit fractional crop without rounding up a texel", async () => {
        const h = setup();
        const el = element();
        // A 57.75 CSS px content box backed by 127 texels: dividing first gives 127.00000000000001.
        Object.assign(h.canvas, { width: 127, height: 127 });
        vi.stubGlobal("getComputedStyle", () => ({ boxSizing: "content-box", getPropertyValue: (name: string) => (name === "width" || name === "height" ? "57.75px" : "0px") }));
        const atlas = createHtmlInCanvasAtlas(h.engine, 127, 127);
        const region = setHtmlInCanvasAtlasElement(atlas, el, 0, 0, { sourceRect: { x: 0, y: 0, width: 57.75, height: 57.75 } });
        h.paint();
        await whenHtmlInCanvasTextureReady(atlas);
        expect([region.width, region.height]).toEqual([127, 127]);
    });

    it("ignores computed-style rounding when a crop exactly fits", async () => {
        // Chrome serializes a 90.015625 px content width as "90.0156px".
        for (const [crop, expected] of [
            [90.0156, 896],
            [45.0078125, 448],
        ] as const) {
            const h = setup();
            const el = element();
            Object.assign(h.canvas, { width: 896, height: 896 });
            vi.stubGlobal("getComputedStyle", () => ({
                boxSizing: "content-box",
                getPropertyValue: (name: string) => (name === "width" || name === "height" ? "90.0156px" : "0px"),
            }));
            const atlas = createHtmlInCanvasAtlas(h.engine, 896, 896);
            const region = setHtmlInCanvasAtlasElement(atlas, el, 0, 0, { sourceRect: { x: 0, y: 0, width: crop, height: crop } });
            h.paint();
            await whenHtmlInCanvasTextureReady(atlas);
            expect([region.width, region.height], String(crop)).toEqual([expected, expected]);
            expect(h.uploads()[0]![5]).toMatchObject({ width: expected, height: expected });
        }
    });

    it("publishes inferred UVs once instead of on every refresh", async () => {
        const h = setup();
        const el = element();
        const atlas = createHtmlInCanvasAtlas(h.engine, 64, 64);
        const region = setHtmlInCanvasAtlasElement(atlas, el, 16, 0);
        h.paint();
        await whenHtmlInCanvasTextureReady(atlas);
        expect(region.uOffset).toBe(0.25);
        const published = Object.getOwnPropertyDescriptor(region, "uOffset")!;
        let writes = 0;
        Object.defineProperty(region, "uOffset", { get: () => published.value, set: () => void writes++ });
        requestHtmlInCanvasTextureUpdate(atlas);
        h.paint();
        await whenHtmlInCanvasTextureReady(atlas);
        expect(h.uploads()).toHaveLength(2);
        expect(writes).toBe(0);
    });

    it("sizes outset crops of a zero-height element and publishes finite UVs", async () => {
        const h = setup();
        const el = element();
        grid(h, 4, 4);
        (el as unknown as FakeNode).offsetHeight = 0;
        h.sizes.set(el, { width: 40, height: 0 });
        const atlas = createHtmlInCanvasAtlas(h.engine, 64, 64);
        const region = setHtmlInCanvasAtlasElement(atlas, el, 0, 0, { sourceRect: { x: -2, y: -2, width: 14, height: 4 } });
        h.paint();
        await whenHtmlInCanvasTextureReady(atlas);
        expect([region.width, region.height]).toEqual([56, 16]);
        expect([region.uOffset, region.vOffset, region.uSize, region.vSize].every(Number.isFinite)).toBe(true);
        expect(h.uploads()[0]![5]).toEqual({ sx: -2, sy: -2, swidth: 14, sheight: 4, width: 56, height: 16 });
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
