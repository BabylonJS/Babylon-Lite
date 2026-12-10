import type { EngineContext } from "../engine/engine.js";
import { getOrCreateSampler } from "../resource/sampler-pool.js";
import { _decodeTextureSamplerKey, _getPooledSamplerKey } from "../resource/texture-sampler-pool.js";
import type { Texture2D } from "./texture-2d.js";
import { _getTextureBackingFacades } from "./texture-backing.js";

/** @internal Restore per-facade samplers when an eager target next rebuilds on a replacement device. */
export function _installAttachmentSamplerRecovery(engine: EngineContext): void {
    engine._prepareAttachmentSamplers = (color, depth, previousDevice) => {
        if (previousDevice === engine._device) {
            return;
        }
        const replacements: [Texture2D, GPUSampler][] = [];
        collect(color, engine, previousDevice, replacements);
        if (depth && depth !== color) {
            collect(depth, engine, previousDevice, replacements);
        }
        // Publish only after all allocations succeed, before resize listeners rebind.
        return () => {
            for (const [member, sampler] of replacements) {
                member.sampler = sampler;
            }
        };
    };
}

function collect(facade: Texture2D, engine: EngineContext, previousDevice: GPUDevice, replacements: [Texture2D, GPUSampler][]): void {
    for (const ref of _getTextureBackingFacades(facade)) {
        const member = ref.deref();
        if (member) {
            const descriptor = recoverSamplerDescriptor(previousDevice, member.sampler) ?? (member._sampleType === "depth" ? {} : { minFilter: "linear", magFilter: "linear" });
            replacements.push([member, getOrCreateSampler(engine, descriptor)]);
        }
    }
}

function recoverSamplerDescriptor(device: GPUDevice, sampler: GPUSampler): GPUSamplerDescriptor | undefined {
    const key = _getPooledSamplerKey(device, sampler);
    if (!key) {
        return;
    }
    const parts = key.split(":");
    const descriptor: GPUSamplerDescriptor = _decodeTextureSamplerKey(parts);
    if (parts.length === 3) {
        const [compare, min, max] = parts;
        descriptor.compare = (compare || undefined) as GPUCompareFunction | undefined;
        descriptor.lodMinClamp = Number(min);
        descriptor.lodMaxClamp = Number(max);
    }
    return descriptor;
}
