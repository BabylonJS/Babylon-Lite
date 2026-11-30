import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("node:process", () => ({ loadEnvFile: vi.fn() }));

beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("CI", undefined);
    vi.stubEnv("BROWSERSTACK_USERNAME", "");
    vi.stubEnv("BROWSERSTACK_ACCESS_KEY", "");
    vi.stubEnv("BSTACK_BUILD_NAME", undefined);
    vi.stubEnv("BROWSERSTACK_BUILD_NAME", undefined);
    vi.stubEnv("BSTACK_LOCAL_IDENTIFIER", "perf-test-tunnel");
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("cloud performance server startup", () => {
    it("serves prepared bundles without downloading unrelated model fixtures", async () => {
        const { default: config } = await import("../../../config/playwright.perf-cloud.config");

        expect(config.webServer).toMatchObject({
            command: "pnpm --filter @babylon-lite/lab exec vite",
            port: 5174,
            reuseExistingServer: true,
            timeout: 180_000,
        });
        expect(config).toMatchObject({ timeout: 600_000, retries: 4, workers: 1, fullyParallel: false });
        expect(config.use).toMatchObject({ trace: "off", headless: true });
    });

    it("connects one cloud worker with the performance flags, tunnel and safe artifacts", async () => {
        vi.stubEnv("CI", "true");
        vi.stubEnv("BROWSERSTACK_USERNAME", "test-user");
        vi.stubEnv("BROWSERSTACK_ACCESS_KEY", "test-key");
        vi.stubEnv("CIWORKERS", "5");
        const { default: config } = await import("../../../config/playwright.perf-cloud.config");
        expect(config.workers).toBe(1);
        expect(config.globalSetup).toBe("./browserstack-local-tunnel.ts");
        expect(config.use).toMatchObject({ trace: "off", screenshot: "off", video: "off" });
        expect(config.use?.channel).toBeUndefined();
        expect(config.use?.launchOptions).toBeUndefined();
        const endpoint = new URL(config.use!.connectOptions!.wsEndpoint);
        expect(endpoint.origin).toBe("wss://cdp.browserstack.com");
        expect(JSON.parse(endpoint.searchParams.get("caps")!)).toMatchObject({
            name: "Babylon-Lite Perf",
            build: "Babylon-Lite Perf",
            browser: "chrome",
            os: "OS X",
            os_version: "Sonoma",
            args: ["--force-color-profile=srgb", "--enable-precise-memory-info", "--enable-unsafe-webgpu"],
            "browserstack.local": "true",
            "browserstack.localIdentifier": "perf-test-tunnel",
            "browserstack.debug": "false",
            "browserstack.networkLogs": "false",
        });
    });

    it("does not silently measure local CI hardware when cloud credentials are absent", async () => {
        vi.stubEnv("CI", "true");
        await expect(import("../../../config/playwright.perf-cloud.config")).rejects.toThrow("Cloud performance tests require");
    });

    it("waits for one session in CI with an isolated tunnel and build name", () => {
        const pipeline = readFileSync(resolve(__dirname, "../../../azure-pipelines.yml"), "utf8");
        const run = pipeline.slice(pipeline.indexOf("- script: bash scripts/browserstack-wait.sh pnpm test:perf-cloud")).split("\n                # Only")[0]!;
        expect(run).toContain('BSTACK_SESSIONS_REQUIRED: "1"');
        expect(run).toContain('BSTACK_LOCAL_IDENTIFIER: "bstack-lite-perf-$(Build.BuildId)"');
        expect(run).toContain('BROWSERSTACK_BUILD_NAME: "Babylon-Lite Perf #$(Build.BuildId)"');
    });
});
