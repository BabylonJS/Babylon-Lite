import type { Mesh, MeshGPU } from "../mesh/mesh.js";
import type { StorageBuffer } from "../resource/storage-buffer.js";
import type { Texture2D, Texture2DOptions, Texture2DRecoverySource } from "../texture/texture-2d.js";
import type { PixelsTexture2DOptions } from "../texture/pixels-texture.js";
import type { TypedPixelsTexture2DOptions } from "../texture/typed-pixels-texture.js";
import { _setHpmAllocator } from "../math/_matrix-allocator.js";
import type { SurfaceContext, SurfaceOptions } from "./surface.js";
import { _buildSurface, _refreshScRT, resizeSurface, setSurfaceSize } from "./surface.js";
import { _ENGINE_TAG } from "./version.js";
import type { GpuFrameTimer } from "./gpu-timer.js";
import type { GpuTaskTimer } from "./gpu-task-timer.js";
import type { RenderTaskGpuTimings } from "./gpu-task-timing.js";
import type { DeviceLostRecoveryState } from "./device-lost-recovery.js";
import type { EngineGpuEvents } from "./engine-gpu-events.js";
import type { SceneContext } from "../scene/scene-core.js";
import type { Renderable } from "../render/renderable.js";
import { createDevice } from "./device.js";
import type { DeviceContext } from "./device.js";

export { _getAdapterOptions, _installAdapterOptions, _installDeviceFeaturesResolver } from "./device.js";

// Module-scoped visibility epoch. setSubtreeVisible (scene/visibility.ts,
// loaded only by KHR_node_visibility / KHR_animation_pointer features) bumps
// this. Per-scene bundle caches compare against it for invalidation.
export let _vis = 0;
export function bumpVisibilityEpoch(): void {
    _vis = (_vis + 1) | 0;
}

/**
 * A surface Babylon Lite can render into. Either a DOM canvas (main thread) or an
 * `OffscreenCanvas` (e.g. one transferred to a Web Worker via
 * `transferControlToOffscreen()`). Both expose `getContext("webgpu")` plus a
 * read/write backing-store `width`/`height`; only the DOM canvas exposes layout
 * (`clientWidth`/`clientHeight`) and attributes (`setAttribute`).
 */
export type RenderCanvas = HTMLCanvasElement | OffscreenCanvas;

/**
 * Handle to the WebGPU engine — pure state, no attached methods.
 *
 * The engine owns its {@link DeviceContext} and all device-scoped GPU resources (textures,
 * buffers, pipelines, bind groups). It also **is itself a {@link SurfaceContext}** bound to the
 * canvas passed into `createEngine` — the primary surface. Additional canvases can be
 * attached via `createSurface(engine, canvas, ...)`; GPU resources are shared across all
 * surfaces because they're device-scoped, while each surface owns its own swapchain
 * context.
 */
export interface EngineContext extends SurfaceContext {
    /** Device owned by this engine and destroyed by `disposeEngine`, whether it was passed in
     *  from `createDevice` or acquired by `createEngine`. */
    readonly device: DeviceContext;
    /** Rendering surfaces attached to this engine, in registration order. Index 0 is
     *  the engine itself (the primary surface) — the tuple type guarantees at least
     *  one entry so `engine.surfaces[0]` is always defined. Use
     *  `createSurface(engine, canvas, ...)` to append more. */
    readonly surfaces: readonly [SurfaceContext, ...SurfaceContext[]];
    /** @internal Same array as {@link surfaces}, but typed as a mutable tuple so the
     *  module-internal mutators (`createSurface`, `disposeSurface`, `disposeEngine`)
     *  can splice into it without casting away the public readonly contract. */
    _surfaces: [SurfaceContext, ...SurfaceContext[]];

    /** Number of GPU draw calls in the latest {@link renderFrame} call, summed across its selected surfaces. */
    drawCallCount: number;

