import type { Camera } from "../camera/camera.js";
import { getEffectiveAspectRatio, getProjectionMatrix } from "../camera/camera.js";
import type { EngineContext } from "../engine/engine.js";
import { BU, SS } from "../engine/gpu-flags.js";
import type { DirectionalLight } from "../light/directional-light.js";
import { isPbrMaterial, isStandardMaterial } from "../material/material-guards.js";
import { writeWorldLightDirection } from "../light/light-base.js";
import { packMat4IntoF32 } from "../math/pack-mat4-into-f32.js";
import { _rightHanded } from "#coordinate-system";
import type { OpticalRgb } from "../render/volume/optical-transfer.js";
import {
    createViewVolumeGrid,
    validateViewVolumeDepthMapping,
    viewVolumeTextureBytes,
    type ViewVolumeDepthMapping,
    type ViewVolumeGrid,
} from "../render/volume/view-volume-grid.js";
import { createVolumeTexture3D, disposeVolumeTexture3D, type VolumeTexture3D } from "../render/volume/volume-texture.js";
import type { SceneContext } from "../scene/scene-core.js";
import type { Mesh } from "../mesh/mesh.js";
import { drawList, drawTaskOpaque, setTaskPassState, type RenderTaskBase } from "../frame-graph/render-task-base.js";
import { beginTaskPass } from "../frame-graph/render-task-phase-pass.js";
import {
    assertLinearImageProcessing,
    ensureLinearRenderTask,
    ensureLinearScenePresent,
    installLinearMaterialGuard,
    installLinearSplitPass,
    prepareSceneLinearPbr,
    trackSceneLinearPbr,
} from "../frame-graph/linear-scene-color.js";
import { FOG_PARAMS_FLOAT_COUNT, fogInjectWgsl, fogIntegrateWgsl, fogCompositeWgsl, type FogIntegrationMediumWgsl, type FogSamplingProfile } from "./volumetric-fog-wgsl.js";
import type { PreparedVolumetricFogShadow, VolumetricFogShadowObservation } from "./volumetric-fog-shadow.js";
import type * as FogTemporal from "./volumetric-fog-temporal.js";
import type { VolumetricFogMediumTerm } from "./volumetric-fog-medium.js";
import { volumetricFogRadianceScale } from "./volumetric-fog-radiance.js";
import type { WgslSource } from "../shader/wgsl.js";

const FOG_FAR_PARAMS_START = 56;
// FogParams.radiance.z: local density, analytic-only, or local emission without density.
type FogTransferMode = 0 | 1 | 2;

/** Distribution of fog slices in the installed axial or ray-distance coordinate. */
export type VolumetricFogDepthMapping = ViewVolumeDepthMapping;

/** An optional spatial density model. Its WGSL defines `fogDensityAt(worldPosition:vec3f)->f32`
 *  and may call the core's `fogBaseDensity(worldPosition)` or `fogBaseExtinction()`. A model with uniforms declares
 *  its own `@group(0) @binding(2) var<uniform>` in the WGSL source. */
export interface VolumetricFogDensitySource {
    readonly shader: string;
    /** Optional scalar sampling expression using worldPosition and id. Fixed with the shader. */
    readonly sampleExpression?: string;
    /** Prepare current-view source state; true means zero local extinction (independent emission and far fog still apply). */
    isEmpty?(): boolean;
    /** Number of floats in the optional binding 2 uniform; a multiple of four. */
    readonly uniformFloatCount?: number;
    /** Validate mutable inputs before each enabled frame. */
    validate?(): void;
    /** Fill the entire reusable binding 2 uniform before each enabled frame. */
    writeUniforms?(data: Float32Array): void;
    /** @internal Extra injection bindings (group 0, bindings 64 and above), fixed with the shader. */
    readonly _layoutEntries?: readonly GPUBindGroupLayoutEntry[];
    /** @internal Resources for `_layoutEntries` on the current device. */
    _bindGroupEntries?(device: GPUDevice): GPUBindGroupEntry[];
}

/** Configuration for Wronski-style frustum-aligned participating-media fog. */
export interface VolumetricFogOptions {
    density: number;
    height?: number;
    heightFalloff?: number;
    maxDensity?: number;
    albedo?: readonly [number, number, number];
    ambientRadiance?: readonly [number, number, number];
    sun?: DirectionalLight | null;
    /** Multiplier for the sun's radiance in the participating medium. Default 1. */
    sunRadianceScale?: number;
    /** Enable the sun shadow map in volumetric lighting when available. Default true. */
    shadowsEnabled?: boolean;
    anisotropy?: number;
    tileSize?: number;
    depthSlices?: number;
    maxDistance?: number;
    /** Fixed slice distribution; defaults to a quadratic power curve. */
    depthMapping?: VolumetricFogDepthMapping;
    /** Use radial distance shells and center-stored optical-transfer reconstruction. Fixed at installation; default false. */
    rayDistanceSampling?: boolean;
    /** Optional caller-owned density model; omitted for homogeneous/height fog. */
    densitySource?: VolumetricFogDensitySource;
    /** Allocate and run jittered temporal reprojection. Fixed at installation; default false. */
    temporalReprojection?: boolean;
    /** Previous-frame contribution after validation/clamping, in [0, 0.99]. Default 0.9. */
    temporalHistoryWeight?: number;
}

/** Editable fog medium, lighting and froxel resolution; the depth mapping and sampling profile are fixed at installation. */
export interface VolumetricFog {
    enabled: boolean;
    density: number;
    height: number;
    heightFalloff: number;
    maxDensity: number;
    albedo: readonly [number, number, number];
    ambientRadiance: readonly [number, number, number];
    sun: DirectionalLight | null;
    /** Editable multiplier for directional radiance in the participating medium. */
    sunRadianceScale: number;
    /** Toggle shadow-map attenuation of directional in-scattering without rebuilding GPU state. */
    shadowsEnabled: boolean;
    anisotropy: number;
    /** Range in the installed coordinate, capped by the camera frustum's far extent. */
    maxDistance: number;
    /** Froxel tile size in pixels. Changing it or `depthSlices` stages a new grid and restarts temporal history on success. */
    tileSize: number;
    depthSlices: number;
    readonly depthMapping: VolumetricFogDepthMapping;
    readonly rayDistanceSampling: boolean;
    readonly temporalReprojection: boolean;
    temporalHistoryWeight: number;
    /** @internal */
    _task: RenderTaskBase;
    /** @internal Density shader and uniform layout are fixed at installation. */
    _densitySource: VolumetricFogDensitySource | null;
    /** @internal */
    _densityShader: string | null;
    /** @internal */
    _densityUniformFloatCount: number;
    /** @internal */
    _temporalReprojection: boolean;
    /** @internal */
    _rayDistanceSampling: boolean;
    /** @internal */
    _temporalReset: boolean;
    /** @internal Current RGB storage-unit scale, separate from physical radiance and display exposure. */
    _radianceScale: number;
    /** @internal Optional scene-owned transport shader, fixed before registration. */
    _lightTransport: VolumetricFogLightTransport | null;
    /** @internal Optional lighting implementation installed before registration. */
    _lighting?: VolumetricFogLighting;
    /** @internal Installed integration-time medium terms (colour, environment ambient, emission). */
    _mediumTerms?: VolumetricFogMediumTerm[];
    /** @internal Optional analytic fog beyond the volume: transfer-lookup WGSL and its FogParams writer. */
    _farField?: { readonly shader: WgslSource; write(data: Float32Array): void };
    /** @internal Set once a surface shader has captured the transfer lookup. */
    _surfaceTransfer?: boolean;
    /** @internal Validated injection pipeline for the current device. */
    _preparedInjection: PreparedFogInjection | null;
    /** @internal Installation-time shader layout closes when asynchronous preparation starts. */
    _injectionStarted?: boolean;
    /** @internal */
    _gpu: FogGpuState | null;
    /** @internal Prepared view's local-transfer mode. */
    _transferMode: FogTransferMode;
    /** @internal Per-generator shadow content revision for the legacy sun. */
    _shadowObserver?: VolumetricFogShadowObservation;
    /** @internal */
    _disposed: boolean;
    /** @internal */
    _phase: NonNullable<RenderTaskBase["_afterOpaque"]>;
}

