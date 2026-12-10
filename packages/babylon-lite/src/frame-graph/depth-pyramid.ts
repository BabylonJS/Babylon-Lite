/**
 * Depth pyramid — a hierarchical ("Hi-Z") mip chain of a depth buffer where each coarser level combines its
 * four child texels with `min()` or `max()`. The classic uses are GPU occlusion culling (test a screen-space
 * bounding box against the coarse level that covers it) and hierarchical screen-space ray marching (skip empty
 * space at coarse mips, refine to a precise hit at level 0), plus horizon-search AO and contact shadows.
 *
 * WebGPU has no built-in min/max mip reduction, so — like `generate-mipmaps` — we render a fullscreen triangle
 * per level. Two pipelines:
 *   • COPY:   sample the source `texture_depth_2d` → write its NDC depth into mip 0 of an `r32float` texture.
 *   • REDUCE: each coarser level = `min`/`max` of its four child texels of the previous level.
 *
 * The `reduce` mode is the caller's choice of depth convention + use: a reverse-Z Hi-Z (near = 1) wants `max`
 * (keeps the NEAREST surface per tile — what a skip-empty ray march needs); a farthest-occluder pyramid for
 * occlusion culling wants `min` in reverse-Z (the deepest occluder is the conservative bound). Nearest sampler,
 * so the consumer reads it with `textureLoad(tex, coord, mip)`.
 *
 * `nearestFarthest` is a reverse-Z `rg32float` pyramid: R keeps the nearest surface (`max`), G the farthest
 * NON-BACKGROUND surface (`min` over depths `> 0`; 0 when a tile holds only cleared background). A ray march uses R
 * to skip tiles it passes in front of and G to skip tiles it passes entirely behind, in one texel load. Its full-resolution
 * level would only duplicate the source depth in both channels, so it starts at half the source size (level k reduces
 * 2^(k+1)×2^(k+1) source texels): its first pass reduces the source depth directly, and consumers read full resolution
 * from `source`, the depth the last build read (4 bytes per texel instead of 8, and no copy pass).
 *
 * The output `Texture2D` ref-counts through the shared texture pool: the pyramid holds one base ref so a
 * consumer material's bind/rebind churn can never drive it to zero. `resize()` mints a FRESH wrapper (new
 * identity) so the consumer's `setShaderTexture` sees the change and rebuilds its bind group against the new
 * view; the old texture stays alive until the consumer releases its own ref (no destroy-while-referenced).
 */

import { TU, SS } from "../engine/gpu-flags.js";
import { acquireTexture } from "../resource/texture-acquire.js";
import { releaseTexture } from "../resource/texture-release.js";
import { getOrCreateSampler } from "../resource/texture-sampler-pool.js";
import type { EngineContext } from "../engine/engine.js";
import { _assertRenderTargetOwner, type RenderTarget } from "../engine/render-target.js";
import type { SceneContext } from "../scene/scene-core.js";
import type { Texture2D } from "../texture/texture-2d.js";
import { _createSampledDepthView } from "../texture/rtt-depth.js";
import type { Task } from "./task.js";
import { wgsl } from "../shader/wgsl.js";

/** Full mip chain length for a width/height (log2 of the larger side + 1). */
function mipLevelCount(width: number, height: number): number {
    return Math.floor(Math.log2(Math.max(width, height))) + 1;
}

/** COPY fragment: NDC depth into mip 0 of an `r32float` pyramid. */
const COPY_SHADER = wgsl`@group(0)@binding(0)var src:texture_depth_2d;
struct V{@builtin(position)p:vec4f};
@vertex fn vs(@builtin(vertex_index)i:u32)->V{let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i];return V(vec4f(p,0,1));}
@fragment fn fs(@builtin(position)fc:vec4f)->@location(0)f32{return textureLoad(src,vec2<i32>(fc.xy),0);}`;

/** `nearestFarthest` combine: reverse-Z nearest in x; farthest in y, where a cleared-background 0 never wins. */
const NEAREST_FARTHEST = wgsl`fn nf(a:vec2f,b:vec2f)->vec2f{let lo=min(a.y,b.y);return vec2f(max(a.x,b.x),select(lo,max(a.y,b.y),lo<=0));}
`;

