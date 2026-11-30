/**
 * Exponential Shadow Map (ESM) generator resource setup.
 *
 * This module creates the directional shadow resources and owns the internal
 * task hooks used by frame-graph/shadow-task.ts.
 */

import { F32 } from "../engine/typed-arrays.js";
import { retireGpuResources } from "../engine/gpu-resource-retirement.js";
import { TU, SS } from "../engine/gpu-flags.js";
import type { Camera } from "../camera/camera.js";
import type { EngineContext } from "../engine/engine.js";
import type { DirectionalLight } from "../light/directional-light.js";
import type { Material, MaterialView } from "../material/material.js";
import type { Mesh } from "../mesh/mesh.js";
import { createUniformBuffer } from "../resource/uniform-buffer.js";
import { getBilinearSampler } from "../resource/samplers.js";
import type { SceneContext } from "../scene/scene-core.js";
import { addMeshToTask, createRenderTask, type RenderTask } from "../frame-graph/render-task.js";
import {
    casterVersionSum,
    computeDirectionalLightMatrix,
    preloadDirectionalShadowBounds,
    prepareDirectionalShadowBounds,
    createSharedShadowUBO,
    createShadowCamera,
    createShadowParamsUBO,
    createShadowRenderTarget,
    updateShadowCameraBase,
    writeShadowUboFields,
} from "./shadow-base.js";
import type { ShadowGenerator, ShadowTaskInternalState } from "./shadow-generator.js";
import { _preloadRegisteredShadowCasters } from "../frame-graph/shadow-inputs.js";
import blurVertSrc from "../../shaders/shadow-blur.vertex.wgsl?raw";
import { wgsl } from "../shader/wgsl.js";

export interface EsmLightMatrix {
    /** @internal */
    _view: Float32Array;
    /** @internal */
    _viewProj: Float32Array;
    /** @internal */
    _near: number;
    /** @internal */
    _far: number;
}

export interface EsmShadowTaskResources {
    /** @internal */
    _esmTexture: GPUTexture;
    /** @internal */
    _depthBuffer: GPUTexture;
    /** @internal */
    _blurTexH: GPUTexture;
    /** @internal */
    _blurPipeline: GPURenderPipeline;
    /** @internal */
    _blurHBG: GPUBindGroup;
    /** @internal */
    _blurVBG: GPUBindGroup;
    /** @internal */
    _shadowUboData: Float32Array;
    /** @internal Blur kernel width retained for loss-only shadow reconstruction. */
    _blurKernel: number;
    /**
     * @internal Blur downscale factor retained for loss-only shadow reconstruction.
     *
     * Retained rather than re-derived as `mapSize / _blurTexH.width`: `blurSize` is
     * `mapSize / blurScale`, which is not integral for every scale, so the round-trip through a
     * texture dimension cannot recover the caller's original value.
     */
    _blurScale: number;
}

interface EsmShadowGenerator extends ShadowGenerator {
    _esmResources?: EsmShadowTaskResources;
}

/** Configuration for a directional-light ESM shadow generator: map size, depth scale, blur kernel, darkness, and ortho projection bounds. */
export interface EsmDirectionalShadowGeneratorConfig {
    mapSize?: number;
    depthScale?: number;
    bias?: number;
    /** Kernel blur sample region in pixels. Matches Babylon.js ShadowGenerator.blurKernel. Default 1. */
    blurKernel?: number;
    blurScale?: number;
    darkness?: number;
    frustumEdgeFalloff?: number;
    /** Ortho projection min Z — typically camera.nearPlane. Default 1. */
    orthoMinZ?: number;
    /** Ortho projection max Z — typically camera.farPlane. Default 10000. */
    orthoMaxZ?: number;
    /** Force the shadow map to be regenerated every frame. Default false. */
    forceRefreshEveryFrame?: boolean;
}

