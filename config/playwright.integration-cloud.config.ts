/**
 * Nonvisual WebGPU pipeline/readback tests on the same BrowserStack CDP/tunnel
 * infrastructure as parity. No scene bundles, golden captures, or perf runs.
 *
 * Also hosts the plumbing checks that need a hardware GPU: the volumetric fog
 * gallery-scene specs and the `@hardware-gpu` tests, which software WebGPU
 * (SwiftShader, used by the CI plumbing step) cannot render in time.
 */
import { defineConfig } from "@playwright/test";
import { buildBrowserStackEndpoint, loadBrowserStackEnv } from "./browserstack-cdp";

loadBrowserStackEnv();

const isCI = !!process.env.CI;
const useBrowserStack = !!(process.env.BROWSERSTACK_USERNAME && process.env.BROWSERSTACK_ACCESS_KEY);
const labTestPort = Number(process.env.LAB_TEST_PORT ?? 5179);
const swiftShaderArgs =
    isCI && !useBrowserStack
        ? ["--enable-features=Vulkan", "--use-vulkan=swiftshader", "--use-angle=swiftshader", "--disable-vulkan-fallback-to-gl-for-testing", "--ignore-gpu-blocklist"]
        : [];

export default defineConfig({
    projects: [
        {
            name: "integration",
            testDir: "../tests/lite/integration",
            testMatch: [
                "gaussian-point-reprojection.spec.ts",
                "gaussian-point-sampling.spec.ts",
                "parallax-occlusion.spec.ts",
                "ssao-depth-validity.spec.ts",
                "texture-pixel-readback.spec.ts",
            ],
        },
        {
            name: "fog-scenes",
            testDir: "../tests/lite/plumbing",
            testMatch: ["scene350-sponza-fog.spec.ts", "scene351-352-fog-features.spec.ts", "scene371-*.spec.ts"],
        },
        {
            name: "hardware-gpu",
            testDir: "../tests/lite/plumbing",
            testMatch: ["volumetric-fog.spec.ts", "volumetric-fog-temporal.spec.ts"],
            grep: /@hardware-gpu/,
        },
    ],
    timeout: 90_000,
    retries: isCI ? 1 : 0,
    workers: 1,
    forbidOnly: isCI,
    outputDir: "../test-results/webgpu-integration-artifacts",
    reporter: [["list"], ["junit", { outputFile: "../test-results/webgpu-integration-junit.xml" }]],
    globalSetup: useBrowserStack ? "./browserstack-local-tunnel.ts" : undefined,
    use: {
        baseURL: `http://localhost:${labTestPort}`,
        headless: true,
        trace: "off",
        screenshot: "off",
        video: "off",
        ...(useBrowserStack
            ? { connectOptions: { wsEndpoint: buildBrowserStackEndpoint() } }
            : {
                  channel: "chrome",
                  launchOptions: {
                      args: ["--force-color-profile=srgb", "--enable-unsafe-webgpu", ...swiftShaderArgs],
                  },
              }),
    },
    webServer: {
        // These synthetic readback fixtures do not need the lab's model-download preflight.
        command: "pnpm --filter @babylon-lite/lab exec vite",
        port: labTestPort,
        env: { LAB_DEV_PORT: String(labTestPort) },
        reuseExistingServer: !isCI,
        timeout: 30_000,
    },
});
