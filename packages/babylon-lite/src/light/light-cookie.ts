/** Light cookies — coloured transmittance images that filter one light through a world-space rectangle.
 *
 *  Opt-in: nothing in the core imports this module. The first `enableLightCookie` installs a per-scene state
 *  that PBR materials reach through the PBR task-extension multiplexer and volumetric fog reaches through the
 *  `scene._lightCookies` seam. See docs/lite/architecture/58-light-cookies.md. */

import type { DirectionalLight } from "./directional-light.js";
import type { PointLight } from "./point-light.js";
import type { SpotLight } from "./spot-light.js";
import type { LightBase } from "./types.js";
import { MAX_LIGHTS } from "./types.js";
import type { Texture2D } from "../texture/texture-2d.js";
import type { IWorldMatrixProvider } from "../scene/parentable.js";
import { onBeforeRender, type SceneContext } from "../scene/scene-core.js";
import { bumpVisibilityEpoch, type EngineContext } from "../engine/engine.js";
import { BU, SS, TU } from "../engine/gpu-flags.js";
import { getOrCreateSampler } from "../resource/texture-sampler-pool.js";
import { recordMipmaps } from "../texture/generate-mipmaps.js";
import { mipLevelCount } from "../texture/mip-count.js";
import type { _PbrTaskContributor } from "../material/pbr/pbr-flags.js";
import { _addPbrTaskExtension, _removePbrTaskExtension } from "../material/pbr/pbr-task-extensions.js";
import type { ShaderFragment } from "../shader/fragment-types.js";
import { wgsl, type WgslSource } from "../shader/wgsl.js";
import {
    LIGHT_COOKIE_FLOATS,
    LIGHT_COOKIE_MAX,
    LIGHT_COOKIE_MAX_LIGHTS,
    LIGHT_COOKIE_RESOLUTION,
    LIGHT_COOKIE_UBO_BYTES,
    lightCookieFogWgsl,
    lightCookieSurfaceWgsl,
    patchLightCookiePbrWgsl,
} from "./light-cookie-wgsl.js";

/** Lights that accept cookies. */
export type LightCookieLight = DirectionalLight | PointLight | SpotLight;

/** Options for {@link enableLightCookie}. */
export interface LightCookieOptions {
    /** Colour transmittance image. It must stay alive while the cookie exists. Same-backing pixel edits are not tracked. */
    texture: Texture2D;
    /** Rectangle centre, in `parent` space when a parent is set, otherwise world space. */
    position: readonly [number, number, number];
    /** Full-width vector, from the rectangle's left edge to its right edge. */
    right: readonly [number, number, number];
    /** Full-height vector, from the rectangle's bottom edge to its top edge. Orthogonal to `right`. */
    up: readonly [number, number, number];
    /** Texture coordinates at the rectangle's bottom-left and top-right corners, `[uLeft, vBottom, uRight, vTop]`, as a
     *  material sampling this texture would use them (each within [0, 1]; reversed pairs flip the image). Default
     *  `[0, 0, 1, 1]`, upright for `loadTexture2D` images (V up); glTF images are V down, e.g. `[0, 1, 1, 0]`. */
    uvRect?: readonly [number, number, number, number];
    /** Linear RGB multiplier. Default `[1, 1, 1]`. */
    color?: readonly [number, number, number];
    /** Optional transform parent, for example the light itself for a projector that follows it. */
    parent?: IWorldMatrixProvider | null;
    /** Whether non-sRGB texture colours are gamma encoded (decoded with the PBR albedo curve). Default true. */
    gammaSpace?: boolean;
}

/** A light cookie: a textured rectangle that filters the light crossing it.
 *  Plain mutable data — changes are picked up on the next frame. Seen with `right` towards the viewer's right and `up`
 *  upwards, the rectangle shows the texture region described by `uvRect`. */
export interface LightCookie {
    readonly light: LightCookieLight;
    texture: Texture2D;
    position: [number, number, number];
    right: [number, number, number];
    up: [number, number, number];
    uvRect: [number, number, number, number];
    color: [number, number, number];
    parent: IWorldMatrixProvider | null;
    gammaSpace: boolean;
}

