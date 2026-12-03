import { U8 } from "../engine/typed-arrays.js";
import { BU, SS } from "../engine/gpu-flags.js";
import { registerRenderingContext, unregisterRenderingContext } from "../engine/engine.js";
import type { EngineContext, RenderingContext } from "../engine/engine.js";
import type { SurfaceContext } from "../engine/surface.js";
import type { RenderTarget, RenderTargetSignature } from "../engine/render-target.js";
import { _resolveRenderTargetSize, buildRenderTarget, createRenderTarget, disposeRenderTarget } from "../engine/render-target.js";
import { targetSignatureKey } from "../engine/render-target-signature.js";
import type { SceneContext } from "../scene/scene-core.js";
import type { Texture2D } from "../texture/texture-2d.js";
import type { Task } from "../frame-graph/task.js";
import type { NormalizedViewport } from "../camera/camera.js";
import type { EffectScissorPixels } from "./effect-scissor.js";
import { wgsl } from "../shader/wgsl.js";

const DEFAULT_VERTEX_WGSL = wgsl`struct EffectVertexOutput{@builtin(position) position:vec4<f32>,@location(0) uv:vec2<f32>};
@vertex fn effectFullscreenVertex(@builtin(vertex_index) vertexIndex:u32)->EffectVertexOutput{var positions=array<vec2<f32>,3>(vec2<f32>(-1.0,-1.0),vec2<f32>(3.0,-1.0),vec2<f32>(-1.0,3.0));let p=positions[vertexIndex];var out:EffectVertexOutput;out.position=vec4<f32>(p,0.0,1.0);out.uv=p*0.5+vec2<f32>(0.5,0.5);return out;}`;

/** Kind of GPU binding an effect exposes: a uniform buffer, a sampled texture, or a sampler. */
export type EffectBindingKind = "uniform" | "texture" | "sampler";

/** A named member of a WGSL uniform block, in shader declaration order. */
export interface EffectUniformField {
    /** Field name, unique across the wrapper's uniform bindings. */
    name: string;
    /** WGSL scalar, vector, or column-major matrix element type. */
    type: "f32" | "i32" | "u32" | "vec2f" | "vec3f" | "vec4f" | "mat3x3f" | "mat4x4f";
    /** Positive fixed array length. Omit for a single element. */
    count?: number;
}

/** Describes a single bind-group entry (binding slot, kind, and type details) for an effect wrapper. */
export interface EffectBindingLayout {
    name?: string;
    binding: number;
    kind: EffectBindingKind;
    visibility?: GPUShaderStageFlags;
    /** Uniform buffer allocation in bytes (defaults to 16). Must cover any declared fields. */
    uniformByteLength?: number;
    /** Optional uniform fields for the named setters. Does not generate or modify WGSL. */
    fields?: readonly EffectUniformField[];
    textureSampleType?: GPUTextureSampleType;
    /** Texture view dimension for a `texture` binding (default `"2d"`). Set `"2d-array"`/`"cube"`/… so a
     *  fullscreen effect can sample an array/cube texture (e.g. the CSM cascade depth array). */
    viewDimension?: GPUTextureViewDimension;
    samplerType?: GPUSamplerBindingType;
    textureBinding?: string | number;
}

/** Configuration for `createEffectWrapper`: the fullscreen fragment shader plus optional vertex shader, bindings, and blend state. */
export interface EffectWrapperOptions {
    name?: string;
    fragmentWGSL: string;
    vertexWGSL?: string;
    bindings?: EffectBindingLayout[];
    blend?: GPUBlendState;
}

interface EffectUniformSlot {
    readonly layout: EffectBindingLayout;
    buffer: GPUBuffer;
    byteLength: number;
}

interface EffectTextureSlot {
    readonly layout: EffectBindingLayout;
    texture: Texture2D | null;
}

/** A reusable fullscreen effect: owns its shader module, bind-group layout, pipelines, and uniform/texture slots. */
export interface EffectWrapper {
    readonly name: string;
    readonly options: EffectWrapperOptions;
}

