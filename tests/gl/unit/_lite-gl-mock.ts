/**
 * Minimal WebGL2 mock for lite-gl unit tests. Records every GL call into a
 * flat log so tests can assert cache elision. Only implements the subset of
 * gl.* the lite-gl package actually uses.
 *
 * NOTE: handles are returned as plain `{}` objects — referential identity is
 * what the cache uses.
 */

export interface MockCall {
    name: string;
    args: unknown[];
}

export interface MockCanvas extends HTMLCanvasElement {
    __glOverride: WebGL2RenderingContext | null;
    __listeners: { type: string; cb: EventListener }[];
}

export interface MockGL {
    gl: WebGL2RenderingContext;
    log: MockCall[];
    programs: { compileStatus: boolean; linkStatus: boolean; infoLog: string }[];
    /** Count GL calls of a specific name. */
    count(name: string): number;
    /** Clear the call log (useful between phases). */
    clear(): void;
    /** Set whether the next compile/link should succeed. */
    setCompileSuccess(ok: boolean): void;
    setLinkSuccess(ok: boolean): void;
    setProgramAllocationSuccess(ok: boolean): void;
    /** Mock parallel-shader-compile completion gate. Returns false until
     *  flipped via `setParallelComplete(true)`. */
    setParallelComplete(ok: boolean): void;
    setParallelAvailable(ok: boolean): void;
    /** Set the value returned for `gl.SAMPLES` while the canvas is the draw framebuffer; framebuffers report 0. */
    setSampleCount(samples: number): void;
    /** Toggle availability of a `getExtension(name)` result (e.g. the
     *  color-buffer-float extensions that drive render-target caps). */
    setExtensionAvailable(name: string, ok: boolean): void;
    /** Configure `EXT_disjoint_timer_query_webgl2` query results (the
     *  extension itself is toggled with `setExtensionAvailable`). */
    setTimerQuery(opts: { available?: boolean; result?: number; disjoint?: boolean }): void;
}

interface Internal {
    parallelAvailable: boolean;
    parallelComplete: boolean;
    compileSuccess: boolean;
    linkSuccess: boolean;
    programAllocationSuccess: boolean;
    sampleCount: number;
    drawFramebuffer: object | null;
    enabled: Set<number>;
    extensions: Record<string, boolean>;
    timerQuery: { available: boolean; result: number; disjoint: boolean };
}

