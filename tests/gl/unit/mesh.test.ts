import { describe, expect, it } from "vitest";
import { createGLEngine, disposeGLEngine, wipeGLStateCache } from "../../../packages/babylon-lite-gl/src/context";
import { setColorMask } from "../../../packages/babylon-lite-gl/src/depth-stencil";
import { drawEffect } from "../../../packages/babylon-lite-gl/src/effect-renderer";
import { createEffect, isEffectReady, useEffect } from "../../../packages/babylon-lite-gl/src/effect";
import {
    createVertexBuffer,
    updateVertexBuffer,
    createIndexBuffer,
    disposeBuffer,
    bindIndexBuffer,
    bindAttributes,
    bindAttributesCached,
    disableAttributeByIndex,
    unbindAllAttributes,
    unbindInstanceAttributes,
    drawIndexed,
    drawTriangles,
    createMeshVao,
    drawMesh,
    disposeMeshVao,
    type GLAttributeDescriptor,
} from "../../../packages/babylon-lite-gl/src/mesh";
import { beginFrame, endFrame } from "../../../packages/babylon-lite-gl/src/render-loop";
import { resetGLState } from "../../../packages/babylon-lite-gl/src/state";
import { createMockCanvas, createMockGL, fireLost, fireRestored, type MockCall, type MockGL } from "./_lite-gl-mock";

function makeEngine() {
    const mock = createMockGL();
    const canvas = createMockCanvas(mock);
    const engine = createGLEngine(canvas);
    return { mock, canvas, engine };
}

function makeReadyEffect(engine: ReturnType<typeof makeEngine>["engine"]) {
    const eff = createEffect(engine, {
        name: "mesh-test",
        vertexSource: "v",
        fragmentSource: "f",
        uniformNames: [],
        samplerNames: [],
        attributeNames: ["a"],
    });
    isEffectReady(eff);
    return eff;
}

function callsNamed(mock: MockGL, name: string): MockCall[] {
    return mock.log.filter((c) => c.name === name);
}

describe("lite-gl mesh: buffer creation", () => {
    it.each([false, true])("draws an indexed subrange without reconfiguring its VAO (32-bit=%s)", (wide) => {
        const { mock, engine } = makeEngine();
        const effect = makeReadyEffect(engine);
        const buffer = createVertexBuffer(engine, new Float32Array([0, 0, 1, 0, 1, 1]));
        const indices = createIndexBuffer(engine, wide ? new Uint32Array([0, 1, 2, 2, 1, 0]) : new Uint16Array([0, 1, 2, 2, 1, 0]));
        const vao = createMeshVao(engine, [{ buffer, attributes: [{ name: "a", size: 2, divisor: 0 }] }], indices, effect);
        useEffect(effect);
        mock.clear();
        drawMesh(vao, 0, 3, 3);
        drawMesh(vao, 0, 0, 3);
        drawMesh(vao, 0, 2);
        expect(callsNamed(mock, "drawElements")[0]?.args).toEqual([engine.gl.TRIANGLES, 3, wide ? engine.gl.UNSIGNED_INT : engine.gl.UNSIGNED_SHORT, wide ? 12 : 6]);
        expect(callsNamed(mock, "drawElements")[2]?.args).toEqual([engine.gl.TRIANGLES, 4, wide ? engine.gl.UNSIGNED_INT : engine.gl.UNSIGNED_SHORT, wide ? 8 : 4]);
        expect(mock.count("vertexAttribPointer")).toBe(0);
        disposeGLEngine(engine);
    });
    it("rejects a draw range outside whole mesh indices before any GL call", () => {
        const { mock, engine } = makeEngine();
        const effect = makeReadyEffect(engine);
        const buffer = createVertexBuffer(engine, new Float32Array([0, 0, 1, 0, 1, 1]));
        const indices = createIndexBuffer(engine, new Uint16Array([0, 1, 2, 2, 1, 0]));
        const vao = createMeshVao(engine, [{ buffer, attributes: [{ name: "a", size: 2, divisor: 0 }] }], indices, effect);
        useEffect(effect);
        mock.clear();
        for (const [start, count] of [
            [4, 3],
            [7, undefined],
            [-1, 2],
            [0, -1],
            [0.5, 2],
            [0, 1.5],
        ] as const) {
            expect(() => drawMesh(vao, 0, start, count)).toThrow(RangeError);
        }
        expect(mock.log).toEqual([]);
        drawMesh(vao, 0, 6);
        drawMesh(vao, 0, 6, 0);
        expect(callsNamed(mock, "drawElements").map((c) => c.args[1])).toEqual([0, 0]);
        disposeGLEngine(engine);
    });
    it("createVertexBuffer uploads STATIC_DRAW by default and registers for restore", () => {
        const { mock, engine } = makeEngine();
        const data = new Float32Array([0, 0, 1, 0, 1, 1]);
        const vb = createVertexBuffer(engine, data);
        expect(vb.byteLength).toBe(data.byteLength);
        const bd = callsNamed(mock, "bufferData");
        expect(bd).toHaveLength(1);
        expect(bd[0]?.args[0]).toBe(engine.gl.ARRAY_BUFFER);
        expect(bd[0]?.args[2]).toBe(engine.gl.STATIC_DRAW);
        expect(engine._buffers?.has(vb)).toBe(true);
    });

    it("createVertexBuffer(dynamic) uses DYNAMIC_DRAW", () => {
        const { mock, engine } = makeEngine();
        createVertexBuffer(engine, new Float32Array([1, 2]), true);
        expect(callsNamed(mock, "bufferData")[0]?.args[2]).toBe(engine.gl.DYNAMIC_DRAW);
    });

    it("createIndexBuffer with Uint16Array is 16-bit; Uint32Array is 32-bit", () => {
        const { engine } = makeEngine();
        const ib16 = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        const ib32 = createIndexBuffer(engine, new Uint32Array([0, 1, 2, 3]));
        expect(ib16.is32Bits).toBe(false);
        expect(ib16.count).toBe(3);
        expect(ib32.is32Bits).toBe(true);
        expect(ib32.count).toBe(4);
    });

    it("createIndexBuffer binds the default VAO first (never corrupts a named VAO)", () => {
        const { mock, engine } = makeEngine();
        // Simulate a named VAO being current (as after a sprite/quad draw).
        engine._state.boundVao = { __tag: "vao" } as unknown as WebGLVertexArrayObject;
        createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        const bv = callsNamed(mock, "bindVertexArray");
        expect(bv.some((c) => c.args[0] === null)).toBe(true);
        expect(engine._state.boundVao).toBeNull();
    });

    it("updateVertexBuffer issues bufferSubData and refreshes retained data on full update", () => {
        const { mock, engine } = makeEngine();
        const vb = createVertexBuffer(engine, new Float32Array([0, 0]), true);
        const next = new Float32Array([5, 6]);
        updateVertexBuffer(vb, next);
        const sub = callsNamed(mock, "bufferSubData");
        expect(sub).toHaveLength(1);
        expect(sub[0]?.args[1]).toBe(0);
        expect(vb._data).toBe(next);
    });
});

