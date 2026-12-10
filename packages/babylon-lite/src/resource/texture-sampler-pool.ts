import type { EngineContext } from "../engine/engine.js";

/** @internal Samplers constructed by texture loaders without comparison or LOD overrides. */
export type TextureSamplerDescriptor = Omit<GPUSamplerDescriptor, "compare" | "lodMinClamp" | "lodMaxClamp"> & {
    compare?: never;
    lodMinClamp?: never;
    lodMaxClamp?: never;
};

let samplerCaches: WeakMap<GPUDevice, Map<string, GPUSampler>> | undefined;
let evictedSamplerKeys: WeakMap<GPUDevice, WeakMap<GPUSampler, string>> | undefined;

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
    let sampler = cache.get(key);
    if (!sampler) {
        cache.set(key, (sampler = device.createSampler(descriptor)));
    }
    return sampler;
}

/** Clear sampler reuse for one device without invalidating existing samplers. */
export function clearSamplerCache(engine: EngineContext): void {
    const device = engine._device;
    const cache = samplerCaches?.get(device);
    if (cache) {
        const devices = (evictedSamplerKeys ??= new WeakMap());
        let evicted = devices.get(device);
        if (!evicted) {
            devices.set(device, (evicted = new WeakMap()));
        }
        for (const [key, sampler] of cache) {
            evicted.set(sampler, key);
        }
        samplerCaches!.delete(device);
    }
}

/** @internal Look up the canonical identity without retaining extra metadata on cache misses. */
export function _getPooledSamplerKey(device: GPUDevice, sampler: GPUSampler): string | undefined {
    const key = evictedSamplerKeys?.get(device)?.get(sampler);
    if (key) {
        return key;
    }
    const cache = samplerCaches?.get(device);
    if (cache) {
        for (const [entryKey, value] of cache) {
            if (value === sampler) {
                return entryKey;
            }
        }
    }
}

/** @internal Consume the ordinary fields at the end of a pool key, leaving its comparison/LOD prefix. */
export function _decodeTextureSamplerKey(values: string[]): TextureSamplerDescriptor {
    const fields = Object.keys(textureSamplerDefaults) as (keyof typeof textureSamplerDefaults)[];
    const settings = values.splice(-fields.length);
    return Object.fromEntries(fields.map((field, i) => [field, typeof textureSamplerDefaults[field] === "number" ? Number(settings[i]) : settings[i]]));
}

/** @internal Get the normalized descriptor of a live or evicted ordinary sampler. */
export function getTextureSamplerDescriptor(device: GPUDevice, sampler: GPUSampler): TextureSamplerDescriptor | undefined {
    const parts = _getPooledSamplerKey(device, sampler)?.split(":");
    if (parts?.length === Object.keys(textureSamplerDefaults).length + 1) {
        return _decodeTextureSamplerKey(parts);
    }
}