export function createMockGL(): MockGL {
    const log: MockCall[] = [];
    const programs: MockGL["programs"] = [];
    const state: Internal = {
        parallelAvailable: true,
        parallelComplete: true,
        compileSuccess: true,
        linkSuccess: true,
        programAllocationSuccess: true,
        sampleCount: 0,
        drawFramebuffer: null,
        enabled: new Set(),
        // Default: all color-buffer-float extensions present so render-target
        // float caps report true. Toggle with `setExtensionAvailable`.
        extensions: {
            EXT_color_buffer_float: true,
            EXT_color_buffer_half_float: true,
            OES_texture_float_linear: true,
        },
        timerQuery: { available: true, result: 0, disjoint: false },
    };

    const PARALLEL_EXT = { COMPLETION_STATUS_KHR: 0x91b1 };
    const TIMER_EXT = { TIME_ELAPSED_EXT: 0x88bf, GPU_DISJOINT_EXT: 0x8fbb };

    const rec = (name: string, ...args: unknown[]): void => {
        log.push({ name, args });
    };
    let activeUnit = 0x84c0;
    const unitTextures = new Map<number, object | null>();
    const texParameters = new WeakMap<object, Map<number, number>>();
    // Store a texture parameter on whichever texture is bound to the active unit.
    const storeTexParameter = (p: number, v: number): void => {
        const t = unitTextures.get(activeUnit);
        if (!t) {
            return;
        }
        let params = texParameters.get(t);
        if (!params) {
            params = new Map();
            texParameters.set(t, params);
        }
        params.set(p, v);
    };

    const handle = (tag: string): object => ({ __tag: tag });

    // GL enums we use. Values mostly match real WebGL2 — they're opaque to the
    // package but tests sometimes assert specific arguments (e.g. TEXTURE0 + unit).
    const ENUMS: Record<string, number> = {
        ARRAY_BUFFER: 0x8892,
        ELEMENT_ARRAY_BUFFER: 0x8893,
        PIXEL_PACK_BUFFER: 0x88eb,
        STATIC_DRAW: 0x88e4,
        TRIANGLES: 0x0004,
        UNSIGNED_SHORT: 0x1403,
        UNSIGNED_BYTE: 0x1401,
        FLOAT: 0x1406,
        HALF_FLOAT: 0x140b,
        RGBA: 0x1908,
        RGB: 0x1907,
        RG: 0x8227,
        RED: 0x1903,
        LUMINANCE: 0x1909,
        RGBA8: 0x8058,
        SRGB8_ALPHA8: 0x8c43,
        RGB8: 0x8051,
        RG8: 0x822b,
        R8: 0x8229,
        RGBA32F: 0x8814,
        RG32UI: 0x823c,
        RG_INTEGER: 0x8228,
        RGB32F: 0x8815,
        RGBA16F: 0x881a,
        RGB16F: 0x881b,
        TEXTURE_2D: 0x0de1,
        TEXTURE_3D: 0x806f,
        MAX_3D_TEXTURE_SIZE: 0x8073,
        TEXTURE0: 0x84c0,
        TEXTURE_MIN_FILTER: 0x2801,
        TEXTURE_MAG_FILTER: 0x2800,
        TEXTURE_WRAP_S: 0x2802,
        TEXTURE_WRAP_T: 0x2803,
        TEXTURE_WRAP_R: 0x8072,
        LINEAR: 0x2601,
        LINEAR_MIPMAP_LINEAR: 0x2703,
        LINEAR_MIPMAP_NEAREST: 0x2701,
        NEAREST_MIPMAP_LINEAR: 0x2702,
        NEAREST: 0x2600,
        CLAMP_TO_EDGE: 0x812f,
        UNPACK_FLIP_Y_WEBGL: 0x9240,
        UNPACK_ROW_LENGTH: 0x0cf2,
        UNPACK_SKIP_ROWS: 0x0cf3,
        UNPACK_SKIP_PIXELS: 0x0cf4,
        UNPACK_IMAGE_HEIGHT: 0x806e,
        UNPACK_SKIP_IMAGES: 0x806d,
        VERTEX_SHADER: 0x8b31,
        FRAGMENT_SHADER: 0x8b30,
        COMPILE_STATUS: 0x8b81,
        LINK_STATUS: 0x8b82,
        MAX_TEXTURE_SIZE: 0x0d33,
        MAX_VERTEX_ATTRIBS: 0x8869,
        MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
        SAMPLES: 0x80a9,
        SAMPLE_ALPHA_TO_COVERAGE: 0x809e,
        // ──── blend state + dynamic draw (sprites + setBlendMode) ────────
        BLEND: 0x0be2,
        FUNC_ADD: 0x8006,
        SRC_ALPHA: 0x0302,
        ONE_MINUS_SRC_ALPHA: 0x0303,
        ONE: 1,
        ZERO: 0,
        DYNAMIC_DRAW: 0x88e8,
        UNSIGNED_INT: 0x1405,
        // ──── framebuffer / renderbuffer (render targets) ────────────────
        FRAMEBUFFER: 0x8d40,
        READ_FRAMEBUFFER: 0x8ca8,
        DRAW_FRAMEBUFFER: 0x8ca9,
        RENDERBUFFER: 0x8d41,
        COLOR_ATTACHMENT0: 0x8ce0,
        DEPTH_ATTACHMENT: 0x8d00,
        STENCIL_ATTACHMENT: 0x8d20,
        DEPTH_STENCIL_ATTACHMENT: 0x821a,
        DEPTH24_STENCIL8: 0x88f0,
        DEPTH_COMPONENT16: 0x81a5,
        STENCIL_INDEX8: 0x8d48,
        FRAMEBUFFER_COMPLETE: 0x8cd5,
        // ──── depth / stencil / cull / scissor / clear ───────────────────
        DEPTH_TEST: 0x0b71,
        STENCIL_TEST: 0x0b90,
        CULL_FACE: 0x0b44,
        SCISSOR_TEST: 0x0c11,
        COLOR_BUFFER_BIT: 0x4000,
        DEPTH_BUFFER_BIT: 0x0100,
        STENCIL_BUFFER_BIT: 0x0400,
        LESS: 0x0201,
        ALWAYS: 0x0207,
        NOTEQUAL: 0x0205,
        KEEP: 0x1e00,
        INCR_WRAP: 0x8507,
        DECR_WRAP: 0x8508,
        FRONT: 0x0404,
        BACK: 0x0405,
        FRONT_AND_BACK: 0x0408,
        // ──── pixel store + blend equations ──────────────────────────────
        UNPACK_ALIGNMENT: 0x0cf5,
        PACK_ALIGNMENT: 0x0d05,
        UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
        MIN: 0x8007,
        MAX: 0x8008,
        FUNC_REVERSE_SUBTRACT: 0x800b,
        DST_COLOR: 0x0306,
        MIRRORED_REPEAT: 0x8370,
        REPEAT: 0x2901,
        QUERY_RESULT: 0x8866,
        QUERY_RESULT_AVAILABLE: 0x8867,
        PACK_ROW_LENGTH: 0x0d02,
        PACK_SKIP_ROWS: 0x0d03,
        PACK_SKIP_PIXELS: 0x0d04,
        PIXEL_UNPACK_BUFFER: 0x88ec,
        UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243,
        BROWSER_DEFAULT_WEBGL: 0x9244,
        CCW: 0x0901,
        POLYGON_OFFSET_FILL: 0x8037,
        RASTERIZER_DISCARD: 0x8c89,
        SAMPLE_COVERAGE: 0x80a0,
    };

    const gl = {
        ...ENUMS,
        // ──── context / caps ────────────────────────────────────────────
        getParameter: (p: number): number => {
            if (p === ENUMS.MAX_VERTEX_ATTRIBS) {
                return 16;
            }
            if (p === ENUMS.MAX_TEXTURE_SIZE) {
                return 4096;
            }
            if (p === ENUMS.MAX_3D_TEXTURE_SIZE) {
                return 256;
            }
            if (p === ENUMS.MAX_COMBINED_TEXTURE_IMAGE_UNITS) {
                return 16;
            }
            if (p === ENUMS.SAMPLES) {
                return state.drawFramebuffer === null ? state.sampleCount : 0;
            }
            if (p === TIMER_EXT.GPU_DISJOINT_EXT) {
                return state.timerQuery.disjoint ? 1 : 0;
            }
            return 0;
        },
        getExtension: (name: string): unknown => {
            if (name === "KHR_parallel_shader_compile" && state.parallelAvailable) {
                return { ...PARALLEL_EXT };
            }
            if (name === "EXT_disjoint_timer_query_webgl2" && state.extensions[name] === true) {
                return { ...TIMER_EXT };
            }
            if (state.extensions[name] === true) {
                return { __ext: name };
            }
            return null;
        },
        // ──── shaders / programs ────────────────────────────────────────
        createShader: (kind: number): object => {
            rec("createShader", kind);
            return handle("shader");
        },
        shaderSource: (s: object, src: string): void => {
            rec("shaderSource", s, src);
        },
        compileShader: (s: object): void => {
            rec("compileShader", s);
        },
        getShaderParameter: (s: object, p: number): boolean => {
            rec("getShaderParameter", s, p);
            if (p === ENUMS.COMPILE_STATUS) {
                return state.compileSuccess;
            }
            return false;
        },
        getShaderInfoLog: (s: object): string => {
            rec("getShaderInfoLog", s);
            return "mock compile error";
        },
        deleteShader: (s: object): void => {
            rec("deleteShader", s);
        },
        createProgram: (): object | null => {
            rec("createProgram");
            if (!state.programAllocationSuccess) {
                return null;
            }
            const p = handle("program");
            programs.push({ compileStatus: true, linkStatus: state.linkSuccess, infoLog: "mock link error" });
            return p;
        },
        attachShader: (p: object, s: object): void => {
            rec("attachShader", p, s);
        },
        bindAttribLocation: (p: object, idx: number, name: string): void => {
            rec("bindAttribLocation", p, idx, name);
        },
        linkProgram: (p: object): void => {
            rec("linkProgram", p);
        },
        getProgramParameter: (p: object, q: number): boolean | number => {
            rec("getProgramParameter", p, q);
            if (q === ENUMS.LINK_STATUS) {
                return state.linkSuccess && state.compileSuccess;
            }
            if (q === PARALLEL_EXT.COMPLETION_STATUS_KHR) {
                return state.parallelComplete;
            }
            return 0;
        },
        getProgramInfoLog: (p: object): string => {
            rec("getProgramInfoLog", p);
            return "mock link error";
        },
        deleteProgram: (p: object): void => {
            rec("deleteProgram", p);
        },
        useProgram: (p: object | null): void => {
            rec("useProgram", p);
        },
        getUniformLocation: (_p: object, name: string): object | null => {
            // Treat any name as resolved unless it starts with `__missing_`.
            if (name.startsWith("__missing_")) {
                return null;
            }
            return { __tag: "uniform", name };
        },
        getAttribLocation: (_p: object, _name: string): number => 0,
        uniform1f: (loc: object, x: number): void => {
            rec("uniform1f", loc, x);
        },
        uniform2f: (loc: object, x: number, y: number): void => {
            rec("uniform2f", loc, x, y);
        },
        uniform3f: (loc: object, x: number, y: number, z: number): void => {
            rec("uniform3f", loc, x, y, z);
        },
        uniform4f: (loc: object, x: number, y: number, z: number, w: number): void => {
            rec("uniform4f", loc, x, y, z, w);
        },
        uniform1i: (loc: object, x: number): void => {
            rec("uniform1i", loc, x);
        },
        uniformMatrix4fv: (loc: object, transpose: boolean, value: unknown): void => {
            rec("uniformMatrix4fv", loc, transpose, value);
        },
        // ──── textures ─────────────────────────────────────────────────
        createTexture: (): object => {
            rec("createTexture");
            return handle("texture");
        },
        deleteTexture: (t: object): void => {
            rec("deleteTexture", t);
        },
        activeTexture: (u: number): void => {
            rec("activeTexture", u);
            activeUnit = u;
        },
        bindTexture: (target: number, t: object | null): void => {
            rec("bindTexture", target, t);
            unitTextures.set(activeUnit, t);
        },
        // Reads back what `texParameteri` stored on the bound texture (GL defaults otherwise).
        getTexParameter: (_target: number, p: number): number | null => {
            const t = unitTextures.get(activeUnit);
            if (!t) {
                return null;
            }
            return texParameters.get(t)?.get(p) ?? (p === 0x2801 ? 0x2702 : p === 0x2800 ? 0x2601 : null);
        },
        texImage2D: (...args: unknown[]): void => {
            rec("texImage2D", ...args);
        },
        texImage3D: (...args: unknown[]): void => {
            rec("texImage3D", ...args);
        },
        texParameteri: (target: number, p: number, v: number): void => {
            rec("texParameteri", target, p, v);
            storeTexParameter(p, v);
        },
        texParameterf: (target: number, p: number, v: number): void => {
            rec("texParameterf", target, p, v);
            storeTexParameter(p, v);
        },
        generateMipmap: (target: number): void => {
            rec("generateMipmap", target);
        },
        pixelStorei: (k: number, v: number): void => {
            rec("pixelStorei", k, v);
        },
        // ──── buffers / VAO ────────────────────────────────────────────
        createBuffer: (): object => {
            rec("createBuffer");
            return handle("buffer");
        },
        deleteBuffer: (b: object): void => {
            rec("deleteBuffer", b);
        },
        bindBuffer: (target: number, b: object | null): void => {
            rec("bindBuffer", target, b);
        },
        bufferData: (...args: unknown[]): void => {
            rec("bufferData", ...args);
        },
        bufferSubData: (...args: unknown[]): void => {
            rec("bufferSubData", ...args);
        },
        createVertexArray: (): object => {
            rec("createVertexArray");
            return handle("vao");
        },
        bindVertexArray: (v: object | null): void => {
            rec("bindVertexArray", v);
        },
        deleteVertexArray: (v: object): void => {
            rec("deleteVertexArray", v);
        },
        enableVertexAttribArray: (i: number): void => {
            rec("enableVertexAttribArray", i);
        },
        vertexAttribPointer: (...args: unknown[]): void => {
            rec("vertexAttribPointer", ...args);
        },
        // ──── viewport / draw ──────────────────────────────────────────
        viewport: (x: number, y: number, w: number, h: number): void => {
            rec("viewport", x, y, w, h);
        },
        // ──── blend state (setBlendMode) ───────────────────────────────
        enable: (cap: number): void => {
            rec("enable", cap);
            state.enabled.add(cap);
        },
        disable: (cap: number): void => {
            rec("disable", cap);
            state.enabled.delete(cap);
        },
        isEnabled: (cap: number): boolean => {
            rec("isEnabled", cap);
            return state.enabled.has(cap);
        },
        polygonOffset: (factor: number, units: number): void => {
            rec("polygonOffset", factor, units);
        },
        blendFuncSeparate: (srcRGB: number, dstRGB: number, srcAlpha: number, dstAlpha: number): void => {
            rec("blendFuncSeparate", srcRGB, dstRGB, srcAlpha, dstAlpha);
        },
        blendEquationSeparate: (modeRGB: number, modeAlpha: number): void => {
            rec("blendEquationSeparate", modeRGB, modeAlpha);
        },
        drawArrays: (...args: unknown[]): void => {
            rec("drawArrays", ...args);
        },
        drawElements: (...args: unknown[]): void => {
            rec("drawElements", ...args);
        },
        drawElementsInstanced: (...args: unknown[]): void => {
            rec("drawElementsInstanced", ...args);
        },
        vertexAttribDivisor: (index: number, divisor: number): void => {
            rec("vertexAttribDivisor", index, divisor);
        },
        disableVertexAttribArray: (i: number): void => {
            rec("disableVertexAttribArray", i);
        },
        uniformMatrix3fv: (loc: object, transpose: boolean, value: unknown): void => {
            rec("uniformMatrix3fv", loc, transpose, value);
        },
        uniform1fv: (loc: object, value: unknown): void => {
            rec("uniform1fv", loc, value);
        },
        uniform2fv: (loc: object, value: unknown): void => {
            rec("uniform2fv", loc, value);
        },
        uniform3fv: (loc: object, value: unknown): void => {
            rec("uniform3fv", loc, value);
        },
        uniform4fv: (loc: object, value: unknown): void => {
            rec("uniform4fv", loc, value);
        },
        uniform1iv: (loc: object, value: unknown): void => {
            rec("uniform1iv", loc, value);
        },
        // ──── framebuffers / renderbuffers (render targets) ──────────────
        createFramebuffer: (): object => {
            rec("createFramebuffer");
            return handle("framebuffer");
        },
        deleteFramebuffer: (f: object | null): void => {
            rec("deleteFramebuffer", f);
        },
        bindFramebuffer: (target: number, f: object | null): void => {
            rec("bindFramebuffer", target, f);
            if (target !== ENUMS.READ_FRAMEBUFFER) {
                state.drawFramebuffer = f;
            }
        },
        blitFramebuffer: (...args: unknown[]): void => {
            rec("blitFramebuffer", ...args);
        },
        framebufferTexture2D: (...args: unknown[]): void => {
            rec("framebufferTexture2D", ...args);
        },
        framebufferRenderbuffer: (...args: unknown[]): void => {
            rec("framebufferRenderbuffer", ...args);
        },
        checkFramebufferStatus: (target: number): number => {
            rec("checkFramebufferStatus", target);
            return 0x8cd5; // FRAMEBUFFER_COMPLETE
        },
        createRenderbuffer: (): object => {
            rec("createRenderbuffer");
            return handle("renderbuffer");
        },
        deleteRenderbuffer: (r: object | null): void => {
            rec("deleteRenderbuffer", r);
        },
        bindRenderbuffer: (target: number, r: object | null): void => {
            rec("bindRenderbuffer", target, r);
        },
        renderbufferStorage: (...args: unknown[]): void => {
            rec("renderbufferStorage", ...args);
        },
        readPixels: (...args: unknown[]): void => {
            rec("readPixels", ...args);
        },
        // ──── depth / stencil / cull / scissor / clear ───────────────────
        depthFunc: (f: number): void => {
            rec("depthFunc", f);
        },
        depthMask: (m: boolean): void => {
            rec("depthMask", m);
        },
        colorMask: (r: boolean, g: boolean, b: boolean, a: boolean): void => {
            rec("colorMask", r, g, b, a);
        },
        cullFace: (f: number): void => {
            rec("cullFace", f);
        },
        stencilFunc: (func: number, ref: number, mask: number): void => {
            rec("stencilFunc", func, ref, mask);
        },
        stencilOp: (fail: number, zfail: number, zpass: number): void => {
            rec("stencilOp", fail, zfail, zpass);
        },
        stencilOpSeparate: (face: number, fail: number, zfail: number, zpass: number): void => {
            rec("stencilOpSeparate", face, fail, zfail, zpass);
        },
        stencilMask: (m: number): void => {
            rec("stencilMask", m);
        },
        scissor: (x: number, y: number, w: number, h: number): void => {
            rec("scissor", x, y, w, h);
        },
        clearColor: (r: number, g: number, b: number, a: number): void => {
            rec("clearColor", r, g, b, a);
        },
        clearDepth: (d: number): void => {
            rec("clearDepth", d);
        },
        clearStencil: (s: number): void => {
            rec("clearStencil", s);
        },
        blendColor: (r: number, g: number, b: number, a: number): void => {
            rec("blendColor", r, g, b, a);
        },
        frontFace: (mode: number): void => {
            rec("frontFace", mode);
        },
        depthRange: (near: number, far: number): void => {
            rec("depthRange", near, far);
        },
        bindSampler: (unit: number, sampler: object | null): void => {
            rec("bindSampler", unit, sampler);
        },
        clear: (mask: number): void => {
            rec("clear", mask);
        },
        // ──── queries ───────────────────────────────────────────────────
        createQuery: (): object => {
            rec("createQuery");
            return handle("query");
        },
        deleteQuery: (q: object): void => {
            rec("deleteQuery", q);
        },
        beginQuery: (target: number, q: object): void => {
            rec("beginQuery", target, q);
        },
        endQuery: (target: number): void => {
            rec("endQuery", target);
        },
        getQueryParameter: (q: object, p: number): unknown => {
            rec("getQueryParameter", q, p);
            if (p === ENUMS.QUERY_RESULT_AVAILABLE) {
                return state.timerQuery.available;
            }
            return p === ENUMS.QUERY_RESULT ? state.timerQuery.result : null;
        },
    } as unknown as WebGL2RenderingContext;

    return {
        gl,
        log,
        programs,
        count: (name) => log.reduce((acc, c) => acc + (c.name === name ? 1 : 0), 0),
        clear: () => {
            log.length = 0;
        },
        setCompileSuccess: (ok) => {
            state.compileSuccess = ok;
        },
        setLinkSuccess: (ok) => {
            state.linkSuccess = ok;
        },
        setProgramAllocationSuccess: (ok) => {
            state.programAllocationSuccess = ok;
        },
        setParallelComplete: (ok) => {
            state.parallelComplete = ok;
        },
        setParallelAvailable: (ok) => {
            state.parallelAvailable = ok;
        },
        setSampleCount: (samples) => {
            state.sampleCount = samples;
        },
        setExtensionAvailable: (name, ok) => {
            state.extensions[name] = ok;
        },
        setTimerQuery: (opts) => {
            Object.assign(state.timerQuery, opts);
        },
    };
}