    /** Instrumented GPU interval for the last measured frame, in milliseconds — from the beginning of
     *  the opening marker dispatch through the end of the closing marker dispatch, including every command
     *  recorded for the frame and the two marker dispatches themselves. It is 0 until the first measured
     *  frame and while timing is disabled. Readback is asynchronous and does not stall rendering. */
    gpuFrameTimeMs: number;
    /** @internal GPU frame timer, lazily created the first time GPU timing is enabled (null when the
     *  device is unsupported, undefined until the first {@link setGpuTimingEnabled} call dynamic-imports
     *  the timer module). */
    _gpuTimer?: GpuFrameTimer | null;
    /** @internal Per-frame timing hooks installed by {@link setGpuTimingEnabled} (closing over the timer,
     *  from the dynamic-imported timer module). Begin/end are defined exactly while frame timing is enabled;
     *  the resolve hook may remain assigned to task timing independently. {@link renderFrame} only optional-chains them, so none of the timer code is statically
     *  reachable from the always-bundled engine — scenes that never enable timing ship zero bytes of it
     *  (mirrors the screenshot `_captureService` hook). The timestamps are written *into the frame's command
     *  encoder* (begin first, end last) so the GPU executes them contiguously around that frame's work;
     *  `_gpuTimerResolve` runs after the frame's submit to read the pair back asynchronously. */
    _gpuTimerBegin?: (encoder: GPUCommandEncoder) => void;
    /** @internal See `_gpuTimerBegin`. */
    _gpuTimerEnd?: (encoder: GPUCommandEncoder) => void;
    /** @internal Shared post-submit resolver for enabled frame and/or task timing. */
    _gpuTimerResolve?: () => void;
    /** @internal Latest desired on/off state requested via {@link setGpuTimingEnabled}, used to apply the
     *  correct state if timing is toggled while the timer module is still being dynamic-imported. */
    _gpuTimerWanted?: boolean;
    /** @internal Lazily-created task GPU timer resources, owned by the optional profiler module. */
    _gpuTaskTimer?: GpuTaskTimer | null;
    /** @internal Latest desired on/off state for task GPU profiling while its dynamic import is pending. */
    _gpuTaskTimerWanted?: boolean;
    /** @internal Incremented on each task-profiler enable/disable so stale async readbacks cannot publish after a later toggle. */
    _gpuTaskTimerEpoch?: number;
    /** @internal Last public task-timing snapshot published by the optional profiler. */
    _gpuTaskTimingResult?: RenderTaskGpuTimings;
    /** @internal Restores frame graphs wrapped by the optional task GPU profiler. */
    _gpuTaskTimerDisable?: () => void;
    /** @internal Optional task-profiler and frame-work resolver included in `_gpuTimerResolve` after the frame command buffer is submitted. */
    _gpuTaskTimerResolve?: (encoder?: GPUCommandEncoder, submitted?: boolean) => void;
    /** @internal Optional task-profiler seam measuring a scope's first through last render or compute pass. */
    _gpuTaskTimerScope?: (name: string, begin: boolean) => void;

    /**
     * When true, world matrices are computed using Float64 intermediate precision
     * and downcast to Float32 at GPU upload time. Defaults to false.
     */
    useHighPrecisionMatrix: boolean;

    /**
     * When true, every scene on this engine uses the floating-origin (eye-relative
     * upload) trick to render large-world coordinates without F32 jitter. Requires
     * `useHighPrecisionMatrix: true`. Defaults to false.
     *
     * LWR is engine-wide: all scenes created against this engine inherit the
     * mode. The LWR runtime module (`large-world/floating-origin.js`) is
     * dynamically imported during `createEngine` only when this flag is true,
     * so non-LWR engines never pull the module into their bundle.
     */
    useFloatingOrigin: boolean;

    /** @internal */
    _device: GPUDevice;
    /** @internal Live high-level storage allocations owned by this engine. */
    _storageBuffers?: Set<StorageBuffer>;
    /** @internal Installed lazily by the storage-buffer module. */
    _disposeStorageBuffers?: () => void;
    /** @internal Managed resource disposal callbacks installed behind `_disposeStorageBuffers`. */
    _managedResourceDisposers?: Array<() => void>;
    /** @internal Installed only while independent managed resource families are live. */
    _disposeManagedResources?: () => void;
    /** @internal Constant missing-attribute buffer, installed only by storage-backed geometry. */
    _getVertexDefaultBuffer?: (gpu: MeshGPU) => GPUBuffer | null;
    /** @internal Bumped when a managed resource handle is destroyed or replaced. */
    _resourceEpoch?: number;
    /** @internal Shared 1×1 white texture used as the default baseColor / ORM for
     *  factor-only PBR materials (created via `createPbrMaterial` without textures).
     *  A white ORM yields `metallic = metallicFactor`, `roughness = roughnessFactor`,
     *  matching the glTF/Babylon.js defaults. Lazily created on first use by the
     *  fallback resolver that `createPbrMaterial` installs into the PBR pipeline, so
     *  loader-only PBR scenes pay zero bundle bytes. Device-lost recovery clears it
     *  before rebuilding PBR groups so the resolver recreates it on the replacement
     *  device. */
    _pbrFallbackTex?: Texture2D;
    /** @internal GPU error / device-lost listeners, installed by the first `onEngineGpuError` / `onEngineDeviceLost`. */
    _gpuEvents?: EngineGpuEvents;
    /** @internal Seam device-lost recovery calls after replacing `_device`, so listeners follow the new device. */
    _attachGpuEvents?: (engine: EngineContext) => void;
    /** @internal */
    _dlr?: DeviceLostRecoveryCapture;
    /** @internal Installed only by recovery opt-in; keeps already-captured dynamic sources current across disable/re-enable. */
    _updateCapturedDynamicTexture?: (tex: Texture2D, source: GPUCopyExternalImageSource, flipY: boolean, premultipliedAlpha: boolean) => void;
    /** @internal */
    _deviceLostRecovery?: DeviceLostRecoveryState;
    /** @internal Current loop intent, including while its frame scheduling is suspended. */
    _loop?: EngineLoop;
    /** @internal Whether engine teardown has started. */
    _disposed?: boolean;
    /** @internal Opt-in first-frame scheduler. No callback means the core canceled the current
     *  frame and is about to detach the loop. Returning no handle defers the first frame. */
    _loopLifecycle?: (render?: FrameRequestCallback) => number | undefined;
    /** @internal Opt-in preparation of facade samplers for a new attachment allocation. */
    _prepareAttachmentSamplers?: (color: Texture2D, depth: Texture2D | null, previousDevice: GPUDevice) => (() => void) | undefined;

