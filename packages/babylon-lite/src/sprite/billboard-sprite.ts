/**
 * Billboard sprites: world-space quads backed by a SpriteAtlas.
 *
 * This module is pure state + standalone index API. The optional Handle API
 * lives in `billboard-sprite-handle.ts` and installs swap-remove hooks lazily.
 */
import { F32, F64 } from "../engine/typed-arrays.js";
import type { SpriteAtlas } from "./shared/sprite-atlas.js";
import { resolveSpriteFrame } from "./shared/sprite-atlas.js";
import type { BillboardCustomShader } from "./billboard-custom-shader.js";
import type { BillboardRenderableBuilder } from "./billboard-scene.js";
import type { BillboardBlendDescriptor } from "./billboard-blend.js";
import { billboardBlendAlpha } from "./billboard-blend.js";
import { _getBillboardFxHook } from "./sprite-fx-hook.js";

/**
 * Blend mode for a billboard sprite system — a pure-data descriptor value. Import one of
 * `billboardBlendAlpha` (default), `billboardBlendPremultiplied`, or `billboardBlendCutout`
 * and pass it as `BillboardSpriteSystemOptions.blendMode`. (Type alias of
 * {@link BillboardBlendDescriptor}.)
 */
export type BillboardBlendMode = BillboardBlendDescriptor;

/** Optional configuration for a billboard sprite system. */
export interface BillboardSpriteSystemOptions {
    capacity?: number;
    blendMode?: BillboardBlendMode;
    alphaCutoff?: number;
    opacity?: number;
    visible?: boolean;
    order?: number;
    /** Optional opt-in custom fragment shader (from `createBillboardCustomShader`). */
    customShader?: BillboardCustomShader;
}

/** How a billboard orients itself: `facing` always faces the camera, `axis-locked` rotates only around a fixed axis. */
export type BillboardOrientation = "facing" | "axis-locked";
/** Depth/blend pipeline path used by a billboard system: alpha-blended `transparent` or alpha-tested `cutout`. */
export type BillboardDepthMode = "transparent" | "cutout";

export interface BillboardSpriteSystem<TOrientation extends BillboardOrientation = BillboardOrientation> {
    /** @internal */
    readonly _entityType: "billboard-sprite-system";
    readonly atlas: SpriteAtlas;
    readonly blendMode: BillboardBlendMode;
    alphaCutoff: number;
    opacity: number;
    visible: boolean;
    readonly order: number;
    readonly count: number;
    /** How the system's quads orient toward the camera; fixed by the factory that created the system. */
    readonly orientation: TOrientation;
    /** Normalized world lock axis for axis-locked systems; `[0, 0, 0]` for facing systems. */
    readonly axis: readonly [number, number, number];

    /** @internal Depth/blend pipeline path for this system. */
    readonly _depthMode: BillboardDepthMode;
    /** @internal Capacity of the per-instance buffer in sprites. */
    _capacity: number;
    /** @internal Per-instance stride in floats. */
    readonly _instanceFloatsPerSprite: number;
    /** @internal Per-instance stride in bytes. */
    readonly _instanceStrideBytes: number;
    /** @internal Billboard instance data. */
    _instanceData: Float32Array;
    /** @internal True size shadow, unaffected by `visible: false`. */
    _savedSize: Float32Array;
    /**
     * @internal F64 shadow of each sprite's world anchor, 3 per sprite.
     *
     * `_instanceData` is F32, so storing the anchor there and subtracting the
     * floating-origin offset afterwards quantizes the position before the
     * subtraction can rescue it — at a world magnitude of 1e6 the F32 ULP is
     * 0.0625, which is a quarter of a typical particle sprite. The eye-relative
     * subtraction is done from this array instead, in F64, so only the small
     * result is rounded. Kept in lockstep with `_savedSize`.
     */
    _anchor: Float64Array;
    /** @internal Bumped on any instance edit. */
    _version: number;
    /** @internal Dirty min index inclusive. */
    _dirtyMin: number;
    /** @internal Dirty max index exclusive. */
    _dirtyMax: number;
    /** @internal Optional hooks installed by the opt-in handle module. */
    _handleHooks?: BillboardIndexHandleHooks;
    /** @internal Optional custom fragment shader for this system. Absent on plain systems. */
    readonly _customShader?: BillboardCustomShader;
    /** @internal Scene renderable builder for feature variants (particle blend passes); absent on plain systems. */
    _sceneBuilder?: BillboardRenderableBuilder;
    /**
     * @internal Babylon.js particle draw order. Particle billboards set it: their sprites draw in index order instead of
     * back to front, because Babylon.js draws particles in buffer order, and the system itself is not sorted by distance
     * against other transparent renderables (it reports no sort center), so particle systems draw after them, by
     * `order`, which particle billboards derive from the rendering group and the system's creation order, as Babylon.js
     * draws particle systems in list order. Absent on plain systems.
     */
    _unsorted?: boolean;
    /** @internal Depth test overriding the render target's; particle billboards in a Babylon.js rendering group above 0
     *  use `"always"`, since Babylon.js clears depth before such a group. Absent on plain systems. */
    _depthCompare?: GPUCompareFunction;
    /**
     * Per-system custom-shader params (`fx.params`); set via `setBillboardShaderParams`.
     * **Absent** on plain systems (only allocated for custom-shader systems, or lazily by the setter).
     */
    shaderParams?: [number, number, number, number];
}