interface EsmTaskState extends ShadowTaskInternalState {
    _task: RenderTask;
    _camera: Camera;
    _lastCasterVersion: number;
    _lastLightVersion: number;
    /** @internal Floating-origin offset version (active camera worldMatrixVersion) at last shadow-map render; -1 when never rendered. */
    _lastFoVersion: number;
    /** @internal Floating-origin camera at last shadow-map render. A replacement camera can report the same version. */
    _lastFoCamera?: Camera | null;
    _casterMeshes: readonly Mesh[];
    /** @internal Owning scene — used to read the live floating-origin offset (camera world position). */
    _scene: SceneContext;
    /** @internal Four entries per caster mesh: its material, the terminal material it casts through, that terminal's
     *  generation and its render features, as they were when the view was built. */
    _casterSignature: unknown[];
}

type StandardEsmFactory = typeof import("../material/standard/esm-shadow-view.js").createStandardEsmShadowMaterialView;
type PbrEsmFactory = typeof import("../material/pbr/esm-shadow-view.js").createPbrEsmShadowMaterialView;
type NodeEsmFactory = typeof import("../material/node/esm-shadow-view.js").createNodeEsmShadowMaterialView;

let createStandardEsmShadowMaterialView: StandardEsmFactory;
let createPbrEsmShadowMaterialView: PbrEsmFactory;
let createNodeEsmShadowMaterialView: NodeEsmFactory;

/**
 * @internal
 *
 * Intentionally NOT `_`-prefixed. `shadow-recovery.ts` reaches these through a dynamic-import
 * namespace object, and the scene bundler's Terser property mangler (`/^_[a-z]/`, see
 * scripts/bundle-scenes-core.ts) rewrites the namespace *property access* but not the `export`
 * *binding*. The two desynchronize and recovery dies with "t is not a function" in minified
 * builds only. Same hazard previously hit `_runDeviceLostRecovery`; do not re-add the underscore.
 */
export function setEsmShadowTaskResources(sg: ShadowGenerator, resources: EsmShadowTaskResources): void {
    (sg as EsmShadowGenerator)._esmResources = resources;
}

/** @internal See {@link setEsmShadowTaskResources} for why this is not `_`-prefixed. */
export function getEsmShadowTaskResources(sg: ShadowGenerator): EsmShadowTaskResources | null {
    return (sg as EsmShadowGenerator)._esmResources ?? null;
}

async function preloadEsmShadowTaskState(casterMeshes: readonly Mesh[]): Promise<void> {
    const loads: Promise<void>[] = [preloadDirectionalShadowBounds(casterMeshes)];
    let needsStandard = false;
    let needsPbr = false;
    let needsNode = false;
    for (const mesh of casterMeshes) {
        // The family of the material the caster casts through, which an override can change.
        const family = mesh.material ? casterTerminal(mesh.material)._buildGroup._materialFamily : undefined;
        needsStandard ||= family === "standard";
        needsPbr ||= family === "pbr";
        needsNode ||= family === "node";
    }
    if (needsStandard && !createStandardEsmShadowMaterialView) {
        loads.push(
            import("../material/standard/esm-shadow-view.js").then((module) => {
                createStandardEsmShadowMaterialView = module.createStandardEsmShadowMaterialView;
            })
        );
    }
    if (needsPbr && !createPbrEsmShadowMaterialView) {
        loads.push(
            import("../material/pbr/esm-shadow-view.js").then((module) => {
                createPbrEsmShadowMaterialView = module.createPbrEsmShadowMaterialView;
            })
        );
    }
    if (needsNode && !createNodeEsmShadowMaterialView) {
        loads.push(
            import("../material/node/esm-shadow-view.js").then((module) => {
                createNodeEsmShadowMaterialView = module.createNodeEsmShadowMaterialView;
            })
        );
    }
    await Promise.all(loads);
}

/** The material a caster casts through: the end of its `setShadowCasterMaterial` chain. */
function casterTerminal(material: Material): Material {
    while (material._shadowCasterMaterial) {
        material = material._shadowCasterMaterial;
    }
    return material;
}

/** Whether a caster was given another material or override, or its terminal material was rebuilt or gained render
 *  features, since its view was built, so the task must be rebuilt. Features that were dropped and not recomputed yet do
 *  not count: a view built now would read none of them. A terminal whose ESM view factory is not imported yet is not
 *  rebuilt now: the registered set is re-supplied instead, which parks the generator while the factory imports, as for a
 *  new caster array. */