interface PreparedFogInjection {
    readonly device: GPUDevice;
    readonly layout: GPUBindGroupLayout;
    readonly pipeline: GPUComputePipeline;
    readonly shadow: PreparedVolumetricFogShadow | null;
    readonly temporal: FogTemporal.PreparedVolumetricFogTemporal | null;
    readonly sampling: FogSamplingProfile | null;
    readonly lighting?: PreparedVolumetricFogLighting;
}

/** @internal Sun attenuation by the medium: `fogLightTransmittance(position)` WGSL and optional injection resources. */
export interface VolumetricFogLightTransport {
    readonly shader: WgslSource;
    validate(): void;
    /** @internal Analytic global-height transport, limited to the legacy medium and a sole sun. */
    readonly _analytic?: boolean;
    /** @internal Extra injection bindings (group 0, bindings 72 and above). */
    readonly _layoutEntries?: readonly GPUBindGroupLayoutEntry[];
    /** @internal Resources for `_layoutEntries` on the current device. */
    _bindGroupEntries?(device: GPUDevice): GPUBindGroupEntry[];
    /** @internal Validate this frame; true when an input read at injection changed. */
    _beginFrame?(): boolean;
    /** @internal The same `fogLightTransmittance` in integration group 1, for passes that compare against an unattenuated sun. */
    readonly _integration?: { readonly shader: WgslSource; readonly layoutEntries: readonly GPUBindGroupLayoutEntry[]; bindGroupEntries(device: GPUDevice): GPUBindGroupEntry[] };
    /** @internal Record work that injection reads, after this frame's fog uniforms are uploaded. */
    _beforeInjection?(encoder: GPUCommandEncoder, params: GPUBuffer, densityParams: GPUBuffer | null, camera: Camera): void;
}

/** @internal Optional integration-time medium terms owned by their enablers; `layout` follows the integration's groups. */
export interface VolumetricFogIntegrationMedium extends FogIntegrationMediumWgsl {
    readonly layout: GPUBindGroupLayout | null;
}

/** @internal Prepared generic lighting shader and bindings. */
export interface PreparedVolumetricFogLighting {
    readonly shader: WgslSource;
    readonly functionName?: string;
    readonly layoutEntries: readonly GPUBindGroupLayoutEntry[];
    bindGroupEntries(): GPUBindGroupEntry[];
    /** Identity of the resources returned by `bindGroupEntries`; a change rebuilds the fog GPU state. */
    generation?(): object;
    createIntegrationPipeline?(device: GPUDevice, layout: GPUBindGroupLayout, medium?: VolumetricFogIntegrationMedium): GPUComputePipeline;
    bindIntegration?(pass: GPUComputePassEncoder): void;
}

/** @internal Optional lighting semantics/resources owned by their enabler. */
export interface VolumetricFogLighting {
    readonly phaseFree: boolean;
    validate(): void;
    validateRange(range: number, profile: FogSamplingProfile | null): void;
    prepare(device: GPUDevice): Promise<PreparedVolumetricFogLighting>;
    /** Upload this frame's lighting; true when any data or shadow map read by injection or integration changed. */
    beginFrame(cameraX: number, cameraY: number, cameraZ: number): boolean;
    /** Upload only emission inputs when the local density source is empty. */
    beginEmissionFrame?(): boolean;
    dispose(): void;
    append?(extension: VolumetricFogAdditionalLighting): void;
    requirePhaseWeighted?(): void;
}

/** @internal An opt-in additive incident-light consumer owned by its enabler. */
export interface VolumetricFogAdditionalLighting {
    validate(ambient: [number, number, number], direct: [number, number, number]): void;
    prepare(device: GPUDevice, firstBinding: number): Promise<PreparedVolumetricFogLighting & { readonly functionName: string }>;
    beginFrame(): boolean;
    dispose(): void;
}

interface FogGridReplacement {
    readonly tileSize: number;
    readonly depthSlices: number;
    pending: boolean;
    next: FogGpuState | null;
}

interface FogGpuState {
    readonly device: GPUDevice;
    grid: ViewVolumeGrid;
    readonly injected: VolumeTexture3D;
    readonly integrated: VolumeTexture3D;
    readonly paramsBuffer: GPUBuffer;
    readonly paramsData: Float32Array;
    /** Last uploaded parameters; the prefix affects the volume and the suffix only the composite. */
    readonly uploadedParams: Float32Array;
    readonly densityParamsBuffer: GPUBuffer | null;
    readonly densityParamsData: Float32Array | null;
    readonly uploadedDensityParams: Float32Array | null;
    /** Consecutive frames whose volume inputs matched the last injection. */
    stableFrames: number;
    shadowRevision: number;
    replacement: FogGridReplacement | null;
    localTransferEnabled: boolean;
    transferEncoder?: GPUCommandEncoder;
    readonly injectPipeline: GPUComputePipeline;
    readonly integratePipeline: GPUComputePipeline;
    readonly compositePipeline: GPURenderPipeline;
    readonly integrationLayout: GPUBindGroupLayout;
    readonly compositeLayout: GPUBindGroupLayout;
    readonly injectBindings: GPUBindGroup;
    /** Lighting resource identity captured with `injectBindings`. */
    readonly lightingGeneration: object | undefined;
    readonly integrateBindings: GPUBindGroup;
    readonly temporal: {
        readonly prepared: FogTemporal.PreparedVolumetricFogTemporal;
        readonly state: FogTemporal.VolumetricFogTemporalState;
    } | null;
    readonly compositeBindings: GPUBindGroup;
    readonly compositeDescriptor: GPURenderPassDescriptor;
    readonly depthTexture: GPUTexture;
    readonly colorTexture: GPUTexture;
    radianceScale: number;
}

function finiteNonnegative(value: number, name: string): number {
    if (!Number.isFinite(value) || value < 0) {
        throw new RangeError(`Volumetric fog: ${name} must be finite and nonnegative (got ${value}).`);
    }
    return value;
}

function finitePositive(value: number, name: string): number {
    if (!Number.isFinite(value) || value <= 0) {
        throw new RangeError(`Volumetric fog: ${name} must be finite and positive (got ${value}).`);
    }
    return value;
}

function validateRgb(value: OpticalRgb, name: string, unitRange = false): void {
    for (let i = 0; i < 3; i++) {
        finiteNonnegative(value[i]!, `${name}[${i}]`);
        if (unitRange && value[i]! > 1) {
            throw new RangeError(`Volumetric fog: ${name}[${i}] must not exceed 1 (got ${value[i]}).`);
        }
    }
}