/** @internal Lazy hooks used by the opt-in Handle API to track swap-removes. */
export interface BillboardIndexHandleHooks {
    readonly removeIndex: (index: number, last: number) => void;
    readonly clear: () => void;
}

/** A camera-facing billboard sprite system. */
export type FacingBillboardSpriteSystem = BillboardSpriteSystem<"facing">;
/** A billboard sprite system that rotates only around a fixed world axis. */
export type AxisLockedBillboardSpriteSystem = BillboardSpriteSystem<"axis-locked">;

/** Initial properties for a single billboard sprite. */
export interface BillboardSpriteInit {
    position: [number, number, number];
    sizeWorld: [number, number];
    frame?: number;
    rotation?: number;
    pivot?: [number, number];
    color?: [number, number, number, number];
    flipX?: boolean;
    flipY?: boolean;
    visible?: boolean;
}

export const BILLBOARD_INSTANCE_FLOATS_PER_SPRITE = 16;
export const BILLBOARD_INSTANCE_STRIDE_BYTES = BILLBOARD_INSTANCE_FLOATS_PER_SPRITE * 4;
export const BILLBOARD_SAVED_SIZE_FLOATS_PER_SPRITE = 2;
export const BILLBOARD_ANCHOR_FLOATS_PER_SPRITE = 3;

const DEFAULT_CAPACITY = 16;

function setBillboardCount(system: BillboardSpriteSystem, count: number): void {
    (system as { count: number }).count = count;
}

function resolveAlphaCutoff(opts: BillboardSpriteSystemOptions, depthMode: BillboardDepthMode): number {
    const cutoff = opts.alphaCutoff ?? (depthMode === "cutout" ? 0.5 : 0);
    if (!Number.isFinite(cutoff)) {
        throw new Error("BillboardSpriteSystem: alphaCutoff must be a finite number.");
    }
    return cutoff;
}

function resolveOpacity(opts: BillboardSpriteSystemOptions): number {
    const opacity = opts.opacity ?? 1;
    if (!Number.isFinite(opacity)) {
        throw new Error("BillboardSpriteSystem: opacity must be a finite number.");
    }
    return opacity;
}

/**
 * Creates a camera-facing billboard sprite system backed by the given atlas.
 * @param atlas - Sprite atlas supplying frames.
 * @param opts - Optional capacity, blend, and appearance settings.
 * @returns The new facing billboard system.
 */
export function createFacingBillboardSystem(atlas: SpriteAtlas, opts: BillboardSpriteSystemOptions = {}): FacingBillboardSpriteSystem {
    return createBillboardSystem(atlas, "facing", [0, 0, 0], opts);
}

/**
 * Creates a billboard sprite system whose quads rotate only around a fixed world axis.
 * @param atlas - Sprite atlas supplying frames.
 * @param axis - Lock axis; normalized internally and must be non-zero and finite.
 * @param opts - Optional capacity, blend, and appearance settings.
 * @returns The new axis-locked billboard system.
 * @throws If `axis` has non-finite components or is the zero vector.
 */