interface EffectWrapperInternal extends EffectWrapper {
    _engine: EngineContext;
    _shader: GPUShaderModule | null;
    _bindGroupLayout: GPUBindGroupLayout | null;
    _pipelineLayout: GPUPipelineLayout | null;
    _bindGroup: GPUBindGroup | null;
    _bindGroupDirty: boolean;
    _pipelines: Map<string, GPURenderPipeline> | null;
    _uniforms: EffectUniformSlot[];
    _textures: EffectTextureSlot[];
}

/** @internal Access existing uniform slots and their device only from the optional named setters. */
export function _getEffectWrapperState(wrapper: EffectWrapper): EffectWrapperInternal {
    return wrapper as EffectWrapperInternal;
}

/** Configuration for `createEffectRenderTask`: the effect to draw, its render target, and optional clear state. */
export interface EffectRenderTaskConfig {
    name: string;
    effect: EffectWrapper;
    target: RenderTarget;
    clear?: boolean;
    clearColor?: GPUColorDict;
}

/** A frame-graph task that renders an `EffectWrapper` as a fullscreen pass into an offscreen `RenderTarget`. */
export interface EffectRenderTask extends Task {
    readonly name: string;
    /** Optional draw region, normalized to the target (origin bottom-left, like a camera viewport). When set, the
     *  fullscreen pass only rasterizes this rectangle (a scissor; the target is still cleared whole when `clear` is on);
     *  an empty rectangle draws nothing. `null`/absent draws the whole target. Plain data: update it any frame. */
    scissor?: NormalizedViewport | null;
    /** @internal Pixel scissor, installed via `setEffectScissor`. */
    _pixelScissor?: EffectScissorPixels | null;
    /** @internal */
    readonly _config: EffectRenderTaskConfig;
    /** @internal */
    readonly _rt: RenderTarget;
}

interface EffectRenderTaskInternal extends EffectRenderTask {
    _targetSignature: RenderTargetSignature;
    _renderPassDescriptor: GPURenderPassDescriptor;
    _colorAttachment: GPURenderPassColorAttachment;
    _pipeline: GPURenderPipeline | null;
    _bindGroup: GPUBindGroup | null;
}

// ─── Direct swapchain renderer (no scene / frame graph required) ─────────────

/** Options for `createEffectRenderer`. */
export interface EffectRendererOptions {
    /** Label for GPU resources. Defaults to the effect's own name. */
    name?: string;
    /** Whether to clear the swapchain before drawing. Defaults to `true`. */
    clear?: boolean;
    /** Clear colour. Defaults to opaque black. */
    clearColor?: GPUColorDict;
    /**
     * Per-frame callback invoked just before the effect is drawn, receiving the
     * frame delta in milliseconds. Use it to update uniforms (e.g. time, animation
     * state). This is the effect-path equivalent of a scene's `onBeforeRender`.
     */
    update?: (deltaMs: number) => void;
}

/**
 * `EffectRenderer` — a fullscreen-effect `RenderingContext` that draws
 * directly to the swapchain without a `SceneContext` or frame-graph task.
 * Use `registerEffectRenderer` / `unregisterEffectRenderer` to attach it to
 * an engine, then call `startEngine` as usual.
 *
 * For offscreen render-to-texture workflows (effect result consumed by a
 * scene material) continue to use `createEffectRenderTask` inside a scene
 * frame graph.
 */
export interface EffectRenderer extends RenderingContext {
    readonly name: string;
    /** @internal Pixel scissor, installed via `setEffectScissor`. */
    _pixelScissor?: EffectScissorPixels | null;
}

type ApplyPixelScissor = (pass: GPURenderPassEncoder, rect: EffectScissorPixels, width: number, height: number) => boolean;
let _applyPixelScissor: ApplyPixelScissor | null = null;

/** @internal Install the optional pixel-scissor pass hook. */
export function _installEffectPixelScissor(apply: ApplyPixelScissor): void {
    _applyPixelScissor = apply;
}

interface EffectRendererInternal extends EffectRenderer {
    _surface: SurfaceContext;
    _effect: EffectWrapperInternal;
    _clear: boolean;
    _rt: RenderTarget;
    _targetSignature: RenderTargetSignature;
    _renderPassDescriptor: GPURenderPassDescriptor;
    _colorAttachment: GPURenderPassColorAttachment;
    _pipeline: GPURenderPipeline | null;
    _disposed: boolean;
}