function fogCamera(fog: VolumetricFog): Camera {
    const camera = fog._task._config.cam ?? fog._task.scene.camera;
    if (!camera || (camera.viewport && (camera.viewport.x !== 0 || camera.viewport.y !== 0 || camera.viewport.width !== 1 || camera.viewport.height !== 1))) {
        throw new Error("Volumetric fog requires a full-viewport camera.");
    }
    if (!Number.isFinite(camera.nearPlane) || !Number.isFinite(camera.farPlane) || camera.nearPlane <= 0 || camera.farPlane <= camera.nearPlane) {
        throw new RangeError("Volumetric fog requires finite camera near/far planes with 0 < near < far.");
    }
    if (camera.ortho) {
        const bounds = camera.ortho;
        finitePositive(bounds.halfHeight, "camera.ortho.halfHeight");
        const rt = fog._task._config.rt;
        const canvas = fog._task.scene.surface.canvas;
        const aspect = getEffectiveAspectRatio(camera, rt._width || canvas.width, rt._height || canvas.height);
        const left = bounds.left ?? -bounds.halfHeight * aspect;
        const right = bounds.right ?? bounds.halfHeight * aspect;
        const bottom = bounds.bottom ?? -bounds.halfHeight;
        const top = bounds.top ?? bounds.halfHeight;
        if (!Number.isFinite(left) || !Number.isFinite(right) || !Number.isFinite(bottom) || !Number.isFinite(top) || left >= right || bottom >= top) {
            throw new RangeError("Volumetric fog requires finite, ordered orthographic bounds.");
        }
    } else if (!Number.isFinite(camera.fov) || camera.fov <= 0 || camera.fov >= Math.PI) {
        throw new RangeError("Volumetric fog requires a finite camera fov in (0, PI).");
    }
    return camera;
}

function validateFogGrid(tileSize: number, depthSlices: number): void {
    if (!Number.isSafeInteger(tileSize) || tileSize <= 0 || !Number.isSafeInteger(depthSlices) || depthSlices <= 0) {
        throw new RangeError("Volumetric fog: tileSize and depthSlices must be positive safe integers.");
    }
}

function validateFogState(fog: VolumetricFog): void {
    finiteNonnegative(fog.density, "density");
    if (!Number.isFinite(fog.height)) {
        throw new RangeError("Volumetric fog: height must be finite.");
    }
    finiteNonnegative(fog.heightFalloff, "heightFalloff");
    finitePositive(fog.maxDensity, "maxDensity");
    finitePositive(fog.maxDistance, "maxDistance");
    if (!fog._gpu) {
        validateFogGrid(fog.tileSize, fog.depthSlices);
    }
    validateRgb(fog.albedo, "albedo", true);
    validateRgb(fog.ambientRadiance, "ambientRadiance");
    finiteNonnegative(fog.sunRadianceScale, "sunRadianceScale");
    fog._lightTransport?.validate();
    fog._lighting?.validate();
    if (fog.temporalReprojection !== fog._temporalReprojection) {
        throw new Error("Volumetric fog: temporalReprojection cannot change after installation.");
    }
    if (fog.rayDistanceSampling !== fog._rayDistanceSampling) {
        throw new Error("Volumetric fog: rayDistanceSampling cannot change after installation.");
    }
    if (!Number.isFinite(fog.temporalHistoryWeight) || fog.temporalHistoryWeight < 0 || fog.temporalHistoryWeight > 0.99) {
        throw new RangeError("Volumetric fog: temporalHistoryWeight must be finite and within [0, 0.99].");
    }
    if (typeof fog.shadowsEnabled !== "boolean") {
        throw new TypeError("Volumetric fog: shadowsEnabled must be boolean.");
    }
    if (!Number.isFinite(fog.anisotropy) || Math.abs(fog.anisotropy) > 0.95) {
        throw new RangeError("Volumetric fog: anisotropy must be finite and within [-0.95, 0.95].");
    }
    const source = fog._densitySource;
    if (source) {
        if (source.shader !== fog._densityShader || (source.uniformFloatCount ?? 0) !== fog._densityUniformFloatCount) {
            throw new Error("Volumetric fog: density source shader and uniform size cannot change after installation.");
        }
        source.validate?.();
    }
    if (fog.sun) {
        if (fog.sun.lightType !== "directional") {
            throw new Error("Volumetric fog: sun must be a directional light.");
        }
        finiteNonnegative(fog.sun.intensity, "sun.intensity");
        validateRgb(fog.sun.diffuse, "sun.diffuse");
        const direction = fog.sun.direction;
        if (!Number.isFinite(direction.x) || !Number.isFinite(direction.y) || !Number.isFinite(direction.z)) {
            throw new RangeError("Volumetric fog: sun.direction components must be finite.");
        }
        if (Math.hypot(direction.x, direction.y, direction.z) <= 1e-8) {
            throw new RangeError("Volumetric fog: sun.direction must not be zero.");
        }
    }
}

