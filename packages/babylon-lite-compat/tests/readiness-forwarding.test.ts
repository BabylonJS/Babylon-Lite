import { beforeEach, describe, expect, it, vi } from "vitest";

const lite = vi.hoisted(() => ({
    isShadowGeneratorReady: vi.fn(() => false),
    setShadowTaskCasterMeshes: vi.fn(),
    whenShadowGeneratorReady: vi.fn(() => Promise.resolve()),
    whenSceneBuildsComplete: vi.fn(() => Promise.resolve()),
}));

vi.mock("babylon-lite", async (importOriginal) => ({
    ...(await importOriginal<typeof import("babylon-lite")>()),
    isShadowGeneratorReady: lite.isShadowGeneratorReady,
    setShadowTaskCasterMeshes: lite.setShadowTaskCasterMeshes,
    whenShadowGeneratorReady: lite.whenShadowGeneratorReady,
    whenSceneBuildsComplete: lite.whenSceneBuildsComplete,
}));

import { Scene } from "../src/scene/scene";
import { ShadowGenerator } from "../src/shadows/shadow-generator";
import type { Light } from "../src/lights/lights";
import type { AbstractMesh } from "../src/meshes/meshes";

function realUnbuiltGenerator(started: boolean): ShadowGenerator {
    const scene = {
        _hasStarted: started,
        _registerShadowGenerator: vi.fn(),
        _unregisterShadowGenerator: vi.fn(),
        _registerBeforeRenderFlush: vi.fn(() => vi.fn()),
    };
    const light = {
        _lite: {},
        _shadowGenerator: null,
        getScene: () => scene,
        getClassName: () => "DirectionalLight",
    } as unknown as Light;
    return new ShadowGenerator(1024, light);
}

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

    it("rejects force compilation instead of waiting forever before or after startup", async () => {
        for (const generator of [realUnbuiltGenerator(false), realUnbuiltGenerator(true)]) {
            expect(generator.isReady()).toBe(false);
            await expect(generator.forceCompilationAsync()).rejects.toThrow(/before startup or on a generator added after startup/);
        }
    });

    it("reports a caster added through the public API as not ready before synchronization", async () => {
        const generator = realUnbuiltGenerator(true);
        generator._liteGen = {} as NonNullable<ShadowGenerator["_liteGen"]>;
        const caster = {
            _lite: { _gpu: {} },
            getChildMeshes: vi.fn(() => []),
            onDisposeObservable: { add: vi.fn(), remove: vi.fn() },
        } as unknown as AbstractMesh;
        lite.isShadowGeneratorReady.mockReturnValue(true);

        generator.addShadowCaster(caster, false);
        expect(generator.isReady()).toBe(false);
        await Promise.resolve();
        expect(lite.setShadowTaskCasterMeshes).toHaveBeenCalledOnce();
    });

    it("forwards scene readiness to Lite's runtime build queue", async () => {
        const scene = Object.create(Scene.prototype) as Scene;
        const native = {} as Scene["_lite"];
        Object.defineProperty(scene, "_lite", { value: native });

        await scene.whenReadyAsync(true);

        expect(lite.whenSceneBuildsComplete).toHaveBeenCalledWith(native);
    });
});