/** @internal Resources prepared for volumetric fog's inject compute pass. */
export interface _LightCookieFogBindings {
    readonly shader: WgslSource;
    readonly layoutEntries: GPUBindGroupLayoutEntry[];
    bindGroupEntries(): GPUBindGroupEntry[];
}

/** @internal Per-scene cookie state, installed on `scene._lightCookies` by the first {@link enableLightCookie}. */
export interface _LightCookieSceneState {
    readonly cookies: LightCookie[];
    /** @internal Incremented whenever uploaded cookie data changes. */
    readonly _data: number;
    /** @internal Incremented when cookies are added/removed or texture layers are re-copied. */
    readonly _structure: number;
    /** @internal Replaced whenever bound GPU resources change (texture array growth, device change). */
    readonly _generation: object;
    /** @internal Light-UBO index of `light`, or an index without cookies when the light is not in the scene. */
    _lightIndex(light: LightBase): number;
    /** @internal Fog compute bindings starting at `binding` in bind group `group` (inject pass: 0). */
    _fog(binding: number, group?: number): _LightCookieFogBindings;
}

interface CookieLayer {
    texture: Texture2D;
    backing: GPUTexture;
    rect: [number, number, number, number];
    gamma: boolean;
    invertY: boolean;
    used: boolean;
    copied: boolean;
}

interface ActiveCookie {
    readonly cookie: LightCookie;
    readonly values: Float64Array;
    light: number;
    layer: number;
    packedIndex: number;
    parent: IWorldMatrixProvider | null;
    parentVersion: number | undefined;
}

const LIGHT_TYPES = ["directional", "point", "spot"];

const BLIT_WGSL = wgsl`struct P{rect:vec4f,flags:vec4f,};
@group(0)@binding(0)var<uniform> p:P;
@group(0)@binding(1)var t:texture_2d<f32>;
@group(0)@binding(2)var s:sampler;
struct V{@builtin(position)pos:vec4f,@location(0)uv:vec2f};
@vertex fn vs(@builtin(vertex_index)i:u32)->V{let q=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i];return V(vec4f(q,0,1),q*vec2f(.5,-.5)+.5);}
@fragment fn fs(v:V)->@location(0)vec4f{
let y=mix(p.rect.w,p.rect.y,v.uv.y);
var c=textureSample(t,s,vec2f(mix(p.rect.x,p.rect.z,v.uv.x),select(y,1.0-y,p.flags.x>0.5)));
if(p.flags.y>0.5){c=vec4f(pow(max(c.rgb,vec3f(0.0)),vec3f(2.2)),c.a);}
return c;
}`;

function vector(value: readonly number[], name: string): void {
    if (value.length !== 3 || !Number.isFinite(value[0]) || !Number.isFinite(value[1]) || !Number.isFinite(value[2])) {
        throw new RangeError(`Light cookie ${name} must be three finite numbers.`);
    }
}

/** @internal Validate the light owner of a cookie. */
export function _validateLightCookieLight(light: LightBase): void {
    if (!light || !LIGHT_TYPES.includes(light.lightType)) {
        throw new TypeError("Light cookies support directional, point and spot lights.");
    }
}