    // ─── Per-frame transient state ─────────────────────────────────────
    /** @internal Encoder being filled this frame. Set by `renderFrame` before each context's
     *  `_update`/`_record`; consumed by frame-graph tasks and pre-passes. */
    _currentEncoder: GPUCommandEncoder;
    /** @internal Frame delta in ms (read by scenes that don't override fixedDeltaMs). */
    _currentDelta: number;
    /** @internal */
    _cbs: GPUCommandBuffer[];
    /** @internal Frame-boundary flush installed on the first queued GPU resource retirement. */
    _flushGpuRetirements?: (engine: EngineContext) => void;
    /** @internal Opt-in frame boundary for features collecting per-draw work. */
    _finishOptionalFrame?: (submitted: boolean) => void;
    /** @internal GPU resource disposers waiting for the next frame command buffer to be submitted. */
    _retirements?: Array<() => void> | null;
    /** @internal Retirement batches whose queue fence has not resolved yet. Kept reachable so engine
     *  teardown and device-lost recovery can still claim and run them synchronously. */
    _retiring?: Set<Array<() => void>> | null;

    /** @internal Per-renderable update closure wrapper. Set when the engine
     *  was created with `useFloatingOrigin: true`. Wraps a renderable's bare
     *  `update` closure so that when the active camera's `worldMatrixVersion`
     *  changes — the floating-origin offset being that camera's world position —
     *  the wrapper calls `invalidate()` (which resets the renderable's
     *  `_lastWorldVersion` to -1) before invoking the inner update — forcing
     *  the next mesh-UBO re-pack to pick up the new FO offset. Undefined when
     *  FO is off, so non-LWR renderables skip FO version tracking entirely
     *  and stay in the slim shared closure (~80-150 bytes lighter per bundle
     *  for FO-off scenes). */
    _wrapRenderableForFO?: (inner: () => void, scene: import("../scene/scene-core.js").SceneContext, invalidate: () => void) => () => void;

    /** @internal Factory that produces a mesh-world UBO packer with the
     *  scene's floating-origin offset captured. Set when the engine was
     *  created with `useFloatingOrigin: true`. Renderables resolve their
     *  packer once at construction with
     *  `engine._makePackMeshWorld?.(scene) ?? packMat4IntoF32`; non-LWR
     *  engines leave it undefined and renderables fall through to the bare
     *  precision-only packer. Splitting the offset-subtracting variant out
     *  of the always-bundled packer (BJS-style "method override when LWR is
     *  on") keeps the 3 subtraction lines + the `_foOffset` captures out of
     *  non-LWR bundles (~140 bytes saved per FO-off bundle). */
    _makePackMeshWorld?: (
        scene: import("../scene/scene-core.js").SceneContext
    ) => (view: Float32Array, mat: import("../math/types.js").Mat4 | Float32Array | Float64Array, offsetFloats: number, srcOffsetFloats: number) => void;

    /** @internal Floating-origin offset applier for positional light entries.
     *  Set only when the engine was created with `useFloatingOrigin: true`
     *  (dynamic-imported from `large-world/floating-origin.js`). Each color pass
     *  repacks the shared lights UBO and applies this offset before comparing
     *  against the last upload. A camera move or replacement refreshes
     *  changed positions without a separate version key. */
    _applyLightFoOffset?: (data: Float32Array, scene: import("../scene/scene-core.js").SceneContext) => void;
}

/**
 * Minimal surface an engine sees for anything it renders. Scenes (and any other
 * future renderable thing) register themselves as a `RenderingContext` and
 * own their own update / record logic. Engine knows nothing of scene internals.
 */
export interface RenderingContext {
    /** @internal Discriminator used by opt-in device-loss recovery handlers. */
    readonly _kind: string;
    /** @internal Draw calls produced by pre-pass work during `_update` (shadows + pre-passes). */
    _drawCallsPre: number;
    /** Clear color used when this context is the first active one in a frame. */
    clearColor: GPUColorDict;
    /** @internal Run per-frame update work (beforeRender hooks, shadow + pre-passes, UBO updates,
     *  transparent sort). Reads / mutates engine state via `engine._currentEncoder` and
     *  `engine._currentDelta`. */
    _update(): void;
    /** @internal Drive this context's GPU work — typically delegates to
     *  `frameGraph.execute()`. Returns draw-call count. */
    _record(): number;
    /** @internal Optional. Called by the engine when the canvas backing-store size changes.
     *  Implementations should rebuild any canvas-sized GPU resources (e.g. ask
     *  their frame graph to rebuild so render targets get re-allocated). */
    _resize?(): void;
}