export function createAxisLockedBillboardSystem(
    atlas: SpriteAtlas,
    axis: readonly [number, number, number],
    opts: BillboardSpriteSystemOptions = {}
): AxisLockedBillboardSpriteSystem {
    if (!Number.isFinite(axis[0]) || !Number.isFinite(axis[1]) || !Number.isFinite(axis[2])) {
        throw new Error("createAxisLockedBillboardSystem: axis components must be finite numbers.");
    }
    const lengthSq = axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2];
    if (lengthSq < 1e-8) {
        throw new Error("createAxisLockedBillboardSystem: axis must be non-zero.");
    }
    const invLength = 1 / Math.sqrt(lengthSq);
    const normalized: [number, number, number] = [axis[0] * invLength, axis[1] * invLength, axis[2] * invLength];
    return createBillboardSystem(atlas, "axis-locked", normalized, opts);
}

function createBillboardSystem<TOrientation extends BillboardOrientation>(
    atlas: SpriteAtlas,
    orientation: TOrientation,
    axis: readonly [number, number, number],
    opts: BillboardSpriteSystemOptions
): BillboardSpriteSystem<TOrientation> {
    const blendMode = opts.blendMode ?? billboardBlendAlpha;
    const depthMode = blendMode._depthMode;
    const capacity = Math.max(1, opts.capacity ?? DEFAULT_CAPACITY);
    const instanceData = new F32(capacity * BILLBOARD_INSTANCE_FLOATS_PER_SPRITE);
    const system: BillboardSpriteSystem<TOrientation> = {
        _entityType: "billboard-sprite-system",
        atlas,
        blendMode,
        alphaCutoff: resolveAlphaCutoff(opts, depthMode),
        opacity: resolveOpacity(opts),
        visible: opts.visible ?? true,
        order: opts.order ?? (depthMode === "transparent" ? 200 : 100),
        count: 0,
        orientation,
        axis,
        _depthMode: depthMode,
        _capacity: capacity,
        _instanceFloatsPerSprite: BILLBOARD_INSTANCE_FLOATS_PER_SPRITE,
        _instanceStrideBytes: BILLBOARD_INSTANCE_STRIDE_BYTES,
        _instanceData: instanceData,
        _savedSize: new F32(capacity * BILLBOARD_SAVED_SIZE_FLOATS_PER_SPRITE),
        _anchor: new F64(capacity * BILLBOARD_ANCHOR_FLOATS_PER_SPRITE),
        _version: 0,
        _dirtyMin: 0,
        _dirtyMax: 0,
    };
    // Zero-default-init discipline: the base system never names `_customShader` / `shaderParams`.
    // The registered hook copies them on only when a custom shader was supplied; the impl lives in
    // the tree-shaken `billboard-custom-shader` module, so plain scenes ship none of it.
    _getBillboardFxHook()?.initSystem(system, opts);
    return system;
}

/**
 * Set the custom-shader `fx.params` vec4 for a billboard system created with a `customShader`.
 * No-op effect on systems without one (the value is simply stored). Read in WGSL as `fx.params`.
 */
export function setBillboardShaderParams(system: BillboardSpriteSystem, params: readonly [number, number, number, number]): void {
    const target = (system.shaderParams ??= [0, 0, 0, 0]);
    target[0] = params[0];
    target[1] = params[1];
    target[2] = params[2];
    target[3] = params[3];
}

function growCapacity(system: BillboardSpriteSystem, minCapacity: number): void {
    let capacity = system._capacity;
    while (capacity < minCapacity) {
        capacity *= 2;
    }
    const next = new F32(capacity * BILLBOARD_INSTANCE_FLOATS_PER_SPRITE);
    next.set(system._instanceData);
    system._instanceData = next;
    const nextSavedSize = new F32(capacity * BILLBOARD_SAVED_SIZE_FLOATS_PER_SPRITE);
    nextSavedSize.set(system._savedSize);
    system._savedSize = nextSavedSize;
    const nextAnchor = new F64(capacity * BILLBOARD_ANCHOR_FLOATS_PER_SPRITE);
    nextAnchor.set(system._anchor);
    system._anchor = nextAnchor;
    system._capacity = capacity;
}