/** @internal Validate one cookie's plain data. */
export function _validateLightCookie(cookie: LightCookie): void {
    const texture = cookie.texture?.texture;
    if (!texture || texture.dimension !== "2d" || texture.depthOrArrayLayers !== 1 || cookie.texture._sampleType === "depth") {
        throw new TypeError("A light cookie texture must be a single-layer colour Texture2D.");
    }
    vector(cookie.position, "position");
    vector(cookie.right, "right");
    vector(cookie.up, "up");
    vector(cookie.color, "color");
    if (cookie.color[0] < 0 || cookie.color[1] < 0 || cookie.color[2] < 0) {
        throw new RangeError("Light cookie color must be nonnegative.");
    }
    const rect = cookie.uvRect;
    if (
        rect.length !== 4 ||
        !isUnitCoordinate(rect[0]) ||
        !isUnitCoordinate(rect[1]) ||
        !isUnitCoordinate(rect[2]) ||
        !isUnitCoordinate(rect[3]) ||
        rect[0] === rect[2] ||
        rect[1] === rect[3]
    ) {
        throw new RangeError("Light cookie uvRect must be distinct corner coordinates [uLeft, vBottom, uRight, vTop] within [0, 1].");
    }
    if (typeof cookie.gammaSpace !== "boolean") {
        throw new TypeError("Light cookie gammaSpace must be boolean.");
    }
}

function isUnitCoordinate(value: number): boolean {
    return value >= 0 && value <= 1;
}

/** @internal Pack one world-space rectangle into `out[offset..offset+20)`. `right`/`up` are full extents. Throws on
 *  degenerate or non-orthogonal axes (checked after parenting, which may shear them). */
export function _packLightCookie(
    out: Float32Array,
    offset: number,
    position: readonly number[],
    right: readonly number[],
    up: readonly number[],
    color: readonly number[],
    layer: number
): void {
    const ux = right[0]! * 0.5,
        uy = right[1]! * 0.5,
        uz = right[2]! * 0.5;
    const vx = up[0]! * 0.5,
        vy = up[1]! * 0.5,
        vz = up[2]! * 0.5;
    const uu = ux * ux + uy * uy + uz * uz;
    const vv = vx * vx + vy * vy + vz * vz;
    const nx = uy * vz - uz * vy,
        ny = uz * vx - ux * vz,
        nz = ux * vy - uy * vx;
    const nn = Math.hypot(nx, ny, nz);
    if (!(uu > 1e-12) || !(vv > 1e-12) || !Number.isFinite(uu + vv) || !(nn > 0)) {
        throw new RangeError("Light cookie right and up must be finite and nonzero.");
    }
    if (Math.abs(ux * vx + uy * vy + uz * vz) > 1e-3 * Math.sqrt(uu * vv)) {
        throw new RangeError("Light cookie right and up must be orthogonal.");
    }
    out[offset] = position[0]!;
    out[offset + 1] = position[1]!;
    out[offset + 2] = position[2]!;
    out[offset + 3] = layer;
    out[offset + 4] = ux / uu;
    out[offset + 5] = uy / uu;
    out[offset + 6] = uz / uu;
    // Texels per world unit along the denser axis: the fog's LOD reference.
    out[offset + 7] = 0.5 * LIGHT_COOKIE_RESOLUTION * Math.max(1 / Math.sqrt(uu), 1 / Math.sqrt(vv));
    out[offset + 8] = vx / vv;
    out[offset + 9] = vy / vv;
    out[offset + 10] = vz / vv;
    out[offset + 11] = 0;
    out[offset + 12] = nx / nn;
    out[offset + 13] = ny / nn;
    out[offset + 14] = nz / nn;
    out[offset + 15] = 0;
    out[offset + 16] = color[0]!;
    out[offset + 17] = color[1]!;
    out[offset + 18] = color[2]!;
    out[offset + 19] = 0;
}

/** @internal Light-UBO index rule shared with `scene-lights-ubo.ts`. */
export function _lightCookieUboIndex(lights: readonly LightBase[], light: LightBase): number {
    let index = 0;
    for (const entry of lights) {
        if (index >= MAX_LIGHTS) {
            break;
        }
        if (!entry._writeLightUbo) {
            continue;
        }
        if (entry === light) {
            return index;
        }
        index++;
    }
    return -1;
}

/** @internal Group active cookies by light index (insertion order within a light) and write the packed range table:
 *  one u32 per light, `first | count << 16`. Returns the cookies in packed order. */