/** REDUCE fragment: `op` combines the four child texels of the previous level (`min`, `max`, or `nf`); `nf` from the
 *  source depth itself (`depthSource`) builds a `nearestFarthest` pyramid's first level. */
function reduceShader(op: "min" | "max" | "nf", depthSource = false): string {
    const pair = op === "nf";
    const load = depthSource ? "" : pair ? ".rg" : ".r";
    const value = (coord: string): string => (depthSource ? `vec2f(textureLoad(src,${coord},0))` : `textureLoad(src,${coord},0)${load}`);
    return wgsl`${pair ? NEAREST_FARTHEST : ""}@group(0)@binding(0)var src:${depthSource ? "texture_depth_2d" : "texture_2d<f32>"};
struct V{@builtin(position)p:vec4f};
@vertex fn vs(@builtin(vertex_index)i:u32)->V{let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i];return V(vec4f(p,0,1));}
@fragment fn fs(@builtin(position)fc:vec4f)->@location(0)${pair ? "vec2f" : "f32"}{
  let c=vec2<i32>(fc.xy)*2;
  let sd=vec2<i32>(textureDimensions(src));
  let d=sd-vec2<i32>(1,1);
  let x1=min(c.x+1,d.x); let y1=min(c.y+1,d.y);
  let a=${value("vec2<i32>(c.x,c.y)")};
  let b=${value("vec2<i32>(x1,c.y)")};
  let e=${value("vec2<i32>(c.x,y1)")};
  let f=${value("vec2<i32>(x1,y1)")};
  var r=${op}(${op}(a,b),${op}(e,f));
  let dd=max(sd/vec2<i32>(2,2),vec2<i32>(1,1));
  let extraX=(sd.x&1)==1&&i32(fc.x)==dd.x-1;
  let extraY=(sd.y&1)==1&&i32(fc.y)==dd.y-1;
  if(extraX){
    let x2=min(c.x+2,d.x);
    r=${op}(r,${op}(${value("vec2<i32>(x2,c.y)")},${value("vec2<i32>(x2,y1)")}));
  }
  if(extraY){
    let y2=min(c.y+2,d.y);
    r=${op}(r,${op}(${value("vec2<i32>(c.x,y2)")},${value("vec2<i32>(x1,y2)")}));
    if(extraX){r=${op}(r,${value("vec2<i32>(min(c.x+2,d.x),y2)")});}
  }
  return r;
}`;
}

/** How each coarser pyramid level combines its four child texels. `nearestFarthest` is reverse-Z only and
 *  stores both bounds in an `rg32float` texture (see the module header). */
export type DepthPyramidReduce = "min" | "max" | "nearestFarthest";

export interface DepthPyramidOptions {
    /** Mip-0 width — match the source depth texture. */
    width: number;
    /** Mip-0 height — match the source depth texture. */
    height: number;
    /** Child-texel combine: `max` (default; reverse-Z nearest-surface Hi-Z), `min` (forward-Z, or
     *  reverse-Z farthest-occluder for occlusion culling), or `nearestFarthest` (reverse-Z, both bounds). */
    reduce?: DepthPyramidReduce;
}

/** A rebuildable hierarchical depth pyramid. Create with `createDepthPyramid`; drive its per-frame build with
 *  `createDepthPyramidTask` (in-frame) or by calling `build()` yourself. */
