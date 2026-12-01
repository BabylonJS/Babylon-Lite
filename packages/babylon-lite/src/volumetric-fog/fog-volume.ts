import { createSceneNode, type SceneNode } from "../scene/scene-node.js";
import type { Texture3D } from "../texture/pixels-texture.js";

/** @internal The independent-volume density shader also supplies effective per-cell albedo at injection. */
export const FOG_VOLUME_SAMPLE_EXPRESSION = "fogVolumeDensityAt(worldPosition,id)";

export type FogVolumeShape = "box" | "ellipsoid" | "custom" | "global";

export interface FogVolumeBounds {
    min: readonly [number, number, number];
    max: readonly [number, number, number];
}

/** A bounded multiplier evaluated in volume-local coordinates. */
export interface FogVolumeDensitySource {
    readonly shader: string;
    readonly functionName: string;
    /** Shared WGSL helper modules, deduplicated without parsing shader text. */
    readonly includes?: readonly string[];
    readonly uniformFloatCount?: number;
    validate?(): void;
    writeUniforms?(data: Float32Array): void;
}

/** How a volume combines with the volumes before it, in selection order. */
export type FogVolumeBlendMode = "additive" | "multiply" | "overwrite" | "min" | "max";

/** A Lite 3D texture whose red channel multiplies the volume's density (HDRP's density mask). */
export interface FogVolumeDensityMask {
    /** From `createFogVolumeDensityTexture` or `createTexture3DFromPixels`; sampled trilinearly with repeat addressing
     *  (its own sampler is ignored). Fixed at selection. */
    readonly texture: Texture3D;
    /** Mask repetitions across a bounded volume, or per local unit for a global volume. Default [1, 1, 1]. */
    tiling: readonly [number, number, number];
    /** Offset in mask repetitions; animate it to scroll the mask. Default [0, 0, 0]. */
    offset: readonly [number, number, number];
}

export interface FogVolumeOptions {
    name?: string;
    shape?: FogVolumeShape;
    size?: readonly [number, number, number];
    bounds?: FogVolumeBounds;
    space?: "world" | "camera";
    enabled?: boolean;
    density: number;
    maxDensity?: number;
    albedo?: readonly [number, number, number];
    height?: number;
    heightFalloff?: number;
    edgeFade?: number;
    densitySource?: FogVolumeDensitySource;
    densityMask?: { readonly texture: Texture3D; readonly tiling?: readonly [number, number, number]; readonly offset?: readonly [number, number, number] };
    /** Default "additive". */
    blendMode?: FogVolumeBlendMode;
    /** Camera distances [start, end] over which the volume fades out. Default null (no fade). */
    distanceFade?: readonly [number, number] | null;
}

/** Independent medium data. Transforms follow the ordinary SceneNode contract. */
export interface FogVolume extends SceneNode {
    shape: FogVolumeShape;
    size: readonly [number, number, number];
    bounds: FogVolumeBounds | null;
    space: "world" | "camera";
    enabled: boolean;
    density: number;
    maxDensity: number;
    albedo: readonly [number, number, number];
    height: number;
    heightFalloff: number;
    edgeFade: number;
    readonly densitySource?: FogVolumeDensitySource;
    readonly densityMask: FogVolumeDensityMask | null;
    blendMode: FogVolumeBlendMode;
    distanceFade: readonly [number, number] | null;
}

/** Create a fog medium without registering a scene or allocating GPU resources. */
export function createFogVolume(options: FogVolumeOptions): FogVolume {
    const volume: FogVolume = Object.assign(createSceneNode(options.name ?? "fog-volume"), {
        shape: options.shape ?? "box",
        size: options.size ?? ([1, 1, 1] as readonly [number, number, number]),
        bounds: options.bounds ?? null,
        space: options.space ?? "world",
        enabled: options.enabled ?? true,
        density: options.density,
        maxDensity: options.maxDensity ?? options.density,
        albedo: options.albedo ?? ([1, 1, 1] as readonly [number, number, number]),
        height: options.height ?? 0,
        heightFalloff: options.heightFalloff ?? 0,
        edgeFade: options.edgeFade ?? 0,
        densitySource: options.densitySource,
        densityMask: options.densityMask
            ? {
                  texture: options.densityMask.texture,
                  tiling: options.densityMask.tiling ?? ([1, 1, 1] as readonly [number, number, number]),
                  offset: options.densityMask.offset ?? ([0, 0, 0] as readonly [number, number, number]),
              }
            : null,
        blendMode: options.blendMode ?? "additive",
        distanceFade: options.distanceFade ?? null,
    });
    validateFogVolume(volume);
    return volume;
}