export function _sortLightCookies<T extends { readonly light: number }>(active: readonly T[], ranges: Uint32Array, sorted: T[] = []): T[] {
    ranges.fill(0);
    for (const entry of active) {
        ranges[entry.light]! += 1 << 16;
    }
    let first = 0;
    for (let light = 0; light < ranges.length; light++) {
        const count = ranges[light]! >>> 16;
        if (count) {
            ranges[light] = (count << 16) | first;
            first += count;
        }
    }
    sorted.length = active.length;
    for (const entry of active) {
        const range = ranges[entry.light]!;
        sorted[range & 65535] = entry;
        // Use the range start as a bucket write cursor, then restore it below.
        ranges[entry.light] = range + 1;
    }
    for (let light = 0; light < ranges.length; light++) {
        const range = ranges[light]!;
        const count = range >>> 16;
        ranges[light] = range - count;
    }
    return sorted;
}

/** @internal Effective layer key: identical sources share one texture-array layer. */
export function _lightCookieLayerMatches(layer: Pick<CookieLayer, "texture" | "backing" | "rect" | "gamma" | "invertY">, cookie: LightCookie, gamma: boolean): boolean {
    const rect = cookie.uvRect;
    const cached = layer.rect;
    return (
        layer.texture === cookie.texture &&
        layer.backing === cookie.texture.texture &&
        layer.gamma === gamma &&
        layer.invertY === !!cookie.texture.invertY &&
        cached[0] === rect[0] &&
        cached[1] === rect[1] &&
        cached[2] === rect[2] &&
        cached[3] === rect[3]
    );
}

function layerKey(rect: readonly number[], gamma: boolean, invertY: boolean): string {
    return `${rect[0]},${rect[1]},${rect[2]},${rect[3]},${+gamma},${+invertY}`;
}

function effectiveGamma(cookie: LightCookie): boolean {
    return cookie.gammaSpace && !cookie.texture.texture.format.endsWith("-srgb");
}

function geometryChanged(entry: ActiveCookie): boolean {
    const { cookie, values } = entry;
    return (
        values[0] !== cookie.position[0] ||
        values[1] !== cookie.position[1] ||
        values[2] !== cookie.position[2] ||
        values[3] !== cookie.right[0] ||
        values[4] !== cookie.right[1] ||
        values[5] !== cookie.right[2] ||
        values[6] !== cookie.up[0] ||
        values[7] !== cookie.up[1] ||
        values[8] !== cookie.up[2] ||
        values[9] !== cookie.color[0] ||
        values[10] !== cookie.color[1] ||
        values[11] !== cookie.color[2]
    );
}

function transformPoint(m: ArrayLike<number>, p: readonly number[], w: number, out: number[]): void {
    out[0] = m[0]! * p[0]! + m[4]! * p[1]! + m[8]! * p[2]! + m[12]! * w;
    out[1] = m[1]! * p[0]! + m[5]! * p[1]! + m[9]! * p[2]! + m[13]! * w;
    out[2] = m[2]! * p[0]! + m[6]! * p[1]! + m[10]! * p[2]! + m[14]! * w;
}