/**
 * Return the rendering contexts currently registered on `surface`, in render order.
 *
 * The returned readonly array is the surface's live registry view, not a snapshot:
 * later registrations and removals are visible through the same reference without
 * allocating on each query.
 */
export function getRenderingContexts(surface: SurfaceContext): readonly RenderingContext[] {
    return surface._renderingContexts;
}

/**
 * Return a stable string identifying the concrete family of `context`.
 *
 * Current core values are `"scene"`, `"frame-graph-context"`, `"effect-renderer"`,
 * `"sprite-renderer"`, and `"text-renderer"`.
 *
 * The return type is intentionally a raw `string`, not a string-literal union,
 * so adding a rendering-context family is not a breaking API change. Treat the
 * values above as the documented set to match against.
 *
 * Throws when `context` is not a rendering context created by Lite.
 */
export function getRenderingContextKind(context: RenderingContext): string {
    if (!context || typeof context._kind !== "string") {
        throw new TypeError("Invalid RenderingContext: missing internal kind discriminator");
    }
    return context._kind;
}

/** @internal */
interface DeviceLostRecoveryCapture {
    t(tex: Texture2D, source: Texture2DRecoverySource): void;
    dt(tex: Texture2D, width: number, height: number, format: GPUTextureFormat, levels: number, samplerDesc: GPUSamplerDescriptor): void;
    c<Args extends unknown[]>(renderable: Renderable, builder: (...args: Args) => Renderable | Promise<Renderable>, ...args: Args): void;
    x(
        source: GPUCopyExternalImageSource,
        width: number,
        height: number,
        format: GPUTextureFormat,
        levels: number,
        samplerDesc: GPUSamplerDescriptor,
        flipY: boolean,
        premultipliedAlpha: boolean,
        upload: (source: GPUCopyExternalImageSource) => Promise<Texture2D>
    ): Promise<Texture2D>;
    d(base: Texture2D, derived: Texture2D): void;
    u(tex: Texture2D, url: string, opts: Texture2DOptions): void;
    s(tex: Texture2D, r: number, g: number, b: number, a: number): void;
    b(tex: Texture2D, bitmap: ImageBitmap | null, srgb: boolean, mipMaps: boolean, fallback?: Uint8Array): void;
    p(tex: Texture2D, data: Uint8Array, options: PixelsTexture2DOptions): void;
    pt(tex: Texture2D, data: ArrayBufferView, options: TypedPixelsTexture2DOptions, format: GPUTextureFormat, stride: number): void;
    r(tex: Texture2D, width: number, height: number, format: GPUTextureFormat, samplerDesc: GPUSamplerDescriptor): void;
    w(tex: Texture2D, data: ArrayBufferView, x: number, y: number, width: number, height: number, dataOffset?: number, bytesPerRow?: number): void;
    m(
        mesh: Mesh,
        uv2s: Float32Array | null | undefined,
        tangents: Float32Array | null | undefined,
        colors: Float32Array | null | undefined,
        gpuIndices: Uint16Array | Uint32Array,
        indexFormat: GPUIndexFormat
    ): void;
    e(scene: SceneContext, url: string, brdfUrl: string): void;
    h(scene: SceneContext, url: string, faceSize: number): void;
}

/** @internal Return true if `context` is already registered on `surface`. */
export function isRenderingContextRegistered(surface: SurfaceContext, context: RenderingContext): boolean {
    return surface._renderingContexts.indexOf(context) !== -1;
}

/** @internal Register a rendering context with `surface`. Returns false if already present. */
export function registerRenderingContext(surface: SurfaceContext, context: RenderingContext): boolean {
    if (surface._renderingContexts.indexOf(context) !== -1) {
        return false;
    }
    surface._renderingContexts.push(context);
    return true;
}

/** @internal Unregister a rendering context from `surface`. Returns false if not present. */
export function unregisterRenderingContext(surface: SurfaceContext, context: RenderingContext): boolean {
    const list = surface._renderingContexts;
    const i = list.indexOf(context);
    if (i === -1) {
        return false;
    }
    list.splice(i, 1);
    return true;
}

export interface RenderTargetSize {
    readonly width: number;
    readonly height: number;
}

/**
 * Options for `createEngine`. Per-surface options for the primary surface (the canvas
 * passed to `createEngine`) come from {@link SurfaceOptions} and are passed alongside
 * the engine options as a single union: `createEngine(canvas, opts: EngineOptions & SurfaceOptions)`.
 */