/** A canvas stub good enough for createGLEngine + DOM event hooks. */
export function createMockCanvas(mock: MockGL): MockCanvas {
    const listeners: { type: string; cb: EventListener }[] = [];
    const c = {
        __glOverride: mock.gl,
        __listeners: listeners,
        width: 1,
        height: 1,
        clientWidth: 1,
        clientHeight: 1,
        getContext(_kind: string, _attrs: unknown) {
            return this.__glOverride;
        },
        addEventListener(type: string, cb: EventListener) {
            listeners.push({ type, cb });
        },
        removeEventListener(type: string, cb: EventListener) {
            const i = listeners.findIndex((l) => l.type === type && l.cb === cb);
            if (i !== -1) {
                listeners.splice(i, 1);
            }
        },
        dispatchEvent(_e: Event) {
            return true;
        },
    };
    return c as unknown as MockCanvas;
}

/** Fire a `webglcontextlost` event with `preventDefault` recorded. */
export function fireLost(canvas: MockCanvas): void {
    const listener = canvas.__listeners.find((l) => l.type === "webglcontextlost");
    if (listener === undefined) {
        return;
    }
    const e = { preventDefault: () => undefined, type: "webglcontextlost" } as unknown as Event;
    listener.cb(e);
}

export function fireRestored(canvas: MockCanvas): void {
    const listener = canvas.__listeners.find((l) => l.type === "webglcontextrestored");
    if (listener === undefined) {
        return;
    }
    const e = { type: "webglcontextrestored" } as unknown as Event;
    listener.cb(e);
}