function casterMaterialsChanged(sg: ShadowGenerator, state: EsmTaskState, casterMeshes: readonly Mesh[]): boolean {
    const signature = state._casterSignature;
    for (let i = 0; i < casterMeshes.length; i++) {
        const material = casterMeshes[i]!.material;
        const terminal = material && casterTerminal(material);
        const features = terminal?._renderFeatures;
        if (signature[i * 4] !== material || signature[i * 4 + 1] !== terminal || signature[i * 4 + 2] !== terminal?._csmGen || (features && signature[i * 4 + 3] !== features)) {
            const family = terminal?._buildGroup._materialFamily;
            if (
                family === "standard"
                    ? !createStandardEsmShadowMaterialView
                    : family === "pbr"
                      ? !createPbrEsmShadowMaterialView
                      : family === "node" && !createNodeEsmShadowMaterialView
            ) {
                _preloadRegisteredShadowCasters(sg);
                return false;
            }
            return true;
        }
    }
    return false;
}
function nearestBestKernel(idealKernel: number): number {
    const v = Math.round(Math.max(idealKernel, 1));
    // Paired-tap kernels are 4k+1; equidistant candidates prefer the smaller kernel.
    return Math.max(Math.floor(v / 4) * 4 + 1, 3);
}

function gaussianWeight(x: number): number {
    const sigma = 1 / 3;
    return Math.exp(-((x * x) / (2 * sigma * sigma))) / (Math.sqrt(2 * Math.PI) * sigma);
}

function createKernelBlurSamples(idealKernel: number): { offsets: number[]; weights: number[] } {
    const n = nearestBestKernel(idealKernel);
    const centerIndex = (n - 1) / 2;
    const offsets: number[] = [];
    const weights: number[] = [];
    let totalWeight = 0;

    for (let i = 0; i < n; i++) {
        const u = i / (n - 1);
        const weight = gaussianWeight(u * 2.0 - 1);
        offsets[i] = i - centerIndex;
        weights[i] = weight;
        totalWeight += weight;
    }

    for (let i = 0; i < weights.length; i++) {
        weights[i] = weights[i]! / totalWeight;
    }

    const linearOffsets: number[] = [];
    const linearWeights: number[] = [];
    for (let i = 0; i <= centerIndex; i += 2) {
        const j = Math.min(i + 1, Math.floor(centerIndex));
        if (i === j) {
            linearOffsets.push(offsets[i]!);
            linearWeights.push(weights[i]!);
            continue;
        }

        const sharedCell = j === centerIndex;
        const weightLinear = weights[i]! + weights[j]! * (sharedCell ? 0.5 : 1);
        const offsetLinear = offsets[i]! + 1 / (1 + weights[i]! / weights[j]!);
        if (offsetLinear === 0) {
            linearOffsets.push(offsets[i]!, offsets[i + 1]!);
            linearWeights.push(weights[i]!, weights[i + 1]!);
        } else {
            linearOffsets.push(offsetLinear, -offsetLinear);
            linearWeights.push(weightLinear, weightLinear);
        }
    }

    return { offsets: linearOffsets, weights: linearWeights };
}

function wgslFloat(value: number): string {
    const n = Object.is(value, -0) ? 0 : value;
    let s = n.toPrecision(10);
    if (!/[.eE]/.test(s)) {
        s += ".0";
    }
    return s;
}

function createShadowBlurFragmentWGSL(blurKernel: number): string {
    const { offsets, weights } = createKernelBlurSamples(blurKernel);
    const count = offsets.length;
    return wgsl`struct BlurParams{delta:vec2<f32>,_pad:vec2<f32>,};@group(0) @binding(0) var<uniform> params:BlurParams;@group(0) @binding(1) var srcTex:texture_2d<f32>;@group(0) @binding(2) var srcSampler:sampler;const OFFSETS=array<f32,${count}>(${offsets.map(wgslFloat).join(",")});const WEIGHTS=array<f32,${count}>(${weights.map(wgslFloat).join(",")});@fragment fn main(@location(0) sampleCenter:vec2<f32>)->@location(0) vec4<f32>{var blend=vec4<f32>(0.0);for(var i=0u;i<${count}u;i=i+1u){blend+=textureSample(srcTex,srcSampler,sampleCenter+params.delta*OFFSETS[i])*WEIGHTS[i];}return blend;}`;
}