/** Enable volume fog for a scene's default render task before registering the scene. */
export function enableVolumetricFog(scene: SceneContext, engine: EngineContext, options: VolumetricFogOptions): VolumetricFog {
    if (scene.surface.engine !== engine || scene._built || scene.fog) {
        throw new Error("Volumetric fog requires an unregistered scene on the supplied engine with analytic scene.fog disabled.");
    }
    if (engine.useFloatingOrigin) {
        throw new Error("Volumetric fog does not yet support floating-origin rendering.");
    }
    assertSoleSurfaceScene(scene);
    const renderTasks = scene._frameGraph._tasks.filter((entry): entry is RenderTaskBase => "_renderables" in entry);
    if (renderTasks.length !== 1 || renderTasks[0]!.name !== "scene") {
        throw new Error("Volumetric fog requires the scene's single default RenderTask.");
    }
    const task = renderTasks[0]!;
    if (task._volumetricFogInstalled) {
        throw new Error("Volumetric fog was already installed on this render task; create a new scene to change its grid.");
    }
    if (task._afterOpaque || task._disposed) {
        throw new Error("Volumetric fog: the render task is already disposed or owns an after-opaque feature.");
    }
    const tileSize = options.tileSize ?? 16;
    const depthSlices = options.depthSlices ?? 64;
    validateFogGrid(tileSize, depthSlices);
    if (options.densitySource !== undefined && (!options.densitySource || typeof options.densitySource !== "object")) {
        throw new TypeError("Volumetric fog: densitySource must be an object when supplied.");
    }
    const densitySource = options.densitySource ?? null;
    const densityUniformFloatCount = densitySource?.uniformFloatCount ?? 0;
    if (densitySource) {
        if (typeof densitySource.shader !== "string" || densitySource.shader.trim().length === 0) {
            throw new TypeError("Volumetric fog: densitySource.shader must contain WGSL defining fogDensityAt.");
        }
        if (!Number.isSafeInteger(densityUniformFloatCount) || densityUniformFloatCount < 0 || densityUniformFloatCount % 4 !== 0) {
            throw new RangeError("Volumetric fog: densitySource.uniformFloatCount must be a nonnegative multiple of four.");
        }
        if (densitySource.validate !== undefined && typeof densitySource.validate !== "function") {
            throw new TypeError("Volumetric fog: densitySource.validate must be a function.");
        }
        if (densitySource.writeUniforms !== undefined && typeof densitySource.writeUniforms !== "function") {
            throw new TypeError("Volumetric fog: densitySource.writeUniforms must be a function.");
        }
        if (densityUniformFloatCount > 0 && !densitySource.writeUniforms) {
            throw new TypeError("Volumetric fog: densitySource.writeUniforms is required for nonempty uniforms.");
        }
    }
    const maxDistance = finitePositive(options.maxDistance ?? Math.min(scene.camera?.farPlane ?? 100, 100), "maxDistance");
    const depthMapping = Object.freeze(validateViewVolumeDepthMapping(options.depthMapping ?? { kind: "power", exponent: 2 }));
    const temporalReprojection = options.temporalReprojection ?? false;
    if (typeof temporalReprojection !== "boolean") {
        throw new TypeError("Volumetric fog: temporalReprojection must be boolean.");
    }
    const rayDistanceSampling = options.rayDistanceSampling ?? false;
    if (typeof rayDistanceSampling !== "boolean") {
        throw new TypeError("Volumetric fog: rayDistanceSampling must be boolean.");
    }
    const fog: VolumetricFog = {
        enabled: true,
        density: options.density,
        height: options.height ?? 0,
        heightFalloff: options.heightFalloff ?? 0,
        maxDensity: options.maxDensity ?? 1,
        albedo: options.albedo ?? [1, 1, 1],
        ambientRadiance: options.ambientRadiance ?? [0.1, 0.1, 0.1],
        sun: options.sun ?? null,
        sunRadianceScale: options.sunRadianceScale ?? 1,
        shadowsEnabled: options.shadowsEnabled ?? true,
        anisotropy: options.anisotropy ?? 0,
        maxDistance,
        tileSize,
        depthSlices,
        depthMapping,
        rayDistanceSampling,
        temporalReprojection,
        temporalHistoryWeight: options.temporalHistoryWeight ?? 0.9,
        _task: task,
        _densitySource: densitySource,
        _densityShader: densitySource?.shader ?? null,
        _densityUniformFloatCount: densityUniformFloatCount,
        _temporalReprojection: temporalReprojection,
        _rayDistanceSampling: rayDistanceSampling,
        _temporalReset: true,
        _radianceScale: 1,
        _lightTransport: null,
        _preparedInjection: null,
        _gpu: null,
        _transferMode: 0,
        _disposed: false,
        _phase: {
            enabled: () => {
                if (!fog.enabled || fog._disposed) {
                    fog._temporalReset = true;
                    if (fog._gpu) {
                        fog._gpu.transferEncoder = undefined;
                    }
                    return false;
                }
                publishFogGridReplacement(fog);
                fog._transferMode = fog._densitySource?.isEmpty?.() ? (hasFogEmission(fog) ? 2 : 1) : 0;
                const enabled = fog._transferMode !== 1 || !!fog._farField;
                if (!enabled) {
                    fog._temporalReset = true;
                    if (fog._gpu) {
                        fog._gpu.transferEncoder = undefined;
                    }
                }
                return enabled;
            },
            validate: () => assertFogReady(fog),
            execute: () => executeFogPhase(fog),
        },
    };
    const camera = fogCamera(fog);
    assertFogReady(fog);
    const supported = (material: Mesh["material"] | undefined): boolean => !!material && (isPbrMaterial(material) || (!!scene._stdLinearOutput && isStandardMaterial(material)));
    for (const mesh of scene.meshes) {
        if (!supported(mesh.material)) {
            throw new Error("Volumetric fog supports opaque PBR renderables, and opaque Standard materials after enableLinearStandardMaterials(scene).");
        }
    }
    for (const renderable of scene._renderables) {
        if (!supported(renderable.mesh?.material)) {
            throw new Error("Volumetric fog supports opaque PBR renderables, and opaque Standard materials after enableLinearStandardMaterials(scene).");
        }
    }
    assertLinearImageProcessing(scene);
    if (Math.min(camera.farPlane, maxDistance) <= camera.nearPlane) {
        throw new RangeError("Volumetric fog: maxDistance must exceed the camera near plane.");
    }

    prepareSceneLinearPbr(scene);
    ensureLinearRenderTask(task, engine);
    installLinearMaterialGuard(task);
    const originalPreload = task._preload?.bind(task);
    let pendingInjection: { device: GPUDevice; promise: Promise<PreparedFogInjection> } | null = null;
    task._preload = async () => {
        if (originalPreload) {
            await originalPreload();
        }
        if (fog._disposed) {
            return;
        }
        const device = engine._device;
        if (fog._preparedInjection?.device === device) {
            return;
        }
        fog._preparedInjection = null;
        fog._shadowObserver?.release();
        fog._shadowObserver = undefined;
        if (pendingInjection?.device !== device) {
            pendingInjection = { device, promise: prepareFogInjection(fog, device) };
        }
        const pending = pendingInjection;
        try {
            const prepared = await pending.promise;
            if (engine._device !== device || fog._disposed) {
                throw new Error("Volumetric fog: GPU device changed or fog was disposed during injection preparation.");
            }
            if (fog._preparedInjection !== prepared) {
                fog._shadowObserver = prepared.shadow?.observe();
                fog._preparedInjection = prepared;
            }
        } finally {
            if (pendingInjection === pending) {
                pendingInjection = null;
            }
        }
    };
    const originalRecord = task.record.bind(task);
    const originalDispose = task.dispose.bind(task);
    task.record = () => {
        originalRecord();
        task._assertLinearReady?.();
        if (fog._disposed) {
            return;
        }
        if (fog.enabled) {
            assertFogReady(fog);
        }
        const previous = fog._gpu;
        const rt = task._config.rt;
        if (
            previous?.device === engine._device &&
            previous.colorTexture === rt._colorTexture &&
            previous.depthTexture === (task._config.depth?._depthTexture ?? rt._depthTexture)
        ) {
            return;
        }
        const next = createFogGpuState(fog, engine, previous?.grid.tileSize, previous?.grid.depth);
        fog._gpu = next;
        disposeFogGpuState(previous);
    };
    task.dispose = () => {
        disposeVolumetricFog(fog);
        originalDispose();
    };
    task._afterOpaque = fog._phase;
    installLinearSplitPass(task, (samples) => executeFogSplitPass(fog, samples));
    ensureLinearScenePresent(task, engine, "volumetric-fog-image-processing");
    trackSceneLinearPbr(scene);
    task._volumetricFogInstalled = true;
    return fog;
}

/** Release fog-owned GPU state and detach the post-opaque phase. Idempotent. */
export function disposeVolumetricFog(fog: VolumetricFog): void {
    if (fog._disposed) {
        return;
    }
    fog._disposed = true;
    const task = fog._task;
    if (task._afterOpaque === fog._phase) {
        task._afterOpaque = undefined;
    }
    fog._shadowObserver?.release();
    fog._shadowObserver = undefined;
    fog._lighting?.dispose();
    fog._preparedInjection = null;
    disposeFogGpuState(fog._gpu);
    fog._gpu = null;
}

function executeFogSplitPass(fog: VolumetricFog, sampleCount: number): number {
    const task = fog._task;
    task._assertLinearReady?.();
    const afterOpaque = task._afterOpaque;
    const runAfterOpaque = afterOpaque?.enabled() ?? false;
    if (runAfterOpaque) {
        afterOpaque!.validate?.();
    }
    const resolve = sampleCount > 1 ? (task._config.rst?._colorView ?? null) : null;
    let pass = beginTaskPass(task, resolve, sampleCount, false);
    let draws = drawTaskOpaque(task, pass);
    if (runAfterOpaque) {
        pass.end();
        draws += afterOpaque!.execute(task.engine, sampleCount);
        if (task._transparentBindings.length === 0) {
            return draws;
        }
        pass = beginTaskPass(task, resolve, sampleCount, true);
        setTaskPassState(task, pass);
    }
    draws += drawList(pass, task._transparentBindings, task.engine);
    pass.end();
    return draws;
}