/**
 * Create an `EffectWrapper` for the given engine, allocating uniform buffers and
 * texture slots from `options.bindings`.
 * @param engine - The engine that owns the GPU resources.
 * @param options - Shader source and binding layout for the effect.
 * @returns The new effect wrapper.
 */
export function createEffectWrapper(engine: EngineContext, options: EffectWrapperOptions): EffectWrapper {
    const eng = engine as EngineContext;
    const wrapper: EffectWrapperInternal = {
        name: options.name ?? "effect-wrapper",
        options,
        _engine: eng,
        _shader: null,
        _bindGroupLayout: null,
        _pipelineLayout: null,
        _bindGroup: null,
        _bindGroupDirty: true,
        _pipelines: null,
        _uniforms: [],
        _textures: [],
    };
    createBindingSlots(wrapper);
    return wrapper;
}

/**
 * Write data into the effect's uniform buffer(s). Pass a single buffer to write the
 * wrapper's only uniform slot, or a record keyed by binding name/index to write specific slots.
 * @param wrapper - The effect wrapper to update.
 * @param data - The uniform bytes, or a map of binding key to uniform bytes.
 */
export function setEffectUniforms(wrapper: EffectWrapper, data: ArrayBuffer | ArrayBufferView | Record<string | number, ArrayBuffer | ArrayBufferView>): void {
    const internal = wrapper as EffectWrapperInternal;
    if (isBufferData(data)) {
        const slot = internal._uniforms[0];
        if (!slot) {
            throw new Error("setEffectUniforms: wrapper has no uniform binding.");
        }
        writeUniformSlot(internal, slot, data);
        return;
    }
    for (const key of Object.keys(data)) {
        const slot = findUniformSlot(internal, key);
        if (!slot) {
            throw new Error(`setEffectUniforms: unknown uniform binding "${key}".`);
        }
        writeUniformSlot(internal, slot, data[key]!);
    }
}

/**
 * Bind a texture to one of the effect's texture slots, marking the bind group dirty
 * so it is rebuilt for the next task or direct renderer draw.
 * @param wrapper - The effect wrapper to update.
 * @param bindingNameOrIndex - The texture binding's name or numeric index.
 * @param texture - The texture to bind.
 */
export function setEffectTexture(wrapper: EffectWrapper, bindingNameOrIndex: string | number, texture: Texture2D): void {
    const internal = wrapper as EffectWrapperInternal;
    const slot = findTextureSlot(internal, bindingNameOrIndex);
    if (!slot) {
        throw new Error(`setEffectTexture: unknown texture binding "${String(bindingNameOrIndex)}".`);
    }
    slot.texture = texture;
    internal._bindGroupDirty = true;
}

/**
 * Create a frame-graph task that draws an effect as a fullscreen pass into `config.target`.
 * @param config - The effect, target, and clear settings.
 * @param engine - The owning engine.
 * @param scene - Optional owning scene. Omit for scene-less standalone frame graphs.
 * @returns The render task to add to a frame graph.
 */
