/**
 * PCF Shadow Generator for point lights — omnidirectional shadows from six cube faces.
 *
 * Pipeline (only when the casters, the light or the floating-origin offset change):
 *   1. Render the shadow casters six times, once per cube face (+X, −X, +Y, −Y, +Z, −Z), into the layers of one
 *      depth-only `depth32float` array texture, through the same no-colour material views as spot PCF.
 *   2. Receivers pick the face of their light-to-fragment direction and filter it with hardware comparison taps:
 *      `filteringQuality` selects one tap (2×2 PCF, fastest), PCF3 (4 taps) or the PCF5 kernel (9 taps, default) of the
 *      spot and directional PCF receivers.
 *
 * Each face's field of view is slightly wider than 90° (a guard band of 1 to 3 texels, the kernel's reach), so the PCF
 * footprint of a fragment on a face boundary stays in that face's layer: no tap crosses a cube seam, and the depth
 * reference is always the face's own projected depth.
 *
 * Babylon.js renders point-light shadows into a colour cube map of normalized light distances and has no PCF for them
 * (`usePercentageCloserFiltering` falls back to 4-tap Poisson sampling). This generator produces the same occlusion with
 * hardware depth comparison, smoother PCF edges and no colour attachment.
 *
 * Opt-in: creating a generator attaches the omni receiver algorithm to it (`_receiverAlgorithm`) and installs the shared
 * receiver resolvers of the Standard/PBR builder and the Node emitter. Scenes that never import this factory carry none
 * of this code.
 */

import { F32 } from "../engine/typed-arrays.js";
import { TU } from "../engine/gpu-flags.js";
import { _rightHanded } from "#coordinate-system";
import type { PointLight } from "../light/point-light.js";
import type { EngineContext } from "../engine/engine.js";
import type { ShadowGenerator } from "./shadow-generator.js";
import type { ShadowAlgorithm, ShadowLightSlot } from "../shader/fragments/shadow-algorithms.js";
import { createSharedShadowUBO, createShadowParamsUBO } from "./shadow-base.js";
import { preloadPcfShadowTaskState } from "./pcf-shadow-task-hooks.js";
import { ensureOmniShadowTaskState, OMNI_FACE_COUNT, renderOmniShadowMap, type OmniProjection, type OmniTaskState } from "./omni-shadow-task-hooks.js";
import { _installShadowReceiverAlgorithm } from "../shader/fragments/shadow-fragment-builder.js";
import { _installNodeShadowReceiverAlgorithm } from "../material/node/node-shadow-emitter.js";
import { OMNI_FACE_BASES, OMNI_KERNEL_SIZES, omniShadowAlgorithm } from "../shader/fragments/shadow-fragment-omni.js";

/** Receivers of a slot use its generator's own algorithm: the same resolver as every opt-in receiver override. */
function resolveReceiverAlgorithm(slot: ShadowLightSlot): ShadowAlgorithm | undefined {
    return (slot as { gen?: ShadowGenerator }).gen?._receiverAlgorithm;
}

/** Configuration for a point-light PCF shadow generator: per-face map size, depth bias, darkness, and projection near/far planes. */
export interface PcfPointLightShadowGeneratorConfig {
    /** Size in texels of each of the six cube-face shadow maps. Default 512. */
    mapSize?: number;
    /** Depth bias, in the same units as the spot-light PCF bias. Default 0.00005. */
    bias?: number;
    /** Shadow darkness: 0 is fully dark, 1 is unshadowed. Default 0. */
    darkness?: number;
    /** Shadow filtering: "low" takes one hardware 2×2 PCF tap (fastest, hardest edges), "medium" 4 taps over a 3×3
     *  kernel, "high" 9 taps over a 5×5 kernel (softest edges, same filter as the spot and directional PCF generators).
     *  Like Babylon.js's `filteringQuality`. Default "high". */
    filteringQuality?: "low" | "medium" | "high";
    /** Near plane of the face projections. Casters closer to the light than this cast no shadow. Default 1. */
    near?: number;
    /** Far plane of the face projections. Default: the light's range, or 10000 when the range is unbounded. */
    far?: number;
    /** Force the shadow map to be regenerated every frame. Default false. */
    forceRefreshEveryFrame?: boolean;
}

/** @internal Write the receiver light matrix and the six face views and view-projections of a point light.
 *
 *  `(lx, ly, lz)` is the light position, already floating-origin relative. The receiver light matrix maps a world
 *  position `P` to `Sz·(P − L)`, where `Sz` is the right-handed build's Z mirror (identity when left-handed). Face `i`
 *  views that same vector through the `[right, up, forward]` basis of `OMNI_FACE_BASES[i]`, then projects it with a
 *  square perspective of focal length `focal` (`1 / tan(fov / 2)`) and WebGPU [0, 1] depth over `[near, far]`. The
 *  caster projections are unbiased, so every face keeps its full depth range: the bias is applied on the comparison
 *  side, through the receiver's depth coefficients (see `createPcfPointLightShadowGenerator`). */