describe("lite-gl mesh: bindIndexBuffer cache", () => {
    it("elides a repeat bind of the same index buffer", () => {
        const { mock, engine } = makeEngine();
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        mock.clear();
        bindIndexBuffer(ib);
        bindIndexBuffer(ib);
        // Already bound at creation → both elided.
        expect(callsNamed(mock, "bindBuffer").filter((c) => c.args[0] === engine.gl.ELEMENT_ARRAY_BUFFER)).toHaveLength(0);
    });
});

describe("lite-gl mesh: bindAttributes (Babylon bindInstancesBuffer parity)", () => {
    it("defaults divisor to 1 (instanced) when omitted", () => {
        const { mock, engine } = makeEngine();
        const eff = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array([0, 0, 0, 0]));
        mock.clear();
        const descriptors: GLAttributeDescriptor[] = [{ index: 3, size: 4, offset: 0 }];
        bindAttributes(vb, descriptors, eff);
        const div = callsNamed(mock, "vertexAttribDivisor");
        expect(div).toHaveLength(1);
        expect(div[0]?.args).toEqual([3, 1]);
    });

    it("honors an explicit divisor of 0 (per-vertex)", () => {
        const { mock, engine } = makeEngine();
        const eff = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array([0, 0]));
        mock.clear();
        bindAttributes(vb, [{ index: 0, size: 2, offset: 0, divisor: 0 }], eff);
        expect(callsNamed(mock, "vertexAttribDivisor")[0]?.args).toEqual([0, 0]);
    });

    it("computeStride=false → stride 0 (sliding window); offsets preserved", () => {
        const { mock, engine } = makeEngine();
        const eff = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array(40));
        mock.clear();
        const descriptors: GLAttributeDescriptor[] = [
            { index: 1, size: 4, offset: 0 },
            { index: 2, size: 4, offset: 16 },
            { index: 3, size: 4, offset: 32 },
        ];
        bindAttributes(vb, descriptors, eff);
        const ptr = callsNamed(mock, "vertexAttribPointer");
        expect(ptr).toHaveLength(3);
        // (index, size, type, normalized, STRIDE, offset)
        expect(ptr[0]?.args).toEqual([1, 4, engine.gl.FLOAT, false, 0, 0]);
        expect(ptr[1]?.args).toEqual([2, 4, engine.gl.FLOAT, false, 0, 16]);
        expect(ptr[2]?.args).toEqual([3, 4, engine.gl.FLOAT, false, 0, 32]);
    });

    it("computeStride=true → stride = Σ(size·4)", () => {
        const { mock, engine } = makeEngine();
        const eff = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array(24));
        mock.clear();
        const descriptors: GLAttributeDescriptor[] = [
            { index: 1, size: 3, offset: 0 },
            { index: 2, size: 3, offset: 12 },
        ];
        bindAttributes(vb, descriptors, eff, true);
        const ptr = callsNamed(mock, "vertexAttribPointer");
        expect(ptr[0]?.args[4]).toBe(24); // (3+3)*4
        expect(ptr[1]?.args[4]).toBe(24);
    });

    it("tracks touched locations so unbindInstanceAttributes resets divisor to 0", () => {
        const { mock, engine } = makeEngine();
        const eff = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array(16));
        bindAttributes(
            vb,
            [
                { index: 5, size: 4, offset: 0 },
                { index: 6, size: 4, offset: 16 },
            ],
            eff
        );
        expect(engine._state.instanceLocations).toEqual([5, 6]);
        mock.clear();
        unbindInstanceAttributes(engine);
        const div = callsNamed(mock, "vertexAttribDivisor");
        expect(div.map((c) => c.args)).toEqual([
            [5, 0],
            [6, 0],
        ]);
        expect(engine._state.instanceLocations).toHaveLength(0);
    });

    it("does not track per-vertex locations, so rebinding every frame cannot grow state", () => {
        const { mock, engine } = makeEngine();
        const eff = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array(8));
        for (let frame = 0; frame < 3; frame++) {
            bindAttributes(vb, [{ index: 0, size: 2, offset: 0, divisor: 0 }], eff);
        }
        expect(engine._state.instanceLocations).toEqual([]);
        mock.clear();
        unbindInstanceAttributes(engine);
        expect(callsNamed(mock, "vertexAttribDivisor")).toHaveLength(0);
    });

    it("records each instanced location once across repeated binds without an unbind", () => {
        const { mock, engine } = makeEngine();
        const eff = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array(16));
        const descriptors: GLAttributeDescriptor[] = [
            { index: 5, size: 4, offset: 0 },
            { index: 6, size: 4, offset: 16, divisor: 2 },
            { index: 7, size: 2, offset: 0, divisor: 0 },
        ];
        bindAttributes(vb, descriptors, eff);
        bindAttributes(vb, descriptors, eff);
        expect(engine._state.instanceLocations).toEqual([5, 6]);
        mock.clear();
        unbindInstanceAttributes(engine);
        expect(callsNamed(mock, "vertexAttribDivisor").map((c) => c.args)).toEqual([
            [5, 0],
            [6, 0],
        ]);
    });

    it("skips a descriptor whose resolved location is < 0", () => {
        const { mock, engine } = makeEngine();
        const eff = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array(8));
        mock.clear();
        bindAttributes(vb, [{ index: -1, size: 2, offset: 0 }], eff);
        expect(callsNamed(mock, "vertexAttribPointer")).toHaveLength(0);
    });
});

