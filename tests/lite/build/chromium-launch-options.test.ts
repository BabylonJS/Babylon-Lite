import { describe, expect, it } from "vitest";
import { getChromiumLaunchOptions } from "./chromium-launch-options.js";

describe("Chromium launch options", () => {
    it("uses the local Chrome channel by default", () => {
        expect(getChromiumLaunchOptions({})).toEqual({
            channel: "chrome",
            headless: true,
            args: ["--enable-unsafe-webgpu"],
        });
    });

    it("uses an explicit Chromium executable while preserving CI software rendering", () => {
        expect(
            getChromiumLaunchOptions({
                CI: "true",
                PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/usr/bin/google-chrome",
            })
        ).toEqual({
            executablePath: "/usr/bin/google-chrome",
            channel: undefined,
            headless: true,
            args: [
                "--enable-unsafe-webgpu",
                "--enable-features=Vulkan",
                "--use-vulkan=swiftshader",
                "--use-angle=swiftshader",
                "--disable-vulkan-fallback-to-gl-for-testing",
                "--ignore-gpu-blocklist",
            ],
        });
    });
});