export function createEffectRenderTask(config: EffectRenderTaskConfig, engine: EngineContext, scene?: SceneContext): EffectRenderTask {
    const eng = engine as EngineContext;
    const effect = config.effect as EffectWrapperInternal;
    const rt = config.target;
    config.clearColor ??= { r: 0, g: 0, b: 0, a: 1 };
    const sampleCount = rt._descriptor.samples ?? 1;
    const targetSignature: RenderTargetSignature = {
        _colorFormat: rt._descriptor.format,
        _sampleCount: sampleCount,
    };
    const colorAttachment = { loadOp: "clear", storeOp: "store" } as GPURenderPassColorAttachment;
    const task: EffectRenderTaskInternal = {
        name: config.name,
        _config: config,
        engine: eng,
        scene,
        _passes: [],
        _rt: rt,
        _targetSignature: targetSignature,
        _renderPassDescriptor: { label: config.name, colorAttachments: [colorAttachment] },
        _colorAttachment: colorAttachment,
        _pipeline: null,
        _bindGroup: null,
        record(): void {
            buildRenderTarget(rt, eng);
            task._pipeline = getEffectPipeline(effect, task._targetSignature);
            task._bindGroup = getEffectBindGroup(effect);
        },
        execute(): number {
            const pipeline = task._pipeline;
            if (!pipeline) {
                throw new Error(`EffectRenderTask "${task.name}" executed before record().`);
            }
            task._bindGroup = getEffectBindGroup(effect);
            applyColorAttachmentState(task._colorAttachment, rt, undefined, task._config.clear !== false, task._config.clearColor!);
            const pass = eng._currentEncoder.beginRenderPass(task._renderPassDescriptor);
            if (_applyPixelScissor && task._pixelScissor && !_applyPixelScissor(pass, task._pixelScissor, rt._width, rt._height)) {
                pass.end();
                return 0;
            }
            const scissor = _applyPixelScissor && task._pixelScissor ? null : task.scissor;
            if (scissor) {
                const x0 = Math.max(0, Math.floor(scissor.x * rt._width));
                const x1 = Math.min(rt._width, Math.ceil((scissor.x + scissor.width) * rt._width));
                const y0 = Math.max(0, Math.floor((1 - scissor.y - scissor.height) * rt._height));
                const y1 = Math.min(rt._height, Math.ceil((1 - scissor.y) * rt._height));
                if (scissor.width <= 0 || scissor.height <= 0 || x1 <= x0 || y1 <= y0) {
                    pass.end();
                    return 0;
                }
                pass.setScissorRect(x0, y0, x1 - x0, y1 - y0);
            }
            pass.setPipeline(pipeline);
            if (task._bindGroup) {
                pass.setBindGroup(0, task._bindGroup);
            }
            pass.draw(3);
            pass.end();
            return 1;
        },
        dispose(): void {
            task._passes.length = 0;
            disposeRenderTarget(task._rt);
            task._pipeline = null;
            task._bindGroup = null;
        },
    };
    return task;
}

/** Destroy the uniform buffers and clear the cached pipelines, bind groups, and slots owned by the effect wrapper. */
export function disposeEffectWrapper(wrapper: EffectWrapper): void {
    const internal = wrapper as EffectWrapperInternal;
    for (const slot of internal._uniforms) {
        slot.buffer.destroy();
    }

    internal._uniforms.length = 0;
    internal._textures.length = 0;
    internal._pipelines?.clear();
    internal._pipelines = null;
    internal._shader = null;
    internal._bindGroupLayout = null;
    internal._pipelineLayout = null;
    internal._bindGroup = null;
    internal._bindGroupDirty = true;
}

/** @internal Record a standalone fullscreen processor without changing the engine's active encoder. */
export function recordEffectToTexture(wrapper: EffectWrapper, encoder: GPUCommandEncoder, view: GPUTextureView, format: GPUTextureFormat): void {
    const effect = wrapper as EffectWrapperInternal;
    const pipeline = getEffectPipeline(effect, { _colorFormat: format, _sampleCount: 1 });
    const group = getEffectBindGroup(effect);
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view, loadOp: "clear", storeOp: "store" }] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.draw(3);
    pass.end();
}

/**
 * Create an `EffectRenderer` that draws `effect` as a fullscreen pass to the
 * swapchain each frame. The renderer owns a swapchain `RenderTarget` and
 * implements `RenderingContext` directly — no `SceneContext` is needed.
 *
 * Call `registerEffectRenderer` to start rendering, `unregisterEffectRenderer`
 * to pause, and `disposeEffectRenderer` to free GPU resources.
 */