/** @internal Validate at the mutable volume boundary, never per froxel. */
export function validateFogVolume(volume: FogVolume): void {
    if (
        (volume.shape !== "box" && volume.shape !== "ellipsoid" && volume.shape !== "custom" && volume.shape !== "global") ||
        (volume.space !== "world" && volume.space !== "camera") ||
        typeof volume.enabled !== "boolean"
    ) {
        throw new TypeError("Fog volume requires a supported shape, coordinate space and boolean enabled flag.");
    }
    for (let index = 0; index < 3; index++) {
        const value = index === 0 ? volume.density : index === 1 ? volume.maxDensity : volume.heightFalloff;
        if (!Number.isFinite(value) || value < 0 || !Number.isFinite(Math.fround(value))) {
            throw new RangeError("Fog volume density, maxDensity and heightFalloff must be finite, nonnegative and float32-safe.");
        }
    }
    if (!Number.isFinite(volume.height) || !Number.isFinite(Math.fround(volume.height)) || !Number.isFinite(volume.edgeFade) || volume.edgeFade < 0 || volume.edgeFade > 1) {
        throw new RangeError("Fog volume requires a finite height and edgeFade in [0,1].");
    }
    if (volume.size.length !== 3 || volume.albedo.length !== 3) {
        throw new RangeError("Fog volume size and albedo require three components.");
    }
    for (let i = 0; i < 3; i++) {
        const size = volume.size[i]!;
        const colour = volume.albedo[i]!;
        if (!Number.isFinite(size) || size <= 0 || !(Math.fround(size / 2) > 0) || !Number.isFinite(Math.fround(size)) || !Number.isFinite(colour) || colour < 0 || colour > 1) {
            throw new RangeError("Fog volume requires positive float32-safe sizes and albedo in [0,1].");
        }
    }
    const blend = volume.blendMode;
    if (blend !== "additive" && blend !== "multiply" && blend !== "overwrite" && blend !== "min" && blend !== "max") {
        throw new TypeError("Fog volume blendMode must be additive, multiply, overwrite, min or max.");
    }
    const fade = volume.distanceFade;
    if (fade !== null && (fade.length !== 2 || !(fade[0] >= 0) || !(fade[1] > fade[0]) || !Number.isFinite(Math.fround(fade[1])))) {
        throw new RangeError("Fog volume distanceFade must be null or finite [start, end] with 0 <= start < end.");
    }
    const mask = volume.densityMask;
    if (mask) {
        if (mask.texture?.texture?.dimension !== "3d" || mask.tiling.length !== 3 || mask.offset.length !== 3) {
            throw new TypeError("Fog volume density masks require a 3D texture and three-component tiling and offset.");
        }
        for (let i = 0; i < 3; i++) {
            if (!Number.isFinite(Math.fround(mask.tiling[i]!)) || mask.tiling[i] === 0 || !Number.isFinite(Math.fround(mask.offset[i]!))) {
                throw new RangeError("Fog volume density mask tiling must be finite and nonzero, and its offset finite.");
            }
        }
    }
    if (volume.shape === "custom" && (!volume.bounds || !volume.densitySource)) {
        throw new Error("Custom fog volumes require local bounds and a density source.");
    }
    if (volume.bounds) {
        if (volume.shape !== "custom" || volume.bounds.min.length !== 3 || volume.bounds.max.length !== 3) {
            throw new Error("Explicit local bounds belong to custom fog volumes and require three components.");
        }
        for (let i = 0; i < 3; i++) {
            const min = volume.bounds.min[i]!;
            const max = volume.bounds.max[i]!;
            if (
                !Number.isFinite(min) ||
                !Number.isFinite(max) ||
                min >= max ||
                !(Math.fround((max - min) / 2) > 0) ||
                !Number.isFinite(Math.fround(min)) ||
                !Number.isFinite(Math.fround(max))
            ) {
                throw new RangeError("Fog volume bounds must be finite, ordered and float32-safe.");
            }
        }
    }
}
