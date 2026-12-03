import type { EngineContext } from "../engine/engine.js";
import { _getPooledSamplerEntries, getOrCreateSampler, getTextureSamplerDescriptor } from "../resource/texture-sampler-pool.js";
import { _getTextureReferenceCount } from "../resource/texture-reference-store.js";
import { _validateFloat32Sampling } from "./typed-pixels-texture.js";
import type { Texture2D } from "./texture-2d.js";

/** Partial sampler changes, combining lite-gl `updateTextureSamplingMode` and `updateTextureWrapMode`. */
export interface TextureSamplingOptions {
    /** Filter for minification. */
    minFilter?: GPUFilterMode;
    /** Filter for magnification. */
    magFilter?: GPUFilterMode;
    /** Filter between existing mip levels. Does not generate mipmaps. */
    mipmapFilter?: GPUMipmapFilterMode;
    /** Addressing along U. */
    addressModeU?: GPUAddressMode;
    /** Addressing along V. */
    addressModeV?: GPUAddressMode;
    /** Addressing along W. */
    addressModeW?: GPUAddressMode;
    /** Anisotropy, from 1 to 16. Values above 1 require three linear filters. */
    maxAnisotropy?: number;
}

/**
 * Swap the facade's pooled sampler, like lite-gl `updateTextureSamplingMode` and `updateTextureWrapMode`.
 * Pass the owning engine. Omitted options retain their settings. Requires an ordinary Lite-pooled sampler; comparison
 * and custom LOD samplers are not supported. Released textures are ignored.
 *
 * New or already-dirty bind groups use the replacement on their next build. For an existing
 * cached group, call `setEffectTexture` (rebuilds at the next task or direct renderer draw), `setShaderTexture` (refreshes
 * affected shader groups), or await `rebuildMaterial` for other scene materials. Explicit sampler
 * bindings, other facades, and clones are unchanged.
 * A device recovery restores the original creation settings, except on replaceable render
 * target facades, which preserve their individual settings across device replacement.
 */
export function updateTextureSampling(texture: Texture2D, options: TextureSamplingOptions, engine: EngineContext): void {
    if (_getTextureReferenceCount(texture.texture) === 0) {
        return;
    }
    let ordinary = false;
    for (const [key, sampler] of _getPooledSamplerEntries(engine) ?? []) {
        if (sampler === texture.sampler) {
            ordinary = /^:(?:[^:]+:){6}[^:]+$/.test(key);
            break;
        }
    }
    const current = ordinary && getTextureSamplerDescriptor(engine, texture.sampler);
    if (!current || engine._surfaces?.length === 0) {
        throw new Error("updateTextureSampling: expected a live texture with an ordinary Lite-pooled sampler.");
    }
    const next = {
        minFilter: options.minFilter ?? current.minFilter,
        magFilter: options.magFilter ?? current.magFilter,
        mipmapFilter: options.mipmapFilter ?? current.mipmapFilter,
        addressModeU: options.addressModeU ?? current.addressModeU,
        addressModeV: options.addressModeV ?? current.addressModeV,
        addressModeW: options.addressModeW ?? current.addressModeW,
        maxAnisotropy: options.maxAnisotropy ?? current.maxAnisotropy ?? 1,
    };
    if (
        !Number.isInteger(next.maxAnisotropy) ||
        next.maxAnisotropy < 1 ||
        next.maxAnisotropy > 16 ||
        (next.maxAnisotropy > 1 && (next.minFilter !== "linear" || next.magFilter !== "linear" || next.mipmapFilter !== "linear"))
    ) {
        throw new Error("updateTextureSampling: anisotropy must be an integer from 1 to 16 and requires all filters to be linear above 1.");
    }
    _validateFloat32Sampling(engine._device, texture.texture.format, next.minFilter === "linear" || next.magFilter === "linear" || next.mipmapFilter === "linear");
    texture.sampler = getOrCreateSampler(engine, next);
}