export function createEffectRenderer(surface: SurfaceContext, effect: EffectWrapper, options?: EffectRendererOptions): EffectRenderer {
    const eng = surface.engine;
    const ew = effect as EffectWrapperInternal;
    const name = options?.name ?? effect.name;
    const clear = options?.clear !== false;
    const clearColor: GPUColorDict = options?.clearColor ?? { r: 0, g: 0, b: 0, a: 1 };
    const update = options?.update;

    // No MSAA → render straight into the single-sample surface scRT; MSAA →
    // render into an MSAA colour RT and resolve into the scRT at end-of-pass.
    const useMsaa = surface.msaaSamples > 1;
    const rt = useMsaa ? createRenderTarget({ lbl: `${name}-msaa`, format: surface.format, samples: surface.msaaSamples, size: surface }) : surface.scRT;
    const resolveRt = useMsaa ? surface.scRT : undefined;

    const targetSignature: RenderTargetSignature = {
        _colorFormat: rt._descriptor.format,
        _sampleCount: rt._descriptor.samples ?? 1,
    };

    const colorAttachment: GPURenderPassColorAttachment = {
        view: undefined!,
        loadOp: "clear",
        storeOp: "store",
    };
    const renderPassDescriptor: GPURenderPassDescriptor = { label: name, colorAttachments: [colorAttachment] };

    const er: EffectRendererInternal = {
        _kind: "effect-renderer",
        name,
        clearColor,
        _drawCallsPre: 0,
        _surface: surface,
        _effect: ew,
        _clear: clear,
        _rt: rt,
        _targetSignature: targetSignature,
        _renderPassDescriptor: renderPassDescriptor,
        _colorAttachment: colorAttachment,
        _pipeline: null,
        _disposed: false,
        _update(): void {
            update?.(eng._currentDelta);
        },
        _record(): number {
            if (er._disposed) {
                return 0;
            }
            ensureRtCanvasSize(er._rt);
            applyColorAttachmentState(er._colorAttachment, er._rt, resolveRt, er._clear, er.clearColor);
            const encoder = er._surface.engine._currentEncoder;
            if (!encoder) {
                return 0;
            }
            const pipeline = er._pipeline;
            if (!pipeline) {
                throw new Error(`EffectRenderer "${er.name}" recorded before registerEffectRenderer().`);
            }
            const bindGroup = getEffectBindGroup(ew);
            const pass = encoder.beginRenderPass(er._renderPassDescriptor);
            if (_applyPixelScissor && er._pixelScissor && !_applyPixelScissor(pass, er._pixelScissor, rt._width, rt._height)) {
                pass.end();
                return 0;
            }
            pass.setPipeline(pipeline);
            if (bindGroup) {
                pass.setBindGroup(0, bindGroup);
            }
            pass.draw(3);
            pass.end();
            return 1;
        },
        _resize(): void {
            if (er._disposed) {
                return;
            }
            buildRenderTarget(er._rt, er._surface.engine);
        },
    };
    return er;
}

/** Register the effect renderer with its surface. Idempotent — a second call is a no-op. */
export function registerEffectRenderer(er: EffectRenderer): void {
    const internal = er as EffectRendererInternal;
    prepareEffectRenderer(internal);
    registerRenderingContext(internal._surface, er);
}

/** Unregister the effect renderer from its surface. No-op if not registered. */
export function unregisterEffectRenderer(er: EffectRenderer): void {
    unregisterRenderingContext((er as EffectRendererInternal)._surface, er);
}

/** Unregister and free all GPU resources owned by the renderer. */
export function disposeEffectRenderer(er: EffectRenderer): void {
    const internal = er as EffectRendererInternal;
    if (internal._disposed) {
        return;
    }
    unregisterEffectRenderer(er);
    disposeRenderTarget(internal._rt);
    internal._disposed = true;
}

function createBindingSlots(wrapper: EffectWrapperInternal): void {
    const layouts = [...(wrapper.options.bindings ?? [])].sort((a, b) => a.binding - b.binding);
    const seen = new Set<number>();
    for (const layout of layouts) {
        if (seen.has(layout.binding)) {
            throw new Error(`createEffectWrapper: duplicate binding ${layout.binding}.`);
        }
        seen.add(layout.binding);
        if (layout.kind === "uniform") {
            const byteLength = align4(layout.uniformByteLength ?? 16);
            const buffer = wrapper._engine._device.createBuffer({
                label: `${wrapper.name}-${layout.name ?? layout.binding}-ubo`,
                size: byteLength,
                usage: BU.UNIFORM | BU.COPY_DST,
            });
            wrapper._uniforms.push({ layout, buffer, byteLength });
        } else if (layout.kind === "texture") {
            wrapper._textures.push({ layout, texture: null });
        }
    }
}

