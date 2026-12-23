import { describe, expect, it, vi } from "vitest";
import {
    applyEffectWrapper,
    bindIndexBuffer,
    bindTexture,
    createEffect,
    createEffectWrapper,
    createIndexBuffer,
    createRawTexture,
    createGLEngine,
    disposeEffect,
    disposeEffectWrapper,
    disposeTexture,
    disposeGLEngine,
    drawEffect,
    executeWhenCompiled,
    isEffectReady,
    offContextLost,
    offContextRestored,
    onContextLost,
    onContextRestored,
    restoreDefaultFramebuffer,
    setEffectFloat,
    setEffectFloat2,
    setEffectTexture,
    setViewport,
    useEffect,
    unbindTexture,
    updateRawTexture,
    wipeGLStateCache,
} from "../../../packages/babylon-lite-gl/src/index";
import { createMockCanvas, createMockGL, fireLost, fireRestored } from "./_lite-gl-mock";

const VS = "#version 300 es\nin vec2 position;\nvoid main(){ gl_Position = vec4(position,0.0,1.0); }";
const FS = "#version 300 es\nprecision highp float;\nout vec4 glFragColor;\nvoid main(){ glFragColor = vec4(1.0); }";

function makeReadyEffect() {
    const mock = createMockGL();
    const canvas = createMockCanvas(mock);
    const engine = createGLEngine(canvas);
    mock.setParallelComplete(true);
    const effect = createEffect(engine, {
        name: "test",
        vertexSource: VS,
        fragmentSource: FS,
        uniformNames: ["u_a", "u_b"],
        samplerNames: ["s0", "s1"],
    });
    // Drive finalization
    expect(isEffectReady(effect)).toBe(true);
    return { mock, canvas, engine, effect };
}

describe("lite-gl context: lost/restored callbacks", () => {
    function makeEngine() {
        const mock = createMockGL();
        const canvas = createMockCanvas(mock);
        const engine = createGLEngine(canvas);
        return { mock, canvas, engine };
    }

    it("allocates notifications only for subscribed events and cannot reinstall them after disposal", () => {
        const { engine } = makeEngine();
        const cb = vi.fn();
        offContextLost(engine, cb);
        offContextRestored(engine, cb);
        expect(engine._onLost).toBeUndefined();
        expect(engine._onRestored).toBeUndefined();
        onContextLost(engine, cb);
        expect(engine._onRestored).toBeUndefined();
        onContextRestored(engine, cb);
        disposeGLEngine(engine);
        onContextLost(engine, cb);
        onContextRestored(engine, cb);
        expect(engine._onLost).toBeUndefined();
        expect(engine._onRestored).toBeUndefined();
    });

    it("dispatches a snapshot even when callbacks remove and add listeners", () => {
        const { canvas, engine } = makeEngine();
        const calls: string[] = [];
        const original = () => calls.push("original");
        const added = () => calls.push("added");
        onContextRestored(engine, () => {
            offContextRestored(engine, original);
            onContextRestored(engine, added);
        });
        onContextRestored(engine, original);
        fireLost(canvas);
        fireRestored(canvas);
        expect(calls).toEqual(["original"]);
        fireLost(canvas);
        fireRestored(canvas);
        expect(calls).toEqual(["original", "added"]);
    });

    it("fires onContextLost on loss and onContextRestored on restore", () => {
        const { canvas, engine } = makeEngine();
        let lost = 0;
        let restored = 0;
        onContextLost(engine, () => lost++);
        onContextRestored(engine, () => restored++);

        fireLost(canvas);
        expect(lost).toBe(1);
        expect(restored).toBe(0);

        fireRestored(canvas);
        expect(restored).toBe(1);
    });

    it("ignores duplicate registrations (fires once per event)", () => {
        const { canvas, engine } = makeEngine();
        let n = 0;
        const cb = () => n++;
        onContextLost(engine, cb);
        onContextLost(engine, cb); // duplicate — must be ignored
        fireLost(canvas);
        expect(n).toBe(1);
    });

    it("offContextLost / offContextRestored remove the callback", () => {
        const { canvas, engine } = makeEngine();
        let lost = 0;
        let restored = 0;
        const lostCb = () => lost++;
        const restoredCb = () => restored++;
        onContextLost(engine, lostCb);
        onContextRestored(engine, restoredCb);
        offContextLost(engine, lostCb);
        offContextRestored(engine, restoredCb);

        fireLost(canvas);
        fireRestored(canvas);
        expect(lost).toBe(0);
        expect(restored).toBe(0);
    });

    it("fires context-lost callbacks in registration order", () => {
        const { canvas, engine } = makeEngine();
        const order: number[] = [];
        onContextLost(engine, () => order.push(1));
        onContextLost(engine, () => order.push(2));
        onContextLost(engine, () => order.push(3));
        fireLost(canvas);
        expect(order).toEqual([1, 2, 3]);
    });

    it("a throwing callback does not prevent later callbacks", () => {
        const { canvas, engine } = makeEngine();
        let reached = false;
        onContextLost(engine, () => {
            throw new Error("boom");
        });
        onContextLost(engine, () => {
            reached = true;
        });
        // The handler wraps each callback in try/catch and logs the error.
        const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
        fireLost(canvas);
        spy.mockRestore();
        expect(reached).toBe(true);
    });
});