/** The fog owns the scene's HDR target and its present, so it cannot share a surface with an overlay scene,
 *  whether that scene existed before installation or was added later (checked again before every fog pass). */
function assertSoleSurfaceScene(scene: SceneContext): void {
    for (const context of scene.surface._renderingContexts) {
        if (context._kind === "scene" && context !== scene) {
            throw new Error("Volumetric fog does not support another scene on the same surface.");
        }
    }
}

function assertFogReady(fog: VolumetricFog): void {
    const task = fog._task;
    const camera = fogCamera(fog);
    validateFogState(fog);
    if (task.scene.fog) {
        throw new Error("Volumetric fog cannot run together with analytic scene.fog.");
    }
    assertSoleSurfaceScene(task.scene);
    const farDepth = fogFarDepth(fog, camera);
    if (farDepth <= camera.nearPlane) {
        throw new RangeError("Volumetric fog: camera near plane must remain closer than fog maxDistance.");
    }
    if (fog._lighting) {
        fog._lighting.validateRange(farDepth - camera.nearPlane, fog._preparedInjection?.sampling ?? null);
    } else {
        fog._radianceScale = volumetricFogRadianceScale(
            fog.maxDensity,
            farDepth - camera.nearPlane,
            fog.albedo,
            fog.ambientRadiance,
            fog.sun?.diffuse ?? null,
            (fog.sun?.intensity ?? 0) * fog.sunRadianceScale,
            fog.anisotropy,
            fog.temporalReprojection,
            fog.rayDistanceSampling
        );
        validateSamplingProfile(fog, fog._preparedInjection?.sampling ?? null);
    }
    const shadowGenerator = fog.sun?.shadowGenerator ?? null;
    const preparedShadowGenerator = fog._preparedInjection?.shadow?.generator ?? null;
    if (!fog._lighting && fog.shadowsEnabled && fog._preparedInjection && shadowGenerator && shadowGenerator !== preparedShadowGenerator) {
        throw new Error("Volumetric fog: the sun shadow generator cannot change after scene registration.");
    }
}

function fogFarDepth(fog: VolumetricFog, camera: Camera, profile: FogSamplingProfile | null = fog._preparedInjection?.sampling ?? null): number {
    if (!profile?.farDepth) {
        return Math.min(camera.farPlane, fog.maxDistance);
    }
    const task = fog._task;
    const target = task._config.rt;
    const canvas = task.scene.surface.canvas;
    return profile.farDepth(camera, target._width || canvas.width, target._height || canvas.height, fog.maxDistance);
}

function validateSamplingProfile(fog: VolumetricFog, profile: FogSamplingProfile | null): void {
    if (!profile) {
        return;
    }
    const camera = fogCamera(fog);
    profile.validate(
        fog.maxDensity,
        fogFarDepth(fog, camera, profile) - camera.nearPlane,
        fog.albedo,
        fog.ambientRadiance,
        fog.sun?.diffuse ?? null,
        (fog.sun?.intensity ?? 0) * fog.sunRadianceScale,
        fog.anisotropy,
        fog._radianceScale
    );
}

function hasFogEmission(fog: VolumetricFog): boolean {
    const terms = fog._mediumTerms;
    for (let i = 0; terms && i < terms.length; i++) {
        if (terms[i]!.emission) {
            return true;
        }
    }
    return false;
}

function publishFogGridReplacement(fog: VolumetricFog): void {
    const state = fog._gpu;
    const request = state?.replacement;
    if (!state || !request?.next) {
        return;
    }
    const next = request.next;
    state.replacement = null;
    if (
        request.tileSize !== fog.tileSize ||
        request.depthSlices !== fog.depthSlices ||
        next.device !== fog._task.engine._device ||
        next.lightingGeneration !== fog._preparedInjection?.lighting?.generation?.()
    ) {
        disposeFogGpuState(next);
        return;
    }
    // At frame entry, before the density source prepares grid-dependent culling and before any surface consumes it.
    fog._gpu = next;
    fog._temporalReset = true;
    disposeFogGpuState(state);
}

function stageFogGridReplacement(fog: VolumetricFog, state: FogGpuState): void {
    const previous = state.replacement;
    if (previous?.pending || (previous && Object.is(previous.tileSize, fog.tileSize) && Object.is(previous.depthSlices, fog.depthSlices))) {
        return;
    }
    if (state.grid.tileSize === fog.tileSize && state.grid.depth === fog.depthSlices) {
        state.replacement = null;
        return;
    }
    const request: FogGridReplacement = { tileSize: fog.tileSize, depthSlices: fog.depthSlices, pending: true, next: null };
    state.replacement = request;
    const device = state.device;
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    let candidate: FogGpuState | null = null;
    let creationError: unknown;
    try {
        candidate = createFogGpuState(fog, fog._task.engine, request.tileSize, request.depthSlices, state);
    } catch (error) {
        creationError = error;
    }
    // Pop both scopes before yielding; their promises may settle after more frames run on the old volume.
    const finish = (error: unknown): void => {
        request.pending = false;
        if (state.replacement !== request || !Object.is(request.tileSize, fog.tileSize) || !Object.is(request.depthSlices, fog.depthSlices)) {
            if (state.replacement === request) {
                state.replacement = null;
            }
            disposeFogGpuState(candidate);
        } else if (error || !candidate) {
            disposeFogGpuState(candidate);
            console.warn("Volumetric fog: grid resize failed; keeping the previous grid.", error);
        } else {
            request.next = candidate;
        }
    };
    void Promise.all([device.popErrorScope(), device.popErrorScope()]).then(
        ([validationError, allocationError]) => finish(creationError ?? validationError ?? allocationError),
        finish
    );
}

/** Unchanged frames after which the integrated volume is reused. Temporal history first needs a full jitter
 *  cycle and enough frames for superseded content to decay below 1/256; weight 0 keeps per-frame jitter. */
function fogReuseFrames(fog: VolumetricFog, state: FogGpuState): number {
    if (!state.temporal) {
        return 1;
    }
    const weight = fog.temporalHistoryWeight;
    return weight > 0 ? Math.max(state.temporal.state.phaseCount, Math.ceil(Math.log(1 / 256) / Math.log(weight))) : Infinity;
}

