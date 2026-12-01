import { beforeEach, describe, expect, it, vi } from "vitest";

const lite = vi.hoisted(() => ({
    isShadowGeneratorReady: vi.fn(() => false),
    whenShadowGeneratorReady: vi.fn(() => Promise.resolve()),
    whenSceneBuildsComplete: vi.fn(() => Promise.resolve()),
}));

vi.mock("babylon-lite", async (importOriginal) => ({
    ...(await importOriginal<typeof import("babylon-lite")>()),
    isShadowGeneratorReady: lite.isShadowGeneratorReady,
    whenShadowGeneratorReady: lite.whenShadowGeneratorReady,
    whenSceneBuildsComplete: lite.whenSceneBuildsComplete,
}));

import { Scene } from "../src/scene/scene";
import { ShadowGenerator } from "../src/shadows/shadow-generator";

describe("readiness forwarding", () => {
    beforeEach(() => vi.clearAllMocks());

    it("forwards shadow readiness to the built Lite generator", async () => {
        const generator = Object.create(ShadowGenerator.prototype) as ShadowGenerator;
        const native = {} as NonNullable<ShadowGenerator["_liteGen"]>;
        generator._liteGen = native;

        expect(generator.isReady()).toBe(false);
        await generator.forceCompilationAsync({ useInstances: true });

        expect(lite.isShadowGeneratorReady).toHaveBeenCalledWith(native);
        expect(lite.whenShadowGeneratorReady).toHaveBeenCalledWith(native);
    });

    it("keeps an unbuilt generator pending until Lite construction", async () => {
        const generator = Object.create(ShadowGenerator.prototype) as ShadowGenerator;
        generator._liteGen = undefined;

        expect(generator.isReady()).toBe(false);
    });

    it("forwards scene readiness to Lite's runtime build queue", async () => {
        const scene = Object.create(Scene.prototype) as Scene;
        const native = {} as Scene["_lite"];
        Object.defineProperty(scene, "_lite", { value: native });

        await scene.whenReadyAsync(true);

        expect(lite.whenSceneBuildsComplete).toHaveBeenCalledWith(native);
    });
});