describe("lite-gl cache: uniform setters", () => {
    it("setEffectFloat elides repeat calls with identical value", () => {
        const { mock, effect } = makeReadyEffect();
        mock.clear();
        setEffectFloat(effect, "u_a", 0.5);
        setEffectFloat(effect, "u_a", 0.5);
        setEffectFloat(effect, "u_a", 0.5);
        expect(mock.count("uniform1f")).toBe(1);
    });

    it("setEffectFloat re-uploads when value changes", () => {
        const { mock, effect } = makeReadyEffect();
        mock.clear();
        setEffectFloat(effect, "u_a", 0.5);
        setEffectFloat(effect, "u_a", 0.6);
        setEffectFloat(effect, "u_a", 0.5);
        expect(mock.count("uniform1f")).toBe(3);
    });

    it("setEffectFloat with NaN re-uploads every call (NaN !== NaN)", () => {
        const { mock, effect } = makeReadyEffect();
        mock.clear();
        setEffectFloat(effect, "u_a", Number.NaN);
        setEffectFloat(effect, "u_a", Number.NaN);
        expect(mock.count("uniform1f")).toBe(2);
    });

    it("setEffectFloat2 with 0.1 compares equal across frames (number[] not Float32Array)", () => {
        const { mock, effect } = makeReadyEffect();
        mock.clear();
        setEffectFloat2(effect, "u_a", 0.1, 0.2);
        setEffectFloat2(effect, "u_a", 0.1, 0.2);
        setEffectFloat2(effect, "u_a", 0.1, 0.2);
        expect(mock.count("uniform2f")).toBe(1);
    });

    it("setEffectFloat to an unknown uniform is a silent no-op", () => {
        const { mock, effect } = makeReadyEffect();
        mock.clear();
        setEffectFloat(effect, "__missing_x", 1.0);
        expect(mock.count("uniform1f")).toBe(0);
    });

    it("setEffectFloat before isReady is a no-op AND does NOT poison the cache", () => {
        const mock = createMockGL();
        mock.setParallelComplete(false);
        const canvas = createMockCanvas(mock);
        const engine = createGLEngine(canvas);
        const effect = createEffect(engine, {
            name: "test",
            vertexSource: VS,
            fragmentSource: FS,
            uniformNames: ["u_a"],
            samplerNames: [],
        });
        // not ready yet
        setEffectFloat(effect, "u_a", 1.0);
        expect(mock.count("uniform1f")).toBe(0);
        // becomes ready
        mock.setParallelComplete(true);
        expect(isEffectReady(effect)).toBe(true);
        mock.clear();
        // The first real call after readiness MUST upload even with the same value
        setEffectFloat(effect, "u_a", 1.0);
        expect(mock.count("uniform1f")).toBe(1);
    });
});

