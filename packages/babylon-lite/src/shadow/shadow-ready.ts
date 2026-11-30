import type { ShadowGenerator } from "./shadow-generator.js";

/**
 * Whether the generator's shadow pass is prepared for the caster set last supplied through
 * `setShadowTaskCasterMeshes()` at runtime.
 *
 * The material views of new caster families are imported asynchronously. Until they land the shadow
 * map is not rendered, so receivers sample a stale or empty map. An on-demand renderer can skip
 * frames while this is `false`. It stays `false` after a failed preparation; use
 * {@link whenShadowGeneratorReady} to observe the failure.
 *
 * Does not replace awaiting `registerSceneWithShadowSupport()`: casters supplied before registration
 * are prepared by it, and are reported ready before then.
 *
 * Not a GPU recovery signal: after a device loss, wait for the `onRecovered` option of
 * `enableDeviceLostSceneRecovery()`, then use this for the caster preparation.
 */
export function isShadowGeneratorReady(shadowGenerator: ShadowGenerator): boolean {
    return !shadowGenerator._preloadPending;
}

/**
 * Resolves once {@link isShadowGeneratorReady} is `true`. A caster set supplied while waiting
 * supersedes the awaited one, and the promise then follows the newer set. Rejects with the import
 * error when the preparation of the latest set fails; the generator then stays skipped.
 *
 * Does not replace awaiting `registerSceneWithShadowSupport()`, and is not a GPU recovery signal
 * (see {@link isShadowGeneratorReady}).
 */
export async function whenShadowGeneratorReady(shadowGenerator: ShadowGenerator): Promise<void> {
    while (shadowGenerator._preloadPending) {
        const ready = shadowGenerator._preloadReady;
        try {
            await activePreparationSettled(shadowGenerator, ready);
        } catch (error) {
            // Only the active preparation's failure is reported; a superseded one's is not.
            if (shadowGenerator._preloadReady === ready && shadowGenerator._preloadPending) {
                throw error;
            }
        }
    }
}

/**
 * Settles with the active preparation, or resolves when the scheduler replaces or clears it. One promise per
 * preparation, shared by every waiter: repeated calls (e.g. after the latest preparation failed and the caster set
 * stays unchanged) reuse it instead of adding reactions to the pending change signal. The change signal drops it.
 */
function activePreparationSettled(shadowGenerator: ShadowGenerator, ready: Promise<void> | undefined): Promise<void> {
    let wait = shadowGenerator._preloadWait;
    if (!wait || wait[0] !== ready) {
        const change = new Promise<void>((resolve) => {
            shadowGenerator._onPreloadChange = (): void => {
                shadowGenerator._preloadWait = shadowGenerator._onPreloadChange = undefined;
                resolve();
            };
        });
        wait = shadowGenerator._preloadWait = [ready, ready ? Promise.race([ready, change]) : change];
    }
    return wait[1];
}
