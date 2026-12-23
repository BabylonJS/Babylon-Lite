import type { BrowserType } from "@playwright/test";

export type ChromiumLaunchOptions = NonNullable<Parameters<BrowserType["launch"]>[0]>;

export function getChromiumLaunchOptions(env: NodeJS.ProcessEnv = process.env): ChromiumLaunchOptions {
    const executablePath = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    return {
        ...(executablePath ? { executablePath } : {}),
        channel: executablePath || env.CI ? undefined : "chrome",
        headless: true,
        args: [
            "--enable-unsafe-webgpu",
            ...(env.CI
                ? ["--enable-features=Vulkan", "--use-vulkan=swiftshader", "--use-angle=swiftshader", "--disable-vulkan-fallback-to-gl-for-testing", "--ignore-gpu-blocklist"]
                : []),
        ],
    };
}