describe("lite-gl cache: textures + samplers", () => {
    it("initial texture state forces an explicit unit-zero null unbind, then elides repeats", () => {
        const { mock, engine } = makeReadyEffect();
        const gl = engine.gl;
        mock.clear();
        unbindTexture(engine, 0);
        unbindTexture(engine, 0);
        expect(mock.log).toEqual([
            { name: "activeTexture", args: [gl.TEXTURE0] },
            { name: "bindTexture", args: [gl.TEXTURE_2D, null] },
        ]);
    });

    it.each(["bind", "unbind"] as const)("wipe forces unit-zero %s after a nonzero active unit, then elides repeats", (operation) => {
        const { mock, engine } = makeReadyEffect();
        const gl = engine.gl;
        const tex = createRawTexture(engine, new Uint8Array(4), 1, 1);
        bindTexture(tex, 7);
        wipeGLStateCache(engine);
        mock.clear();
        for (let i = 0; i < 2; i++) {
            if (operation === "bind") {
                bindTexture(tex, 0);
            } else {
                unbindTexture(engine, 0);
            }
        }
        expect(mock.log).toEqual([
            { name: "activeTexture", args: [gl.TEXTURE0] },
            { name: "bindTexture", args: [gl.TEXTURE_2D, operation === "bind" ? tex.handle : null] },
        ]);
        mock.clear();
        if (operation === "bind") {
            bindTexture(tex, 0);
        } else {
            unbindTexture(engine, 0);
        }
        expect(mock.log).toEqual([]);
    });

    it("wipe forces a null unbind on an unknown nonzero unit without clearing other cached bindings", () => {
        const { mock, engine } = makeReadyEffect();
        const gl = engine.gl;
        const tex = createRawTexture(engine, new Uint8Array(4), 1, 1);
        bindTexture(tex, 5);
        wipeGLStateCache(engine);
        bindTexture(tex, 0);
        mock.clear();
        unbindTexture(engine, 5);
        unbindTexture(engine, 5);
        bindTexture(tex, 0);
        expect(mock.log).toEqual([
            { name: "activeTexture", args: [gl.TEXTURE0 + 5] },
            { name: "bindTexture", args: [gl.TEXTURE_2D, null] },
        ]);
    });

    it("wipe forces an upload to select and bind unit zero before texImage2D", () => {
        const { mock, engine } = makeReadyEffect();
        const gl = engine.gl;
        const data = new Uint8Array([255, 0, 0, 255]);
        const tex = createRawTexture(engine, data, 1, 1);
        bindTexture(tex, 7);
        wipeGLStateCache(engine);
        mock.clear();
        updateRawTexture(tex, data);
        expect(mock.log.filter((call) => ["activeTexture", "bindTexture", "texImage2D"].includes(call.name))).toEqual([
            { name: "activeTexture", args: [gl.TEXTURE0] },
            { name: "bindTexture", args: [gl.TEXTURE_2D, tex.handle] },
            { name: "texImage2D", args: [gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data] },
        ]);
        mock.clear();
        updateRawTexture(tex, data);
        expect(mock.count("activeTexture")).toBe(0);
        expect(mock.count("bindTexture")).toBe(0);
        expect(mock.count("texImage2D")).toBe(1);
    });

    it("restore reselects unit zero before replaying uploads and leaves untouched units unknown", () => {
        const { mock, canvas, engine } = makeReadyEffect();
        const gl = engine.gl;
        const data = new Uint8Array([255, 0, 0, 255]);
        const tex = createRawTexture(engine, data, 1, 1);
        bindTexture(tex, 7);
        const oldHandle = tex.handle;
        fireLost(canvas);
        mock.clear();
        bindTexture(tex, 0);
        unbindTexture(engine, 7);
        updateRawTexture(tex, data);
        expect(mock.log).toEqual([]);
        fireRestored(canvas);
        expect(tex.handle).not.toBe(oldHandle);
        expect(mock.log.filter((call) => ["activeTexture", "bindTexture", "texImage2D"].includes(call.name))).toEqual([
            { name: "activeTexture", args: [gl.TEXTURE0] },
            { name: "bindTexture", args: [gl.TEXTURE_2D, tex.handle] },
            { name: "texImage2D", args: [gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data] },
        ]);
        mock.clear();
        bindTexture(tex, 0);
        unbindTexture(engine, 7);
        unbindTexture(engine, 7);
        expect(mock.log).toEqual([
            { name: "activeTexture", args: [gl.TEXTURE0 + 7] },
            { name: "bindTexture", args: [gl.TEXTURE_2D, null] },
        ]);
    });

    it("sampler uniforms assigned exactly once at finalization (not per setEffectTexture call)", () => {
        const { mock, engine, effect } = makeReadyEffect();
        // After finalization, there should be exactly 2 uniform1i calls — one per sampler.
        expect(mock.count("uniform1i")).toBe(2);
        mock.clear();
        const tex = createRawTexture(engine, new Uint8Array(4), 1, 1);
        // Repeated setEffectTexture calls must NEVER re-issue uniform1i
        for (let i = 0; i < 50; i++) {
            setEffectTexture(effect, "s0", tex);
        }
        expect(mock.count("uniform1i")).toBe(0);
    });

    it("bindTexture elides when same texture is already bound on the unit", () => {
        const { mock, engine } = makeReadyEffect();
        const tex = createRawTexture(engine, new Uint8Array(4), 1, 1);
        mock.clear();
        bindTexture(tex, 0);
        bindTexture(tex, 0);
        bindTexture(tex, 0);
        expect(mock.count("bindTexture")).toBe(0);
        expect(mock.count("activeTexture")).toBe(0);
    });

    it("bindTexture switches handle on same unit (no extra activeTexture)", () => {
        const { mock, engine } = makeReadyEffect();
        const a = createRawTexture(engine, new Uint8Array(4), 1, 1);
        const b = createRawTexture(engine, new Uint8Array(4), 1, 1);
        // Park unit 0 on `a`
        bindTexture(a, 0);
        mock.clear();
        bindTexture(b, 0);
        expect(mock.count("bindTexture")).toBe(1);
        expect(mock.count("activeTexture")).toBe(0); // unit already 0
    });

    it("disposeTexture clears _state.boundTextures (next bind to same unit is NOT elided)", () => {
        const { mock, engine } = makeReadyEffect();
        const a = createRawTexture(engine, new Uint8Array(4), 1, 1);
        const b = createRawTexture(engine, new Uint8Array(4), 1, 1);
        bindTexture(a, 0);
        disposeTexture(a);
        mock.clear();
        bindTexture(b, 0);
        expect(mock.count("bindTexture")).toBe(1);
    });
});