export interface EngineOptions extends SurfaceOptions {
    /** Use {@link EngineDeviceOptions} when supplying a previously created device. */
    device?: never;
    /**
     * Extra WebGPU device limits to request when calling `adapter.requestDevice()`.
     * Use to raise per-device caps such as `maxColorAttachmentBytesPerSample` (default 32),
     * which is required when rendering into many MRT attachments. Caller is responsible for
     * staying within the adapter's reported limits.
     */
    requiredLimits?: Record<string, GPUSize64 | undefined>;
    /**
     * Enable Float64 intermediate precision for world matrix computations. Defaults to false.
     */
    useHighPrecisionMatrix?: boolean;
    /**
     * Enable floating-origin (Large World Rendering) for every scene on this engine.
     * Requires `useHighPrecisionMatrix: true` — throws synchronously if set without it.
     * Defaults to false.
     *
     * When true, `createEngine` dynamically imports the LWR runtime
     * (`large-world/floating-origin.js`) so engines without LWR never pull the
     * module into their bundle (tree-shaken via the dynamic-import gate, same
     * pattern as the F64 storage module).
     */
    useFloatingOrigin?: boolean;
}

/** Engine/surface settings for a device from createDevice; acquisition settings belong to createDevice. */
export interface EngineDeviceOptions extends Omit<EngineOptions, "requiredLimits" | "device"> {
    device: DeviceContext;
    requiredLimits?: never;
    requiredFeatures?: never;
}

/** Create an engine that takes ownership of a device from `createDevice`. A device backs only one engine;
 *  if initialization fails before ownership transfers, the caller retains an unclaimed device. */
export function createEngine(canvas: RenderCanvas, options: EngineDeviceOptions): Promise<EngineContext>;
/** Create the Babylon Lite engine bound to `canvas`. Acquires the GPU adapter + device,
 *  configures the canvas's WebGPU context, and returns an `EngineContext` that *is also*
 *  the primary `SurfaceContext` — i.e. the returned engine is itself the surface for the
 *  given canvas. Additional canvases can be attached afterwards via
 *  `createSurface(engine, otherCanvas, ...)`; they share device-scoped GPU resources
 *  (textures, meshes, pipelines, bind groups) with the engine and with each other.
 *
 *  Accepts either a DOM canvas (main thread) or an `OffscreenCanvas` (e.g. transferred
 *  to a Web Worker) — see {@link RenderCanvas}. */
export function createEngine(canvas: RenderCanvas, options?: EngineOptions): Promise<EngineContext>;
export async function createEngine(canvas: RenderCanvas, options?: EngineOptions | EngineDeviceOptions): Promise<EngineContext> {
    const useHpm = !!options?.useHighPrecisionMatrix;
    const useFO = !!options?.useFloatingOrigin;
    if (useFO && !useHpm) {
        throw new Error("Babylon Lite: useFloatingOrigin requires useHighPrecisionMatrix on the engine.");
    }
    // Dynamic `await import` keeps the F64 backing module out of HPM-off
    // bundles entirely: bundlers cannot prove the truthy branch of a runtime
    // ternary is dead, so a static import of `_mat4-storage-f64.js` was
    // retained in every bundle even with `sideEffects: false`. Splitting it
    // behind `if (useHpm)` lets HPM-off builds drop the module; HPM-on builds
    // load it as a side chunk on demand and install the F64 allocator into
    // the process-global lazy singleton in `_matrix-allocator.ts`. The
    // allocator module itself is statically imported above — it's the
    // F64-specific module that we gate dynamically.
    // **Constraint:** allocator is process-global — mixing HPM and non-HPM
    // engines on the same page is unsupported (see
    // `docs/lite/architecture/36-high-precision-matrix.md`).
    if (useHpm) {
        const { allocateF64Mat4 } = await import("../math/_mat4-storage-f64.js");
        _setHpmAllocator(allocateF64Mat4);
    }

    // Same dynamic-import trick for the LWR runtime. Every consumer of the FO
    // runtime reaches it through an engine field left undefined when FO is off,
    // so nothing here imports `floating-origin.js` statically. The module's only
    // static edge is the package root re-exporting `getFloatingOriginOffset`,
    // which tree-shakes away when a scene never imports it — so non-LWR bundles
    // drop the module either way.
    let _wrapRenderableForFO: EngineContext["_wrapRenderableForFO"];
    let _makePackMeshWorld: EngineContext["_makePackMeshWorld"];
    let _applyLightFoOffset: EngineContext["_applyLightFoOffset"];
    if (useFO) {
        const [{ wrapRenderableForFO, applyLightFoOffset }, { makePackMeshWorld }] = await Promise.all([
            import("../large-world/floating-origin.js"),
            import("../large-world/pack-mat4-with-offset.js"),
        ]);
        _wrapRenderableForFO = wrapRenderableForFO;
        _makePackMeshWorld = makePackMeshWorld;
        _applyLightFoOffset = applyLightFoOffset;
    }

    // Forward the engine options whole: `requiredLimits` is the only acquisition setting they carry, and an installed
    // feature resolver (`createEngineWithFeatures`) reads its extra fields from the same object.
    const deviceContext = options?.device ?? (await createDevice(options));
    if (deviceContext._claimed) {
        throw new Error("A DeviceContext can be used by only one engine and not after disposeDevice.");
    }
    // eslint-disable-next-line no-console
    console.log(`${_ENGINE_TAG} - WebGPU engine`);
    // The engine extends `SurfaceContext`, so we need to assemble both the engine-only
    // fields AND the per-canvas surface fields onto a single object. `_buildSurface`
    // reads `engine._device` at call time, so we seed the object with `_device` up front;
    // `Object.assign` then evaluates both source expressions (the engine-only literal and
    // the `_buildSurface` result) before copying, letting us merge both in one call. The
    // surface supplies the engine's self-reference, and `surfaces` exposes `_surfaces`
    // as a readonly tuple.
    const engine = { _device: deviceContext._device } as EngineContext;
    const surfaces: [EngineContext, ...SurfaceContext[]] = [engine];
    Object.assign(
        engine,
        {
            surfaces, // public readonly view of `_surfaces` (same underlying array)
            _surfaces: surfaces,
            device: deviceContext,
            drawCallCount: 0,
            gpuFrameTimeMs: 0,
            useHighPrecisionMatrix: useHpm,
            useFloatingOrigin: useFO,
            _currentEncoder: undefined,
            _currentDelta: 0,
            _cbs: [],
            _wrapRenderableForFO,
            _makePackMeshWorld,
            _applyLightFoOffset,
        } satisfies Partial<EngineContext>,
        _buildSurface(engine, canvas, options)
    );

    // Size the canvas backing store first (so the swap texture is acquired at the final
    // size), then populate the swapchain target from the first current texture so its
    // `_colorView`/`_width`/`_height` are non-null before the frame graph builds.
    resizeSurface(engine);
    _refreshScRT(engine);
    // Ownership transfers only after initialization succeeds, so a failed call leaves the device disposable.
    deviceContext._claimed = true;

    return engine;
}

