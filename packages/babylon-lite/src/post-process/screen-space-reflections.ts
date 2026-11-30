import type { Camera } from "../camera/camera.js";
import { getEffectiveAspectRatio, getProjectionMatrix, getViewMatrix } from "../camera/camera.js";
import type { EngineContext } from "../engine/engine.js";
import { BU, SS, TU } from "../engine/gpu-flags.js";
import { buildRenderTarget, createRenderTarget, disposeRenderTarget, type RenderTarget } from "../engine/render-target.js";
import { F32 } from "../engine/typed-arrays.js";
import type { DepthPyramid } from "../frame-graph/depth-pyramid.js";
import type { Task } from "../frame-graph/task.js";
import type { EnvironmentTextures } from "../loader-env/load-env.js";
import { invertMat4 } from "../math/invert-mat4.js";
import { packMat4IntoF32 } from "../math/pack-mat4-into-f32.js";
import { getNearestSampler, getTrilinearSampler } from "../resource/samplers.js";
import type { SceneContext } from "../scene/scene-core.js";
import type { CubeTexture } from "../texture/cube-texture.js";
import { supportsMipmapFormat } from "../texture/mipmap-format.js";
import { mipLevelCount } from "../texture/mip-count.js";
import { PREFILTER_LOD_GENERATION_SCALE } from "../texture/prefilter-cube-texture.js";
import { recordPreparedMipmaps, type PreparedMipmapLevel } from "../texture/mipmap-preparation.js";
import { prepareTentMipmapPair } from "../texture/tent-mipmaps.js";
import { screenSpaceReflectionFilterWGSL, screenSpaceReflectionWGSL, SSR_UNIFORM_FLOATS } from "./screen-space-reflection-wgsl.js";

/** Coarsest source mip the hit lookup reads: σ ≈ 128 source pixels, beyond any useful reflection cone. */
const MAX_COLOR_LOD = 8;

/** Prefiltered radiance cube that SSR reflects where it finds no hit: a GGX mip chain read at each pixel's roughness
 *  with Babylon.js's LOD mapping (`log2(size·α)·lodGenerationScale + lodGenerationOffset`). Pass the
 *  `EnvironmentTextures` from `loadEnvironment` (recovered in place after device loss when the scene recovers), or a
 *  `CubeTexture` prefiltered by `prefilterCubeTexture`, which the caller owns: after device loss, assign one prefiltered
 *  on the new device. */
export type ScreenSpaceReflectionEnvironment = CubeTexture | EnvironmentTextures;

/** Receiver-filter state, allocated on the first frame that blurs rough reflections. */
interface SsrResolve {
    /** Trace outputs: premultiplied radiance and confidence, the receiver lobe per pixel (σ along/across, ray direction),
     *  and the spread (traced mask, mask × σ along, mask × σ across), whose mip means give each footprint's coverage and
     *  mean lobe. The radiance and the spread have mip chains, regenerated after each trace. */
    raw: GPUTexture;
    lobe: GPUTexture;
    spread: GPUTexture;
    /** Both chains, one pass per level. */
    mips: PreparedMipmapLevel[];
    tracePass: GPURenderPassDescriptor;
    filter: GPUBindGroup | null;
}