describe("lite-gl cache: program + viewport + quad", () => {
    it("setViewport elides identical rectangles", () => {
        const { mock, engine } = makeReadyEffect();
        mock.clear();
        setViewport(engine, { x: 0, y: 0, w: 64, h: 48 });
        setViewport(engine, { x: 0, y: 0, w: 64, h: 48 });
        setViewport(engine, { x: 0, y: 0, w: 64, h: 48 });
        expect(mock.count("viewport")).toBe(1);
    });

    it("drawEffect builds the quad exactly once", () => {
        const { mock, engine } = makeReadyEffect();
        const wrapper = createEffectWrapper(engine, { name: "w", fragmentSource: FS });
        mock.clear();
        applyEffectWrapper(wrapper);
        // The quad is built lazily by the draw, not by applyEffectWrapper.
        expect(mock.count("createVertexArray")).toBe(0);
        for (let i = 0; i < 3; i++) {
            applyEffectWrapper(wrapper);
            drawEffect(engine);
        }
        // Quad VAO created on the first draw only.
        expect(mock.count("createVertexArray")).toBe(1);
        // The wrapper's program is bound once, then cached.
        expect(mock.count("useProgram")).toBe(1);
    });

    it("useProgram is cached — same program swap is a no-op", () => {
        const { mock, engine } = makeReadyEffect();
        const wrapper = createEffectWrapper(engine, { name: "w", fragmentSource: FS });
        applyEffectWrapper(wrapper);
        mock.clear();
        applyEffectWrapper(wrapper);
        expect(mock.count("useProgram")).toBe(0);
    });
});

describe("lite-gl effect cache: identical descriptors share one program (ref-counted)", () => {
    const UNIFORMS = ["u_a", "u_b"];
    const SAMPLERS = ["s0", "s1"];

    function makeEngine() {
        const mock = createMockGL();
        const canvas = createMockCanvas(mock);
        const engine = createGLEngine(canvas);
        mock.setParallelComplete(true);
        return { mock, canvas, engine };
    }

    it("two createEffect calls with identical descriptors return the SAME effect + program, compiling once", () => {
        const { mock, engine } = makeEngine();
        const a = createEffect(engine, { name: "a", vertexSource: VS, fragmentSource: FS, uniformNames: UNIFORMS, samplerNames: SAMPLERS });
        mock.clear();
        const b = createEffect(engine, { name: "b", vertexSource: VS, fragmentSource: FS, uniformNames: UNIFORMS, samplerNames: SAMPLERS });
        // Same object, same program handle …
        expect(b).toBe(a);
        expect(b.program).toBe(a.program);
        // … and the second (cache-hit) call compiled / linked NOTHING.
        expect(mock.count("createProgram")).toBe(0);
        expect(mock.count("compileShader")).toBe(0);
        expect(mock.count("linkProgram")).toBe(0);
    });

    it("the shared effect ref-counts: dispose once keeps it alive, dispose again tears down", () => {
        const { mock, engine } = makeEngine();
        const a = createEffect(engine, { name: "a", vertexSource: VS, fragmentSource: FS, uniformNames: UNIFORMS, samplerNames: SAMPLERS });
        const b = createEffect(engine, { name: "b", vertexSource: VS, fragmentSource: FS, uniformNames: UNIFORMS, samplerNames: SAMPLERS });
        expect(b).toBe(a);
        mock.clear();
        // First dispose: still shared (refCount 2 → 1) — the program survives.
        disposeEffect(a);
        expect(a._disposed).toBe(false);
        expect(mock.count("deleteProgram")).toBe(0);
        // Second dispose: refCount 1 → 0 — real teardown.
        disposeEffect(b);
        expect(b._disposed).toBe(true);
        expect(mock.count("deleteProgram")).toBe(1);
    });

    it("restores and tears down each live program once, including shared effects but not releases during loss", () => {
        const { mock, canvas, engine } = makeEngine();
        const options = { name: "shared", vertexSource: VS, fragmentSource: FS, uniformNames: UNIFORMS, samplerNames: SAMPLERS };
        const shared = createEffect(engine, options);
        const released = createEffect(engine, { ...options, samplerNames: [] });
        const other = createEffect(engine, { ...options, samplerNames: ["s0"] });
        const alias = createEffect(engine, options);
        expect(isEffectReady(shared)).toBe(true);
        expect(isEffectReady(other)).toBe(true);

        fireLost(canvas);
        expect(shared.isReady).toBe(false);
        expect(other.isReady).toBe(false);
        disposeEffect(released);
        mock.clear();
        fireRestored(canvas);
        expect(mock.count("linkProgram")).toBe(2);
        expect(isEffectReady(shared)).toBe(true);
        expect(isEffectReady(alias)).toBe(true);
        expect(isEffectReady(other)).toBe(true);
        expect(mock.count("uniform1i")).toBe(3);

        disposeGLEngine(engine);
        disposeEffect(alias);
        expect(mock.log.filter((call) => call.name === "deleteProgram").map((call) => call.args[0])).toEqual([shared.program, other.program]);
        expect(mock.count("deleteShader")).toBe(4);
        expect(engine._effectCache.size).toBe(0);
    });

    it("two DIFFERENT sources get distinct effects + program handles", () => {
        const { engine } = makeEngine();
        const FS2 = "#version 300 es\nprecision highp float;\nout vec4 glFragColor;\nvoid main(){ glFragColor = vec4(0.5); }";
        const a = createEffect(engine, { name: "a", vertexSource: VS, fragmentSource: FS, uniformNames: UNIFORMS, samplerNames: SAMPLERS });
        const b = createEffect(engine, { name: "b", vertexSource: VS, fragmentSource: FS2, uniformNames: UNIFORMS, samplerNames: SAMPLERS });
        expect(b).not.toBe(a);
        expect(b.program).not.toBe(a.program);
    });

    it("descriptors differing only in uniform / sampler / attribute / defines are NOT shared", () => {
        const { engine } = makeEngine();
        const base = { vertexSource: VS, fragmentSource: FS, uniformNames: UNIFORMS, samplerNames: SAMPLERS };
        const a = createEffect(engine, { name: "a", ...base });
        const diffUniform = createEffect(engine, { name: "b", ...base, uniformNames: ["u_a"] });
        const diffSampler = createEffect(engine, { name: "c", ...base, samplerNames: ["s0"] });
        const diffDefines = createEffect(engine, { name: "d", ...base, defines: "#define X 1\n" });
        const diffAttribs = createEffect(engine, { name: "e", ...base, attributeNames: ["position", "uv"] });
        expect(diffUniform).not.toBe(a);
        expect(diffSampler).not.toBe(a);
        expect(diffDefines).not.toBe(a);
        expect(diffAttribs).not.toBe(a);
    });

    it("after the shared effect is fully disposed, a new identical createEffect compiles a fresh program", () => {
        const { mock, engine } = makeEngine();
        const a = createEffect(engine, { name: "a", vertexSource: VS, fragmentSource: FS, uniformNames: UNIFORMS, samplerNames: SAMPLERS });
        disposeEffect(a);
        expect(a._disposed).toBe(true);
        mock.clear();
        const b = createEffect(engine, { name: "b", vertexSource: VS, fragmentSource: FS, uniformNames: UNIFORMS, samplerNames: SAMPLERS });
        expect(b).not.toBe(a);
        expect(mock.count("linkProgram")).toBe(1);
    });
});

