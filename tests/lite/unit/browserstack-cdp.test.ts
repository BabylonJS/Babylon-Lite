import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { loadEnvFile } from "node:process";
import type * as NodeProcess from "node:process";
import type { Browser, Page } from "@playwright/test";
import { buildBrowserStackEndpoint, loadBrowserStackEnv, reportBrowserStackSession } from "../../../config/browserstack-cdp";

vi.mock("node:process", () => ({ loadEnvFile: vi.fn() }));

let envDir: string;

beforeEach(async () => {
    envDir = mkdtempSync(join(tmpdir(), "lite-cloud-env-"));
    for (const key of ["LITE_ENV_EXISTING", "LITE_ENV_LOCAL", "LITE_ENV_FALLBACK", "BSTACK_BUILD_NAME", "BROWSERSTACK_BUILD_NAME"]) {
        vi.stubEnv(key, undefined);
    }
    const native = await vi.importActual<typeof NodeProcess>("node:process");
    vi.mocked(loadEnvFile).mockReset();
    vi.mocked(loadEnvFile).mockImplementation((path) => native.loadEnvFile(join(envDir, basename(String(path)))));
});

afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(envDir, { recursive: true, force: true });
});

describe("native cloud environment loading", () => {
    it("preserves exported values and gives .env.local precedence over the fallback", () => {
        vi.stubEnv("LITE_ENV_EXISTING", "exported");
        writeFileSync(join(envDir, ".env.local"), 'LITE_ENV_EXISTING=local\nLITE_ENV_LOCAL="local value"\n');
        writeFileSync(join(envDir, ".env"), "LITE_ENV_EXISTING=fallback\nLITE_ENV_LOCAL=fallback\nLITE_ENV_FALLBACK=loaded\n");

        loadBrowserStackEnv();

        expect(process.env.LITE_ENV_EXISTING).toBe("exported");
        expect(process.env.LITE_ENV_LOCAL).toBe("local value");
        expect(process.env.LITE_ENV_FALLBACK).toBe("loaded");
        expect(vi.mocked(loadEnvFile).mock.calls.map(([path]) => path)).toEqual([join(__dirname, "../../../.env.local"), join(__dirname, "../../../.env")]);
    });

    it("allows missing optional files but does not hide other file errors", () => {
        expect(() => loadBrowserStackEnv()).not.toThrow();
        const denied = Object.assign(new Error("Access denied"), { code: "EACCES" });
        vi.mocked(loadEnvFile).mockImplementation(() => {
            throw denied;
        });
        expect(() => loadBrowserStackEnv()).toThrow(denied);
    });
});

describe("direct BrowserStack integration", () => {
    it("preserves explicit build names, shared tunnel identity and encoded credentials", () => {
        vi.stubEnv("BROWSERSTACK_USERNAME", "test user");
        vi.stubEnv("BROWSERSTACK_ACCESS_KEY", "key&with?punctuation");
        vi.stubEnv("BSTACK_BUILD_NAME", "build under test");
        vi.stubEnv("BSTACK_LOCAL_IDENTIFIER", "unique-tunnel");
        const endpoint = new URL(buildBrowserStackEndpoint());
        expect(JSON.parse(endpoint.searchParams.get("caps")!)).toMatchObject({
            name: "Babylon-Lite Parity",
            build: "build under test",
            "browserstack.username": "test user",
            "browserstack.accessKey": "key&with?punctuation",
            "browserstack.localIdentifier": "unique-tunnel",
        });
    });

    it.each([true, false])("reports passed=%s and closes its reporting page", async (passed) => {
        const evaluate = vi.fn().mockResolvedValue(undefined);
        const close = vi.fn().mockResolvedValue(undefined);
        const page = { evaluate, close } as unknown as Page;
        const browser = { newPage: vi.fn().mockResolvedValue(page) } as unknown as Browser;

        await reportBrowserStackSession(browser, passed);

        expect(evaluate).toHaveBeenCalledWith(
            expect.any(Function),
            `browserstack_executor: ${JSON.stringify({
                action: "setSessionStatus",
                arguments: { status: passed ? "passed" : "failed", reason: passed ? "Performance checks passed" : "A performance check failed" },
            })}`
        );
        expect(close).toHaveBeenCalledOnce();
    });

    it("closes its page and surfaces reporting failures", async () => {
        const failure = new Error("Reporting unavailable");
        const close = vi.fn().mockResolvedValue(undefined);
        const page = { evaluate: vi.fn().mockRejectedValue(failure), close } as unknown as Page;
        const browser = { newPage: vi.fn().mockResolvedValue(page) } as unknown as Browser;

        await expect(reportBrowserStackSession(browser, true)).rejects.toThrow(failure);
        expect(close).toHaveBeenCalledOnce();
    });
});