export interface DepthPyramid {
    /** `r32float`, full mip chain at the source size, nearest sampler. `nearestFarthest`: `rg32float` from half the
     *  source size (level k reduces 2^(k+1)×2^(k+1) source texels; `source` is the full-resolution level). Bind to a
     *  material; read `textureLoad(tex, coord, mip)`.
     *  A `resize()` replaces this wrapper (new identity) — re-read it and re-bind after a resize. */
    readonly texture: Texture2D;
    /** Number of mip levels in the current pyramid. */
    readonly mipCount: number;
    /** Source depth width the pyramid is built for (`resize`). */
    readonly width: number;
    /** Source depth height the pyramid is built for (`resize`). */
    readonly height: number;
    /** The depth texture the last `build` read, null before the first one. */
    readonly source: Texture2D | null;
    /** Re-derive the pyramid from `depthTexture` (a `texture_depth_2d` of the pyramid's source size). Pass the frame
     *  `encoder` to record the COPY/REDUCE passes in-frame (e.g. after a depth prepass, before the consumer that
     *  samples the pyramid); omit it to run on a private encoder + submit immediately. */
    build(depthTexture: Texture2D, encoder?: GPUCommandEncoder): void;
    /** Reallocate the pyramid texture for a new source size (call when the source depth target resizes). No-op if
     *  unchanged. Mint a new `texture` wrapper on a real change; safe to call any time (does not destroy the old
     *  texture while a consumer still references it). */
    resize(width: number, height: number): void;
    /** Release the pyramid's base texture ref (frees the GPU texture once no consumer holds it). */
    dispose(): void;
}

interface EngineDevice {
    _device: GPUDevice;
}

/** Create a hierarchical depth pyramid for a `width`×`height` depth source. Build it each frame from the live depth
 *  texture (via `createDepthPyramidTask`, or `build()` directly). Owns its COPY/REDUCE pipelines + the mipped texture. */