describe("lite-gl: executeWhenCompiled", () => {
    it("fires synchronously when already ready", () => {
        const { effect } = makeReadyEffect();
        let fired = 0;
        executeWhenCompiled(effect, () => {
            fired++;
        });
        expect(fired).toBe(1);
    });

    it("fires exactly once on first transition to ready", () => {
        const mock = createMockGL();
        mock.setParallelComplete(false);
        const canvas = createMockCanvas(mock);
        const engine = createGLEngine(canvas);
        const effect = createEffect(engine, {
            name: "test",
            vertexSource: VS,
            fragmentSource: FS,
            uniformNames: [],
            samplerNames: [],
        });
        let fired = 0;
        executeWhenCompiled(effect, () => {
            fired++;
        });
        // Not ready yet — callback queued, not fired
        expect(fired).toBe(0);
        // Still not ready after polling
        expect(isEffectReady(effect)).toBe(false);
        expect(fired).toBe(0);
        // Flip ready
        mock.setParallelComplete(true);
        expect(isEffectReady(effect)).toBe(true);
        expect(fired).toBe(1);
        // Subsequent polls don't re-fire
        expect(isEffectReady(effect)).toBe(true);
        expect(fired).toBe(1);
    });
});

describe("lite-gl cache: wipeGLStateCache", () => {
    it("wipeGLStateCache forces the next setViewport to re-issue (cache invalidated)", () => {
        const { mock, engine } = makeReadyEffect();
        setViewport(engine, { x: 0, y: 0, w: 64, h: 48 });
        mock.clear();
        // Same rectangle is normally elided …
        setViewport(engine, { x: 0, y: 0, w: 64, h: 48 });
        expect(mock.count("viewport")).toBe(0);
        // … but after a wipe the cache is "unknown" again, so it re-issues.
        wipeGLStateCache(engine);
        setViewport(engine, { x: 0, y: 0, w: 64, h: 48 });
        expect(mock.count("viewport")).toBe(1);
    });

    it("wipeGLStateCache re-binds the program but PRESERVES the shared quad (no rebuild)", () => {
        const { mock, engine } = makeReadyEffect();
        const wrapper = createEffectWrapper(engine, { name: "w", fragmentSource: FS });
        applyEffectWrapper(wrapper); // binds the program once
        drawEffect(engine); // builds the quad VAO
        expect(mock.count("createVertexArray")).toBe(1);
        mock.clear();
        wipeGLStateCache(engine);
        applyEffectWrapper(wrapper);
        drawEffect(engine);
        // Program binding cache was wiped → re-issued …
        expect(mock.count("useProgram")).toBe(1);
        // … but the owned quad GL objects survive → NOT recreated.
        expect(mock.count("createVertexArray")).toBe(0);
    });

    it("wipeGLStateCache is a no-op after disposal and does not throw", () => {
        const { engine } = makeReadyEffect();
        disposeGLEngine(engine);
        expect(() => wipeGLStateCache(engine)).not.toThrow();
    });

    it("leaves the VAO binding unknown, so index-buffer work rebinds the default VAO over a host VAO", () => {
        const { mock, engine } = makeReadyEffect();
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        bindIndexBuffer(ib);
        engine.gl.bindVertexArray(engine.gl.createVertexArray());
        wipeGLStateCache(engine);
        mock.clear();
        bindIndexBuffer(ib);
        expect(mock.log).toEqual([
            { name: "bindVertexArray", args: [null] },
            { name: "bindBuffer", args: [engine.gl.ELEMENT_ARRAY_BUFFER, ib.handle] },
        ]);
    });

    it("leaves the framebuffer binding unknown, so restoreDefaultFramebuffer rebinds the canvas over a host FBO", () => {
        const { mock, engine } = makeReadyEffect();
        const gl = engine.gl;
        restoreDefaultFramebuffer(engine);
        gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());
        wipeGLStateCache(engine);
        mock.clear();
        restoreDefaultFramebuffer(engine);
        restoreDefaultFramebuffer(engine);
        expect(mock.log.filter((c) => c.name === "bindFramebuffer")).toEqual([{ name: "bindFramebuffer", args: [gl.FRAMEBUFFER, null] }]);
    });

    it("treats the VAO and framebuffer bindings as unknown at creation and after context loss", () => {
        const mock = createMockGL();
        const canvas = createMockCanvas(mock);
        const engine = createGLEngine(canvas);
        expect(engine._state.boundVao).toBeUndefined();
        expect(engine._state.boundFramebuffer).toBeUndefined();
        restoreDefaultFramebuffer(engine);
        expect(engine._state.boundFramebuffer).toBeNull();
        fireLost(canvas);
        fireRestored(canvas);
        expect(engine._state.boundVao).toBeUndefined();
        expect(engine._state.boundFramebuffer).toBeUndefined();
    });

    it("bruteForce normalizes untracked GL state; the plain wipe issues no GL call", () => {
        const { mock, engine } = makeReadyEffect();
        const gl = engine.gl;
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        mock.clear();
        wipeGLStateCache(engine);
        expect(mock.log).toEqual([]);
        wipeGLStateCache(engine, true);
        const units = engine._state.boundTextures.length;
        expect(mock.log).toEqual([
            { name: "bindVertexArray", args: [null] },
            ...Array.from({ length: 16 }, (_, i) => ({ name: "disableVertexAttribArray", args: [i] })),
            ...Array.from({ length: units }, (_, u) => ({ name: "bindSampler", args: [u, null] })),
            { name: "bindBuffer", args: [gl.PIXEL_UNPACK_BUFFER, null] },
            { name: "bindBuffer", args: [gl.PIXEL_PACK_BUFFER, null] },
            ...[
                gl.UNPACK_ROW_LENGTH,
                gl.UNPACK_IMAGE_HEIGHT,
                gl.UNPACK_SKIP_PIXELS,
                gl.UNPACK_SKIP_ROWS,
                gl.UNPACK_SKIP_IMAGES,
                gl.PACK_ROW_LENGTH,
                gl.PACK_SKIP_PIXELS,
                gl.PACK_SKIP_ROWS,
            ].map((p) => ({
                name: "pixelStorei",
                args: [p, 0],
            })),
            { name: "pixelStorei", args: [gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL] },
            { name: "frontFace", args: [gl.CCW] },
            { name: "depthRange", args: [0, 1] },
            { name: "clearDepth", args: [1] },
            { name: "clearStencil", args: [0] },
            { name: "blendColor", args: [0, 0, 0, 0] },
            ...[gl.POLYGON_OFFSET_FILL, gl.RASTERIZER_DISCARD, gl.SAMPLE_COVERAGE, gl.SAMPLE_ALPHA_TO_COVERAGE].map((cap) => ({ name: "disable", args: [cap] })),
        ]);
        // The default VAO is now KNOWN bound: the next element bind skips the VAO rebind.
        mock.clear();
        bindIndexBuffer(ib);
        expect(mock.log).toEqual([{ name: "bindBuffer", args: [gl.ELEMENT_ARRAY_BUFFER, ib.handle] }]);
    });
});