/** Resize every surface attached to this engine (including the engine's own primary
 *  surface). For DOM-canvas surfaces, snaps the swapchain backing store to the current
 *  `clientWidth × clientHeight × devicePixelRatio` (capped by each surface's
 *  `maxDevicePixelRatio` before applying any hardware scaling level). For `OffscreenCanvas` surfaces this is a no-op per surface —
 *  call `setSurfaceSize` on the specific surface instead, since an `OffscreenCanvas`
 *  has no layout. */
export function resizeEngine(engine: EngineContext): void {
    for (const surface of engine.surfaces) {
        resizeSurface(surface);
    }
}

/** Set the engine's primary-surface swapchain backing-store size directly, in device
 *  pixels. Convenience wrapper around `setSurfaceSize(engine, w, h)` since the engine
 *  *is* its own primary surface — for auxiliary surfaces, prefer calling `setSurfaceSize`
 *  on the specific target. */
export function setEngineSize(engine: EngineContext, widthPx: number, heightPx: number): void {
    setSurfaceSize(engine, widthPx, heightPx);
}

/** @internal Return the canvas-backed render target dimensions for a surface (or the
 *  engine, since the engine itself is a surface). In the frame-graph architecture,
 *  render targets are owned by `RenderingContext`s rather than the engine itself;
 *  this helper exposes the swapchain size for callers that just need it. */
export function getRenderTargetSize(surface: SurfaceContext): RenderTargetSize {
    const c = surface.canvas;
    return { width: c.width, height: c.height };
}

let beforeRenderFrame: ((engine: EngineContext, deltaMs: number) => void) | undefined;

/** @internal Install the scene-independent frame callback dispatcher. */
export function _installEngineFrameCallbacks(frame: NonNullable<typeof beforeRenderFrame>): void {
    beforeRenderFrame = frame;
}

/** @internal A single owner and first-frame wait for each active or deferred engine loop. */
export interface EngineLoop {
    /** @internal */
    _callbackOwned?: boolean;
    /** @internal */
    _firstFrame: Promise<void>;
    /** @internal Present until the first frame has completed or an opt-in policy cancels it. */
    _resolve?: () => void;
    /** @internal Scheduled frame handle, including zero when assigned by the host. */
    _frameId?: number;
}

function createEngineLoop(): EngineLoop {
    let resolve!: () => void;
    const firstFrame = new Promise<void>((done) => (resolve = done));
    return { _firstFrame: firstFrame, _resolve: resolve };
}

/** @internal Create a loop owner and request its initial frame. An optional scheduler can defer
 *  that frame; a supplied owner can carry forward an existing first-frame wait. */
