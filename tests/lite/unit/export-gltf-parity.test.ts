import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page, TestInfo } from "@playwright/test";

const state = vi.hoisted(() => ({
    goldenExists: true,
    capture: vi.fn(async () => {
        throw new Error("Golden capture is forbidden");
    }),
    goto: vi.fn(async () => undefined),
    screenshot: vi.fn(async () => undefined),
}));
vi.mock("node:fs", () => ({ existsSync: () => state.goldenExists }));
vi.mock("../parity/parity-fixtures", () => ({ expect, test: { setTimeout: vi.fn() } }));
vi.mock("../parity/compare-utils", () => ({
    captureGolden: state.capture,
    getSceneConfig: () => ({ slug: "scene364-export-gltf-negative-world", maxMad: 0.5 }),
    waitForCanvasReady: vi.fn(async () => undefined),
    compareImages: () => ({ mad: 0, totalPixels: 1 }),
    attachCompareArtifacts: vi.fn(async () => undefined),
}));
import { assertExportParity } from "../parity/export-gltf-parity";

beforeEach(() => {
    vi.clearAllMocks();
    state.goldenExists = true;
});
afterEach(() => vi.unstubAllEnvs());

const page = () =>
    ({
        context: () => ({ browser: () => ({}) }),
        goto: state.goto,
        evaluate: async () => undefined,
        locator: () => ({ screenshot: state.screenshot }),
    }) as unknown as Page;

describe("exporter golden parity", () => {
    it("rejects a missing golden instead of capturing one", async () => {
        state.goldenExists = false;
        await expect(assertExportParity(page(), {} as TestInfo, 364, "?iterations=2")).rejects.toThrow(/Missing committed golden.*364/);
        expect(state.capture).not.toHaveBeenCalled();
        expect(state.goto).not.toHaveBeenCalled();
    });

    it("ignores RECAPTURE_GOLDEN and preserves the round-trip query", async () => {
        vi.stubEnv("RECAPTURE_GOLDEN", "1");
        await assertExportParity(page(), {} as TestInfo, 364, "?iterations=2");
        expect(state.capture).not.toHaveBeenCalled();
        expect(state.goto).toHaveBeenCalledWith("/scene364.html?iterations=2");
        expect(state.screenshot).toHaveBeenCalledOnce();
    });
});