function executeFogPhase(fog: VolumetricFog): number {
    const task = fog._task;
    let state = fog._gpu;
    if (!state) {
        throw new Error("Volumetric fog GPU state has not been recorded.");
    }
    if (state.device !== task.engine._device) {
        throw new Error("Volumetric fog GPU device changed without a frame-graph rebuild.");
    }
    const depthTexture = task._config.depth?._depthTexture ?? task._config.rt._depthTexture;
    if (depthTexture !== state.depthTexture || task._config.rt._colorTexture !== state.colorTexture) {
        throw new Error("Volumetric fog render targets changed without a frame-graph rebuild.");
    }
    const transferMode = fog._transferMode;
    const densityEmpty = transferMode !== 0;
    const localTransfer = transferMode !== 1;
    if (localTransfer && state.lightingGeneration !== fog._preparedInjection?.lighting?.generation?.()) {
        const next = createFogGpuState(fog, task.engine, state.grid.tileSize, state.grid.depth);
        disposeFogGpuState(state);
        fog._gpu = state = next;
    }
    if (localTransfer && (state.replacement || state.grid.tileSize !== fog.tileSize || state.grid.depth !== fog.depthSlices)) {
        stageFogGridReplacement(fog, state);
    }
    const camera = fogCamera(fog);
    const farDepth = fogFarDepth(fog, camera);
    const lightingChanged = densityEmpty
        ? localTransfer && (fog._lighting?.beginEmissionFrame?.() ?? false)
        : (fog._lighting?.beginFrame(camera.worldMatrix[12]!, camera.worldMatrix[13]!, camera.worldMatrix[14]!) ?? false);
    const transportChanged = !densityEmpty && (fog._lightTransport?._beginFrame?.() ?? false);
    if (state.grid.nearDepth !== camera.nearPlane || state.grid.farDepth !== farDepth) {
        state.grid = createViewVolumeGrid({
            targetWidth: state.grid.targetWidth,
            targetHeight: state.grid.targetHeight,
            tileSize: state.grid.tileSize,
            depthSlices: state.grid.depth,
            nearDepth: camera.nearPlane,
            farDepth,
            depthMapping: state.grid.depthMapping,
        });
    }
    if (state.temporal && fog._radianceScale > state.radianceScale) {
        fog._temporalReset = true;
    }
    const reset = !densityEmpty && fog._temporalReset;
    fog._temporalReset = densityEmpty;
    state.localTransferEnabled = localTransfer;
    const paramsChanged = writeFogParams(fog, state, camera, transferMode);
    const data = state.paramsData;
    const shadowRevision = data[43] ? (fog._shadowObserver?.revision ?? 0) : 0;
    const changed = paramsChanged || lightingChanged || transportChanged || reset || shadowRevision !== state.shadowRevision;
    state.shadowRevision = shadowRevision;
    state.stableFrames = changed ? 0 : state.stableFrames + 1;
    // Optional profiler seam: the volume interval exists only on frames that rebuild the integrated volume.
    const timerScope = task.engine._gpuTaskTimerScope;
    const encoder = task.engine._currentEncoder;
    // The integrated volume depends only on these inputs, never on scene depth: reuse it until one changes.
    if (localTransfer && (changed || (!densityEmpty && state.stableFrames < fogReuseFrames(fog, state)))) {
        timerScope?.("volumetric-fog-volume", true);
        let integrationBindings = state.integrateBindings;
        if (!densityEmpty && state.temporal) {
            data[35] = state.temporal.prepared.beginFrame(state.temporal.state, {
                camera,
                grid: state.grid,
                historyWeight: fog.temporalHistoryWeight,
                reset,
                shadowsEnabled: fog.shadowsEnabled,
            });
        }
        state.device.queue.writeBuffer(state.paramsBuffer, 0, data);
        state.uploadedParams.set(data);
        if (!densityEmpty) {
            fog._lightTransport?._beforeInjection?.(encoder, state.paramsBuffer, state.densityParamsBuffer, camera);
            const injection = encoder.beginComputePass({ label: "volumetric-fog-inject" });
            injection.setPipeline(state.injectPipeline);
            injection.setBindGroup(0, state.injectBindings);
            injection.dispatchWorkgroups(Math.ceil(state.grid.width / 8), Math.ceil(state.grid.height / 8), state.grid.depth);
            injection.end();
            if (state.temporal) {
                integrationBindings = state.temporal.prepared.execute(state.temporal.state, encoder, state.grid);
            }
        }
        const integration = encoder.beginComputePass({ label: "volumetric-fog-integrate" });
        integration.setPipeline(state.integratePipeline);
        integration.setBindGroup(0, integrationBindings);
        fog._preparedInjection?.lighting?.bindIntegration?.(integration);
        integration.dispatchWorkgroups(Math.ceil(state.grid.width / 8), Math.ceil(state.grid.height / 8));
        integration.end();
        timerScope?.("volumetric-fog-volume", false);
    } else if (fog._farField) {
        // The analytic suffix is independent of the stored volume. Upload changes without invalidating the volume.
        const begin = !localTransfer && paramsChanged ? 0 : FOG_FAR_PARAMS_START;
        for (let i = begin; i < data.length; i++) {
            if (data[i] !== state.uploadedParams[i]) {
                state.device.queue.writeBuffer(state.paramsBuffer, begin * 4, data, begin);
                for (let j = begin; j < data.length; j++) {
                    state.uploadedParams[j] = data[j]!;
                }
                break;
            }
        }
    }
    timerScope?.("volumetric-fog-composite", true);
    const composite = encoder.beginRenderPass(state.compositeDescriptor);
    composite.setPipeline(state.compositePipeline);
    composite.setBindGroup(0, state.compositeBindings);
    composite.draw(3);
    composite.end();
    state.transferEncoder = encoder;
    timerScope?.("volumetric-fog-composite", false);
    return 1;
}