export function _startEngineLoop(engine: EngineContext, loop = createEngineLoop()): EngineLoop {
    engine._loop = loop;
    let lastTime = -1;
    const render = (now: number): void => {
        if (engine._loop !== loop) {
            return;
        }
        resizeEngine(engine);
        _renderFrame(engine, lastTime < 0 ? 0 : lastTime > 0 ? now - lastTime : 16.667);
        lastTime = now;
        if (loop._resolve) {
            loop._resolve();
            loop._resolve = undefined;
        }
        // Frame work can synchronously stop or replace the loop.
        if (engine._loop === loop) {
            loop._frameId = requestAnimationFrame(render);
        }
    };
    loop._frameId = (engine._loopLifecycle ?? requestAnimationFrame)(render);
    return loop;
}

/** @internal Suspend an existing loop without changing its intent or wait. */
export function _cancelEngineLoopFrame(loop: EngineLoop): void {
    if (loop._frameId !== undefined) {
        cancelAnimationFrame(loop._frameId);
    }
}

/**
 * Start the render loop or join its shared first-frame wait.
 * Scenes registered via `registerScene()` before this call are included in
 * the first frame; later registrations join on subsequent frames. Adopts an
 * active loop started by `runRenderLoop` without scheduling another one.
 * The wait normally fulfills after the first frame has rendered. If the loop
 * is stopped during opt-in device recovery, or recovery fails, it fulfills
 * without a frame; recovery failures are reported through `onRecoveryFailed`.
 */
export function startEngine(engine: EngineContext): Promise<void> {
    const loop = engine._loop ?? _startEngineLoop(engine);
    loop._callbackOwned = false;
    return loop._firstFrame;
}

/** Resolve when every GPU command submitted before this call has completed.
 *  This does not wait for deferred resource releases; use `waitForGpuResourceRetirements` for teardown.
 *  This is a synchronization boundary for infrequent lifecycle transitions such as revealing a fully
 *  prepared scene; frame loops should not await it during steady rendering. */
export function waitForGpuIdle(engine: EngineContext): Promise<void> {
    return engine._device.queue.onSubmittedWorkDone();
}

/** Stop the render loop. */
export function stopEngine(engine: EngineContext): void {
    const loop = engine._loop;
    if (loop) {
        _cancelEngineLoopFrame(loop);
        engine._loopLifecycle?.();
        engine._loop = undefined;
    }
    // No further frame will submit, so retirements queued by (say) a `removeFromScene` issued right
    // before the stop would otherwise sit pending until `disposeEngine`. Flush them behind a fence.
    engine._flushGpuRetirements?.(engine);
}

/**
 * Render one frame through one shared command encoder and queue submission.
 *
 * Omitting `surfaces` renders every registered engine surface in registration order.
 * Pass a non-empty readonly tuple to render an explicit subset instead. Engine ownership
 * is checked because mixing devices would otherwise produce cryptic WebGPU validation
 * failures; callers must keep the tuple registered through the call and unique.
 */
export function renderFrame(engine: EngineContext, delta: number, surfaces = engine.surfaces): void {
    if (surfaces !== engine.surfaces) {
        for (let i = surfaces.length; i--;) {
            if (surfaces[i]!.engine !== engine) {
                throw new Error("renderFrame: surface belongs to a different engine.");
            }
        }
    }

    _renderFrame(engine, delta, surfaces);
}

function _renderFrame(engine: EngineContext, delta: number, surfaces: readonly [SurfaceContext, ...SurfaceContext[]] = engine._surfaces): void {
    beforeRenderFrame?.(engine, delta);
    // Skip the encoder allocation if no selected surface has any rendering contexts.
    let total = 0;
    for (let i = surfaces.length; i--;) {
        total += surfaces[i]!._renderingContexts.length;
    }
    if (!total) {
        engine.drawCallCount = 0;
        // Nothing left to draw (e.g. the last scene was unregistered). No submit will happen this frame,
        // so any retirement queued by that removal has to be drained behind a fence instead of waiting
        // for a `queue.submit` that will never come.
        return engine._flushGpuRetirements?.(engine);
    }

    const encoder = engine._device.createCommandEncoder({ label: "frame" });
    engine._currentEncoder = encoder;
    engine._currentDelta = delta;
    let submitted = false;
    try {
        // Optional GPU timing: write the frame's opening timestamp into the frame encoder. `_gpuTimerBegin`
        // is undefined unless timing is enabled (its hooks are installed/removed by `setGpuTimingEnabled` from
        // a dynamic-imported module), so a frame that never enabled timing pays only this short-circuit and
        // ships none of the timer code. The begin/end pair is written *into* the encoder so the GPU executes
        // them contiguously around this frame's passes. The published interval also includes both marker
        // dispatches; see `setGpuTimingEnabled` for the public contract.
        engine._gpuTimerBegin?.(encoder);

        total = 0;
        for (let i = 0; i < surfaces.length; i++) {
            const surface = surfaces[i]!;
            // A queued screenshot (`captureScreenshot`) needs this surface's swapchain marked COPY_SRC
            // before its frame texture is acquired — reconfiguring the context EXPIRES the current
            // canvas texture, so it cannot run mid-frame. The hook is installed lazily by
            // `captureScreenshot`, so non-capturing surfaces ship none of the reconfigure code and pay
            // only this short-circuit.
            surface._capturePreFrame?.(surface);
            _refreshScRT(surface);
            const ctxs = surface._renderingContexts;
            for (let j = 0; j < ctxs.length; j++) {
                const s = ctxs[j]!;
                s._update();
                total += s._drawCallsPre + s._record();
            }
        }

        const finalEncoder = engine._currentEncoder;
        // Per-surface screenshot readback hook — undefined (a no-op optional call) until
        // `captureScreenshot(surface)` lazily installs it on that surface, so surfaces that
        // never capture keep this to a single short-circuit and ship none of the readback code.
        // Each service records its surface's swapchain copy into this frame's encoder.
        for (let i = 0; i < surfaces.length; i++) {
            const surface = surfaces[i]!;
            surface._captureService?.(surface, finalEncoder);
        }
        // Closing timestamp goes in just before the frame encoder is finished, so it bookends exactly the
        // frame's recorded GPU work (a no-op short-circuit when timing is disabled).
        engine._gpuTimerEnd?.(finalEncoder);
        engine._cbs[0] = finalEncoder.finish();
        engine._device.queue.submit(engine._cbs);
        submitted = true;
        engine._flushGpuRetirements?.(engine);
        engine.drawCallCount = total;
        // Resolve + read back the timestamp pair asynchronously (its own submit, after the frame's) and
        // publish the latest completed sample to `gpuFrameTimeMs`. Non-blocking — never stalls this frame.
        engine._gpuTimerResolve?.();
    } finally {
        engine._currentEncoder = undefined!;
        engine._finishOptionalFrame?.(submitted);
    }
}