function createState(scene: SceneContext): _LightCookieSceneState {
    const engine = scene.surface.engine as EngineContext;
    const cookies: LightCookie[] = [];
    const layers: (CookieLayer | null)[] = [];
    const data = new ArrayBuffer(LIGHT_COOKIE_UBO_BYTES);
    const ranges = new Uint32Array(data, 0, LIGHT_COOKIE_MAX_LIGHTS);
    const records = new Float32Array(data, LIGHT_COOKIE_MAX_LIGHTS * 4);
    const bytes = new Uint32Array(data);
    const uploaded = new Uint32Array(bytes.length);
    const lightIndices = new Map<LightBase, number>();
    const indexedLights: LightBase[] = [];
    const active: ActiveCookie[] = [];
    const sorted: ActiveCookie[] = [];
    const entryCache = new WeakMap<LightCookie, ActiveCookie>();
    const position = [0, 0, 0];
    const right = [0, 0, 0];
    const up = [0, 0, 0];
    let device: GPUDevice | null = null;
    let uniforms: GPUBuffer | null = null;
    let array: GPUTexture | null = null;
    let arrayView: GPUTextureView | null = null;
    let sampler: GPUSampler | null = null;
    let blitPipeline: GPURenderPipeline | null = null;
    let blitParams: GPUBuffer | null = null;
    let capacity = 0;
    const retired: GPUTexture[] = [];
    let dataDirty = false;

    const destroyArray = (): void => {
        array?.destroy();
        blitParams?.destroy();
        array = arrayView = blitParams = null;
    };
    const release = (): void => {
        destroyArray();
        uniforms?.destroy();
        for (const texture of retired) {
            texture.destroy();
        }
        retired.length = 0;
        uniforms = sampler = blitPipeline = null;
        capacity = 0;
    };
    const allocate = (layerCount: number): void => {
        const gpu = engine._device;
        const size = layerCount ? LIGHT_COOKIE_RESOLUTION : 1;
        if (array) {
            retired.push(array);
        }
        blitParams?.destroy();
        capacity = Math.max(1, layerCount);
        array = gpu.createTexture({
            label: "light-cookies",
            size: { width: size, height: size, depthOrArrayLayers: capacity },
            format: "rgba8unorm-srgb",
            mipLevelCount: mipLevelCount(size, size),
            usage: TU.TEXTURE_BINDING | TU.RENDER_ATTACHMENT,
        });
        arrayView = array.createView({ dimension: "2d-array" });
        blitParams = layerCount ? gpu.createBuffer({ label: "light-cookie-blit", size: capacity * 256, usage: BU.UNIFORM | BU.COPY_DST }) : null;
        for (const layer of layers) {
            if (layer) {
                layer.copied = false;
            }
        }
        internal._generation = {};
    };
    const ensure = (): void => {
        if (device !== engine._device) {
            release();
            device = engine._device;
            uploaded.fill(0);
            dataDirty = true;
        }
        if (!uniforms) {
            uniforms = device.createBuffer({ label: "light-cookie-uniforms", size: LIGHT_COOKIE_UBO_BYTES, usage: BU.UNIFORM | BU.COPY_DST });
            sampler = getOrCreateSampler(engine, {
                minFilter: "linear",
                magFilter: "linear",
                mipmapFilter: "linear",
                addressModeU: "clamp-to-edge",
                addressModeV: "clamp-to-edge",
                maxAnisotropy: 4,
            });
            allocate(0);
        }
    };
    const copyLayer = (encoder: GPUCommandEncoder, index: number, layer: CookieLayer): void => {
        const gpu = engine._device;
        if (!blitPipeline) {
            const module = gpu.createShaderModule({ label: "light-cookie-blit", code: BLIT_WGSL });
            blitPipeline = gpu.createRenderPipeline({
                label: "light-cookie-blit",
                layout: "auto",
                vertex: { module, entryPoint: "vs" },
                fragment: { module, entryPoint: "fs", targets: [{ format: "rgba8unorm-srgb" }] },
                primitive: { topology: "triangle-list" },
            });
        }
        const params = new Float32Array([...layer.rect, layer.invertY ? 1 : 0, layer.gamma ? 1 : 0, 0, 0]);
        gpu.queue.writeBuffer(blitParams!, index * 256, params);
        const group = gpu.createBindGroup({
            layout: blitPipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: blitParams!, offset: index * 256, size: 32 } },
                { binding: 1, resource: layer.texture.view },
                { binding: 2, resource: getOrCreateSampler(engine, { minFilter: "linear", magFilter: "linear", mipmapFilter: "linear" }) },
            ],
        });
        const pass = encoder.beginRenderPass({
            label: "light-cookie-copy",
            colorAttachments: [
                {
                    view: array!.createView({ dimension: "2d", baseArrayLayer: index, arrayLayerCount: 1, baseMipLevel: 0, mipLevelCount: 1 }),
                    loadOp: "clear",
                    storeOp: "store",
                    clearValue: { r: 1, g: 1, b: 1, a: 1 },
                },
            ],
        });
        pass.setPipeline(blitPipeline);
        pass.setBindGroup(0, group);
        pass.draw(3);
        pass.end();
        recordMipmaps(engine, array!, encoder, index);
        layer.copied = true;
    };

    const syncLightIndices = (): void => {
        let lightIndex = 0;
        let changed = false;
        for (const light of scene.lights) {
            if (lightIndex >= MAX_LIGHTS) {
                break;
            }
            if (light._writeLightUbo) {
                if (indexedLights[lightIndex] !== light) {
                    indexedLights[lightIndex] = light;
                    changed = true;
                }
                lightIndex++;
            }
        }
        if (changed || indexedLights.length !== lightIndex) {
            indexedLights.length = lightIndex;
            lightIndices.clear();
            for (let index = 0; index < lightIndex; index++) {
                const light = indexedLights[index]!;
                if (!lightIndices.has(light)) {
                    lightIndices.set(light, index);
                }
            }
        }
    };

    const rebuildLayout = (): void => {
        const byTexture = new Map<Texture2D, Map<string, number>>();
        for (let index = 0; index < layers.length; index++) {
            const layer = layers[index];
            if (!layer) {
                continue;
            }
            layer.used = false;
            if (layer.backing !== layer.texture.texture) {
                continue;
            }
            let slots = byTexture.get(layer.texture);
            if (!slots) {
                byTexture.set(layer.texture, (slots = new Map()));
            }
            slots.set(layerKey(layer.rect, layer.gamma, layer.invertY), index);
        }
        active.length = 0;
        for (const cookie of cookies) {
            const light = lightIndices.get(cookie.light);
            if (light === undefined) {
                continue;
            }
            let entry = entryCache.get(cookie);
            if (!entry) {
                entry = { cookie, light, layer: -1, packedIndex: -1, values: new Float64Array(12), parent: null, parentVersion: undefined };
                entryCache.set(cookie, entry);
            }
            entry.light = light;
            entry.packedIndex = -1;
            entry.layer = byTexture.get(cookie.texture)?.get(layerKey(cookie.uvRect, effectiveGamma(cookie), !!cookie.texture.invertY)) ?? -1;
            if (entry.layer >= 0) {
                layers[entry.layer]!.used = true;
            }
            active.push(entry);
        }
        // Second pass: sources without a live layer take a free or stale slot, after every live layer was claimed.
        let free = 0;
        for (const entry of active) {
            if (entry.layer >= 0) {
                continue;
            }
            const cookie = entry.cookie;
            const texture = cookie.texture;
            const gamma = effectiveGamma(cookie);
            const invertY = !!texture.invertY;
            const key = layerKey(cookie.uvRect, gamma, invertY);
            let slots = byTexture.get(texture);
            if (!slots) {
                byTexture.set(texture, (slots = new Map()));
            }
            let layer = slots.get(key) ?? -1;
            if (layer < 0) {
                while (layers[free]?.used) {
                    free++;
                }
                layer = free++;
                layers[layer] = { texture, backing: texture.texture, rect: [...cookie.uvRect], gamma, invertY, used: true, copied: false };
                slots.set(key, layer);
            }
            entry.layer = layer;
        }
        for (let index = 0; index < layers.length; index++) {
            if (layers[index] && !layers[index]!.used) {
                layers[index] = null;
            }
        }
        while (layers.length && !layers[layers.length - 1]) {
            layers.pop();
        }
        records.fill(0, active.length * LIGHT_COOKIE_FLOATS, sorted.length * LIGHT_COOKIE_FLOATS);
        _sortLightCookies(active, ranges, sorted);
        dataDirty = true;
    };

    const update = (): void => {
        ensure();
        for (const texture of retired) {
            texture.destroy();
        }
        retired.length = 0;
        syncLightIndices();
        let count = 0;
        let layoutChanged = false;
        for (const cookie of cookies) {
            _validateLightCookie(cookie);
            const light = lightIndices.get(cookie.light);
            if (light === undefined) {
                continue;
            }
            if (light >= LIGHT_COOKIE_MAX_LIGHTS) {
                throw new RangeError(`Light cookies require their light among the first ${LIGHT_COOKIE_MAX_LIGHTS} scene lights.`);
            }
            const prior = active[count++];
            if (!layoutChanged && (prior?.cookie !== cookie || prior.light !== light || !_lightCookieLayerMatches(layers[prior.layer]!, cookie, effectiveGamma(cookie)))) {
                layoutChanged = true;
            }
        }
        layoutChanged ||= count !== active.length;
        if (layoutChanged) {
            rebuildLayout();
        }
        if (layers.length > capacity || (layers.length && capacity && array!.width === 1)) {
            allocate(2 ** Math.ceil(Math.log2(layers.length)));
            bumpVisibilityEpoch();
        }
        let copied = false;
        for (let index = 0; index < layers.length; index++) {
            const layer = layers[index];
            if (layer && !layer.copied) {
                copyLayer(engine._currentEncoder, index, layer);
                copied = true;
            }
        }
        if (copied || layoutChanged) {
            internal._structure++;
        }
        for (let index = 0; index < sorted.length; index++) {
            const entry = sorted[index]!;
            const { cookie, layer, values } = entry;
            const parent = cookie.parent;
            const version = parent?.worldMatrixVersion;
            if (entry.packedIndex === index && entry.parent === parent && entry.parentVersion === version && !geometryChanged(entry)) {
                continue;
            }
            if (parent) {
                const m = parent.worldMatrix;
                transformPoint(m, cookie.position, 1, position);
                transformPoint(m, cookie.right, 0, right);
                transformPoint(m, cookie.up, 0, up);
            }
            _packLightCookie(
                records,
                index * LIGHT_COOKIE_FLOATS,
                parent ? position : cookie.position,
                parent ? right : cookie.right,
                parent ? up : cookie.up,
                cookie.color,
                layer
            );
            entry.parent = parent;
            entry.parentVersion = version;
            entry.packedIndex = index;
            values.set(cookie.position, 0);
            values.set(cookie.right, 3);
            values.set(cookie.up, 6);
            values.set(cookie.color, 9);
            dataDirty = true;
        }
        if (dataDirty) {
            for (let index = 0; index < bytes.length; index++) {
                if (bytes[index] !== uploaded[index]) {
                    engine._device.queue.writeBuffer(uniforms!, 0, data);
                    uploaded.set(bytes);
                    internal._data++;
                    break;
                }
            }
            dataDirty = false;
        }
    };

    const fragment: ShaderFragment = {
        _id: "light-cookie",
        _bindings: [
            { _name: "lightCookies", _type: { _kind: "uniform-buffer" }, _visibility: SS.FRAGMENT },
            { _name: "lightCookieTexture", _type: { _kind: "texture", _textureType: "texture_2d_array<f32>" }, _visibility: SS.FRAGMENT },
            { _name: "lightCookieSampler", _type: { _kind: "sampler", _samplerType: "sampler" }, _visibility: SS.FRAGMENT },
        ],
        _helperFunctions: lightCookieSurfaceWgsl(),
        // Derivatives are taken once at the top of main, in uniform control flow.
        _fragmentSlots: { SV: wgsl`let lightCookieDx=dpdx(input.worldPos);let lightCookieDy=dpdy(input.worldPos);` },
        _pc: (composed) => ({ ...composed, _fragmentWGSL: wgsl`${patchLightCookiePbrWgsl(composed._fragmentWGSL)}` }),
    };
    const entries = (binding: number): GPUBindGroupEntry[] => {
        ensure();
        return [
            { binding, resource: { buffer: uniforms! } },
            { binding: binding + 1, resource: arrayView! },
            { binding: binding + 2, resource: sampler! },
        ];
    };
    const extension: _PbrTaskContributor = {
        id: "light-cookie",
        phase: "fragment",
        frag: () => fragment,
        _prepareBindGroup(): object {
            ensure();
            return internal._generation;
        },
        bind(_context, bindEntries, binding) {
            bindEntries.push(...entries(binding));
            return binding + 3;
        },
    };

    const internal = {
        cookies,
        _data: 0,
        _structure: 0,
        _generation: {} as object,
        _lightIndex(light: LightBase): number {
            const index = _lightCookieUboIndex(scene.lights, light);
            return index < 0 ? LIGHT_COOKIE_MAX_LIGHTS : index;
        },
        _fog(binding: number, group = 0): _LightCookieFogBindings {
            return {
                shader: lightCookieFogWgsl(binding, group),
                layoutEntries: [
                    { binding, visibility: SS.COMPUTE, buffer: { type: "uniform", minBindingSize: LIGHT_COOKIE_UBO_BYTES } },
                    { binding: binding + 1, visibility: SS.COMPUTE, texture: { sampleType: "float", viewDimension: "2d-array" } },
                    { binding: binding + 2, visibility: SS.COMPUTE, sampler: { type: "filtering" } },
                ],
                bindGroupEntries: () => entries(binding),
            };
        },
    };
    const state: _LightCookieSceneState = internal;
    _addPbrTaskExtension(scene, extension, false);
    onBeforeRender(scene, update);
    scene._disposables.push(() => {
        release();
        _removePbrTaskExtension(scene, extension);
        if (scene._lightCookies === state) {
            scene._lightCookies = undefined;
        }
    });
    return state;
}

