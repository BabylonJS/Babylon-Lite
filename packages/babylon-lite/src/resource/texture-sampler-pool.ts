import type { EngineContext } from "../engine/engine.js";

/** @internal Samplers constructed by texture loaders without comparison or LOD overrides. */
export type TextureSamplerDescriptor = Omit<GPUSamplerDescriptor, "compare" | "lodMinClamp" | "lodMaxClamp"> & {
    compare?: never;
    lodMinClamp?: never;
    lodMaxClamp?: never;
};

let samplerCaches: WeakMap<GPUDevice, Map<string, GPUSampler>> | null = null;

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

/** Clear sampler cache for one device. */
export function clearSamplerCache(engine: EngineContext): void {
    samplerCaches?.delete(engine._device);
}

/** @internal Read the existing cache without recording sampler ownership on creation. */
export function _getPooledSamplerEntries(engine: EngineContext): ReadonlyMap<string, GPUSampler> | undefined {
    return samplerCaches?.get(engine._device);
}

/** @internal Recover ordinary sampler settings from this pool's canonical descriptor key without retaining another cache. */
export function getTextureSamplerDescriptor(engine: EngineContext, sampler: GPUSampler): TextureSamplerDescriptor | undefined {
    const cache = samplerCaches?.get(engine._device);
    if (cache) {
        const fields = Object.keys(textureSamplerDefaults) as (keyof typeof textureSamplerDefaults)[];
        for (const [key, value] of cache) {
            if (value === sampler) {
                const values = key.split(":").slice(-fields.length);
                return Object.fromEntries(
                    fields.map((field, i) => [field, typeof textureSamplerDefaults[field] === "number" ? Number(values[i]) : values[i]])
                ) as TextureSamplerDescriptor;
            }
        }
    }
    return undefined;
}