export function _writePointLightShadowMatrices(
    lightMatrix: Float32Array,
    views: readonly Float32Array[],
    viewProjs: readonly Float32Array[],
    lx: number,
    ly: number,
    lz: number,
    near: number,
    far: number,
    focal: number
): void {
    // A right-handed engine renders the Z-mirrored world (61-right-handed-system.md). Mirroring Z before the face bases
    // makes the face views mirror like the camera view, so casters keep the colour pass's winding, and receivers look up
    // the same mirrored direction.
    const sz = _rightHanded ? -1 : 1;
    lightMatrix.fill(0);
    lightMatrix[0] = 1;
    lightMatrix[5] = 1;
    lightMatrix[10] = sz;
    lightMatrix[12] = -lx;
    lightMatrix[13] = -ly;
    lightMatrix[14] = -sz * lz;
    lightMatrix[15] = 1;
    const depthScale = far / (far - near);
    const depthOffset = (-far * near) / (far - near);
    for (let face = 0; face < OMNI_FACE_COUNT; face++) {
        const basis = OMNI_FACE_BASES[face]!;
        const view = views[face]!;
        const viewProj = viewProjs[face]!;
        for (let row = 0; row < 3; row++) {
            const axis = basis[row]!;
            const ax = axis[0]!;
            const ay = axis[1]!;
            const az = axis[2]! * sz;
            view[row] = ax;
            view[4 + row] = ay;
            view[8 + row] = az;
            view[12 + row] = -(ax * lx + ay * ly + az * lz);
        }
        view[3] = 0;
        view[7] = 0;
        view[11] = 0;
        view[15] = 1;
        for (let column = 0; column < 16; column += 4) {
            const z = view[column + 2]!;
            viewProj[column] = focal * view[column]!;
            viewProj[column + 1] = focal * view[column + 1]!;
            viewProj[column + 2] = depthScale * z + depthOffset * view[column + 3]!;
            viewProj[column + 3] = z;
        }
    }
}

/**
 * Creates a PCF (percentage-closer filtering) shadow generator for a point light: omnidirectional shadows rendered into
 * six cube faces and filtered with one tap, PCF3 or the PCF5 kernel of the spot-light generator (`filteringQuality`).
 * @param engine - The engine providing the GPU device.
 * @param light - The point light that casts the shadows.
 * @param cfg - Optional shadow-map and projection configuration.
 * @returns A `ShadowGenerator` to assign to `light.shadowGenerator`.
 */
export function createPcfPointLightShadowGenerator(engine: EngineContext, light: PointLight, cfg: PcfPointLightShadowGeneratorConfig = {}): ShadowGenerator {
    _installShadowReceiverAlgorithm(resolveReceiverAlgorithm);
    _installNodeShadowReceiverAlgorithm(resolveReceiverAlgorithm);
    const device = engine._device;
    const mapSize = cfg.mapSize ?? 512;
    const bias = cfg.bias ?? 0.00005;
    const darkness = cfg.darkness ?? 0;
    const near = cfg.near ?? 1;
    const far = cfg.far ?? (light.range === Number.MAX_VALUE ? 10000 : light.range);
    const kernelSize = OMNI_KERNEL_SIZES[cfg.filteringQuality ?? "high"];
    // Guard band: the kernel's reach beyond a boundary fragment's texel (0.5, 1.83 or 2.75 texels for 1, 3 or 5), rounded up.
    const focal = (mapSize - (kernelSize + 1)) / mapSize;

    const _lightMatrix = new F32(16);
    const _shadowsInfo = new F32([darkness, mapSize, kernelSize, 0.5 * focal]);
    // The receiver compares its face depth minus the bias (half the clip-space bias, like the spot-light PCF bias, which
    // adds it to the caster depth instead): adding it to the caster projection would move its far plane inwards.
    const _depthValues = new F32([far / (far - near) - bias * 0.5, (-far * near) / (far - near)]);
    const { ubo: _shadowUBO } = createSharedShadowUBO(engine, _lightMatrix, _depthValues, _shadowsInfo);

    const sg: ShadowGenerator = {
        _shadowType: "omni",
        _receiverAlgorithm: omniShadowAlgorithm,
        _light: light,
        _depthTexture: device.createTexture({
            size: { width: mapSize, height: mapSize, depthOrArrayLayers: OMNI_FACE_COUNT },
            format: "depth32float",
            usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING,
        }),
        _depthSampler: device.createSampler({
            compare: "less",
            magFilter: "linear",
            minFilter: "linear",
        }),
        _lightMatrix,
        _shadowsInfo,
        _depthValues,
        _shadowParamsUBO: createShadowParamsUBO(engine, bias, 1 / mapSize),
        _shadowUBO,
        _config: {
            _mapSize: mapSize,
            _bias: bias,
            _forceRefreshEveryFrame: cfg.forceRefreshEveryFrame ?? false,
        },
        _version: 0,
    };
    const projection: OmniProjection = {
        _near: near,
        _far: far,
        _fov: 2 * Math.atan(1 / focal),
        _write(state, offX, offY, offZ) {
            const world = light.worldMatrix;
            _writePointLightShadowMatrices(sg._lightMatrix, state._faceViews, state._faceViewProjs, world[12]! - offX, world[13]! - offY, world[14]! - offZ, near, far, focal);
        },
    };
    sg._preloadShadowTask = preloadPcfShadowTaskState;
    sg._ensureShadowTaskState = (engine, scene, casterMeshes) => {
        const state = ensureOmniShadowTaskState(engine, scene, sg, casterMeshes, sg._shadowTaskState ?? null);
        sg._shadowTaskState = state;
        return state;
    };
    sg._renderShadowMap = (engine, state) => renderOmniShadowMap(engine, sg, state as OmniTaskState, projection);
    return sg;
}