export function createDepthPyramid(engine: EngineContext, opts: DepthPyramidOptions): DepthPyramid {
    const reduce = opts.reduce ?? "max";
    const pair = reduce === "nearestFarthest";
    const format: GPUTextureFormat = pair ? "rg32float" : "r32float";

    // Device-bound state, recreated when the engine's device is replaced (e.g. device-lost recovery).
    let device!: GPUDevice;
    let sampler!: GPUSampler;
    let copyBGL!: GPUBindGroupLayout;
    let reduceBGL!: GPUBindGroupLayout;
    let copyPipeline!: GPURenderPipeline;
    let reducePipeline!: GPURenderPipeline;
    function createDeviceState(): void {
        device = (engine as unknown as EngineDevice)._device;
        sampler = getOrCreateSampler(engine, { minFilter: "nearest", magFilter: "nearest", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
        copyBGL = device.createBindGroupLayout({
            entries: [{ binding: 0, visibility: SS.FRAGMENT, texture: { sampleType: "depth", viewDimension: "2d" } }],
        });
        reduceBGL = device.createBindGroupLayout({
            entries: [{ binding: 0, visibility: SS.FRAGMENT, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } }],
        });
        const mk = (code: string, layout: GPUBindGroupLayout): GPURenderPipeline =>
            device.createRenderPipeline({
                layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
                vertex: { module: device.createShaderModule({ code }), entryPoint: "vs" },
                fragment: { module: device.createShaderModule({ code }), entryPoint: "fs", targets: [{ format }] },
                primitive: { topology: "triangle-list" },
            });
        // A `nearestFarthest` pyramid's first pass reduces the source depth itself into its half-size level 0.
        copyPipeline = mk(pair ? reduceShader("nf", true) : COPY_SHADER, copyBGL);
        reducePipeline = mk(reduceShader(pair ? "nf" : reduce), reduceBGL);
    }
    createDeviceState();

    let w = Math.max(1, opts.width | 0);
    let h = Math.max(1, opts.height | 0);
    // Texture size: the source's, or half of it for `nearestFarthest` (rounded down, like a mip level).
    const levelSize = (size: number): number => (pair ? Math.max(1, size >> 1) : size);
    let mips = mipLevelCount(levelSize(w), levelSize(h));
    let source: Texture2D | null = null;

    function makeTexture(): GPUTexture {
        return device.createTexture({
            label: "depth-pyramid",
            size: { width: levelSize(w), height: levelSize(h) },
            format,
            usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING,
            mipLevelCount: mips,
        });
    }
    function makeWrapper(tex: GPUTexture): Texture2D {
        // One base ref so a consuming material's per-version release/acquire churn never drives the pool count to
        // 0 and destroys the texture out from under us. `_sampleType: "float"` — r32float sampled as unfilterable float.
        const wr: Texture2D = { texture: tex, view: tex.createView(), sampler, width: levelSize(w), height: levelSize(h), _sampleType: "float", _engine: engine };
        acquireTexture(wr);
        return wr;
    }

    let gpuTex = makeTexture();
    let wrapper = makeWrapper(gpuTex);

    // Per-frame GPU objects cached across build() calls and rebuilt only on resize(): the mip-0 COPY target view and,
    // for each coarser level, a { dst view, REDUCE bind group } pair (the reduce bind group reads the previous level
    // of our own texture, so it only changes when the texture is reallocated). The COPY bind group reads the EXTERNAL
    // source depth, so it is rebuilt lazily only when the sampled view changes, even when a resize keeps the
    // facade's identity. This keeps build() free of per-frame view/bind-group churn.
    let copyDstView: GPUTextureView;
    let reduceLevels: { dst: GPUTextureView; bindGroup: GPUBindGroup }[] = [];
    let copyBindGroup: GPUBindGroup | null = null;
    let copyBindGroupSource: GPUTextureView | null = null;

    function rebuildViews(): void {
        copyDstView = gpuTex.createView({ baseMipLevel: 0, mipLevelCount: 1 });
        reduceLevels = [];
        for (let mip = 1; mip < mips; mip++) {
            const src = gpuTex.createView({ baseMipLevel: mip - 1, mipLevelCount: 1 });
            const dst = gpuTex.createView({ baseMipLevel: mip, mipLevelCount: 1 });
            reduceLevels.push({ dst, bindGroup: device.createBindGroup({ layout: reduceBGL, entries: [{ binding: 0, resource: src }] }) });
        }
        // The texture identity changed, so the source-keyed COPY bind group is stale — force a rebuild next build().
        copyBindGroup = null;
        copyBindGroupSource = null;
    }
    rebuildViews();

    /** Rebuild every GPU object on a replaced device: a new texture (new wrapper identity, so consumers rebind). */
    function followDevice(): void {
        if ((engine as unknown as EngineDevice)._device === device) {
            return;
        }
        const old = wrapper;
        createDeviceState();
        gpuTex = makeTexture();
        wrapper = makeWrapper(gpuTex);
        rebuildViews();
        releaseTexture(old);
    }

    return {
        get texture(): Texture2D {
            return wrapper;
        },
        get mipCount(): number {
            return mips;
        },
        get width(): number {
            return w;
        },
        get height(): number {
            return h;
        },
        get source(): Texture2D | null {
            return source;
        },
        build(depthTexture: Texture2D, encoder?: GPUCommandEncoder): void {
            followDevice();
            source = depthTexture;
            const enc = encoder ?? device.createCommandEncoder();
            const sourceView = depthTexture.view;
            if (copyBindGroup === null || copyBindGroupSource !== sourceView) {
                copyBindGroup = device.createBindGroup({ layout: copyBGL, entries: [{ binding: 0, resource: sourceView }] });
                copyBindGroupSource = sourceView;
            }
            // Level 0 ← source depth (copied, or reduced for `nearestFarthest`).
            const copyPass = enc.beginRenderPass({
                label: "depth-pyramid-copy",
                colorAttachments: [{ view: copyDstView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
            });
            copyPass.setPipeline(copyPipeline);
            copyPass.setBindGroup(0, copyBindGroup);
            copyPass.draw(3);
            copyPass.end();
            // Levels 1..N ← reduction of the previous level.
            for (const level of reduceLevels) {
                const pass = enc.beginRenderPass({
                    label: "depth-pyramid-reduce",
                    colorAttachments: [{ view: level.dst, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
                });
                pass.setPipeline(reducePipeline);
                pass.setBindGroup(0, level.bindGroup);
                pass.draw(3);
                pass.end();
            }
            // Submit only when we own the encoder. With an external (frame) encoder the frame graph submits it,
            // and WebGPU auto-inserts the depth→sampled barrier between the source-producing pass and our COPY.
            if (!encoder) {
                device.queue.submit([enc.finish()]);
            }
        },
        resize(nw: number, nh: number): void {
            followDevice();
            const cw = Math.max(1, nw | 0);
            const ch = Math.max(1, nh | 0);
            if (cw === w && ch === h) {
                return;
            }
            w = cw;
            h = ch;
            mips = mipLevelCount(levelSize(w), levelSize(h));
            const old = wrapper;
            gpuTex = makeTexture();
            wrapper = makeWrapper(gpuTex); // fresh identity → consumer's setShaderTexture rebuilds against the new view
            rebuildViews(); // cached views/bind groups point at the old texture — rebuild them against the new one
            releaseTexture(old); // drop OUR base ref; the old texture frees once the consumer releases its ref too
        },
        dispose(): void {
            releaseTexture(wrapper);
        },
    };
}

/** Options for `createDepthPyramidTask` reading a sampled depth texture. */
export interface DepthPyramidTaskOptions {
    /** Frame-graph task name (shown in GPU timings). Default `"depth-pyramid"`. */
    name?: string;
    /** The pyramid to build each frame. The task ADOPTS it — the frame graph disposes it on graph dispose, so do
     *  not also dispose it yourself. */
    pyramid: DepthPyramid;
    /** The live source depth texture for this frame (e.g. a depth-prepass target). Return `null` to skip the
     *  build this frame (e.g. before the source exists, or when nothing consumes the pyramid). */
    source: () => Texture2D | null;
}

/** Options for `createDepthPyramidTask` reading a render target's depth attachment (e.g. a geometry renderer's
 *  `geometryDepthTexture`); the pyramid follows the target's size. */
export interface DepthPyramidRenderTargetTaskOptions {
    /** Frame-graph task name (shown in GPU timings). Default `"depth-pyramid"`. */
    name?: string;
    /** The pyramid to build each frame. The task ADOPTS it — the frame graph disposes it on graph dispose, so do
     *  not also dispose it yourself. */
    pyramid: DepthPyramid;
    /** The render target whose single-sample depth attachment is this frame's source. Return `null` to skip the
     *  build this frame. */
    source: () => RenderTarget | null;
}

/** Create a frame-graph task that rebuilds `pyramid` from `source()` into the FRAME command encoder each frame.
 *  Order it right after the pass that produces the depth (e.g. `addTaskAfter(scene, task, depthPrepassTask)`) so
 *  the pyramid reflects THIS frame's depth. A `Texture2D` source must match the pyramid's size (resize the pyramid
 *  with it); a render-target source resizes the pyramid automatically. */
export function createDepthPyramidTask(engine: EngineContext, scene: SceneContext, opts: DepthPyramidTaskOptions | DepthPyramidRenderTargetTaskOptions): Task {
    const { pyramid, source } = opts;
    const name = opts.name ?? "depth-pyramid";
    let attachment: Texture2D | null = null;
    let attachmentView: GPUTextureView | null = null;
    return {
        name,
        engine,
        scene,
        _passes: [],
        record(): void {
            /* No recorded Pass objects — the COPY/REDUCE passes are recorded straight into the frame encoder in execute(). */
        },
        execute(): number {
            const src = source();
            if (!src) {
                return 0;
            }
            let depth: Texture2D;
            if ("_descriptor" in src) {
                _assertRenderTargetOwner(src, engine);
                const texture = src._depthTexture;
                if (!texture) {
                    throw new Error(`"${name}": the source render target has no depth attachment.`);
                }
                if (texture.sampleCount > 1) {
                    throw new Error(`"${name}": the source depth attachment must be single-sample; resolve multisampled depth first.`);
                }
                pyramid.resize(src._width, src._height);
                if (attachment?.texture !== texture || attachmentView !== src._depthView) {
                    attachmentView = src._depthView;
                    attachment = {
                        texture,
                        view: _createSampledDepthView(src, texture),
                        sampler: pyramid.texture.sampler,
                        width: src._width,
                        height: src._height,
                        _sampleType: "depth",
                        _engine: engine,
                    };
                }
                depth = attachment;
            } else {
                if (src.width !== pyramid.width || src.height !== pyramid.height) {
                    throw new Error(
                        `"${name}": the source depth (${src.width}×${src.height}) must match the pyramid (${pyramid.width}×${pyramid.height}); resize the pyramid with it.`
                    );
                }
                depth = src;
            }
            pyramid.build(depth, engine._currentEncoder);
            return pyramid.mipCount;
        },
        dispose(): void {
            attachment = null;
            attachmentView = null;
            pyramid.dispose();
        },
    };
}