/** Current-frame material inputs for the opt-in Hi-Z reflection tracer. */
export interface ScreenSpaceReflectionTaskConfig {
    name?: string;
    /** Linear HDR scene radiance BEFORE image processing; an HDR target alone does not guarantee linear PBR output.
     *  Reflections show whatever it holds. Transparent surfaces drawn into it write no depth, so they are reflected
     *  where the ray hits the surface behind them; render them after copying it to keep them out of reflections.
     *  When it has a mip chain (e.g. `createMipMappedRenderTarget`, refreshed by `createGenerateMipMapsTask` with
     *  `filter: tentMipmapFilter` after the radiance is drawn), rough reflections read their hit radiance from the mip
     *  matching the GGX cone; the LOD mapping assumes that filter (σ ≈ 0.62·2^lod pixels): box mips blur about 20% less
     *  and shimmer under camera motion. Without mips the receiver filter blurs them alone. */
    sourceTexture: RenderTarget;
    /** Hierarchical depth of the same frame: `createDepthPyramid` with `reduce: "nearestFarthest"`, built from the
     *  single-sample reverse-Z depth (cleared to zero) of the surfaces in the inputs, before SSR each frame (e.g.
     *  `createDepthPyramidTask`). Its source depth (read at full resolution) must match the other inputs' size. */
    depthPyramid: DepthPyramid;
    /** Signed view-space shading normal in RGB, geometry validity in A (geometry VIEW_NORMAL output). */
    normalTexture: RenderTarget;
    /** Linear F0 in RGB, perceptual smoothness in A (PBR geometry REFLECTIVITY output). */
    reflectivityTexture: RenderTarget;
    camera: Camera;
    maxDistance?: number;
    maxSteps?: number;
    /** Assumed thickness of visible surfaces: a ray passing behind one by at most this distance along the camera ray
     *  counts as a hit, in view-space units. Default 0.1. */
    thickness?: number;
    /** Ray-origin offset along the shading normal, in view-space units. Default 0: the tracer never hits the receiver's own
     *  texel or its neighbours, and any offset moves the reflection of nearby objects by about that distance (a mirror
     *  raised by it). Raise it only where shading normals disagree with the depth buffer. */
    bias?: number;
    /** Hit confidence fade near screen borders, in UV units. Zero disables it. Default 0.05. */
    edgeFade?: number;
    /** Perceptual roughness above which surfaces are not traced (confidence 0). Default 0.6. */
    maxRoughness?: number;
    /** Perceptual roughness where confidence starts fading to 0 at `maxRoughness`. Default `min(0.4, maxRoughness)`. */
    roughnessFadeStart?: number;
    /** Specular reflectance (Schlick's Fresnel of the F0 at the pixel's view angle) below which pixels are not traced, like
     *  surfaces rougher than `maxRoughness`; confidence fades in up to twice it. A performance setting: dielectrics
     *  (F0 0.04) seen at moderate angles reflect too little to matter, and skipping them saves up to a third of the
     *  tracing in PBR scenes. Default 0: every reflective pixel is traced. */
    minReflectance?: number;
    /** Scale of the GGX reflection cone that blurs rough reflections and selects the environment's LOD. 1 approximates
     *  the GGX lobe; 0 keeps mirror reflections at every roughness. Default 1. */
    roughnessBlur?: number;
    /** Radiance reflected where confidence is missing: misses, rays leaving the screen, and reflective surfaces that
     *  are not traced (rougher than `maxRoughness`). Default none: those reflect nothing. */
    environment?: ScreenSpaceReflectionEnvironment | null;
    /** Multiplier of the environment radiance. Default 1. */
    environmentIntensity?: number;
    /** Environment rotation around world Y in radians, like the scene's environment rotation. Default 0. */
    environmentRotationY?: number;
}

/** Produces the incident HDR reflection radiance of every reflective pixel (rough hits pre-filtered by the surface's
 *  roughness cone) and hit confidence in A; does not composite scene color. */
export interface ScreenSpaceReflectionTask extends Task {
    readonly sourceTexture: RenderTarget;
    readonly depthPyramid: DepthPyramid;
    readonly normalTexture: RenderTarget;
    readonly reflectivityTexture: RenderTarget;
    readonly camera: Camera;
    /** Owned rgba16float output at the inputs' resolution: RGB is the hit radiance premultiplied by confidence plus the
     *  environment weighted by one minus confidence, A the confidence. Not BRDF-weighted. */
    readonly outputTexture: RenderTarget;
    enabled: boolean;
    maxDistance: number;
    maxSteps: number;
    thickness: number;
    bias: number;
    edgeFade: number;
    maxRoughness: number;
    roughnessFadeStart: number;
    minReflectance: number;
    roughnessBlur: number;
    environment: ScreenSpaceReflectionEnvironment | null;
    environmentIntensity: number;
    environmentRotationY: number;
    /** @internal Reduced tracing resolution installed by `enableScreenSpaceReflectionReducedResolution`; null traces every pixel. */
    _resolution: SsrResolutionAdapter | null;
}

/** @internal Inputs the reduced-resolution upsample reads, and a version that changes whenever one of them does. */
export interface SsrUpsampleInputs {
    readonly uniform: GPUBuffer;
    /** Full-resolution depth (the pyramid's source). */
    readonly depth: GPUTextureView;
    readonly normal: GPUTexture;
    readonly reflectivity: GPUTexture;
    readonly environment: GPUTextureView;
    readonly environmentSampler: GPUSampler;
    readonly version: number;
}

