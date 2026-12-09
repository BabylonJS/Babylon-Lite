import type { EngineContext } from "../engine/engine.js";

/** @internal Samplers constructed by texture loaders without comparison or LOD overrides. */
export type TextureSamplerDescriptor = Omit<GPUSamplerDescriptor, "compare" | "lodMinClamp" | "lodMaxClamp"> & {
    compare?: never;
    lodMinClamp?: never;
    lodMaxClamp?: never;
};

interface SamplerAllocation {
    readonly _sampler: GPUSampler;
    readonly _descriptor: GPUSamplerDescriptor;
    readonly _ordinary: boolean;
}

let samplerCaches: WeakMap<GPUDevice, Map<string, SamplerAllocation>> | undefined;
let evictedSamplerAllocations: WeakMap<GPUDevice, WeakMap<GPUSampler, SamplerAllocation>> | undefined;

const defaultFilter = "nearest";
const defaultAddressMode = "clamp-to-edge";
const textureSamplerDefaults = {
    minFilter: defaultFilter,
    magFilter: defaultFilter,
    mipmapFilter: defaultFilter,
    addressModeU: defaultAddressMode,
    addressModeV: defaultAddressMode,
    addressModeW: defaultAddressMode,
    maxAnisotropy: 1,
} as const satisfies Record<keyof Omit<GPUSamplerDescriptor, "label" | "compare" | "lodMinClamp" | "lodMaxClamp">, string | number>;

/** @internal Pool a texture sampler; the general API supplies a canonical key for extra behavior. */
export function getOrCreateSampler(engine: EngineContext, descriptor?: TextureSamplerDescriptor): GPUSampler;
/** @internal Only the general sampler boundary supplies normalized comparison/LOD identity. */
export function getOrCreateSampler(engine: EngineContext, descriptor: GPUSamplerDescriptor, extraKey: string): GPUSampler;
export function getOrCreateSampler(engine: EngineContext, descriptor: GPUSamplerDescriptor = {}, extraKey = ""): GPUSampler {
    const device = engine._device;
    const caches = (samplerCaches ??= new WeakMap());
    let cache = caches.get(device);
    if (!cache) {
        caches.set(device, (cache = new Map()));
    }
    let key = extraKey;
    for (const property in textureSamplerDefaults) {
        const field = property as keyof typeof textureSamplerDefaults;
        key += `:${descriptor[field] ?? textureSamplerDefaults[field]}`;
    }
    let allocation = cache.get(key);
    if (!allocation) {
        cache.set(key, (allocation = { _sampler: device.createSampler(descriptor), _descriptor: { ...descriptor }, _ordinary: !extraKey }));
    }
    return allocation._sampler;
}

/** Clear sampler reuse for one device without invalidating existing samplers. */
export function clearSamplerCache(engine: EngineContext): void {
    const device = engine._device;
    const cache = samplerCaches?.get(device);
    if (cache) {
        const devices = (evictedSamplerAllocations ??= new WeakMap());
        let evicted = devices.get(device);
        if (!evicted) {
            devices.set(device, (evicted = new WeakMap()));
        }
        for (const allocation of cache.values()) {
            evicted.set(allocation._sampler, allocation);
        }
        samplerCaches!.delete(device);
    }
}

function getSamplerAllocation(device: GPUDevice, sampler: GPUSampler): SamplerAllocation | undefined {
    const evicted = evictedSamplerAllocations?.get(device)?.get(sampler);
    if (evicted) {
        return evicted;
    }
    const cache = samplerCaches?.get(device);
    if (cache) {
        for (const allocation of cache.values()) {
            if (allocation._sampler === sampler) {
                return allocation;
            }
        }
    }
}

/** @internal Retrieve the original descriptor for a live or evicted pooled sampler on this device. */
export function getTextureSamplerDescriptor(device: GPUDevice, sampler: GPUSampler, ordinaryOnly: true): TextureSamplerDescriptor | undefined;
/** @internal Retrieve the full original descriptor for a live or evicted pooled sampler on this device. */
export function getTextureSamplerDescriptor(device: GPUDevice, sampler: GPUSampler): GPUSamplerDescriptor | undefined;
export function getTextureSamplerDescriptor(device: GPUDevice, sampler: GPUSampler, ordinaryOnly = false): GPUSamplerDescriptor | undefined {
    const allocation = getSamplerAllocation(device, sampler);
    if (allocation && (!ordinaryOnly || allocation._ordinary)) {
        return allocation._descriptor;
    }
}