function writeInstance(system: BillboardSpriteSystem, slotIndex: number, props: Partial<BillboardSpriteInit>, prev: Float32Array | null): void {
    const data = system._instanceData;
    const base = slotIndex * BILLBOARD_INSTANCE_FLOATS_PER_SPRITE;
    const savedBase = slotIndex * BILLBOARD_SAVED_SIZE_FLOATS_PER_SPRITE;
    const isAdd = prev === null;
    const frame = props.frame !== undefined ? system.atlas.frames[resolveSpriteFrame(system.atlas, props.frame)]! : null;

    // Carried forward from `_anchor` rather than from `prev` (a view onto the F32
    // `_instanceData`): an update that omits `position` must not silently round the
    // anchor down to F32 as a side effect of touching some unrelated field.
    const anchorBase = slotIndex * BILLBOARD_ANCHOR_FLOATS_PER_SPRITE;
    const posX = props.position ? props.position[0] : system._anchor[anchorBase]!;
    const posY = props.position ? props.position[1] : system._anchor[anchorBase + 1]!;
    const posZ = props.position ? props.position[2] : system._anchor[anchorBase + 2]!;

    let trueWidth: number;
    let trueHeight: number;
    if (props.sizeWorld) {
        trueWidth = props.sizeWorld[0];
        trueHeight = props.sizeWorld[1];
    } else if (isAdd) {
        trueWidth = 0;
        trueHeight = 0;
    } else {
        trueWidth = system._savedSize[savedBase]!;
        trueHeight = system._savedSize[savedBase + 1]!;
    }
    system._savedSize[savedBase] = trueWidth;
    system._savedSize[savedBase + 1] = trueHeight;

    let visible: boolean;
    if (props.visible !== undefined) {
        visible = props.visible;
    } else if (isAdd) {
        visible = true;
    } else {
        visible = prev![3]! !== 0 || prev![4]! !== 0;
    }

    let uvMinX: number;
    let uvMinY: number;
    let uvMaxX: number;
    let uvMaxY: number;
    if (frame) {
        uvMinX = frame.uvMin[0];
        uvMinY = frame.uvMin[1];
        uvMaxX = frame.uvMax[0];
        uvMaxY = frame.uvMax[1];
    } else if (isAdd) {
        uvMinX = 0;
        uvMinY = 0;
        uvMaxX = 1;
        uvMaxY = 1;
    } else {
        uvMinX = prev![5]!;
        uvMinY = prev![6]!;
        uvMaxX = prev![7]!;
        uvMaxY = prev![8]!;
    }
    // Flip currently baked into the (possibly preserved) UV endpoints.
    const currentFlipX = uvMinX > uvMaxX;
    const currentFlipY = uvMinY > uvMaxY;
    // Flip carried over from the previous instance (used when the flag is omitted,
    // so a frame change keeps the existing flip).
    const prevFlipX = !isAdd && prev![5]! > prev![7]!;
    const prevFlipY = !isAdd && prev![6]! > prev![8]!;
    // Resolve the desired flip. The explicit `=== true` test (rather than a
    // `boolean !== flag` XOR) keeps both operands genuine booleans so terser's
    // `booleans_as_integers` pass cannot turn the flag into a number and break the
    // strict comparison (a boolean is never `!==`-equal to the integer 0/1 it maps
    // a flag onto).
    const wantsFlipX = props.flipX !== undefined ? props.flipX === true : prevFlipX;
    const wantsFlipY = props.flipY !== undefined ? props.flipY === true : prevFlipY;
    if (currentFlipX !== wantsFlipX) {
        const previousMinX = uvMinX;
        uvMinX = uvMaxX;
        uvMaxX = previousMinX;
    }
    if (currentFlipY !== wantsFlipY) {
        const previousMinY = uvMinY;
        uvMinY = uvMaxY;
        uvMaxY = previousMinY;
    }

    const rotation = props.rotation ?? (prev ? prev[9]! : 0);
    const pivotX = props.pivot ? props.pivot[0] : prev ? prev[10]! : (frame?.pivot[0] ?? 0.5);
    const pivotY = props.pivot ? props.pivot[1] : prev ? prev[11]! : (frame?.pivot[1] ?? 0.5);

    // Both stores are live: `_instanceData` feeds the non-floating-origin upload
    // (and picking, which works at world scale anyway), `_anchor` feeds the
    // eye-relative subtraction.
    data[base + 0] = posX;
    data[base + 1] = posY;
    data[base + 2] = posZ;
    system._anchor[anchorBase] = posX;
    system._anchor[anchorBase + 1] = posY;
    system._anchor[anchorBase + 2] = posZ;
    data[base + 3] = visible ? trueWidth : 0;
    data[base + 4] = visible ? trueHeight : 0;
    data[base + 5] = uvMinX;
    data[base + 6] = uvMinY;
    data[base + 7] = uvMaxX;
    data[base + 8] = uvMaxY;
    data[base + 9] = rotation;
    data[base + 10] = pivotX;
    data[base + 11] = pivotY;
    if (props.color) {
        data[base + 12] = props.color[0];
        data[base + 13] = props.color[1];
        data[base + 14] = props.color[2];
        data[base + 15] = props.color[3];
    } else if (isAdd) {
        data[base + 12] = 1;
        data[base + 13] = 1;
        data[base + 14] = 1;
        data[base + 15] = 1;
    }
}

