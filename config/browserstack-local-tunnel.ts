/**
 * Playwright globalSetup — BrowserStack Local tunnel for cloud jobs.
 *
 * Cloud configs connect to remote BrowserStack browsers directly. They still need to reach the local
 * Vite dev server (http://localhost:5174) that serves the parity scene pages, so
 * we open a BrowserStack Local tunnel here and tear it down after the run.
 *
 * The tunnel's `localIdentifier` MUST match the `browserstack.localIdentifier`
 * capability in playwright.parity-cloud.config.ts — both read it from the same
 * env-derived value (see localIdentifier() in browserstack-cdp.ts).
 *
 * No-op when BrowserStack credentials are absent (local dev runs against a real
 * GPU without a tunnel).
 */
import * as BrowserStackLocal from "browserstack-local";
import { loadBrowserStackEnv, localIdentifier } from "./browserstack-cdp";

loadBrowserStackEnv();

export default async function globalSetup(): Promise<(() => Promise<void>) | void> {
    const username = process.env.BROWSERSTACK_USERNAME;
    const accessKey = process.env.BROWSERSTACK_ACCESS_KEY;

    if (!username || !accessKey) {
        console.log("[browserstack] No credentials — skipping Local tunnel (local run).");
        return;
    }

    const bsLocal = new BrowserStackLocal.Local();
    const localId = localIdentifier();

    await new Promise<void>((resolve, reject) => {
        bsLocal.start({ key: accessKey, localIdentifier: localId, force: true, forceLocal: true }, (error?: Error) => {
            if (error) {
                reject(error);
                return;
            }
            resolve();
        });
    });

    console.log(`[browserstack] Local tunnel started (localIdentifier=${localId}).`);

    return async function globalTeardown(): Promise<void> {
        if (!bsLocal.isRunning()) {
            return;
        }
        await new Promise<void>((resolve) => bsLocal.stop(() => resolve()));
        console.log("[browserstack] Local tunnel stopped.");
    };
}