function applyColorAttachmentState(att: GPURenderPassColorAttachment, rt: RenderTarget, resolveRt: RenderTarget | undefined, clear: boolean, clearColor: GPUColorDict): void {
    att.clearValue = clearColor;
    att.loadOp = clear ? "clear" : "load";
    // Re-read each frame so a swapchain target (used as `rt` when single-sample, or as
    // the MSAA `resolveRt`) picks up its fresh per-frame view.
    att.view = rt._colorView!;
    att.resolveTarget = resolveRt?._colorView ?? undefined;
}

function ensureRtCanvasSize(rt: RenderTarget): void {
    const descriptor = rt._descriptor;
    const targetSize = descriptor.size;
    const surface = "canvas" in targetSize ? targetSize : "surface" in targetSize ? targetSize.surface : null;
    if (!surface) {
        return;
    }
    const size = _resolveRenderTargetSize(descriptor);
    if (rt._width === size.width && rt._height === size.height) {
        return;
    }
    buildRenderTarget(rt, surface.engine);
}

function getEffectPipeline(wrapper: EffectWrapperInternal, targetSignature: RenderTargetSignature): GPURenderPipeline {
    const key = targetSignatureKey(targetSignature);
    if (!wrapper._pipelines) {
        wrapper._pipelines = new Map();
    }
    const hit = wrapper._pipelines.get(key);
    if (hit) {
        return hit;
    }
    const device = wrapper._engine._device;
    const pipeline = device.createRenderPipeline({
        label: `${wrapper.name}-${key}`,
        layout: getPipelineLayout(wrapper),
        vertex: { module: getShaderModule(wrapper), entryPoint: "effectFullscreenVertex" },
        fragment: {
            module: getShaderModule(wrapper),
            entryPoint: "effectFragment",
            targets: [{ format: targetSignature._colorFormat!, blend: wrapper.options.blend }],
        },
        primitive: { topology: "triangle-list" },
        multisample: { count: targetSignature._sampleCount },
    });
    wrapper._pipelines.set(key, pipeline);
    return pipeline;
}

function getShaderModule(wrapper: EffectWrapperInternal): GPUShaderModule {
    if (!wrapper._shader) {
        wrapper._shader = wrapper._engine._device.createShaderModule({
            label: wrapper.name,
            code: wgsl`${wrapper.options.vertexWGSL ?? DEFAULT_VERTEX_WGSL}\n${wrapper.options.fragmentWGSL}`,
        });
    }
    return wrapper._shader;
}

/** @internal Expose the same lazy shader module to the optional readiness queries. */
export function _getEffectShaderModule(wrapper: EffectWrapper): GPUShaderModule {
    return getShaderModule(wrapper as EffectWrapperInternal);
}

function getPipelineLayout(wrapper: EffectWrapperInternal): GPUPipelineLayout {
    if (!wrapper._pipelineLayout) {
        wrapper._pipelineLayout = wrapper._engine._device.createPipelineLayout({
            label: `${wrapper.name}-pipeline-layout`,
            bindGroupLayouts: [getBindGroupLayout(wrapper)],
        });
    }
    return wrapper._pipelineLayout;
}

function getBindGroupLayout(wrapper: EffectWrapperInternal): GPUBindGroupLayout {
    if (!wrapper._bindGroupLayout) {
        const entries = (wrapper.options.bindings ?? [])
            .slice()
            .sort((a, b) => a.binding - b.binding)
            .map((layout) => bindingLayoutEntry(layout));
        wrapper._bindGroupLayout = wrapper._engine._device.createBindGroupLayout({
            label: `${wrapper.name}-bgl`,
            entries,
        });
    }
    return wrapper._bindGroupLayout;
}

function bindingLayoutEntry(layout: EffectBindingLayout): GPUBindGroupLayoutEntry {
    const visibility = layout.visibility ?? SS.FRAGMENT;
    if (layout.kind === "uniform") {
        return { binding: layout.binding, visibility, buffer: { type: "uniform" } };
    }
    if (layout.kind === "texture") {
        return { binding: layout.binding, visibility, texture: { sampleType: layout.textureSampleType ?? "float", viewDimension: layout.viewDimension ?? "2d" } };
    }
    return { binding: layout.binding, visibility, sampler: { type: layout.samplerType ?? "filtering" } };
}

