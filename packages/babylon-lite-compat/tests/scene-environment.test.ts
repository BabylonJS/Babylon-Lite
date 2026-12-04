import { beforeEach, describe, expect, it, vi } from "vitest";

const { loadEnvironmentMock, loadDdsEnvironmentMock } = vi.hoisted(() => ({
    loadEnvironmentMock: vi.fn<(_scene: unknown, url: string, _options: unknown) => Promise<void>>(),
    loadDdsEnvironmentMock: vi.fn<(_scene: unknown, url: string, _options: unknown) => Promise<void>>(),
}));

vi.mock("babylon-lite", async (importActual) => {
    const actual = await importActual<typeof import("babylon-lite")>();
    return {
        ...actual,
        loadEnvironment: loadEnvironmentMock,
        loadDdsEnvironment: loadDdsEnvironmentMock,
    };
});

import { NullEngine } from "../src/engine/engine";
import { Scene } from "../src/scene/scene";
import { BRDF_LUT_DATA_URL } from "../src/scene/brdf-lut-data";

describe("compat scene environment", () => {
    beforeEach(() => {
        loadEnvironmentMock.mockReset();
        loadEnvironmentMock.mockResolvedValue();
        loadDdsEnvironmentMock.mockReset();
        loadDdsEnvironmentMock.mockResolvedValue();
    });

    // Babylon.js resolves the BRDF LUT from an embedded Base64 texture, so ported apps
    // must not need to serve a `/brdf-lut.png` asset (a missing one is answered with a
    // 200 HTML page by SPA dev servers, which then fails to decode).
    it("uses the embedded BRDF LUT rather than fetching a URL", async () => {
        const scene = new Scene(new NullEngine());
        scene.createDefaultEnvironment({ createSkybox: false, createGround: false });
        const resources = {};
        loadEnvironmentMock.mockImplementationOnce(async () => {
            Object.assign(scene._lite, { _envTextures: resources });
        });

        await scene._loadPendingEnvironment();
        await scene._loadPendingEnvironment();

        expect(loadEnvironmentMock).toHaveBeenCalledWith(
            scene._lite,
            "https://assets.babylonjs.com/environments/environmentSpecular.env",
            expect.objectContaining({ brdfUrl: BRDF_LUT_DATA_URL })
        );
        expect(loadEnvironmentMock).toHaveBeenCalledTimes(1);
    });

    it("uses the embedded BRDF LUT when only environmentTexture is assigned", async () => {
        const scene = new Scene(new NullEngine());
        scene.environmentTexture = { url: "https://example.com/env.env" } as never;

        await scene._loadPendingEnvironment();

        expect(loadEnvironmentMock).toHaveBeenCalledWith(scene._lite, "https://example.com/env.env", expect.objectContaining({ brdfUrl: BRDF_LUT_DATA_URL }));
    });

    // Babylon.js lets apps swap the LUT via `scene.environmentBRDFTexture`; that is the
    // supported override, rather than a Lite-specific option on createDefaultEnvironment.
    it("honours an environmentBRDFTexture override", async () => {
        const scene = new Scene(new NullEngine());
        scene.createDefaultEnvironment({ createSkybox: false, createGround: false });
        scene.environmentBRDFTexture = { name: "https://assets.babylonjs.com/environments/correlatedMSBRDF_RGBD.png" } as never;

        await scene._loadPendingEnvironment();

        expect(loadEnvironmentMock).toHaveBeenCalledWith(
            scene._lite,
            "https://assets.babylonjs.com/environments/environmentSpecular.env",
            expect.objectContaining({ brdfUrl: "https://assets.babylonjs.com/environments/correlatedMSBRDF_RGBD.png" })
        );
    });

    it("falls back to the built-in LUT, with a warning, for a DDS BRDF texture", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const scene = new Scene(new NullEngine());
        scene.createDefaultEnvironment({ createSkybox: false, createGround: false });
        scene.environmentBRDFTexture = { name: "https://assets.babylonjs.com/environments/correlatedMSBRDF.dds" } as never;

        await scene._loadPendingEnvironment();

        expect(warn).toHaveBeenCalledWith(expect.stringContaining("cannot read DDS"));
        expect(loadEnvironmentMock).toHaveBeenCalledWith(scene._lite, expect.any(String), expect.objectContaining({ brdfUrl: BRDF_LUT_DATA_URL }));
        warn.mockRestore();
    });

    it("detects a DDS BRDF texture through a query string", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const scene = new Scene(new NullEngine());
        scene.createDefaultEnvironment({ createSkybox: false, createGround: false });
        scene.environmentBRDFTexture = { name: "https://cdn.example.com/correlatedMSBRDF.dds?v=2#lut" } as never;

        await scene._loadPendingEnvironment();

        expect(warn).toHaveBeenCalledWith(expect.stringContaining("cannot read DDS"));
        expect(loadEnvironmentMock).toHaveBeenCalledWith(scene._lite, expect.any(String), expect.objectContaining({ brdfUrl: BRDF_LUT_DATA_URL }));
        warn.mockRestore();
    });

    it("routes a scene environment DDS through its normalized pathname", async () => {
        const scene = new Scene(new NullEngine());
        scene.environmentTexture = { url: "https://cdn.example.com/sky.dds?v=2#ibl" } as never;

        await scene._loadPendingEnvironment();

        expect(loadDdsEnvironmentMock).toHaveBeenCalledWith(scene._lite, "https://cdn.example.com/sky.dds?v=2#ibl", expect.any(Object));
        expect(loadEnvironmentMock).not.toHaveBeenCalled();
    });

    it("serializes overlapping environment loads so the latest texture owns the installed resources", async () => {
        const scene = new Scene(new NullEngine());
        const a = { url: "https://example.com/a.env" } as never;
        const b = { url: "https://example.com/b.env" } as never;
        const resourcesA = { name: "a" };
        const resourcesB = { name: "b" };
        let releaseA!: () => void;
        loadEnvironmentMock
            .mockImplementationOnce(
                () =>
                    new Promise<void>((resolve) => {
                        releaseA = () => {
                            Object.assign(scene._lite, { _envTextures: resourcesA });
                            resolve();
                        };
                    })
            )
            .mockImplementationOnce(async () => {
                Object.assign(scene._lite, { _envTextures: resourcesB });
            });

        scene.environmentTexture = a;
        const loadA = scene._loadPendingEnvironment();
        await vi.waitFor(() => expect(releaseA).toBeTypeOf("function"));
        scene.environmentTexture = b;
        const loadB = scene._loadPendingEnvironment();

        expect(loadEnvironmentMock).toHaveBeenCalledTimes(1);
        releaseA();
        await loadA;
        await loadB;

        expect(loadEnvironmentMock.mock.calls.map((call) => call[1])).toEqual(["https://example.com/a.env", "https://example.com/b.env"]);
        expect(scene._hasLoadedEnvironment(a)).toBe(false);
        expect(scene._hasLoadedEnvironment(b)).toBe(true);
        expect(scene._lite._envTextures).toBe(resourcesB);
    });

    it("keeps the current request registered when an older load of the same texture finishes", async () => {
        const scene = new Scene(new NullEngine());
        const a = { url: "https://example.com/a.env" } as never;
        const b = { url: "https://example.com/b.env" } as never;
        const resourcesA1 = { name: "a1" };
        const resourcesB = { name: "b" };
        const resourcesA2 = { name: "a2" };
        let releaseA!: () => void;
        let releaseB!: () => void;
        loadEnvironmentMock
            .mockImplementationOnce(
                () =>
                    new Promise<void>((resolve) => {
                        releaseA = () => {
                            Object.assign(scene._lite, { _envTextures: resourcesA1 });
                            resolve();
                        };
                    })
            )
            .mockImplementationOnce(
                () =>
                    new Promise<void>((resolve) => {
                        releaseB = () => {
                            Object.assign(scene._lite, { _envTextures: resourcesB });
                            resolve();
                        };
                    })
            )
            .mockImplementationOnce(async () => {
                Object.assign(scene._lite, { _envTextures: resourcesA2 });
            });

        scene.environmentTexture = a;
        const firstA = scene._loadPendingEnvironment();
        await vi.waitFor(() => expect(releaseA).toBeTypeOf("function"));
        scene.environmentTexture = b;
        const loadB = scene._loadPendingEnvironment();
        scene.environmentTexture = a;
        const latestA = scene._loadPendingEnvironment();

        releaseA();
        await firstA;
        await vi.waitFor(() => expect(releaseB).toBeTypeOf("function"));
        expect(scene._hasLoadedEnvironment(a)).toBe(false);

        const repeatedA = scene._loadPendingEnvironment();
        expect(loadEnvironmentMock).toHaveBeenCalledTimes(2);

        releaseB();
        await loadB;
        expect(scene._hasLoadedEnvironment(a)).toBe(false);
        await latestA;
        await repeatedA;

        expect(loadEnvironmentMock.mock.calls.map((call) => call[1])).toEqual(["https://example.com/a.env", "https://example.com/b.env", "https://example.com/a.env"]);
        expect(scene._hasLoadedEnvironment(a)).toBe(true);
        expect(scene._lite._envTextures).toBe(resourcesA2);
    });

    it("does not coalesce a pending load across a BRDF override", async () => {
        const scene = new Scene(new NullEngine());
        const environment = { url: "https://example.com/a.env" } as never;
        let release!: () => void;
        loadEnvironmentMock
            .mockImplementationOnce(
                () =>
                    new Promise<void>((resolve) => {
                        release = resolve;
                    })
            )
            .mockResolvedValueOnce();
        scene.environmentTexture = environment;
        const first = scene._loadPendingEnvironment();
        await vi.waitFor(() => expect(release).toBeTypeOf("function"));

        scene.environmentBRDFTexture = { name: "https://example.com/new-brdf.png" } as never;
        const second = scene._loadPendingEnvironment();
        expect(loadEnvironmentMock).toHaveBeenCalledTimes(1);
        release();
        await first;
        await second;

        expect(loadEnvironmentMock).toHaveBeenCalledTimes(2);
        expect(loadEnvironmentMock.mock.calls[0]![2]).toEqual(expect.objectContaining({ brdfUrl: BRDF_LUT_DATA_URL }));
        expect(loadEnvironmentMock.mock.calls[1]![2]).toEqual(expect.objectContaining({ brdfUrl: "https://example.com/new-brdf.png" }));
    });

    // A procedural texture (`RawTexture`, `DynamicTexture`) has no source URL, and its empty
    // `name` would otherwise resolve to a fetch of the page itself.
    it("falls back to the built-in LUT, with a warning, for a texture with no source URL", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const scene = new Scene(new NullEngine());
        scene.createDefaultEnvironment({ createSkybox: false, createGround: false });
        scene.environmentBRDFTexture = { name: "  ", getClassName: () => "RawTexture" } as never;

        await scene._loadPendingEnvironment();

        expect(warn).toHaveBeenCalledWith(expect.stringContaining("RawTexture has no source URL"));
        expect(loadEnvironmentMock).toHaveBeenCalledWith(scene._lite, expect.any(String), expect.objectContaining({ brdfUrl: BRDF_LUT_DATA_URL }));
        warn.mockRestore();
    });

    it("defaults environmentBRDFTexture to null", () => {
        expect(new Scene(new NullEngine()).environmentBRDFTexture).toBeNull();
    });
});