/** @internal Traces at a reduced size into its own target, then upsamples that target into the task's output. */
export interface SsrResolutionAdapter {
    /** @internal Tracing resolution relative to the inputs, per axis; 1 traces every pixel. */
    _scale(): number;
    /** @internal The reduced target the trace (and filter) write, at the size `_scale` gives. */
    _target(device: GPUDevice, width: number, height: number): GPUTextureView;
    /** @internal Records the upsample into the output; returns its pass count. */
    _upsample(encoder: GPUCommandEncoder, device: GPUDevice, inputs: SsrUpsampleInputs, output: RenderTarget): number;
    /** @internal Releases its GPU resources; they are recreated on the next reduced frame. */
    _dispose(): void;
}

function drawFullscreen(encoder: GPUCommandEncoder, descriptor: GPURenderPassDescriptor, pipeline: GPURenderPipeline, group: GPUBindGroup): void {
    const pass = encoder.beginRenderPass(descriptor);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.draw(3);
    pass.end();
}

function checkNumber(name: string, field: string, value: number, min: number, max = Infinity, integer = false, exclusiveMin = false): void {
    const gpuValue = Math.fround(value);
    if (
        !Number.isFinite(value) ||
        !Number.isFinite(gpuValue) ||
        (exclusiveMin ? value <= min || gpuValue <= min : value < min) ||
        value > max ||
        (integer && !Number.isInteger(value))
    ) {
        throw new Error(`"${name}": ${field} is outside its supported range.`);
    }
}

function validateControls(task: ScreenSpaceReflectionTask): void {
    checkNumber(task.name, "maxDistance", task.maxDistance, 0, Infinity, false, true);
    checkNumber(task.name, "maxSteps", task.maxSteps, 1, 512, true);
    checkNumber(task.name, "thickness", task.thickness, 0, Infinity, false, true);
    checkNumber(task.name, "bias", task.bias, 0);
    checkNumber(task.name, "edgeFade", task.edgeFade, 0, 0.5);
    checkNumber(task.name, "maxRoughness", task.maxRoughness, 0, 1);
    checkNumber(task.name, "roughnessFadeStart", task.roughnessFadeStart, 0, task.maxRoughness);
    checkNumber(task.name, "minReflectance", task.minReflectance, 0, 1);
    checkNumber(task.name, "roughnessBlur", task.roughnessBlur, 0, 16);
    checkNumber(task.name, "environmentIntensity", task.environmentIntensity, 0);
    checkNumber(task.name, "environmentRotationY", task.environmentRotationY, -Infinity);
    const viewport = task.camera.viewport;
    if (viewport && (viewport.x !== 0 || viewport.y !== 0 || viewport.width !== 1 || viewport.height !== 1)) {
        throw new Error(`"${task.name}": SSR requires a full camera viewport.`);
    }
}

function validateDescriptors(task: ScreenSpaceReflectionTask): void {
    const source = task.sourceTexture._descriptor;
    const normals = task.normalTexture._descriptor;
    const reflectivity = task.reflectivityTexture._descriptor;
    if (source.samples !== 1 || normals.samples !== 1 || reflectivity.samples !== 1) {
        throw new Error(`"${task.name}": SSR inputs must be single-sample.`);
    }
    if (source.format !== "rgba16float" && source.format !== "rgba32float") {
        throw new Error(`"${task.name}": sourceTexture must contain linear HDR rgba16float or rgba32float radiance.`);
    }
    if (normals.format !== "rgba16float" && normals.format !== "rgba32float") {
        throw new Error(`"${task.name}": normalTexture must contain signed view normals in rgba16float or rgba32float.`);
    }
    if (reflectivity.format !== "rgba8unorm" && reflectivity.format !== "rgba16float" && reflectivity.format !== "rgba32float") {
        throw new Error(`"${task.name}": reflectivityTexture has an unsupported format.`);
    }
}

