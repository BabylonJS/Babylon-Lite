/**
 * Shared BrowserStack CDP helpers for cloud Playwright configs and their
 * Local-tunnel globalSetup. Keeping the wsEndpoint builder and localIdentifier in
 * one place ensures the tunnel and the remote browser sessions agree on the
 * `localIdentifier` and connect the same way.
 *
 * All cloud jobs connect to remote Chrome directly, without an SDK wrapper.
 */
import { loadEnvFile } from "node:process";
import { resolve } from "node:path";
import type { Browser } from "@playwright/test";

/** Load optional repository-local credentials, preserving the caller's environment. */
export function loadBrowserStackEnv(): void {
    for (const name of [".env.local", ".env"]) {
        try {
            loadEnvFile(resolve(__dirname, "..", name));
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
                throw error;
            }
        }
    }
}

/**
 * Local tunnel identifier, shared by the tunnel (globalSetup) and the
 * `browserstack.localIdentifier` capability. Derived deterministically from the
 * environment so both the config process and the globalSetup child process
 * resolve the same value. In CI, set BSTACK_LOCAL_IDENTIFIER to a per-build
 * unique value so concurrent pipeline runs don't collide.
 */
export function localIdentifier(): string {
    return process.env.BSTACK_LOCAL_IDENTIFIER || "bstack-lite-parity";
}

/**
 * Build the BrowserStack CDP WebSocket endpoint from capabilities.
 *
 * SECURITY: the returned URL embeds BROWSERSTACK_ACCESS_KEY. Keep the key secret
 * in the CI variable group, keep Playwright `trace` off, and don't publish raw
 * connection-error logs that may echo this URL.
 */
export function buildBrowserStackEndpoint(name = "Babylon-Lite Parity", args?: string[]): string {
    // Keep the capability in sync with the installed Playwright so it doesn't
    // silently drift after upgrades (BrowserStack validates this version).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const playwrightVersion: string = require("@playwright/test/package.json").version;
    const caps = {
        browser: process.env.BSTACK_BROWSER || "chrome",
        browser_version: process.env.BSTACK_BROWSER_VERSION || "latest",
        // macOS gives real WebGPU support; Windows VMs lack GPU acceleration.
        os: process.env.BSTACK_OS || "OS X",
        os_version: process.env.BSTACK_OS_VERSION || "Sonoma",
        project: "Babylon-Lite",
        build: process.env.BSTACK_BUILD_NAME || process.env.BROWSERSTACK_BUILD_NAME || name,
        name,
        ...(args ? { args } : {}),
        "browserstack.username": process.env.BROWSERSTACK_USERNAME,
        "browserstack.accessKey": process.env.BROWSERSTACK_ACCESS_KEY,
        "browserstack.console": "errors",
        "browserstack.networkLogs": "false",
        "browserstack.debug": "false",
        "browserstack.idleTimeout": "300",
        "browserstack.playwrightVersion": playwrightVersion,
        // Pages are served from the local Vite dev server and reached through a
        // BrowserStack Local tunnel (started in browserstack-local-tunnel.ts).
        "browserstack.local": "true",
        "browserstack.localIdentifier": localIdentifier(),
    };
    return `wss://cdp.browserstack.com/playwright?caps=${encodeURIComponent(JSON.stringify(caps))}`;
}

/** Publish a worker's cumulative result without sending test errors or credentials. */
export async function reportBrowserStackSession(browser: Browser, passed: boolean): Promise<void> {
    const page = await browser.newPage();
    try {
        await page.evaluate(
            () => undefined,
            `browserstack_executor: ${JSON.stringify({
                action: "setSessionStatus",
                arguments: { status: passed ? "passed" : "failed", reason: passed ? "Performance checks passed" : "A performance check failed" },
            })}`
        );
    } finally {
        await page.close();
    }
}