describe("lite-gl: disposal", () => {
    it("disposeGLEngine makes later setters no-ops without throwing", () => {
        const { mock, engine, effect } = makeReadyEffect();
        disposeGLEngine(engine);
        mock.clear();
        expect(() => setEffectFloat(effect, "u_a", 1.0)).not.toThrow();
        expect(() => drawEffect(engine)).not.toThrow();
        expect(mock.count("uniform1f")).toBe(0);
        expect(mock.count("drawElements")).toBe(0);
    });
});

describe("lite-gl: context loss / restore", () => {
    it("context restored → extension-backed caps are reacquired", () => {
        const { canvas, engine } = makeReadyEffect();
        const before = engine.caps.parallelShaderCompile;
        fireLost(canvas);
        fireRestored(canvas);
        expect(engine.caps.parallelShaderCompile).not.toBe(before);
        expect(engine.caps.parallelShaderCompile?.COMPLETION_STATUS_KHR).toBe(before?.COMPLETION_STATUS_KHR);
    });

    it("context lost → setters become no-ops and do not poison the cache", () => {
        const { mock, canvas, engine, effect } = makeReadyEffect();
        // First, prove the value cache is poppulated.
        setEffectFloat(effect, "u_a", 0.5);
        mock.clear();
        fireLost(canvas);
        expect(engine._isLost).toBe(true);
        setEffectFloat(effect, "u_a", 0.7);
        expect(mock.count("uniform1f")).toBe(0);
        // Effect should have been marked not-ready
        expect(effect.isReady).toBe(false);
    });

    it("context restored → quad VAO rebuilt and samplers re-bound exactly once each", () => {
        const mock = createMockGL();
        const canvas = createMockCanvas(mock);
        const engine = createGLEngine(canvas);
        mock.setParallelComplete(true);
        const wrapper = createEffectWrapper(engine, {
            name: "w",
            fragmentSource: FS,
            uniformNames: ["u_a", "u_b"],
            samplerNames: ["s0", "s1"],
        });
        expect(isEffectReady(wrapper.effect)).toBe(true);
        applyEffectWrapper(wrapper);
        drawEffect(engine);
        const vaosBefore = mock.count("createVertexArray");
        fireLost(canvas);
        fireRestored(canvas);
        mock.clear();
        // Restart the cycle
        expect(isEffectReady(wrapper.effect)).toBe(true);
        applyEffectWrapper(wrapper);
        drawEffect(engine);
        const vaosAfter = vaosBefore + mock.count("createVertexArray");
        expect(vaosAfter).toBe(vaosBefore + 1); // exactly one new VAO
        // sampler1i should have been re-issued exactly once per declared sampler
        expect(mock.count("uniform1i")).toBe(2);
    });

    it("context restored → raw texture upload replayed via _upload closure", () => {
        const { mock, canvas, engine } = makeReadyEffect();
        const tex = createRawTexture(engine, new Uint8Array([255, 0, 0, 255]), 1, 1);
        const handleBefore = tex.handle;
        fireLost(canvas);
        mock.clear();
        fireRestored(canvas);
        // texImage2D should have been replayed
        expect(mock.count("texImage2D")).toBeGreaterThan(0);
        // The handle is a fresh WebGLTexture — same reference IS allowed if the
        // mock returns identical objects, but the new texture has been registered.
        expect(tex.handle).not.toBe(handleBefore);
        expect(tex.isReady).toBe(true);
    });
});