function markDirty(system: BillboardSpriteSystem, dirtyMin: number, dirtyMax: number): void {
    if (system._dirtyMin >= system._dirtyMax) {
        system._dirtyMin = dirtyMin;
        system._dirtyMax = dirtyMax;
    } else {
        if (dirtyMin < system._dirtyMin) {
            system._dirtyMin = dirtyMin;
        }
        if (dirtyMax > system._dirtyMax) {
            system._dirtyMax = dirtyMax;
        }
    }
    system._version = (system._version + 1) | 0;
}

/**
 * Appends a billboard sprite to the system and returns its instance index.
 * @param system - Billboard system to add to.
 * @param props - Sprite properties; `position` and `sizeWorld` are required.
 * @returns The new sprite's instance index.
 * @throws If `position` or `sizeWorld` is missing.
 */
export function addBillboardSpriteIndex(system: BillboardSpriteSystem, props: BillboardSpriteInit): number {
    if (props.position === undefined) {
        throw new Error("addBillboardSpriteIndex: props.position is required.");
    }
    if (props.sizeWorld === undefined) {
        throw new Error("addBillboardSpriteIndex: props.sizeWorld is required.");
    }
    const index = system.count;
    if (index >= system._capacity) {
        growCapacity(system, index + 1);
    }
    writeInstance(system, index, props, null);
    setBillboardCount(system, system.count + 1);
    markDirty(system, index, index + 1);
    return index;
}

/**
 * Updates the billboard sprite at the given instance index.
 * @param system - Billboard system that owns the sprite.
 * @param index - Instance index to update.
 * @param patch - Partial set of properties to overwrite.
 * @throws If `index` is out of range.
 */
export function updateBillboardSpriteIndex(system: BillboardSpriteSystem, index: number, patch: Partial<BillboardSpriteInit>): void {
    if (index < 0 || index >= system.count) {
        throw new Error(`updateBillboardSpriteIndex: index ${index} out of range [0, ${system.count})`);
    }
    const base = index * BILLBOARD_INSTANCE_FLOATS_PER_SPRITE;
    const prev = system._instanceData.subarray(base, base + BILLBOARD_INSTANCE_FLOATS_PER_SPRITE);
    writeInstance(system, index, patch, prev);
    markDirty(system, index, index + 1);
}

/**
 * Removes the billboard sprite at the given instance index using swap-remove with the last sprite.
 * @param system - Billboard system that owns the sprite.
 * @param index - Instance index to remove.
 * @throws If `index` is out of range.
 */