/** @internal Exported for the shadow-task lifetime tests; reached at runtime through `sg._ensureShadowTaskState`. */
export function ensureEsmShadowTaskState(
    engine: EngineContext,
    scene: SceneContext,
    sg: ShadowGenerator,
    casterMeshes: readonly Mesh[],
    existingState: ShadowTaskInternalState | null
): EsmTaskState {
    const existing = existingState as EsmTaskState | null;
    if (existing) {
        if (existing._casterMeshes === casterMeshes && !casterMaterialsChanged(sg, existing, casterMeshes)) {
            return existing;
        }
        // Same lifetime rule as the PCF and CSM hooks: the frame being recorded may still reference the
        // old task's buffers, so retire them behind the queue fence instead of destroying them here.
        retireGpuResources(engine, existing._task.dispose);
    }
    const resources = getEsmShadowTaskResources(sg);
    if (!resources) {
        throw new Error("ShadowTask: missing ESM metadata.");
    }
    const materialViews = new Map<Material, MaterialView>();
    const camera = createShadowCamera(sg);
    const taskState: EsmTaskState = {
        _task: createRenderTask(
            {
                name: "esm",
                rt: createShadowRenderTarget(sg, resources._esmTexture, resources._depthBuffer),
                clr: true,
                clrColor: { r: 0, g: 0, b: 0, a: 0 },
                cam: camera,
                // The render list is the caster set only: with no casters the scene must not be mirrored into the
                // map, or every mesh — receivers included — would cast (see the CSM hooks).
                autoMirror: false,
                _skipClusteredLights: true,
            },
            engine,
            scene
        ),
        _camera: camera,
        _lastCasterVersion: -1,
        _lastLightVersion: -1,
        _lastFoVersion: -1,
        _casterMeshes: casterMeshes,
        _scene: scene,
        _casterSignature: [],
    };

    for (const mesh of casterMeshes) {
        const material = mesh.material;
        if (material) {
            addMeshToTask(taskState._task, mesh, { material: getEsmShadowView(material, materialViews, sg._shadowParamsUBO) });
        }
        // After the view exists: building it computes the terminal's render features, which the signature captures.
        const terminal = material && casterTerminal(material);
        taskState._casterSignature.push(material, terminal, terminal?._csmGen, terminal?._renderFeatures);
    }

    return taskState;
}

function renderEsmShadowMap(engine: EngineContext, sg: ShadowGenerator, state: EsmTaskState): number {
    const resources = getEsmShadowTaskResources(sg);
    if (!resources) {
        return 0;
    }
    const casterMeshes = state._casterMeshes;
    const casterVersion = casterVersionSum(casterMeshes);
    const lightVersion = sg._light._lightVersion;
    const foCam = engine.useFloatingOrigin ? state._scene.camera : null;
    const foVersion = foCam ? foCam.worldMatrixVersion : 0;
    const offX = foCam ? foCam.worldMatrix[12]! : 0;
    const offY = foCam ? foCam.worldMatrix[13]! : 0;
    const offZ = foCam ? foCam.worldMatrix[14]! : 0;
    if (
        !sg._config._forceRefreshEveryFrame &&
        casterVersion === state._lastCasterVersion &&
        lightVersion === state._lastLightVersion &&
        foVersion === state._lastFoVersion &&
        foCam === state._lastFoCamera
    ) {
        return 0;
    }

    if (!prepareDirectionalShadowBounds(sg, casterMeshes)) {
        return 0;
    }
    const matrix = computeDirectionalLightMatrix(sg._light as DirectionalLight, casterMeshes, sg._config._orthoMinZ!, sg._config._orthoMaxZ!, offX, offY, offZ);
    if (updateShadowMatrix(sg._lightMatrix, matrix._viewProj)) {
        sg._version++;
        writeShadowUboFields(resources._shadowUboData, sg);
        engine._device.queue.writeBuffer(sg._shadowUBO, 0, resources._shadowUboData as Float32Array<ArrayBuffer>);
    }
    updateShadowCamera(state, matrix);
    state._lastCasterVersion = casterVersion;
    state._lastLightVersion = lightVersion;
    state._lastFoVersion = foVersion;
    state._lastFoCamera = foCam;

    const draws = state._task.execute?.() ?? 0;
    const encoder = engine._currentEncoder;
    renderBlurPass(encoder, resources._blurPipeline, resources._blurTexH, resources._blurHBG);
    renderBlurPass(encoder, resources._blurPipeline, sg._depthTexture, resources._blurVBG);
    return draws + 2;
}