describe("lite-gl: effect wrapper ownership", () => {
    it("disposeEffectWrapper disposes the effect the wrapper owns", () => {
        const { mock, engine } = makeReadyEffect();
        const wrapper = createEffectWrapper(engine, { name: "w", fragmentSource: FS });
        mock.clear();
        disposeEffectWrapper(wrapper);
        expect(mock.count("deleteProgram")).toBe(1);
        expect(wrapper.effect._disposed).toBe(true);
    });

    it("disposeEffectWrapper is idempotent", () => {
        const { mock, engine } = makeReadyEffect();
        const wrapper = createEffectWrapper(engine, { name: "w", fragmentSource: FS });
        mock.clear();
        disposeEffectWrapper(wrapper);
        disposeEffectWrapper(wrapper);
        disposeEffectWrapper(wrapper);
        expect(mock.count("deleteProgram")).toBe(1);
    });

    it("applyEffectWrapper is a no-op after the wrapper is disposed", () => {
        const { mock, engine } = makeReadyEffect();
        const wrapper = createEffectWrapper(engine, { name: "w", fragmentSource: FS });
        disposeEffectWrapper(wrapper);
        mock.clear();
        applyEffectWrapper(wrapper);
        expect(mock.count("createVertexArray")).toBe(0);
        expect(mock.count("useProgram")).toBe(0);
    });

    it("applying a disposed wrapper never finalizes an effect it shared with a live wrapper", () => {
        const { mock, engine, effect: current } = makeReadyEffect();
        useEffect(current);
        mock.setParallelComplete(false);
        const live = createEffectWrapper(engine, { name: "shared", fragmentSource: FS });
        const disposed = createEffectWrapper(engine, { name: "shared", fragmentSource: FS });
        expect(disposed.effect).toBe(live.effect);
        let compiled = 0;
        executeWhenCompiled(live.effect, () => compiled++);
        disposeEffectWrapper(disposed);
        mock.setParallelComplete(true);
        mock.clear();
        expect(applyEffectWrapper(disposed)).toBe(false);
        expect(mock.count("useProgram")).toBe(0);
        expect(engine._state.currentProgram).toBe(current.program);
        expect(compiled).toBe(0);
        expect(live.effect.isReady).toBe(false);
    });

    it("applyEffectWrapper returns false and binds nothing while the effect is still linking (#82)", () => {
        const mock = createMockGL();
        mock.setParallelComplete(false);
        const engine = createGLEngine(createMockCanvas(mock));
        const wrapper = createEffectWrapper(engine, { name: "w", fragmentSource: FS });
        mock.clear();
        expect(applyEffectWrapper(wrapper)).toBe(false);
        expect(mock.count("useProgram")).toBe(0);
        expect(mock.count("createVertexArray")).toBe(0);
        mock.setParallelComplete(true);
        expect(applyEffectWrapper(wrapper)).toBe(true);
        expect(wrapper.effect.isReady).toBe(true);
        expect(engine._state.currentProgram).toBe(wrapper.effect.program);
    });

    it("applyEffectWrapper returns false for an effect that failed to link (#82)", () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const mock = createMockGL();
        mock.setLinkSuccess(false);
        const engine = createGLEngine(createMockCanvas(mock));
        const wrapper = createEffectWrapper(engine, { name: "w", fragmentSource: FS });
        mock.clear();
        expect(applyEffectWrapper(wrapper)).toBe(false);
        expect(mock.count("useProgram")).toBe(0);
        vi.restoreAllMocks();
    });

    it("applyEffectWrapper binds nothing when a ready callback disposes the wrapper or engine (#82)", () => {
        for (const disposeEngine of [false, true]) {
            const mock = createMockGL();
            mock.setParallelComplete(false);
            const engine = createGLEngine(createMockCanvas(mock));
            const wrapper = createEffectWrapper(engine, { name: "w", fragmentSource: FS });
            executeWhenCompiled(wrapper.effect, () => {
                if (disposeEngine) {
                    disposeGLEngine(engine);
                } else {
                    disposeEffectWrapper(wrapper);
                }
            });
            mock.setParallelComplete(true);
            mock.clear();
            expect(applyEffectWrapper(wrapper)).toBe(false);
            expect(mock.count("createVertexArray")).toBe(0);
            expect(mock.count("bindVertexArray")).toBe(0);
        }
    });

    it("drawEffect draws an existing effect fullscreen without a wrapper (#82)", () => {
        const { mock, engine, effect } = makeReadyEffect();
        mock.clear();
        useEffect(effect);
        drawEffect(engine);
        expect(mock.count("createVertexArray")).toBe(1);
        expect(mock.count("drawElements")).toBe(1);
        // Second draw reuses the cached quad and its binding.
        mock.clear();
        drawEffect(engine);
        expect(mock.count("createVertexArray")).toBe(0);
        expect(mock.count("bindVertexArray")).toBe(0);
        expect(mock.count("drawElements")).toBe(1);
    });

    it("drawEffect rebinds the shared quad after another VAO was bound", () => {
        const { mock, engine, effect } = makeReadyEffect();
        useEffect(effect);
        drawEffect(engine);
        const other = engine.gl.createVertexArray();
        engine.gl.bindVertexArray(other);
        engine._state.boundVao = other;
        mock.clear();
        drawEffect(engine);
        expect(mock.count("bindVertexArray")).toBe(1);
        expect(engine._state.boundVao).toBe(engine._state.quadVao);
    });

    it("createEffectWrapper defaults to the built-in fullscreen vertex shader", () => {
        const { engine } = makeReadyEffect();
        const wrapper = createEffectWrapper(engine, { name: "w", fragmentSource: FS });
        expect(wrapper.effect.options.vertexSource).toContain("gl_Position");
        expect(wrapper.effect.options.vertexSource).toContain("vUv");
    });
});