async function prepareFogInjection(fog: VolumetricFog, device: GPUDevice): Promise<PreparedFogInjection> {
    fog._injectionStarted = true;
    const uniformBytes = fog._densityUniformFloatCount * 4;
    if (uniformBytes > device.limits.maxUniformBufferBindingSize) {
        throw new RangeError("Volumetric fog: density source uniforms exceed maxUniformBufferBindingSize.");
    }
    device.pushErrorScope("validation");
    let prepared: PreparedFogInjection | null = null;
    let preparationError: unknown;
    try {
        const shadowGenerator = fog._lighting ? null : (fog.sun?.shadowGenerator ?? null);
        const phaseFree = fog._lighting?.phaseFree ?? fog.temporalReprojection;
        if (shadowGenerator && !fog._task.scene._frameGraph._tasks.some((task) => task.name === "shadow")) {
            throw new Error("a shadowed sun requires registerSceneWithShadowSupport().");
        }
        if (shadowGenerator && shadowGenerator._light !== fog.sun) {
            throw new Error("the sun must own its shadow generator.");
        }
        const [shadow, sampling] = await Promise.all([
            shadowGenerator ? import("./volumetric-fog-shadow.js").then((module) => module.prepareVolumetricFogShadow(shadowGenerator)) : null,
            fog.rayDistanceSampling ? import("./volumetric-fog-ray-distance.js").then((module) => module.createRayDistanceSamplingProfile(fog.depthMapping, phaseFree)) : null,
        ]);
        const lighting = await fog._lighting?.prepare(device);
        if (fog._lighting) {
            fog._lighting.validateRange(fogFarDepth(fog, fogCamera(fog), sampling) - fogCamera(fog).nearPlane, sampling);
        } else {
            validateSamplingProfile(fog, sampling);
        }
        const temporal = fog.temporalReprojection
            ? await import("./volumetric-fog-temporal.js").then((module) => module.prepareVolumetricFogTemporal(device, fog.depthMapping, sampling))
            : null;
        const entries: GPUBindGroupLayoutEntry[] = [
            { binding: 0, visibility: SS.COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: SS.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" } },
        ];
        if (uniformBytes > 0) {
            entries.push({ binding: 2, visibility: SS.COMPUTE, buffer: { type: "uniform", minBindingSize: uniformBytes } });
        }
        entries.push(...(fog._densitySource?._layoutEntries ?? []), ...(fog._lightTransport?._layoutEntries ?? []));
        if (shadow) {
            entries.push(...shadow.layoutEntries);
        }
        if (lighting) {
            entries.push(...lighting.layoutEntries);
        }
        const layout = device.createBindGroupLayout({ entries });
        const shader = device.createShaderModule({
            label: "fog-inject",
            code: fogInjectWgsl(
                fog._densityShader,
                fog.depthMapping,
                shadow?.shader ?? null,
                temporal?.injectionSampling ?? null,
                sampling,
                temporal?.injectionLightingSetup ?? null,
                phaseFree,
                fog._lightTransport?.shader ?? null,
                lighting?.shader ?? null,
                fog._densitySource?.sampleExpression,
                lighting?.functionName
            ),
        });
        const compilation = await shader.getCompilationInfo();
        const issue = compilation.messages.find((message) => message.type === "error");
        if (issue) {
            throw new Error(`density shader WGSL at ${issue.lineNum}:${issue.linePos}: ${issue.message}`);
        }
        const pipeline = await device.createComputePipelineAsync({
            layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            compute: { module: shader, entryPoint: "main" },
        });
        prepared = { device, layout, pipeline, shadow, temporal, sampling, ...(lighting ? { lighting } : {}) };
    } catch (error) {
        preparationError = error;
    }
    const validationError = await device.popErrorScope();
    if (preparationError) {
        const detail = preparationError instanceof Error ? preparationError.message : String(preparationError);
        throw new Error(`Volumetric fog: injection pipeline preparation failed: ${detail}`, { cause: preparationError });
    }
    if (validationError) {
        throw new Error(`Volumetric fog: injection pipeline validation failed: ${validationError.message}`, { cause: validationError });
    }
    if (!prepared) {
        throw new Error("Volumetric fog: injection pipeline preparation produced no pipeline.");
    }
    return prepared;
}

function createFogGpuState(fog: VolumetricFog, engine: EngineContext, tileSize = fog.tileSize, depthSlices = fog.depthSlices, reuse?: FogGpuState): FogGpuState {
    const task = fog._task;
    const camera = fogCamera(fog);
    const rt = task._config.rt;
    const depthTexture = task._config.depth?._depthTexture ?? rt._depthTexture;
    if (!depthTexture || !rt._colorTexture || !rt._colorView || rt._width <= 0 || rt._height <= 0) {
        throw new Error("Volumetric fog needs a recorded scene color and depth target.");
    }
    validateFogGrid(tileSize, depthSlices);
    const grid = createViewVolumeGrid({
        targetWidth: rt._width,
        targetHeight: rt._height,
        tileSize,
        depthSlices,
        nearDepth: camera.nearPlane,
        farDepth: fogFarDepth(fog, camera),
        depthMapping: fog.depthMapping,
    });
    const device = engine._device;
    const bytes = viewVolumeTextureBytes(grid, fog.temporalReprojection ? 32 : 16);
    const budget = Math.min(512 * 1024 * 1024, 2 * device.limits.maxBufferSize);
    if (bytes > budget) {
        throw new RangeError(`Volumetric fog: ${grid.width}x${grid.height}x${grid.depth} requires ${bytes} bytes, above the ${budget}-byte grid budget.`);
    }
    const maxWorkgroups = device.limits.maxComputeWorkgroupsPerDimension;
    if (Math.ceil(grid.width / 8) > maxWorkgroups || Math.ceil(grid.height / 8) > maxWorkgroups || grid.depth > maxWorkgroups) {
        throw new RangeError("Volumetric fog: grid dispatch exceeds maxComputeWorkgroupsPerDimension.");
    }
    const prepared = fog._preparedInjection;
    if (!prepared || prepared.device !== engine._device) {
        throw new Error("Volumetric fog: injection pipeline must be prepared for this device before recording the frame graph.");
    }
    let injected: VolumeTexture3D | null = null;
    let integrated: VolumeTexture3D | null = null;
    let paramsBuffer: GPUBuffer | null = null;
    let densityParamsBuffer: GPUBuffer | null = null;
    let temporalState: FogTemporal.VolumetricFogTemporalState | null = null;
    try {
        injected = createVolumeTexture3D(engine, { label: "fog-injection", width: grid.width, height: grid.height, depth: grid.depth, format: "rgba16float" });
        integrated = createVolumeTexture3D(engine, { label: "fog-integrated", width: grid.width, height: grid.height, depth: grid.depth, format: "rgba16float" });
        const paramsData = new Float32Array(FOG_PARAMS_FLOAT_COUNT);
        paramsBuffer = device.createBuffer({ label: "fog-params", size: paramsData.byteLength, usage: BU.UNIFORM | BU.COPY_DST });
        let densityParamsData: Float32Array | null = null;
        if (fog._densityUniformFloatCount > 0) {
            const size = fog._densityUniformFloatCount * 4;
            densityParamsData = new Float32Array(fog._densityUniformFloatCount);
            densityParamsBuffer = device.createBuffer({ label: "fog-density-params", size, usage: BU.UNIFORM | BU.COPY_DST });
        }
        const integrationLayout =
            reuse?.integrationLayout ??
            device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: SS.COMPUTE, buffer: { type: "uniform" } },
                    { binding: 1, visibility: SS.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
                    { binding: 2, visibility: SS.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" } },
                ],
            });
        const samples = task._targetSignature._sampleCount;
        const compositeLayout =
            reuse?.compositeLayout ??
            device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: SS.FRAGMENT, buffer: { type: "uniform" } },
                    { binding: 1, visibility: SS.FRAGMENT, texture: { sampleType: "depth", multisampled: samples > 1 } },
                    { binding: 2, visibility: SS.FRAGMENT, texture: { sampleType: "float", viewDimension: "3d" } },
                    { binding: 3, visibility: SS.FRAGMENT, sampler: { type: "filtering" } },
                ],
            });
        const integratePipeline =
            reuse?.integratePipeline ??
            prepared.lighting?.createIntegrationPipeline?.(device, integrationLayout) ??
            device.createComputePipeline({
                layout: device.createPipelineLayout({ bindGroupLayouts: [integrationLayout] }),
                compute: {
                    module: device.createShaderModule({
                        label: "fog-integrate",
                        code: prepared.sampling?.integrationShader ?? fogIntegrateWgsl(fog.depthMapping, fog._lighting?.phaseFree ?? fog.temporalReprojection),
                    }),
                    entryPoint: "main",
                },
            });
        const compositePipeline = reuse?.compositePipeline ?? createFogCompositePipeline(fog, prepared, device, compositeLayout, samples);
        const injectEntries: GPUBindGroupEntry[] = [
            { binding: 0, resource: { buffer: paramsBuffer } },
            { binding: 1, resource: injected.view },
        ];
        if (densityParamsBuffer) {
            injectEntries.push({ binding: 2, resource: { buffer: densityParamsBuffer } });
        }
        injectEntries.push(...(fog._densitySource?._bindGroupEntries?.(device) ?? []), ...(fog._lightTransport?._bindGroupEntries?.(device) ?? []));
        if (prepared.shadow) {
            injectEntries.push(...prepared.shadow.bindGroupEntries());
        }
        if (prepared.lighting) {
            injectEntries.push(...prepared.lighting.bindGroupEntries());
        }
        const injectBindings = device.createBindGroup({ layout: prepared.layout, entries: injectEntries });
        const integrateBindings = device.createBindGroup({
            layout: integrationLayout,
            entries: [
                { binding: 0, resource: { buffer: paramsBuffer } },
                { binding: 1, resource: injected.view },
                { binding: 2, resource: integrated.view },
            ],
        });
        temporalState = prepared.temporal?.createState(engine, grid, paramsBuffer, injected, integrated, integrationLayout) ?? null;
        const compositeBindings = device.createBindGroup({
            layout: compositeLayout,
            entries: [
                { binding: 0, resource: { buffer: paramsBuffer } },
                { binding: 1, resource: depthTexture.createView({ aspect: "depth-only" }) },
                { binding: 2, resource: integrated.view },
                { binding: 3, resource: integrated.sampler },
            ],
        });
        const colorAttachment: GPURenderPassColorAttachment = { view: rt._colorView, loadOp: "load", storeOp: "store" };
        return {
            device,
            grid,
            injected,
            integrated,
            paramsBuffer,
            paramsData,
            uploadedParams: new Float32Array(paramsData.length).fill(NaN),
            densityParamsBuffer,
            densityParamsData,
            uploadedDensityParams: densityParamsData ? new Float32Array(densityParamsData.length).fill(NaN) : null,
            stableFrames: 0,
            shadowRevision: 0,
            replacement: null,
            localTransferEnabled: false,
            injectPipeline: prepared.pipeline,
            integratePipeline,
            compositePipeline,
            integrationLayout,
            compositeLayout,
            injectBindings,
            lightingGeneration: prepared.lighting?.generation?.(),
            integrateBindings,
            temporal: temporalState ? { prepared: prepared.temporal!, state: temporalState } : null,
            compositeBindings,
            compositeDescriptor: { label: "volumetric-fog-composite", colorAttachments: [colorAttachment] },
            depthTexture,
            colorTexture: rt._colorTexture,
            radianceScale: 1,
        };
    } catch (error) {
        if (temporalState && prepared.temporal) {
            prepared.temporal.dispose(temporalState);
        }
        densityParamsBuffer?.destroy();
        paramsBuffer?.destroy();
        if (integrated) {
            disposeVolumeTexture3D(integrated);
        }
        if (injected) {
            disposeVolumeTexture3D(injected);
        }
        throw error;
    }
}