/** Whether GPU frame-time measurement is available on this engine's device — i.e. the adapter offered
 *  the WebGPU `timestamp-query` feature (requested opportunistically by {@link createEngine}). When false,
 *  {@link setGpuTimingEnabled} is a no-op and {@link EngineContext.gpuFrameTimeMs} stays 0. */
export function isGpuTimingSupported(engine: EngineContext): boolean {
    return engine._device.features.has("timestamp-query");
}

/** Enable or disable per-frame GPU timing. Disabled by default and a no-op on devices where
 *  {@link isGpuTimingSupported} is false. While on, {@link EngineContext.gpuFrameTimeMs} is updated
 *  a frame or two behind via asynchronous readback. The value is an instrumented GPU interval: it
 *  includes every command recorded for the frame plus the opening and closing one-workgroup marker
 *  dispatches. It is not CPU/wall-clock time and should not be treated as a marker-free pass duration.
 *
 *  Implementation: the timer module is dynamic-imported on the first enable, so engines that never call
 *  this ship none of it. Once loaded, three tiny per-frame hooks are installed on the engine; while timing
 *  is off they are undefined and {@link renderFrame} only optional-chains them (a no-op short-circuit), so
 *  scenes that never enable timing pay effectively nothing. The opening/closing timestamps are written into
 *  the frame's command encoder so the GPU runs them contiguously around that frame's passes. The first
 *  enable takes effect a microtask later (the GPU resources are created lazily, then reused); subsequent
 *  toggles are synchronous. */
export function setGpuTimingEnabled(engine: EngineContext, enabled: boolean): void {
    if (!enabled) {
        // Clear the frame hooks but keep `_gpuTimer` so its GPU resources are reused if frame timing is
        // re-enabled later. Task timing keeps owning the shared resolve hook when enabled independently.
        engine._gpuTimerWanted = false;
        engine.gpuFrameTimeMs = 0;
        engine._gpuTimerBegin = undefined;
        engine._gpuTimerEnd = undefined;
        engine._gpuTimerResolve = engine._gpuTaskTimerResolve;
        return;
    }
    if (!isGpuTimingSupported(engine)) {
        return;
    }
    engine._gpuTimerWanted = true;
    // Dynamic import (module-cached after the first load — re-enabling triggers no extra fetch). The timer
    // is created once and reused; its free functions are wired into the per-frame hooks renderFrame calls.
    void import("./gpu-timer.js").then(({ createGpuFrameTimer, gpuFrameTimerBegin, gpuFrameTimerEnd, gpuFrameTimerResolve }) => {
        if (engine._gpuTimer === undefined) {
            engine._gpuTimer = createGpuFrameTimer(engine._device);
        }
        const timer = engine._gpuTimer;
        // Honour the latest intent — the caller may have toggled timing off again while we loaded.
        if (timer && engine._gpuTimerWanted) {
            engine._gpuTimerBegin = (encoder) => gpuFrameTimerBegin(timer, encoder);
            engine._gpuTimerEnd = (encoder) => gpuFrameTimerEnd(timer, encoder);
            engine._gpuTimerResolve = () => {
                gpuFrameTimerResolve(timer);
                engine.gpuFrameTimeMs = timer.lastMs;
                engine._gpuTaskTimerResolve?.();
            };
        }
    });
}