describe("lite-gl mesh: cached attribute disabling", () => {
    it("elides repeated enables/disables across frames and re-enables after a disable", () => {
        const { mock, engine } = makeEngine();
        const effect = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array(8));
        const layout: GLAttributeDescriptor[] = [{ index: 3, size: 2, divisor: 0 }];
        const pointer = { name: "vertexAttribPointer", args: [3, 2, engine.gl.FLOAT, false, 0, 0] };
        const divisor = { name: "vertexAttribDivisor", args: [3, 0] };
        const enabled = engine._state.enabledAttribs;
        mock.clear();
        disableAttributeByIndex(engine, 3);
        unbindAllAttributes(engine);
        expect(mock.log).toEqual([]);
        beginFrame(engine);
        bindAttributes(vb, layout, effect);
        endFrame(engine);
        beginFrame(engine);
        bindAttributes(vb, layout, effect);
        endFrame(engine);
        // A fresh engine does not assume the default VAO is bound, so the first bind selects it.
        // The uncached binder re-issues the pointer every call; only the enable is elided.
        expect(mock.log).toEqual([{ name: "bindVertexArray", args: [null] }, { name: "enableVertexAttribArray", args: [3] }, pointer, divisor, pointer, divisor]);
        mock.clear();
        disableAttributeByIndex(engine, 3);
        disableAttributeByIndex(engine, 3);
        endFrame(engine);
        beginFrame(engine);
        unbindAllAttributes(engine);
        endFrame(engine);
        expect(mock.log).toEqual([{ name: "disableVertexAttribArray", args: [3] }]);
        mock.clear();
        bindAttributes(vb, layout, effect);
        expect(mock.log).toEqual([{ name: "enableVertexAttribArray", args: [3] }, pointer, divisor]);
        expect(engine._state.enabledAttribs).toBe(enabled);
    });

    describe("lite-gl mesh: default-VAO pointer tuple cache", () => {
        it("bindAttributes stays uncached: it never allocates the tuple cache and always re-issues pointers", () => {
            const { mock, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            const layout: GLAttributeDescriptor[] = [{ index: 0, size: 2, divisor: 0 }];
            bindAttributes(vb, layout, effect);
            mock.clear();
            bindAttributes(vb, layout, effect);
            expect(mock.log).toEqual([
                { name: "vertexAttribPointer", args: [0, 2, engine.gl.FLOAT, false, 0, 0] },
                { name: "vertexAttribDivisor", args: [0, 0] },
            ]);
            expect(engine._state._attributePointers).toBeUndefined();
        });

        it("allocates one MAX_VERTEX_ATTRIBS-sized cache on the first effective cached bind", () => {
            const { engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            bindAttributesCached(vb, [{ index: 0, size: 2 }], effect);
            const cache = engine._state._attributePointers!;
            expect(cache).toBeInstanceOf(Float64Array);
            expect(cache.length).toBe((engine.gl.getParameter(engine.gl.MAX_VERTEX_ATTRIBS) as number) * 4);
            bindAttributesCached(vb, [{ index: 7, size: 4, offset: 8 }], effect);
            expect(engine._state._attributePointers).toBe(cache);
        });

        it("an intervening uncached bind invalidates the cached tuple for mixed callers", () => {
            const { mock, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            const cached: GLAttributeDescriptor[] = [{ index: 0, size: 2, divisor: 0 }];
            bindAttributesCached(vb, cached, effect);
            bindAttributes(vb, [{ index: 0, size: 3, offset: 4, divisor: 0 }], effect);
            mock.clear();
            bindAttributesCached(vb, cached, effect);
            bindAttributesCached(vb, cached, effect);
            expect(mock.log).toEqual([
                { name: "vertexAttribPointer", args: [0, 2, engine.gl.FLOAT, false, 0, 0] },
                { name: "vertexAttribDivisor", args: [0, 0] },
            ]);
        });

        it.each(["lost", "disposed-engine", "disposed-buffer", "unready-effect"] as const)("%s skips calls and pointer-cache setup", (mode) => {
            const { mock, canvas, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            if (mode === "lost") {
                fireLost(canvas);
            } else if (mode === "disposed-engine") {
                disposeGLEngine(engine);
            } else if (mode === "disposed-buffer") {
                disposeBuffer(vb);
            } else {
                effect.isReady = false;
            }
            mock.clear();
            bindAttributesCached(vb, [{ index: 0, size: 2 }], effect);
            expect(mock.log).toEqual([]);
            expect(engine._state._attributePointers).toBeUndefined();
        });

        it("elides identical pointers and divisors independently per location across frames", () => {
            const { mock, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            const layout: GLAttributeDescriptor[] = [
                { index: 1, size: 2, divisor: 0 },
                { index: 3, size: 2, offset: 8 },
            ];
            bindAttributesCached(vb, layout, effect);
            const cache = engine._state._attributePointers;
            mock.clear();
            for (let frame = 0; frame < 2; frame++) {
                beginFrame(engine);
                bindAttributesCached(vb, layout, effect);
                endFrame(engine);
            }
            expect(mock.log).toEqual([]);
            expect(engine._state._attributePointers).toBe(cache);
        });

        it.each([{ size: 3 }, { type: 0x1403 }, { normalized: true }, { offset: 8 }])("replays only the changed tuple field %j", (change) => {
            const { mock, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            const original: GLAttributeDescriptor = { index: 1, size: 2, divisor: 0 };
            bindAttributesCached(vb, [original, { index: 2, size: 2 }], effect);
            mock.clear();
            const next = { ...original, ...change };
            bindAttributesCached(vb, [next, { index: 2, size: 2 }], effect);
            bindAttributesCached(vb, [next], effect);
            expect(mock.log).toEqual([{ name: "vertexAttribPointer", args: [1, next.size, next.type ?? engine.gl.FLOAT, next.normalized ?? false, 0, next.offset ?? 0] }]);
        });

        it("replays stride changes while equivalent explicit/default tuple values are cache hits", () => {
            const { mock, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            bindAttributesCached(vb, [{ index: 0, size: 2, divisor: 0 }], effect);
            mock.clear();
            bindAttributesCached(vb, [{ index: 0, size: 2, divisor: 0, type: engine.gl.FLOAT, normalized: false, offset: 0 }], effect);
            expect(mock.log).toEqual([]);
            mock.clear();
            bindAttributesCached(vb, [{ index: 0, size: 2, divisor: 0 }], effect, true);
            expect(mock.log).toEqual([{ name: "vertexAttribPointer", args: [0, 2, engine.gl.FLOAT, false, 8, 0] }]);
        });

        it("replays alternating layouts and mutated descriptors without allocating another cache", () => {
            const { mock, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            const descriptor: GLAttributeDescriptor = { index: 0, size: 2, divisor: 0 };
            const layout = [descriptor];
            bindAttributesCached(vb, layout, effect);
            const cache = engine._state._attributePointers;
            descriptor.size = 3;
            descriptor.offset = 4;
            mock.clear();
            bindAttributesCached(vb, layout, effect);
            bindAttributesCached(vb, layout, effect);
            descriptor.size = 2;
            descriptor.offset = 0;
            bindAttributesCached(vb, layout, effect);
            expect(callsNamed(mock, "vertexAttribPointer").map((call) => call.args)).toEqual([
                [0, 3, engine.gl.FLOAT, false, 0, 4],
                [0, 2, engine.gl.FLOAT, false, 0, 0],
            ]);
            expect(engine._state._attributePointers).toBe(cache);
        });

        it("tracks captured buffer identity, not ARRAY_BUFFER rebinds or same-handle uploads", () => {
            const { mock, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const a = createVertexBuffer(engine, new Float32Array(16));
            const layout: GLAttributeDescriptor[] = [{ index: 0, size: 2, divisor: 0 }];
            bindAttributesCached(a, layout, effect);
            const b = createVertexBuffer(engine, new Float32Array(16));
            updateVertexBuffer(a, new Float32Array(16));
            updateVertexBuffer(b, new Float32Array(16));
            mock.clear();
            bindAttributesCached(a, layout, effect);
            expect(mock.log).toEqual([{ name: "bindBuffer", args: [engine.gl.ARRAY_BUFFER, a.handle] }]);
            mock.clear();
            bindAttributesCached(b, layout, effect);
            bindAttributesCached(a, layout, effect);
            expect(callsNamed(mock, "vertexAttribPointer")).toHaveLength(2);
            disposeBuffer(a);
            expect(engine._state.enabledAttribs[0]).toBe(true);
            const replacement = createVertexBuffer(engine, new Float32Array(16));
            mock.clear();
            bindAttributesCached(replacement, layout, effect);
            expect(callsNamed(mock, "vertexAttribPointer").map((call) => call.args)).toEqual([[0, 2, engine.gl.FLOAT, false, 0, 0]]);
        });

        it("replays a recreated handle even when the vertex-buffer wrapper and layout are unchanged", () => {
            const { mock, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            const layout: GLAttributeDescriptor[] = [{ index: 0, size: 2, divisor: 0 }];
            bindAttributesCached(vb, layout, effect);
            const oldHandle = vb.handle;
            vb._restore!(engine);
            expect(vb.handle).not.toBe(oldHandle);
            mock.clear();
            bindAttributesCached(vb, layout, effect);
            // The divisor is per-location state, independent of the buffer handle.
            expect(mock.log).toEqual([{ name: "vertexAttribPointer", args: [0, 2, engine.gl.FLOAT, false, 0, 0] }]);
        });

        it.each(["wipe", "reset", "single-disable", "all-disable"] as const)("%s invalidates an otherwise identical tuple", (mode) => {
            const { mock, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            const layout: GLAttributeDescriptor[] = [{ index: 0, size: 2, divisor: 0 }];
            bindAttributesCached(vb, layout, effect);
            if (mode === "wipe") {
                engine.gl.bindBuffer(engine.gl.ARRAY_BUFFER, engine.gl.createBuffer());
                engine.gl.vertexAttribPointer(0, 3, engine.gl.FLOAT, false, 12, 0);
                wipeGLStateCache(engine);
            } else if (mode === "reset") {
                resetGLState(engine._state);
            } else if (mode === "single-disable") {
                disableAttributeByIndex(engine, 0);
            } else {
                unbindAllAttributes(engine);
            }
            mock.clear();
            bindAttributesCached(vb, layout, effect);
            expect(mock.log).toEqual([
                ...(["wipe", "reset"].includes(mode) ? [{ name: "bindVertexArray", args: [null] }] : []),
                ...(["wipe", "reset"].includes(mode) ? [{ name: "bindBuffer", args: [engine.gl.ARRAY_BUFFER, vb.handle] }] : []),
                { name: "enableVertexAttribArray", args: [0] },
                { name: "vertexAttribPointer", args: [0, 2, engine.gl.FLOAT, false, 0, 0] },
                { name: "vertexAttribDivisor", args: [0, 0] },
            ]);
        });

        it("named mesh recording and raw quad setup cannot poison default-VAO tuples", () => {
            const { mock, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const a = createVertexBuffer(engine, new Float32Array(16));
            const b = createVertexBuffer(engine, new Float32Array(16));
            const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
            const layout: GLAttributeDescriptor[] = [{ index: 0, size: 2, divisor: 0 }];
            bindAttributesCached(a, layout, effect);
            const cache = engine._state._attributePointers;
            const vao = createMeshVao(engine, [{ buffer: b, attributes: [{ index: 0, size: 3 }] }], ib, effect);
            drawMesh(vao);
            drawEffect(engine);
            mock.clear();
            bindAttributesCached(a, layout, effect);
            expect(mock.log).toEqual([
                { name: "bindVertexArray", args: [null] },
                { name: "bindBuffer", args: [engine.gl.ARRAY_BUFFER, a.handle] },
            ]);
            expect(engine._state._attributePointers).toBe(cache);
            expect(engine._state.enabledAttribs[0]).toBe(a.handle);
            mock.clear();
            drawMesh(vao);
            expect(mock.count("vertexAttribPointer")).toBe(0);
        });

        it("restore replays the pointer once with a fresh handle, then resumes elision", () => {
            const { mock, canvas, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            const layout: GLAttributeDescriptor[] = [{ index: 0, size: 2 }];
            bindAttributesCached(vb, layout, effect);
            fireLost(canvas);
            mock.clear();
            bindAttributesCached(vb, layout, effect);
            expect(mock.log).toEqual([]);
            fireRestored(canvas);
            isEffectReady(effect);
            mock.clear();
            bindAttributesCached(vb, layout, effect);
            bindAttributesCached(vb, layout, effect);
            expect(mock.log).toEqual([
                { name: "bindVertexArray", args: [null] },
                { name: "enableVertexAttribArray", args: [0] },
                { name: "vertexAttribPointer", args: [0, 2, engine.gl.FLOAT, false, 0, 0] },
                { name: "vertexAttribDivisor", args: [0, 1] },
            ]);
            expect(engine._state.instanceLocations).toEqual([0]);
        });

        it("elides unchanged divisors, replays changed ones and stays in sync with unbindInstanceAttributes", () => {
            const { mock, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            const perVertex: GLAttributeDescriptor[] = [{ index: 0, size: 2, divisor: 0 }];
            const instanced: GLAttributeDescriptor[] = [{ index: 0, size: 2, divisor: 2 }];
            bindAttributesCached(vb, perVertex, effect);
            mock.clear();
            bindAttributesCached(vb, instanced, effect);
            bindAttributesCached(vb, instanced, effect);
            expect(mock.log).toEqual([{ name: "vertexAttribDivisor", args: [0, 2] }]);
            expect(engine._state.instanceLocations).toEqual([0]);
            mock.clear();
            unbindInstanceAttributes(engine);
            bindAttributesCached(vb, perVertex, effect);
            expect(mock.log).toEqual([{ name: "vertexAttribDivisor", args: [0, 0] }]);
            expect(engine._state.instanceLocations).toEqual([]);
            mock.clear();
            bindAttributesCached(vb, instanced, effect);
            unbindInstanceAttributes(engine);
            bindAttributesCached(vb, instanced, effect);
            expect(mock.log).toEqual([
                { name: "vertexAttribDivisor", args: [0, 2] },
                { name: "vertexAttribDivisor", args: [0, 0] },
                { name: "vertexAttribDivisor", args: [0, 2] },
            ]);
            expect(engine._state.instanceLocations).toEqual([0]);
        });

        it("unbindInstanceAttributes resets divisors on the default VAO even while a named VAO is bound", () => {
            const { mock, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
            const vao = createMeshVao(engine, [{ buffer: vb, attributes: [{ index: 0, size: 2, divisor: 1 }] }], ib, effect);
            bindAttributesCached(vb, [{ index: 0, size: 2, divisor: 1 }], effect);
            drawMesh(vao);
            expect(engine._state.boundVao).not.toBeNull();
            mock.clear();
            unbindInstanceAttributes(engine);
            bindAttributesCached(vb, [{ index: 0, size: 2, divisor: 0 }], effect);
            // The named VAO's own divisor is untouched; the default VAO's is reset, so the
            // following per-vertex cached bind correctly elides its divisor.
            expect(mock.log).toEqual([
                { name: "bindVertexArray", args: [null] },
                { name: "vertexAttribDivisor", args: [0, 0] },
            ]);
            expect(engine._state.instanceLocations).toEqual([]);
            drawMesh(vao);
            mock.clear();
            unbindInstanceAttributes(engine);
            expect(mock.log).toEqual([]);
        });

        it("re-issues the divisor after an uncached bind owned the location, even when values match", () => {
            const { mock, engine } = makeEngine();
            const effect = makeReadyEffect(engine);
            const vb = createVertexBuffer(engine, new Float32Array(16));
            const layout: GLAttributeDescriptor[] = [{ index: 0, size: 2, divisor: 3 }];
            bindAttributesCached(vb, layout, effect);
            bindAttributes(vb, [{ index: 0, size: 2, divisor: 0 }], effect);
            mock.clear();
            bindAttributesCached(vb, layout, effect);
            expect(mock.log).toEqual([
                { name: "vertexAttribPointer", args: [0, 2, engine.gl.FLOAT, false, 0, 0] },
                { name: "vertexAttribDivisor", args: [0, 3] },
            ]);
        });
    });

    it("bulk-disables only enabled locations in ascending order, preserving instance cleanup", () => {
        const { mock, engine } = makeEngine();
        const effect = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array(8));
        bindAttributes(
            vb,
            [
                { index: 5, size: 2 },
                { index: 1, size: 2, divisor: 2 },
                { index: 3, size: 2, divisor: 0 },
            ],
            effect
        );
        disableAttributeByIndex(engine, 1);
        const instances = engine._state.instanceLocations;
        mock.clear();
        unbindAllAttributes(engine);
        unbindAllAttributes(engine);
        disableAttributeByIndex(engine, 5);
        expect(mock.log).toEqual([
            { name: "disableVertexAttribArray", args: [3] },
            { name: "disableVertexAttribArray", args: [5] },
        ]);
        expect(engine._state.instanceLocations).toBe(instances);
        expect(instances).toEqual([5, 1]);
        mock.clear();
        unbindInstanceAttributes(engine);
        unbindInstanceAttributes(engine);
        expect(mock.log).toEqual([
            { name: "vertexAttribDivisor", args: [5, 0] },
            { name: "vertexAttribDivisor", args: [1, 0] },
        ]);
    });

    it.each(["single", "all"] as const)("%s disable switches to the default VAO without modifying a recorded mesh VAO", (mode) => {
        const { mock, engine } = makeEngine();
        const effect = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array(8));
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        const layout: GLAttributeDescriptor[] = [{ index: 0, size: 2 }];
        bindAttributes(vb, layout, effect);
        const vao = createMeshVao(engine, [{ buffer: vb, attributes: layout }], ib, effect);
        drawMesh(vao);
        mock.clear();
        if (mode === "single") {
            disableAttributeByIndex(engine, 0);
        } else {
            unbindAllAttributes(engine);
        }
        expect(mock.log).toEqual([
            { name: "bindVertexArray", args: [null] },
            { name: "disableVertexAttribArray", args: [0] },
        ]);
        expect(engine._state.boundVao).toBeNull();
        expect(engine._state.boundElementBuffer).toBeNull();
        mock.clear();
        drawMesh(vao);
        disableAttributeByIndex(engine, 0);
        unbindAllAttributes(engine);
        expect(mock.log).toEqual([
            { name: "bindVertexArray", args: [vao.handle] },
            { name: "drawElements", args: [engine.gl.TRIANGLES, 3, engine.gl.UNSIGNED_SHORT, 0] },
        ]);
    });

    it("replays attribute enables after context restoration and resetGLState, reusing the cache arrays", () => {
        const { mock, canvas, engine } = makeEngine();
        const effect = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array(8));
        const layout: GLAttributeDescriptor[] = [{ index: 2, size: 2 }];
        const enabled = engine._state.enabledAttribs;
        const instances = engine._state.instanceLocations;
        bindAttributes(vb, layout, effect);
        fireLost(canvas);
        expect(enabled).toEqual([]);
        expect(instances).toEqual([]);
        fireRestored(canvas);
        isEffectReady(effect);
        mock.clear();
        bindAttributes(vb, layout, effect);
        expect(mock.log).toEqual([
            { name: "bindVertexArray", args: [null] },
            { name: "enableVertexAttribArray", args: [2] },
            { name: "vertexAttribPointer", args: [2, 2, engine.gl.FLOAT, false, 0, 0] },
            { name: "vertexAttribDivisor", args: [2, 1] },
        ]);
        resetGLState(engine._state);
        expect(enabled).toEqual([]);
        expect(instances).toEqual([]);
        mock.clear();
        bindAttributes(vb, layout, effect);
        disableAttributeByIndex(engine, 2);
        expect(mock.log).toEqual([
            { name: "bindVertexArray", args: [null] },
            { name: "bindBuffer", args: [engine.gl.ARRAY_BUFFER, vb.handle] },
            { name: "enableVertexAttribArray", args: [2] },
            { name: "vertexAttribPointer", args: [2, 2, engine.gl.FLOAT, false, 0, 0] },
            { name: "vertexAttribDivisor", args: [2, 1] },
            { name: "disableVertexAttribArray", args: [2] },
        ]);
        expect(engine._state.enabledAttribs).toBe(enabled);
        expect(engine._state.instanceLocations).toBe(instances);
    });

    it("treats unrecorded locations as unknown after a plain wipe: a single disable is issued once", () => {
        const { mock, engine } = makeEngine();
        const effect = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array(8));
        bindAttributes(vb, [{ index: 2, size: 2 }], effect);
        wipeGLStateCache(engine);
        mock.clear();
        disableAttributeByIndex(engine, 2);
        disableAttributeByIndex(engine, 2);
        // A location the host may have enabled during its scope is disabled too.
        disableAttributeByIndex(engine, 7);
        // `-1` (an optimized-out attribute) stays a no-op, never INVALID_VALUE.
        disableAttributeByIndex(engine, -1);
        expect(mock.log).toEqual([
            { name: "bindVertexArray", args: [null] },
            { name: "disableVertexAttribArray", args: [2] },
            { name: "disableVertexAttribArray", args: [7] },
        ]);
    });

    it("normalizes every location once on the first bulk disable after a plain wipe, then elides", () => {
        const { mock, engine } = makeEngine();
        const effect = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array(8));
        bindAttributes(vb, [{ index: 1, size: 2 }], effect);
        wipeGLStateCache(engine);
        bindAttributes(vb, [{ index: 3, size: 2 }], effect);
        disableAttributeByIndex(engine, 5);
        mock.clear();
        unbindAllAttributes(engine);
        const max = engine.gl.getParameter(engine.gl.MAX_VERTEX_ATTRIBS) as number;
        // Location 5 is confirmed disabled; every other location is disabled once.
        expect(callsNamed(mock, "disableVertexAttribArray").map((c) => c.args[0])).toEqual(Array.from({ length: max }, (_, i) => i).filter((i) => i !== 5));
        mock.clear();
        unbindAllAttributes(engine);
        disableAttributeByIndex(engine, 9);
        expect(mock.log).toEqual([]);
    });

    it("a brute-force wipe leaves every location known-disabled, so disables are elided", () => {
        const { mock, engine } = makeEngine();
        wipeGLStateCache(engine, true);
        mock.clear();
        disableAttributeByIndex(engine, 2);
        unbindAllAttributes(engine);
        expect(mock.log).toEqual([]);
    });

    it.each(["lost", "disposed"] as const)("both disable APIs and bindAttributes are no-ops on a %s engine", (state) => {
        const { mock, canvas, engine } = makeEngine();
        const effect = makeReadyEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array(8));
        const layout: GLAttributeDescriptor[] = [{ index: 2, size: 2 }];
        bindAttributes(vb, layout, effect);
        if (state === "lost") {
            fireLost(canvas);
        } else {
            disposeGLEngine(engine);
        }
        // Keep a populated cache to prove the lifecycle guard, not just elision.
        engine._state.enabledAttribs[2] = true;
        mock.clear();
        disableAttributeByIndex(engine, 2);
        unbindAllAttributes(engine);
        bindAttributes(vb, layout, effect);
        expect(mock.log).toEqual([]);
        expect(engine._state.enabledAttribs[2]).toBe(true);
    });
});

describe("lite-gl mesh: drawIndexed", () => {
    it("non-instanced → drawElements with UNSIGNED_SHORT and byte offset", () => {
        const { mock, engine } = makeEngine();
        makeReadyEffect(engine);
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2, 3, 4, 5]));
        mock.clear();
        drawIndexed(ib, 6, 0);
        const de = callsNamed(mock, "drawElements");
        expect(de).toHaveLength(1);
        expect(de[0]?.args).toEqual([engine.gl.TRIANGLES, 6, engine.gl.UNSIGNED_SHORT, 0]);
        expect(callsNamed(mock, "drawElementsInstanced")).toHaveLength(0);
    });

    it("indexStart is converted to a byte offset (×2 for 16-bit)", () => {
        const { mock, engine } = makeEngine();
        makeReadyEffect(engine);
        const ib = createIndexBuffer(engine, new Uint16Array(12));
        mock.clear();
        drawIndexed(ib, 6, 3);
        expect(callsNamed(mock, "drawElements")[0]?.args[3]).toBe(6);
    });

    it("32-bit index buffer draws with UNSIGNED_INT and ×4 byte offset", () => {
        const { mock, engine } = makeEngine();
        makeReadyEffect(engine);
        const ib = createIndexBuffer(engine, new Uint32Array(12));
        mock.clear();
        drawIndexed(ib, 6, 2);
        const de = callsNamed(mock, "drawElements")[0];
        expect(de?.args[2]).toBe(engine.gl.UNSIGNED_INT);
        expect(de?.args[3]).toBe(8);
    });

    it("instanceCount > 0 → drawElementsInstanced", () => {
        const { mock, engine } = makeEngine();
        makeReadyEffect(engine);
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2, 3, 4, 5]));
        mock.clear();
        drawIndexed(ib, 6, 0, 32);
        const di = callsNamed(mock, "drawElementsInstanced");
        expect(di).toHaveLength(1);
        expect(di[0]?.args).toEqual([engine.gl.TRIANGLES, 6, engine.gl.UNSIGNED_SHORT, 0, 32]);
        expect(callsNamed(mock, "drawElements")).toHaveLength(0);
    });

    it("is a no-op when no program is current", () => {
        const { mock, engine } = makeEngine();
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        engine._state.currentProgram = null;
        mock.clear();
        drawIndexed(ib, 3);
        expect(callsNamed(mock, "drawElements")).toHaveLength(0);
    });
});

describe("lite-gl mesh: drawTriangles", () => {
    it("flushes deferred state before drawing vertex ranges without an index buffer", () => {
        const { mock, engine } = makeEngine();
        const effect = makeReadyEffect(engine);
        useEffect(effect);
        bindAttributes(createVertexBuffer(engine, new Float32Array(18)), [{ index: 0, size: 2, divisor: 0 }], effect);
        setColorMask(engine, false, false, false, false);
        mock.clear();
        drawTriangles(engine, 6);
        drawTriangles(engine, 3, 6);
        expect(mock.log).toEqual([
            { name: "colorMask", args: [false, false, false, false] },
            { name: "drawArrays", args: [engine.gl.TRIANGLES, 0, 6] },
            { name: "drawArrays", args: [engine.gl.TRIANGLES, 6, 3] },
        ]);
    });

    it("returns to the manual layout once after drawing a named VAO", () => {
        const { mock, engine } = makeEngine();
        const effect = makeReadyEffect(engine);
        const buffer = createVertexBuffer(engine, new Float32Array(6));
        const attributes = [{ index: 0, size: 2, divisor: 0 }];
        const indices = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        const vao = createMeshVao(engine, [{ buffer, attributes }], indices, effect);
        useEffect(effect);
        bindAttributes(buffer, attributes, effect);
        drawMesh(vao);
        mock.clear();
        drawTriangles(engine, 3);
        drawTriangles(engine, 3);
        expect(mock.log).toEqual([
            { name: "bindVertexArray", args: [null] },
            { name: "drawArrays", args: [engine.gl.TRIANGLES, 0, 3] },
            { name: "drawArrays", args: [engine.gl.TRIANGLES, 0, 3] },
        ]);
    });

    it.each(["no program", "lost", "disposed"])("does not touch GL with %s", (state) => {
        const { mock, canvas, engine } = makeEngine();
        if (state === "lost") {
            useEffect(makeReadyEffect(engine));
            fireLost(canvas);
        } else if (state === "disposed") {
            useEffect(makeReadyEffect(engine));
            disposeGLEngine(engine);
        }
        mock.clear();
        drawTriangles(engine, 3);
        expect(mock.log).toEqual([]);
    });
});

describe("lite-gl mesh: lifecycle", () => {
    it("disposeBuffer deletes the GL buffer and clears the cache slot", () => {
        const { mock, engine } = makeEngine();
        const vb = createVertexBuffer(engine, new Float32Array([1, 2]));
        expect(engine._state.boundArrayBuffer).toBe(vb.handle);
        disposeBuffer(vb);
        expect(callsNamed(mock, "deleteBuffer")).toHaveLength(1);
        expect(engine._buffers?.size).toBe(0);
        expect(engine._state.boundArrayBuffer).toBeNull();
    });

    it("disposeBuffer is idempotent", () => {
        const { mock, engine } = makeEngine();
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        disposeBuffer(ib);
        mock.clear();
        disposeBuffer(ib);
        expect(callsNamed(mock, "deleteBuffer")).toHaveLength(0);
    });

    it("re-uploads retained data on webglcontextrestored", () => {
        const { mock, canvas, engine } = makeEngine();
        const data = new Float32Array([7, 8, 9]);
        const vb = createVertexBuffer(engine, data);
        fireLost(canvas);
        mock.clear();
        fireRestored(canvas);
        const bd = callsNamed(mock, "bufferData");
        expect(bd).toHaveLength(1);
        expect(bd[0]?.args[1]).toBe(data);
        // Handle was swapped for a fresh one.
        expect(vb.handle).not.toBeNull();
    });

    it("engine dispose frees all registered buffers", () => {
        const { mock, engine } = makeEngine();
        createVertexBuffer(engine, new Float32Array([1]));
        createIndexBuffer(engine, new Uint16Array([0]));
        mock.clear();
        disposeGLEngine(engine);
        expect(callsNamed(mock, "deleteBuffer")).toHaveLength(2);
        expect(engine._buffers).toBeUndefined();
    });
});

describe("lite-gl mesh: static mesh VAO (createMeshVao / drawMesh)", () => {
    function meshEffect(engine: ReturnType<typeof makeEngine>["engine"]) {
        const eff = createEffect(engine, {
            name: "mesh-vao",
            vertexSource: "v",
            fragmentSource: "f",
            uniformNames: [],
            samplerNames: [],
            attributeNames: ["a_pos", "a_color"],
        });
        isEffectReady(eff);
        return eff;
    }

    it("records the attribute layout into ONE VAO and leaves the default VAO bound", () => {
        const { mock, engine } = makeEngine();
        const effect = meshEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array([0, 0, 0, 1, 1, 1]));
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        mock.clear();
        const vao = createMeshVao(
            engine,
            [
                {
                    buffer: vb,
                    attributes: [
                        { name: "a_pos", size: 3, offset: 0, divisor: 0 },
                        { name: "a_color", size: 3, offset: 12, divisor: 0 },
                    ],
                    computeStride: true,
                },
            ],
            ib,
            effect
        );
        expect(vao.handle).not.toBeNull();
        expect(mock.count("createVertexArray")).toBe(1);
        // Both attributes recorded once → two pointer + two divisor calls.
        expect(mock.count("vertexAttribPointer")).toBe(2);
        expect(mock.count("vertexAttribDivisor")).toBe(2);
        // Recording ends back on the default (null) VAO — the mesh VAO is not left current.
        expect(engine._state.boundVao).toBeNull();
    });

    it("drawMesh issues ZERO per-frame attribute calls (the VAO win) and binds the VAO once", () => {
        const { mock, engine } = makeEngine();
        const effect = meshEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array([0, 0, 0]));
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        const vao = createMeshVao(engine, [{ buffer: vb, attributes: [{ name: "a_pos", size: 3, divisor: 0 }], computeStride: true }], ib, effect);
        useEffect(effect); // drawMesh needs a current program
        mock.clear();
        drawMesh(vao);
        drawMesh(vao);
        // No vertexAttribPointer/Divisor on the per-frame draw — the VAO replays them.
        expect(mock.count("vertexAttribPointer")).toBe(0);
        expect(mock.count("vertexAttribDivisor")).toBe(0);
        // First draw binds the VAO; the second is elided (already current).
        expect(mock.count("bindVertexArray")).toBe(1);
        expect(mock.count("drawElements")).toBe(2);
    });

    it("drawMesh issues drawElementsInstanced when instanceCount > 0", () => {
        const { mock, engine } = makeEngine();
        const effect = meshEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array([0, 0, 0]));
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        const vao = createMeshVao(engine, [{ buffer: vb, attributes: [{ name: "a_pos", size: 3, divisor: 0 }], computeStride: true }], ib, effect);
        useEffect(effect);
        mock.clear();
        drawMesh(vao, 5);
        const di = callsNamed(mock, "drawElementsInstanced");
        expect(di).toHaveLength(1);
        expect(di[0]?.args[4]).toBe(5); // instanceCount
        expect(mock.count("drawElements")).toBe(0);
    });

    it("re-records the VAO on webglcontextrestored (fresh handle, captured locations)", () => {
        const { mock, canvas, engine } = makeEngine();
        const effect = meshEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array([0, 0, 0]));
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        createMeshVao(engine, [{ buffer: vb, attributes: [{ name: "a_pos", size: 3, divisor: 0 }], computeStride: true }], ib, effect);
        fireLost(canvas);
        mock.clear();
        fireRestored(canvas);
        // The VAO is rebuilt + re-recorded AFTER its buffers restore (no effect needed).
        expect(mock.count("createVertexArray")).toBe(1);
        expect(mock.count("vertexAttribPointer")).toBe(1);
    });

    it("disposeMeshVao deletes the VAO and unregisters its restore hook", () => {
        const { mock, canvas, engine } = makeEngine();
        const effect = meshEffect(engine);
        const vb = createVertexBuffer(engine, new Float32Array([0, 0, 0]));
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        const vao = createMeshVao(engine, [{ buffer: vb, attributes: [{ name: "a_pos", size: 3, divisor: 0 }], computeStride: true }], ib, effect);
        disposeMeshVao(vao);
        expect(mock.count("deleteVertexArray")).toBe(1);
        // A later restore must NOT re-record the disposed VAO.
        fireLost(canvas);
        mock.clear();
        fireRestored(canvas);
        expect(mock.count("createVertexArray")).toBe(0);
    });
});

describe("lite-gl mesh: VAO effect-readiness guard", () => {
    it("createMeshVao throws when the effect is not ready (avoids a silently-empty VAO)", () => {
        const { engine } = makeEngine();
        const effect = createEffect(engine, {
            name: "mesh-vao-unready",
            vertexSource: "v",
            fragmentSource: "f",
            uniformNames: [],
            samplerNames: [],
            attributeNames: ["a_pos"],
        });
        // Intentionally NOT calling isEffectReady → effect.isReady stays false.
        const vb = createVertexBuffer(engine, new Float32Array([0, 0, 0]));
        const ib = createIndexBuffer(engine, new Uint16Array([0, 1, 2]));
        expect(() => createMeshVao(engine, [{ buffer: vb, attributes: [{ name: "a_pos", size: 3 }] }], ib, effect)).toThrow(/ready/);
    });
});