/** The depth pyramid follows its source during its own task, so its size is checked only when an enabled SSR executes. */
function validateLiveInputs(task: ScreenSpaceReflectionTask, tracing: boolean): void {
    validateDescriptors(task);
    const source = task.sourceTexture;
    const normal = task.normalTexture;
    const reflectivity = task.reflectivityTexture;
    const color = source._colorTexture;
    if (!color || !normal._colorTexture || !reflectivity._colorTexture) {
        throw new Error(`"${task.name}": record the input color and geometry producers before SSR.`);
    }
    const width = source._width;
    const height = source._height;
    if (width <= 0 || height <= 0 || normal._width !== width || normal._height !== height || reflectivity._width !== width || reflectivity._height !== height) {
        throw new Error(`"${task.name}": all SSR inputs must share the same nonzero dimensions.`);
    }
    if (color.mipLevelCount > 1 && !supportsMipmapFormat(task.engine, color.format)) {
        throw new Error(`"${task.name}": a mipmapped sourceTexture must have a filterable format.`);
    }
    const pyramid = task.depthPyramid;
    if (pyramid.texture.texture.format !== "rg32float") {
        throw new Error(`"${task.name}": depthPyramid must be created with reduce "nearestFarthest".`);
    }
    if (tracing && (!pyramid.source || pyramid.width !== width || pyramid.height !== height)) {
        throw new Error(`"${task.name}": depthPyramid must match the input dimensions; build it from this frame's depth before SSR.`);
    }
}

/** Create a current-frame Hi-Z reflection tracer. Add it after its color (and color mips), depth pyramid, and geometry
 * producers. The output is a reflection signal for later material composition, not an already-composited scene image. */
