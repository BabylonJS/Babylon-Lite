import { describe, expect, it } from "vitest";
import { createGLEngine, disposeGLEngine, onContextRestored, setDepthBias, wipeGLStateCache } from "../../../packages/babylon-lite-gl/src/index";
import { createMockCanvas, createMockGL, fireLost, fireRestored, type MockGL } from "./_lite-gl-mock";

function makeEngine() {
    const mock = createMockGL();
    const canvas = createMockCanvas(mock);
    const engine = createGLEngine(canvas);
    mock.clear();
    return { mock, canvas, engine };
}

const calls = (mock: MockGL, name: string, capability?: number) => mock.log.filter((call) => call.name === name && (capability === undefined || call.args[0] === capability));

describe("lite-gl depth bias", () => {
    it("enables polygon offset only while a bias is set and elides repeats", () => {
        const { mock, engine } = makeEngine();
        const fill = engine.gl.POLYGON_OFFSET_FILL;
        setDepthBias(engine, -0.01, -2);
        setDepthBias(engine, -0.01, -2);
        expect(calls(mock, "enable", fill)).toHaveLength(1);
        expect(calls(mock, "polygonOffset").map((call) => call.args)).toEqual([[-0.01, -2]]);

        setDepthBias(engine, 0, -1);
        expect(calls(mock, "enable", fill)).toHaveLength(1);
        expect(calls(mock, "polygonOffset")).toHaveLength(2);

        setDepthBias(engine, 0, 0);
        setDepthBias(engine, 0, 0);
        expect(calls(mock, "disable", fill)).toHaveLength(1);
    });

    it("reapplies after a cache wipe and after context restoration", () => {
        const { mock, canvas, engine } = makeEngine();
        const fill = engine.gl.POLYGON_OFFSET_FILL;
        setDepthBias(engine, 0, -1);
        wipeGLStateCache(engine);
        mock.clear();
        setDepthBias(engine, 0, -1);
        expect(calls(mock, "enable", fill)).toHaveLength(1);
        expect(calls(mock, "polygonOffset")).toHaveLength(1);

        fireLost(canvas);
        mock.clear();
        setDepthBias(engine, 0, -3);
        expect(mock.log).toHaveLength(0);
        fireRestored(canvas);
        expect(calls(mock, "enable", fill)).toHaveLength(1);
        expect(calls(mock, "polygonOffset").map((call) => call.args)).toEqual([[0, -3]]);
    });

    it("reaches GL when an earlier restore listener reapplies the same bias", () => {
        const { mock, canvas, engine } = makeEngine();
        const fill = engine.gl.POLYGON_OFFSET_FILL;
        let seen: { enables: number; offsets: unknown[][] } | undefined;
        // Registered before the first setDepthBias, so it runs before the module's own restore callback.
        onContextRestored(engine, () => {
            const start = mock.log.length;
            setDepthBias(engine, 0, -2);
            const issued = mock.log.slice(start);
            seen = {
                enables: issued.filter((call) => call.name === "enable" && call.args[0] === fill).length,
                offsets: issued.filter((call) => call.name === "polygonOffset").map((call) => call.args),
            };
        });
        setDepthBias(engine, 0, -2);
        fireLost(canvas);
        fireRestored(canvas);
        expect(seen).toEqual({ enables: 1, offsets: [[0, -2]] });
    });

    it("reissues the offset when re-enabling after a restore applied the disabled state", () => {
        const { mock, canvas, engine } = makeEngine();
        const fill = engine.gl.POLYGON_OFFSET_FILL;
        setDepthBias(engine, 0, -2);
        setDepthBias(engine, 0, 0);
        fireLost(canvas);
        mock.clear();
        fireRestored(canvas);
        expect(calls(mock, "disable", fill)).toHaveLength(1);
        mock.clear();
        setDepthBias(engine, 0, -2);
        expect(calls(mock, "enable", fill)).toHaveLength(1);
        expect(calls(mock, "polygonOffset").map((call) => call.args)).toEqual([[0, -2]]);
    });

    it("reissues the offset when re-enabling after a cache wipe and a disabled apply", () => {
        const { mock, engine } = makeEngine();
        const fill = engine.gl.POLYGON_OFFSET_FILL;
        setDepthBias(engine, 0, -2);
        setDepthBias(engine, 0, 0);
        wipeGLStateCache(engine);
        setDepthBias(engine, 0, 0);
        mock.clear();
        setDepthBias(engine, 0, -2);
        expect(calls(mock, "enable", fill)).toHaveLength(1);
        expect(calls(mock, "polygonOffset").map((call) => call.args)).toEqual([[0, -2]]);
    });

    it("does nothing after disposal", () => {
        const { mock, engine } = makeEngine();
        disposeGLEngine(engine);
        mock.clear();
        setDepthBias(engine, 0, -1);
        expect(mock.log).toHaveLength(0);
    });
});