/** Add a cookie to `light`: the light crossing the rectangle described by `options` is tinted by the texture.
 *  Cookies tint PBR direct lighting and the volumetric fog lights selected with `enableVolumetricFogLights`.
 *  The first cookie of a scene must be enabled before `registerScene`; later cookies may be added at any time.
 *  @returns The cookie, as mutable plain data. Remove it with {@link disableLightCookie}. */
export function enableLightCookie(scene: SceneContext, light: LightCookieLight, options: LightCookieOptions): LightCookie {
    _validateLightCookieLight(light);
    let state = scene._lightCookies;
    if (!state) {
        if (scene._built) {
            throw new Error("Enable the first light cookie before registerScene(); later cookies may be added at any time.");
        }
        if ((scene.surface.engine as EngineContext).useFloatingOrigin) {
            throw new Error("Light cookies do not support floating-origin engines.");
        }
    }
    if (!scene.lights.includes(light)) {
        throw new Error("A light cookie requires a light that was added to the scene.");
    }
    if ((state?.cookies.length ?? 0) >= LIGHT_COOKIE_MAX) {
        throw new RangeError(`A scene supports at most ${LIGHT_COOKIE_MAX} light cookies.`);
    }
    const cookie: LightCookie = {
        light,
        texture: options.texture,
        position: [...options.position] as [number, number, number],
        right: [...options.right] as [number, number, number],
        up: [...options.up] as [number, number, number],
        uvRect: [...(options.uvRect ?? [0, 0, 1, 1])] as [number, number, number, number],
        color: [...(options.color ?? [1, 1, 1])] as [number, number, number],
        parent: options.parent ?? null,
        gammaSpace: options.gammaSpace ?? true,
    };
    _validateLightCookie(cookie);
    _packLightCookie(new Float32Array(LIGHT_COOKIE_FLOATS), 0, cookie.position, cookie.right, cookie.up, cookie.color, 0);
    state ??= scene._lightCookies = createState(scene);
    state.cookies.push(cookie);
    (state as { _structure: number })._structure++;
    return cookie;
}

/** Remove a cookie previously returned by {@link enableLightCookie} for this scene. */
export function disableLightCookie(scene: SceneContext, cookie: LightCookie): void {
    const cookies = scene._lightCookies?.cookies;
    const index = cookies?.indexOf(cookie) ?? -1;
    if (index < 0) {
        throw new Error("This light cookie is not enabled on the scene.");
    }
    cookies!.splice(index, 1);
    (scene._lightCookies as { _structure: number })._structure++;
}