export function createScreenSpaceReflectionTask(config: ScreenSpaceReflectionTaskConfig, engine: EngineContext, scene?: SceneContext): ScreenSpaceReflectionTask {
    const name = config.name ?? "screen-space-reflections";
    const output = createRenderTarget({ lbl: name, format: "rgba16float", samples: 1, size: { width: 1, height: 1 } });
    const data = new F32(SSR_UNIFORM_FLOATS);
    let device: GPUDevice | null = null;
    let traceModule: GPUShaderModule | null = null;
    // The trace layout binds a mipmapped source as filterable float with a trilinear sampler, any other source as
    // unfilterable float with a nearest sampler; both run the same shader.
    let layout: GPUBindGroupLayout | null = null;
    let layoutMipmapped = false;
    let pipeline: GPURenderPipeline | null = null;
    let resolvePipeline: GPURenderPipeline | null = null;
    let filterPipeline: GPURenderPipeline | null = null;
    let filterLayout: GPUBindGroupLayout | null = null;
    let resolve: SsrResolve | null = null;
    // With a resolution adapter, the trace (and filter) write its reduced target, which it upsamples into the output.
    let tracedWidth = 1;
    let tracedHeight = 1;
    let reducedView: GPUTextureView | null = null;
    let uniform: GPUBuffer | null = null;
    let emptyCube: GPUTexture | null = null;
    let emptyCubeView: GPUTextureView | null = null;
    let emptyCubeSampler: GPUSampler | null = null;
    let bindGroup: GPUBindGroup | null = null;
    // Inputs the bind groups were built from; a change rebuilds the trace group and bumps the version the filter follows.
    let boundHiZ: GPUTexture | null = null;
    let boundDepth: GPUTexture | null = null;
    let boundColor: GPUTexture | null = null;
    let boundNormal: GPUTexture | null = null;
    let boundReflectivity: GPUTexture | null = null;
    let boundEnvironment: GPUTextureView | null = null;
    let boundEnvironmentSampler: GPUSampler | null = null;
    let bindingVersion = 0;
    let filterVersion = -1;
    let environmentView: GPUTextureView | null = null;
    let environmentSampler: GPUSampler | null = null;
    let environmentScale = 0;
    let environmentOffset = 0;
    let projectionReady = false;
    let disabledCleared = false;
    let disposed = false;
    const attachment: GPURenderPassColorAttachment = {
        view: undefined!,
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
    };
    const passDescriptor: GPURenderPassDescriptor = { label: name, colorAttachments: [attachment] };
    const outputAttachment: GPURenderPassColorAttachment = { ...attachment };
    const outputPass: GPURenderPassDescriptor = { label: `${name}-clear`, colorAttachments: [outputAttachment] };
    // Refreshed with the bindings; the version tells the adapter when to rebind.
    const upsampleInputs = { uniform: null!, depth: null!, normal: null!, reflectivity: null!, environment: null!, environmentSampler: null!, version: 0 } as {
        -readonly [K in keyof SsrUpsampleInputs]: SsrUpsampleInputs[K];
    };

    function releaseOwned(): void {
        uniform?.destroy();
        uniform = null;
        emptyCube?.destroy();
        emptyCube = emptyCubeView = emptyCubeSampler = null;
        output._eager = false;
        disposeRenderTarget(output);
        destroyResolve();
        task._resolution?._dispose();
        reducedView = null;
        pipeline = resolvePipeline = filterPipeline = null;
        filterLayout = layout = bindGroup = null;
        traceModule = null;
        boundHiZ = boundDepth = boundColor = boundNormal = boundReflectivity = null;
        boundEnvironment = environmentView = null;
        boundEnvironmentSampler = environmentSampler = null;
        filterVersion = -1;
        projectionReady = disabledCleared = false;
        device = null;
    }

    function destroyResolve(): void {
        if (resolve) {
            resolve.raw.destroy();
            resolve.lobe.destroy();
            resolve.spread.destroy();
            resolve = null;
        }
    }

    function target(label: string, format: GPUTextureFormat, mipmapped = false): GPUTexture {
        return device!.createTexture({
            label: `${name}-${label}`,
            size: { width: tracedWidth, height: tracedHeight },
            format,
            usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING,
            mipLevelCount: mipmapped ? mipLevelCount(tracedWidth, tracedHeight) : 1,
        });
    }

    /** Allocate the receiver filter's targets and pipelines at the traced size; rebind when inputs change. */
    function prepareResolve(): SsrResolve {
        if (!resolvePipeline) {
            resolvePipeline = device!.createRenderPipeline({
                label: `${name}-resolve`,
                layout: device!.createPipelineLayout({ bindGroupLayouts: [layout!] }),
                vertex: { module: traceModule!, entryPoint: "ssrVertex" },
                fragment: {
                    module: traceModule!,
                    entryPoint: "ssrResolveFragment",
                    targets: [{ format: "rgba16float" }, { format: "rgba16float" }, { format: "rgba16float" }],
                },
                primitive: { topology: "triangle-list" },
            });
        }
        if (!filterLayout) {
            const unfilterable = { sampleType: "unfilterable-float" } as const;
            filterLayout = device!.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: SS.FRAGMENT, buffer: { type: "uniform" } },
                    { binding: 1, visibility: SS.FRAGMENT, texture: { sampleType: "depth" } },
                    { binding: 2, visibility: SS.FRAGMENT, texture: unfilterable },
                    { binding: 3, visibility: SS.FRAGMENT, texture: { sampleType: "float" } },
                    { binding: 4, visibility: SS.FRAGMENT, texture: unfilterable },
                    { binding: 5, visibility: SS.FRAGMENT, texture: unfilterable },
                    { binding: 6, visibility: SS.FRAGMENT, texture: { sampleType: "float", viewDimension: "cube" } },
                    { binding: 7, visibility: SS.FRAGMENT, sampler: { type: "filtering" } },
                    { binding: 8, visibility: SS.FRAGMENT, texture: { sampleType: "float" } },
                    { binding: 9, visibility: SS.FRAGMENT, sampler: { type: "filtering" } },
                ],
            });
            const filterModule = device!.createShaderModule({ label: `${name}-filter`, code: screenSpaceReflectionFilterWGSL() });
            filterPipeline = device!.createRenderPipeline({
                label: `${name}-filter`,
                layout: device!.createPipelineLayout({ bindGroupLayouts: [filterLayout] }),
                vertex: { module: filterModule, entryPoint: "ssrVertex" },
                fragment: { module: filterModule, entryPoint: "ssrFilterFragment", targets: [{ format: "rgba16float" }] },
                primitive: { topology: "triangle-list" },
            });
        }
        if (!resolve) {
            const raw = target("raw", "rgba16float", true);
            const lobe = target("lobe", "rgba16float");
            const spread = target("spread", "rgba16float", true);
            const clear = { loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } } as const;
            const level0 = { baseMipLevel: 0, mipLevelCount: 1 } as const;
            // Untraced pixels keep a negative lobe; the filter resolves them to the environment alone.
            resolve = {
                raw,
                lobe,
                spread,
                mips: prepareTentMipmapPair(engine, raw, spread),
                tracePass: {
                    label: name,
                    colorAttachments: [
                        { view: raw.createView(level0), ...clear },
                        { view: lobe.createView(), loadOp: "clear", storeOp: "store", clearValue: { r: -1, g: 0, b: 0, a: 0 } },
                        { view: spread.createView(level0), ...clear },
                    ],
                },
                filter: null,
            };
        }
        if (!resolve.filter || filterVersion !== bindingVersion) {
            resolve.filter = device!.createBindGroup({
                label: `${name}-filter`,
                layout: filterLayout!,
                entries: [
                    { binding: 0, resource: { buffer: uniform! } },
                    { binding: 1, resource: task.depthPyramid.source!.view },
                    { binding: 2, resource: boundNormal!.createView() },
                    { binding: 3, resource: resolve.raw.createView() },
                    { binding: 4, resource: resolve.lobe.createView() },
                    { binding: 5, resource: boundReflectivity!.createView() },
                    { binding: 6, resource: environmentView! },
                    { binding: 7, resource: environmentSampler! },
                    { binding: 8, resource: resolve.spread.createView() },
                    { binding: 9, resource: getTrilinearSampler(engine) },
                ],
            });
            filterVersion = bindingVersion;
        }
        return resolve;
    }

    function assertOpen(): void {
        if (disposed) {
            throw new Error(`"${name}": SSR task has been disposed.`);
        }
    }

    /** Validate the inputs and size the output and traced targets; only a tracing frame checks the pyramid. */
    function prepare(tracing: boolean): void {
        assertOpen();
        validateLiveInputs(task, tracing);
        if (device !== engine._device) {
            releaseOwned();
            device = engine._device;
        }
        const width = task.sourceTexture._width;
        const height = task.sourceTexture._height;
        if (!output._colorTexture || output._width !== width || output._height !== height) {
            output._eager = false;
            output._descriptor.size = { width, height };
            buildRenderTarget(output, engine);
            output._eager = true;
            disabledCleared = false;
        }
        const scale = task._resolution?._scale() ?? 1;
        tracedWidth = Math.ceil(width * scale);
        tracedHeight = Math.ceil(height * scale);
        reducedView = scale !== 1 ? task._resolution!._target(device, tracedWidth, tracedHeight) : null;
        if (resolve && (resolve.raw.width !== tracedWidth || resolve.raw.height !== tracedHeight)) {
            destroyResolve();
        }
        if (!uniform) {
            uniform = device.createBuffer({ label: `${name}-params`, size: SSR_UNIFORM_FLOATS * 4, usage: BU.UNIFORM | BU.COPY_DST });
            traceModule = device.createShaderModule({ label: `${name}-trace`, code: screenSpaceReflectionWGSL() });
        }
        const mipmapped = task.sourceTexture._colorTexture!.mipLevelCount > 1;
        if (!pipeline || mipmapped !== layoutMipmapped) {
            layout = device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: SS.FRAGMENT, buffer: { type: "uniform" } },
                    { binding: 1, visibility: SS.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
                    { binding: 2, visibility: SS.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
                    { binding: 3, visibility: SS.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
                    { binding: 4, visibility: SS.FRAGMENT, texture: { sampleType: mipmapped ? "float" : "unfilterable-float" } },
                    { binding: 5, visibility: SS.FRAGMENT, sampler: { type: mipmapped ? "filtering" : "non-filtering" } },
                    { binding: 6, visibility: SS.FRAGMENT, texture: { sampleType: "float", viewDimension: "cube" } },
                    { binding: 7, visibility: SS.FRAGMENT, sampler: { type: "filtering" } },
                    { binding: 8, visibility: SS.FRAGMENT, texture: { sampleType: "depth" } },
                ],
            });
            pipeline = device.createRenderPipeline({
                label: name,
                layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
                vertex: { module: traceModule!, entryPoint: "ssrVertex" },
                fragment: { module: traceModule!, entryPoint: "ssrFragment", targets: [{ format: "rgba16float" }] },
                primitive: { topology: "triangle-list" },
            });
            layoutMipmapped = mipmapped;
            resolvePipeline = null;
            bindGroup = null;
        }
        outputAttachment.view = output._colorView!;
        attachment.view = reducedView ?? output._colorView!;
    }

    /** Resolve the environment binding; without one, an empty cube keeps the layout valid and intensity 0 skips it. */
    function readEnvironment(): void {
        const environment = task.environment;
        if (!environment) {
            if (!emptyCube) {
                emptyCube = device!.createTexture({
                    label: `${name}-no-environment`,
                    size: { width: 1, height: 1, depthOrArrayLayers: 6 },
                    format: "rgba16float",
                    usage: TU.TEXTURE_BINDING,
                });
                emptyCubeView = emptyCube.createView({ dimension: "cube" });
                emptyCubeSampler = getTrilinearSampler(engine);
            }
            environmentView = emptyCubeView;
            environmentSampler = emptyCubeSampler;
            environmentScale = environmentOffset = 0;
        } else if ("_view" in environment) {
            environmentView = environment._view;
            environmentSampler = environment._sampler;
            // A `CubeTexture` environment is assumed to come from `prefilterCubeTexture`.
            environmentScale = PREFILTER_LOD_GENERATION_SCALE;
            environmentOffset = 0;
        } else {
            environmentView = environment.specularCubeView;
            environmentSampler = environment.cubeSampler;
            environmentScale = environment.lodGenerationScale;
            environmentOffset = environment.lodGenerationOffset ?? 0;
        }
    }

    function refreshBindings(): void {
        readEnvironment();
        const hiz = task.depthPyramid.texture;
        const depth = task.depthPyramid.source!;
        const color = task.sourceTexture._colorTexture!;
        const normal = task.normalTexture._colorTexture!;
        const reflectivity = task.reflectivityTexture._colorTexture!;
        if (
            !bindGroup ||
            boundHiZ !== hiz.texture ||
            boundDepth !== depth.texture ||
            boundColor !== color ||
            boundNormal !== normal ||
            boundReflectivity !== reflectivity ||
            boundEnvironment !== environmentView ||
            boundEnvironmentSampler !== environmentSampler
        ) {
            bindGroup = device!.createBindGroup({
                label: `${name}-inputs`,
                layout: layout!,
                entries: [
                    { binding: 0, resource: { buffer: uniform! } },
                    { binding: 1, resource: hiz.view },
                    { binding: 2, resource: normal.createView() },
                    { binding: 3, resource: reflectivity.createView() },
                    { binding: 4, resource: color.createView() },
                    { binding: 5, resource: layoutMipmapped ? getTrilinearSampler(engine) : getNearestSampler(engine) },
                    { binding: 6, resource: environmentView! },
                    { binding: 7, resource: environmentSampler! },
                    { binding: 8, resource: depth.view },
                ],
            });
            boundHiZ = hiz.texture;
            boundDepth = depth.texture;
            boundColor = color;
            boundNormal = normal;
            boundReflectivity = reflectivity;
            boundEnvironment = environmentView;
            boundEnvironmentSampler = environmentSampler;
            bindingVersion++;
            upsampleInputs.uniform = uniform!;
            upsampleInputs.depth = depth.view;
            upsampleInputs.normal = normal;
            upsampleInputs.reflectivity = reflectivity;
            upsampleInputs.environment = environmentView!;
            upsampleInputs.environmentSampler = environmentSampler!;
        }
    }

    function upload(): void {
        const camera = task.camera;
        const width = task.sourceTexture._width;
        const height = task.sourceTexture._height;
        const projection = getProjectionMatrix(camera, getEffectiveAspectRatio(camera, width, height));
        let changed = !projectionReady;
        for (let i = 0; i < 16; i++) {
            const value = Math.fround(projection[i]!);
            if (!Number.isFinite(value)) {
                throw new Error(`"${name}": camera projection must contain finite float32 values.`);
            }
            changed ||= data[i] !== value;
        }
        if (changed) {
            const inverse = invertMat4(projection);
            if (!inverse) {
                throw new Error(`"${name}": camera projection is singular.`);
            }
            packMat4IntoF32(data, projection, 0);
            packMat4IntoF32(data, inverse, 16);
            projectionReady = true;
        }
        // The environment lookup turns view-space reflections to world space with this matrix's transposed rotation.
        packMat4IntoF32(data, getViewMatrix(camera), 32);
        data[48] = width;
        data[49] = height;
        data[50] = tracedWidth;
        data[51] = tracedHeight;
        data[52] = task.maxDistance;
        data[53] = task.maxSteps;
        data[54] = task.thickness;
        data[55] = task.bias;
        data[56] = task.edgeFade;
        data[57] = task.maxRoughness;
        data[58] = task.roughnessFadeStart;
        data[59] = camera.ortho ? 1 : 0;
        data[60] = task.roughnessBlur;
        data[61] = layoutMipmapped ? Math.min(task.sourceTexture._colorTexture!.mipLevelCount - 1, MAX_COLOR_LOD) : 0;
        // Receiver-filter σ cap in traced pixels, relative to the traced height so the blur looks alike at any resolution,
        // and the coarsest level of the filtered trace's mip chain.
        data[62] = tracedHeight * 0.5;
        data[63] = mipLevelCount(tracedWidth, tracedHeight) - 1;
        data[64] = environmentScale;
        data[65] = environmentOffset;
        data[66] = task.environment ? task.environmentIntensity : 0;
        data[67] = task.environmentRotationY;
        data[68] = task.minReflectance;
        device!.queue.writeBuffer(uniform!, 0, data as Float32Array<ArrayBuffer>);
    }

    const task: ScreenSpaceReflectionTask = {
        name,
        engine,
        scene,
        _passes: [],
        sourceTexture: config.sourceTexture,
        depthPyramid: config.depthPyramid,
        normalTexture: config.normalTexture,
        reflectivityTexture: config.reflectivityTexture,
        camera: config.camera,
        outputTexture: output,
        enabled: true,
        maxDistance: config.maxDistance ?? 100,
        maxSteps: config.maxSteps ?? 128,
        thickness: config.thickness ?? 0.1,
        bias: config.bias ?? 0,
        edgeFade: config.edgeFade ?? 0.05,
        maxRoughness: config.maxRoughness ?? 0.6,
        roughnessFadeStart: config.roughnessFadeStart ?? Math.min(0.4, config.maxRoughness ?? 0.6),
        minReflectance: config.minReflectance ?? 0,
        roughnessBlur: config.roughnessBlur ?? 1,
        environment: config.environment ?? null,
        environmentIntensity: config.environmentIntensity ?? 1,
        environmentRotationY: config.environmentRotationY ?? 0,
        _resolution: null,
        record(): void {
            validateControls(task);
            prepare(false);
        },
        execute(): number {
            assertOpen();
            if (!pipeline) {
                throw new Error(`"${name}": record SSR before executing it.`);
            }
            validateControls(task);
            prepare(task.enabled);
            if (!task.enabled) {
                // Disabled: no input of the trace is read (its producers may be disabled too) and the filter's targets go.
                destroyResolve();
                if (!disabledCleared) {
                    engine._currentEncoder.beginRenderPass(outputPass).end();
                    disabledCleared = true;
                }
                return 0;
            }
            refreshBindings();
            upload();
            const encoder = engine._currentEncoder;
            // The filter's targets (two mip chains and the lobe, the largest SSR allocation) live only while frames blur.
            const blur = task.roughnessBlur > 0 && task.maxRoughness > 0;
            if (!blur) {
                destroyResolve();
            }
            const filter = blur ? prepareResolve() : null;
            if (filter) {
                drawFullscreen(encoder, filter.tracePass, resolvePipeline!, bindGroup!);
                recordPreparedMipmaps(encoder, filter.mips);
                drawFullscreen(encoder, passDescriptor, filterPipeline!, filter.filter!);
            } else {
                drawFullscreen(encoder, passDescriptor, pipeline!, bindGroup!);
            }
            const passes = filter ? 2 + filter.mips.length : 1;
            disabledCleared = false;
            if (!reducedView) {
                return passes;
            }
            upsampleInputs.version = bindingVersion;
            return passes + task._resolution!._upsample(encoder, device!, upsampleInputs, output);
        },
        dispose(): void {
            if (!disposed) {
                releaseOwned();
                disposed = true;
            }
        },
    };
    validateControls(task);
    validateDescriptors(task);
    return task;
}