export function removeBillboardSpriteIndex(system: BillboardSpriteSystem, index: number): void {
    if (index < 0 || index >= system.count) {
        throw new Error(`removeBillboardSpriteIndex: index ${index} out of range [0, ${system.count})`);
    }
    const last = system.count - 1;
    system._handleHooks?.removeIndex(index, last);
    if (index !== last) {
        system._instanceData.copyWithin(
            index * BILLBOARD_INSTANCE_FLOATS_PER_SPRITE,
            last * BILLBOARD_INSTANCE_FLOATS_PER_SPRITE,
            (last + 1) * BILLBOARD_INSTANCE_FLOATS_PER_SPRITE
        );
        system._savedSize.copyWithin(
            index * BILLBOARD_SAVED_SIZE_FLOATS_PER_SPRITE,
            last * BILLBOARD_SAVED_SIZE_FLOATS_PER_SPRITE,
            (last + 1) * BILLBOARD_SAVED_SIZE_FLOATS_PER_SPRITE
        );
        system._anchor.copyWithin(index * BILLBOARD_ANCHOR_FLOATS_PER_SPRITE, last * BILLBOARD_ANCHOR_FLOATS_PER_SPRITE, (last + 1) * BILLBOARD_ANCHOR_FLOATS_PER_SPRITE);
    }
    system._savedSize[last * BILLBOARD_SAVED_SIZE_FLOATS_PER_SPRITE] = 0;
    system._savedSize[last * BILLBOARD_SAVED_SIZE_FLOATS_PER_SPRITE + 1] = 0;
    system._anchor[last * BILLBOARD_ANCHOR_FLOATS_PER_SPRITE] = 0;
    system._anchor[last * BILLBOARD_ANCHOR_FLOATS_PER_SPRITE + 1] = 0;
    system._anchor[last * BILLBOARD_ANCHOR_FLOATS_PER_SPRITE + 2] = 0;
    setBillboardCount(system, last);
    markDirty(system, index, index + 1);
}

/**
 * Removes every sprite from the system, resetting its count to zero.
 * @param system - Billboard system to clear.
 */
export function clearBillboardSprites(system: BillboardSpriteSystem): void {
    const count = system.count;
    system._dirtyMin = 0;
    system._dirtyMax = 0;
    system._handleHooks?.clear();
    if (count === 0) {
        return;
    }
    system._savedSize.fill(0, 0, count * BILLBOARD_SAVED_SIZE_FLOATS_PER_SPRITE);
    system._anchor.fill(0, 0, count * BILLBOARD_ANCHOR_FLOATS_PER_SPRITE);
    setBillboardCount(system, 0);
    system._version = (system._version + 1) | 0;
}

/**
 * Update only the frame UVs for one billboard sprite.
 *
 * The sprite keeps its explicit `sizeWorld`/saved size. Pixel frame dimensions
 * do not imply a world-space resize; call `updateBillboardSpriteIndex` with
 * both `frame` and `sizeWorld` when that is desired. Existing flip state is
 * preserved for non-degenerate UV ranges.
 */
export function setBillboardSpriteFrameIndex(system: BillboardSpriteSystem, index: number, frame: number): void {
    if (index < 0 || index >= system.count) {
        throw new Error(`setBillboardSpriteFrameIndex: index ${index} out of range [0, ${system.count})`);
    }
    const frameIndex = resolveSpriteFrame(system.atlas, frame);
    const spriteFrame = system.atlas.frames[frameIndex]!;
    const base = index * BILLBOARD_INSTANCE_FLOATS_PER_SPRITE;
    const flipX = system._instanceData[base + 5]! > system._instanceData[base + 7]!;
    const flipY = system._instanceData[base + 6]! > system._instanceData[base + 8]!;
    system._instanceData[base + 5] = flipX ? spriteFrame.uvMax[0] : spriteFrame.uvMin[0];
    system._instanceData[base + 6] = flipY ? spriteFrame.uvMax[1] : spriteFrame.uvMin[1];
    system._instanceData[base + 7] = flipX ? spriteFrame.uvMin[0] : spriteFrame.uvMax[0];
    system._instanceData[base + 8] = flipY ? spriteFrame.uvMin[1] : spriteFrame.uvMax[1];
    markDirty(system, index, index + 1);
}
