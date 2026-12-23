/**
 * Playwright Config — Perf Tests via BrowserStack
 *
 * Runs current-vs-baseline performance regression tests on a BrowserStack macOS Chrome
 * instance with real GPU. Shares the direct connection and Local tunnel with parity.
 * Current/baseline bundle preparation owns model hydration; server startup must
 * not download unrelated scene fixtures.
 *
 * Run: pnpm test:perf-cloud
 */
import { defineConfig } from "@playwright/test";
import { buildBrowserStackEndpoint, loadBrowserStackEnv } from "./browserstack-cdp";

loadBrowserStackEnv();

const useBrowserStack = !!(process.env.BROWSERSTACK_USERNAME && process.env.BROWSERSTACK_ACCESS_KEY);
const browserArgs = ["--force-color-profile=srgb", "--enable-precise-memory-info", "--enable-unsafe-webgpu"];
if (process.env.CI && !useBrowserStack) {
    throw new Error("Cloud performance tests require BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY.");
}

export default defineConfig({
    testDir: "../tests/lite/perf",
    timeout: 600_000,
    retries: 4,
    workers: 1,
    fullyParallel: false,
    outputDir: "../test-results/perf-artifacts",
    reporter: [["html", { outputFolder: "../test-results/perf-report", open: "never" }], ["junit", { outputFile: "../test-results/perf-junit.xml" }], ["list"]],
    globalSetup: useBrowserStack ? "./browserstack-local-tunnel.ts" : undefined,
    use: {
        headless: true,
        viewport: { width: 1280, height: 720 },
        // Explicitly disable all tracing, including retry tracing, because
        // BrowserStack connection metadata can contain credentials.
        trace: "off",
        screenshot: "off",
        video: "off",
        ...(useBrowserStack
            ? { connectOptions: { wsEndpoint: buildBrowserStackEndpoint("Babylon-Lite Perf", browserArgs) } }
            : {
                  channel: "chrome",
                  launchOptions: { args: browserArgs },
              }),
    },
    webServer: {
        command: "pnpm --filter @babylon-lite/lab exec vite",
        port: 5174,
        reuseExistingServer: true,
        timeout: 180_000,
    },
});