function getEffectBindGroup(wrapper: EffectWrapperInternal): GPUBindGroup | null {
    const bindings = wrapper.options.bindings;
    if (!bindings?.length) {
        return null;
    }
    if (!wrapper._bindGroupDirty && wrapper._bindGroup) {
        return wrapper._bindGroup;
    }
    const entries = bindings
        .slice()
        .sort((a, b) => a.binding - b.binding)
        .map((layout) => bindGroupEntry(wrapper, layout));
    wrapper._bindGroup = wrapper._engine._device.createBindGroup({
        label: `${wrapper.name}-bg`,
        layout: getBindGroupLayout(wrapper),
        entries,
    });
    wrapper._bindGroupDirty = false;
    return wrapper._bindGroup;
}

function prepareEffectRenderer(er: EffectRendererInternal): void {
    er._pipeline ??= getEffectPipeline(er._effect, er._targetSignature);
    getEffectBindGroup(er._effect);
}

function bindGroupEntry(wrapper: EffectWrapperInternal, layout: EffectBindingLayout): GPUBindGroupEntry {
    if (layout.kind === "uniform") {
        const slot = findUniformSlot(wrapper, layout.binding);
        if (!slot) {
            throw new Error(`Effect "${wrapper.name}" missing uniform binding ${layout.binding}.`);
        }
        return { binding: layout.binding, resource: { buffer: slot.buffer, size: slot.byteLength } };
    }
    if (layout.kind === "texture") {
        const slot = findTextureSlot(wrapper, layout.binding);
        if (!slot?.texture) {
            throw new Error(`Effect "${wrapper.name}" missing texture binding ${layout.binding}.`);
        }
        return { binding: layout.binding, resource: slot.texture.view };
    }
    const textureSlot = layout.textureBinding != null ? findTextureSlot(wrapper, layout.textureBinding) : wrapper._textures[0];
    if (!textureSlot?.texture) {
        throw new Error(`Effect "${wrapper.name}" missing texture for sampler binding ${layout.binding}.`);
    }
    return { binding: layout.binding, resource: textureSlot.texture.sampler };
}

function findUniformSlot(wrapper: EffectWrapperInternal, bindingNameOrIndex: string | number): EffectUniformSlot | undefined {
    return wrapper._uniforms.find((slot) => matchesBinding(slot.layout, bindingNameOrIndex));
}

function findTextureSlot(wrapper: EffectWrapperInternal, bindingNameOrIndex: string | number): EffectTextureSlot | undefined {
    return wrapper._textures.find((slot) => matchesBinding(slot.layout, bindingNameOrIndex));
}

function matchesBinding(layout: EffectBindingLayout, bindingNameOrIndex: string | number): boolean {
    if (typeof bindingNameOrIndex === "number") {
        return layout.binding === bindingNameOrIndex;
    }
    return layout.name === bindingNameOrIndex || String(layout.binding) === bindingNameOrIndex;
}

function writeUniformSlot(wrapper: EffectWrapperInternal, slot: EffectUniformSlot, data: ArrayBuffer | ArrayBufferView): void {
    const bytes = toBytes(data);
    if (bytes.byteLength > slot.byteLength) {
        throw new Error(`writeUniformSlot: ${bytes.byteLength} bytes exceeds uniform binding ${slot.layout.binding} size ${slot.byteLength}.`);
    }
    wrapper._engine._device.queue.writeBuffer(slot.buffer, 0, bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function toBytes(data: ArrayBuffer | ArrayBufferView): Uint8Array {
    if (data instanceof ArrayBuffer) {
        return new U8(data);
    }
    return new U8(data.buffer, data.byteOffset, data.byteLength);
}

function isBufferData(data: ArrayBuffer | ArrayBufferView | Record<string | number, ArrayBuffer | ArrayBufferView>): data is ArrayBuffer | ArrayBufferView {
    return data instanceof ArrayBuffer || ArrayBuffer.isView(data);
}

function align4(value: number): number {
    return (value + 3) & ~3;
}
