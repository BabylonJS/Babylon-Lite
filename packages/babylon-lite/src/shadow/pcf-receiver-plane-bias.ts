import type { ShadowGenerator } from "./shadow-generator.js";
import type { ShadowAlgorithm, ShadowLightSlot } from "../shader/fragments/shadow-algorithms.js";
import { _installShadowReceiverAlgorithm } from "../shader/fragments/shadow-fragment-builder.js";
import { _installNodeShadowReceiverAlgorithm } from "../material/node/node-shadow-emitter.js";
import { _installStdShadowReceiverKey } from "../material/standard/fragments/std-shadow-fragment.js";
import { _installPbrShadowReceiverKey } from "../material/pbr/pbr-renderable.js";
import { pcfReceiverPlaneAlgorithm } from "./pcf-receiver-plane-algorithm.js";

let installed = false;

/** Route receivers of opted-in generators to the corrected algorithm, and keep their PBR and Standard pipelines apart from
 *  ordinary PCF ones (those caches are per device, across scenes). Default bundles never install these seams. */
function installReceiverSeams(): void {
    if (installed) {
        return;
    }
    installed = true;
    const resolve = (slot: ShadowLightSlot): ShadowAlgorithm | undefined => (slot as { gen?: ShadowGenerator }).gen?._receiverAlgorithm;
    const key = (slots: readonly { lightIndex: number; gen: ShadowGenerator }[]): string => {
        let suffix = "";
        for (const slot of slots) {
            if (slot.gen._receiverAlgorithm === pcfReceiverPlaneAlgorithm) {
                suffix += `:${slot.lightIndex}r`;
            }
        }
        return suffix;
    };
    _installShadowReceiverAlgorithm(resolve);
    _installNodeShadowReceiverAlgorithm(resolve);
    _installStdShadowReceiverKey(key);
    _installPbrShadowReceiverKey(key);
}

/** Correct PCF comparison depths for the local receiver plane.
 *  Install on a PCF generator before registering its scene. Constant caster bias is unchanged.
 */
export function enablePcfReceiverPlaneBias(generator: ShadowGenerator): void {
    if (generator._shadowType !== "pcf") {
        throw new TypeError("PCF receiver-plane bias requires a PCF shadow generator.");
    }
    if (generator._receiverAlgorithm === pcfReceiverPlaneAlgorithm) {
        return;
    }
    if (generator._shadowTaskState || generator._preloadPending || generator._receiverAlgorithm) {
        throw new Error("PCF receiver-plane bias requires an unregistered generator without another receiver override.");
    }
    installReceiverSeams();
    generator._receiverAlgorithm = pcfReceiverPlaneAlgorithm;
}