function createFogCompositePipeline(
    fog: VolumetricFog,
    prepared: PreparedFogInjection,
    device: GPUDevice,
    compositeLayout: GPUBindGroupLayout,
    samples: number
): GPURenderPipeline {
    const compositeModule = device.createShaderModule({
        label: "fog-composite",
        code: fogCompositeWgsl(samples > 1, fog.depthMapping, prepared.temporal?.compositeSampling ?? null, prepared.sampling, fog._farField?.shader ?? null),
    });
    return device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [compositeLayout] }),
        vertex: { module: compositeModule, entryPoint: "vs" },
        fragment: {
            module: compositeModule,
            entryPoint: "fs",
            targets: [
                {
                    format: "rgba16float",
                    blend: {
                        color: { srcFactor: "one", dstFactor: "src-alpha", operation: "add" },
                        alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" },
                    },
                },
            ],
        },
        primitive: { topology: "triangle-list" },
        multisample: { count: samples },
    });
}

/** @internal Pack the fog's view-to-world matrix: fog shaders work in Lite's left-handed view space (+Z forward). A
 *  right-handed camera's view matrix mirrors Z (`V = Sz·V_RH`, see `getViewMatrix`), so its view-to-world matrix is
 *  `world·Sz`: negate the Z axis column. Folds away in left-handed bundles. */
export function packFogCameraWorld(data: Float32Array, camera: Camera): void {
    packMat4IntoF32(data, camera.worldMatrix);
    if (_rightHanded !== null) {
        data[8] = -data[8]!;
        data[9] = -data[9]!;
        data[10] = -data[10]!;
    }
}

/** Pack this frame's parameters, retaining the previous sample phase. Return true for a changed volume input;
 *  the analytic suffix is checked separately. Changed density-source uniforms upload here. */
function writeFogParams(fog: VolumetricFog, state: FogGpuState, camera: Camera, transferMode: FogTransferMode): boolean {
    const data = state.paramsData;
    const grid = state.grid;
    const aspect = getEffectiveAspectRatio(camera, grid.targetWidth, grid.targetHeight);
    const projection = getProjectionMatrix(camera, aspect);
    packFogCameraWorld(data, camera);
    data[16] = grid.width;
    data[17] = grid.height;
    data[18] = grid.depth;
    data[19] = grid.tileSize;
    data[20] = grid.nearDepth;
    data[21] = grid.farDepth;
    data[22] = projection[0]!;
    data[23] = projection[5]!;
    data[24] = fog.density;
    data[25] = fog.height;
    data[26] = fog.heightFalloff;
    data[27] = fog.maxDensity;
    data[28] = fog.albedo[0];
    data[29] = fog.albedo[1];
    data[30] = fog.albedo[2];
    data[31] = fog.anisotropy;
    data[32] = fog.ambientRadiance[0] * fog._radianceScale;
    data[33] = fog.ambientRadiance[1] * fog._radianceScale;
    data[34] = fog.ambientRadiance[2] * fog._radianceScale;
    const sun = fog._lighting?.phaseFree === false ? null : fog.sun;
    if (sun) {
        writeWorldLightDirection(data, 36, sun.worldMatrix, sun.direction);
        data[39] = fog._lighting ? 0 : sun.intensity * fog.sunRadianceScale * fog._radianceScale;
        data[40] = fog._lighting ? 0 : sun.diffuse[0];
        data[41] = fog._lighting ? 0 : sun.diffuse[1];
        data[42] = fog._lighting ? 0 : sun.diffuse[2];
    } else {
        data[36] = 0;
        data[37] = -1;
        data[38] = 0;
        data[39] = data[40] = data[41] = data[42] = 0;
    }
    const shadow = fog._preparedInjection?.shadow;
    data[43] =
        transferMode === 0 && shadow && fog.shadowsEnabled && sun?.shadowGenerator === shadow.generator && data[39]! > 0 && (data[40]! > 0 || data[41]! > 0 || data[42]! > 0)
            ? 1
            : 0;
    data[44] = grid.targetWidth;
    data[45] = grid.targetHeight;
    data[46] = camera.farPlane;
    data[47] = camera.ortho ? 1 : 0;
    data[48] = projection[12]!;
    data[49] = projection[13]!;
    data[50] = data[51] = 0;
    data[52] = 1 / fog._radianceScale;
    data[53] = fog._radianceScale / state.radianceScale;
    data[54] = transferMode;
    data[55] = 0;
    fog._farField?.write(data);
    state.radianceScale = fog._radianceScale;
    let changed = false;
    for (let i = 0; i < FOG_FAR_PARAMS_START; i++) {
        if (data[i] !== state.uploadedParams[i]) {
            changed = true;
            break;
        }
    }
    if (transferMode === 0 && state.densityParamsData && state.densityParamsBuffer) {
        const densityData = state.densityParamsData;
        densityData.fill(NaN);
        fog._densitySource!.writeUniforms!(densityData);
        let densityChanged = false;
        for (let i = 0; i < densityData.length; i++) {
            if (!Number.isFinite(densityData[i])) {
                throw new RangeError(`Volumetric fog: densitySource uniform[${i}] must be finite.`);
            }
            densityChanged ||= densityData[i] !== state.uploadedDensityParams![i];
        }
        if (densityChanged) {
            fog._task.engine._device.queue.writeBuffer(state.densityParamsBuffer, 0, densityData);
            state.uploadedDensityParams!.set(densityData);
            changed = true;
        }
    }
    return changed;
}

function disposeFogGpuState(state: FogGpuState | null): void {
    if (!state) {
        return;
    }
    const pending = state.replacement?.next ?? null;
    state.replacement = null;
    disposeFogGpuState(pending);
    state.paramsBuffer.destroy();
    state.densityParamsBuffer?.destroy();
    if (state.temporal) {
        state.temporal.prepared.dispose(state.temporal.state);
    }
    disposeVolumeTexture3D(state.injected);
    disposeVolumeTexture3D(state.integrated);
}