function renderBlurPass(encoder: GPUCommandEncoder, pipeline: GPURenderPipeline, target: GPUTexture, binding: GPUBindGroup): void {
    const pass = encoder.beginRenderPass({
        colorAttachments: [
            {
                view: target.createView(),
                loadOp: "clear",
                storeOp: "store",
                clearValue: { r: 0, g: 0, b: 0, a: 0 },
            },
        ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, binding);
    pass.draw(3);
    pass.end();
}

function updateShadowCamera(state: EsmTaskState, matrix: EsmLightMatrix): void {
    const camera = state._camera;
    updateShadowCameraBase(camera, camera.worldMatrixVersion + 1, matrix._near, matrix._far, matrix._view, matrix._viewProj);
}

function getEsmShadowView(material: Material, cache: Map<Material, MaterialView>, shadowParamsUBO: GPUBuffer): MaterialView {
    // A `setShadowCasterMaterial` override casts through its terminal material, as in the PCF and CSM hooks, and receive
    // materials sharing a terminal share one view.
    const terminal = casterTerminal(material);
    const cached = cache.get(terminal);
    if (cached) {
        return cached;
    }
    const family = terminal._buildGroup._materialFamily;
    let view: MaterialView;
    if (family === "standard") {
        view = createStandardEsmShadowMaterialView(terminal as Parameters<StandardEsmFactory>[0], shadowParamsUBO);
    } else if (family === "pbr") {
        view = createPbrEsmShadowMaterialView(terminal as Parameters<PbrEsmFactory>[0], shadowParamsUBO);
    } else if (family === "node") {
        view = createNodeEsmShadowMaterialView(terminal as Parameters<NodeEsmFactory>[0], shadowParamsUBO);
    }
    cache.set(terminal, view!);
    return view!;
}

function updateShadowMatrix(a: Float32Array, b: Float32Array): boolean {
    for (let i = 0; i < 16; i++) {
        if (a[i] !== b[i]) {
            a.set(b);
            return true;
        }
    }
    return false;
}

/**
 * Creates an exponential shadow map (ESM) shadow generator for a directional light,
 * including the depth, blur, and final ESM textures plus the per-frame render task hooks.
 * @param engine - The engine providing the GPU device.
 * @param _light - The directional light that casts the shadows.
 * @param cfg - Optional shadow-map, blur, and projection configuration.
 * @returns A `ShadowGenerator` wired to the directional ESM render path.
 */
export function createEsmDirectionalShadowGenerator(engine: EngineContext, _light: DirectionalLight, cfg: EsmDirectionalShadowGeneratorConfig = {}): ShadowGenerator {
    const device = engine._device;
    const mapSize = cfg.mapSize ?? 1024;
    const depthScale = cfg.depthScale ?? 50;
    const bias = cfg.bias ?? 0.00005;
    const blurKernel = cfg.blurKernel ?? 1;
    const blurScale = cfg.blurScale ?? 2;
    const darkness = cfg.darkness ?? 0;
    const frustumEdgeFalloff = cfg.frustumEdgeFalloff ?? 0;
    const orthoMinZ = cfg.orthoMinZ ?? 1;
    const orthoMaxZ = cfg.orthoMaxZ ?? 10000;
    const forceRefreshEveryFrame = cfg.forceRefreshEveryFrame ?? false;
    const blurSize = mapSize / blurScale;

    const _config: ShadowGenerator["_config"] = {
        _mapSize: mapSize,
        _bias: bias,
        _orthoMinZ: orthoMinZ,
        _orthoMaxZ: orthoMaxZ,
        _forceRefreshEveryFrame: forceRefreshEveryFrame,
    };

    const _shadowParamsUBO = createShadowParamsUBO(engine, bias, depthScale);

    const esmTexture = device.createTexture({
        size: { width: mapSize, height: mapSize },
        format: "rgba16float",
        usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING,
    });
    const depthBuf = device.createTexture({
        size: { width: mapSize, height: mapSize },
        format: "depth32float",
        usage: TU.RENDER_ATTACHMENT,
    });
    const blurTexH = device.createTexture({
        size: { width: blurSize, height: blurSize },
        format: "rgba16float",
        usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING,
    });
    const blurTexV = device.createTexture({
        size: { width: blurSize, height: blurSize },
        format: "rgba16float",
        usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING,
    });

    const blurVert = device.createShaderModule({ code: blurVertSrc });
    const blurFrag = device.createShaderModule({ code: createShadowBlurFragmentWGSL(blurKernel) });
    const blurBGL = device.createBindGroupLayout({
        entries: [
            { binding: 0, visibility: SS.VERTEX | SS.FRAGMENT, buffer: { type: "uniform" } },
            { binding: 1, visibility: SS.FRAGMENT, texture: { sampleType: "float" } },
            { binding: 2, visibility: SS.FRAGMENT, sampler: { type: "filtering" } },
        ],
    });
    const blurPipeline = device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [blurBGL] }),
        vertex: { module: blurVert, entryPoint: "main" },
        fragment: { module: blurFrag, entryPoint: "main", targets: [{ format: "rgba16float" }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
    });

    const blurSampler = getBilinearSampler(engine);
    const blurHData = new F32([1.0 / blurSize, 0, 0, 0]);
    const blurHUBO = createUniformBuffer(engine, blurHData);
    const blurHBG = device.createBindGroup({
        layout: blurBGL,
        entries: [
            { binding: 0, resource: { buffer: blurHUBO } },
            { binding: 1, resource: esmTexture.createView() },
            { binding: 2, resource: blurSampler },
        ],
    });
    const blurVData = new F32([0, 1.0 / blurSize, 0, 0]);
    const blurVUBO = createUniformBuffer(engine, blurVData);
    const blurVBG = device.createBindGroup({
        layout: blurBGL,
        entries: [
            { binding: 0, resource: { buffer: blurVUBO } },
            { binding: 1, resource: blurTexH.createView() },
            { binding: 2, resource: blurSampler },
        ],
    });

    const _lightMatrix = new F32(16);
    const _shadowsInfo = new F32([darkness, 0, depthScale, frustumEdgeFalloff]);
    const _depthValues = new F32([0, 1]);
    const { ubo: _shadowUBO, data: shadowUboData } = createSharedShadowUBO(engine, _lightMatrix, _depthValues, _shadowsInfo);
    const _depthTexture = blurTexV;
    const _depthSampler = blurSampler;

    const sg: ShadowGenerator = {
        _shadowType: "esm",
        _light,
        _depthTexture,
        _depthSampler,
        _lightMatrix,
        _shadowsInfo,
        _depthValues,
        _shadowParamsUBO,
        _shadowUBO,
        _config,
        _version: 0,
    };
    sg._preloadShadowTask = preloadEsmShadowTaskState;
    sg._ensureShadowTaskState = (engine, scene, casterMeshes) => {
        const state = ensureEsmShadowTaskState(engine, scene, sg, casterMeshes, sg._shadowTaskState ?? null);
        sg._shadowTaskState = state;
        return state;
    };
    sg._renderShadowMap = (engine, state) => {
        return renderEsmShadowMap(engine, sg, state as EsmTaskState);
    };
    setEsmShadowTaskResources(sg, {
        _esmTexture: esmTexture,
        _depthBuffer: depthBuf,
        _blurTexH: blurTexH,
        _blurPipeline: blurPipeline,
        _blurHBG: blurHBG,
        _blurVBG: blurVBG,
        _shadowUboData: shadowUboData,
        _blurKernel: blurKernel,
        _blurScale: blurScale,
    });
    return sg;
}
