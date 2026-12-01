/** Procedural dust motes lit by the volumetric fog. See docs/lite/architecture/60-volumetric-fog-dust.md. */
import { BU, SS } from "../engine/gpu-flags.js";
import { REVERSE_DEPTH_COMPARE, type RenderTarget, type RenderTargetSignature } from "../engine/render-target.js";
import { didLinearOpaquePhaseRun } from "../frame-graph/linear-scene-color.js";
import type { Task } from "../frame-graph/task.js";
import { SCENE_UBO_WGSL } from "../shader/scene-uniforms.js";
import { wgsl } from "../shader/wgsl.js";
import type { VolumetricFog } from "./volumetric-fog.js";
import { rayDistanceCompositeBodyWgsl, rayDistanceQuadraticSamplingWgsl, volumetricFogCubicSamplingWgsl } from "./volumetric-fog-sampling-wgsl.js";
import { fogParamsStructWgsl, fogRayViewWgsl, fogTransferLookupWgsl } from "./volumetric-fog-wgsl.js";

// 2^24 motes: far beyond any useful density; it bounds the draw and keeps each mote's hash seeds distinct.
const MAX_DUST_MOTES = 16777216;
// Motes per dispatch row (1024 workgroups of 64): larger counts span several rows of the 2D dispatch.
const DUST_ROW = 65536;
// Visible-mote list capacity granularity; each visible mote takes 16 bytes.
const DUST_CAPACITY_STEP = 65536;

/** Options for `createVolumetricFogDustTask`; every option is also an editable task field. */
export interface VolumetricFogDustOptions {
    /** Task name. Default `"volumetric-fog-dust"`. */
    name?: string;
    /** Number of motes, an integer in [0, 16777216]. Default 16384. */
    count?: number;
    /** Half-extent of the camera-centred box the motes wrap around in, metres. Default 8. */
    radius?: number;
    /** Mean mote diameter, metres; each mote varies between half and one and a half times it. Default 0.003. */
    size?: number;
    /** Mote radiance relative to the light the fog scatters toward the camera per unit extinction at the mote: 1 scatters
     *  like the medium itself. Default 8: dust grains scatter far more strongly forward than fine haze. */
    intensity?: number;
    /** Mean drift velocity, metres per second. Default [0.008, 0.004, 0.004]. */
    drift?: readonly [number, number, number];
    /** Amplitude of each mote's wandering, metres. Default 0.05. */
    turbulence?: number;
    /** Share of each mote's light concentrated into short flashes, in [0, 1]; the mean brightness is unchanged.
     *  0 is a steady glow; 1 makes motes flash, up to about 7 times their mean, 0.5 to 2 times a second. Default 0.6. */
    twinkle?: number;
    /** Multiplier applied to elapsed time. Default 1. */
    timeScale?: number;
}

/** Procedural dust motes lit by a volumetric fog; draws into the fog's scene target. */
export interface VolumetricFogDustTask extends Task {
    readonly fog: VolumetricFog;
    /** The fog's scene colour target, which the task adds the motes to (depth-tested, read-only depth). */
    readonly outputTexture: RenderTarget;
    count: number;
    radius: number;
    size: number;
    intensity: number;
    drift: readonly [number, number, number];
    turbulence: number;
    twinkle: number;
    timeScale: number;
    /** Animation time, seconds. Advanced by `timeScale ×` the frame delta (at most 0.1 s) on each execution. */
    time: number;
}

type DustFields = Pick<VolumetricFogDustTask, "count" | "radius" | "size" | "intensity" | "drift" | "turbulence" | "twinkle" | "timeScale" | "time">;

function finite(value: number, name: string): void {
    if (!Number.isFinite(value)) {
        throw new RangeError(`Volumetric fog dust: ${name} must be finite (got ${value}).`);
    }
}

function nonnegative(value: number, name: string): void {
    if (!Number.isFinite(value) || value < 0) {
        throw new RangeError(`Volumetric fog dust: ${name} must be finite and nonnegative (got ${value}).`);
    }
}

function positive(value: number, name: string): void {
    if (!Number.isFinite(value) || value <= 0) {
        throw new RangeError(`Volumetric fog dust: ${name} must be finite and positive (got ${value}).`);
    }
}

function validateDust(dust: DustFields): void {
    if (!Number.isInteger(dust.count) || dust.count < 0 || dust.count > MAX_DUST_MOTES) {
        throw new RangeError(`Volumetric fog dust: count must be an integer in [0, ${MAX_DUST_MOTES}] (got ${dust.count}).`);
    }
    positive(dust.radius, "radius");
    positive(dust.size, "size");
    nonnegative(dust.intensity, "intensity");
    nonnegative(dust.turbulence, "turbulence");
    nonnegative(dust.timeScale, "timeScale");
    if (!(dust.twinkle >= 0 && dust.twinkle <= 1)) {
        throw new RangeError(`Volumetric fog dust: twinkle must be in [0, 1] (got ${dust.twinkle}).`);
    }
    finite(dust.drift[0], "drift[0]");
    finite(dust.drift[1], "drift[1]");
    finite(dust.drift[2], "drift[2]");
    finite(dust.time, "time");
}

/** @internal Compute stage: one invocation per mote culls and lights it once, then appends the visible, lit motes
 *  to a compact list whose length becomes the instance count of the indirect draw. */
export function volumetricFogDustCullWgsl(fog: Pick<VolumetricFog, "rayDistanceSampling" | "temporalReprojection" | "depthMapping">): string {
    // The transfer lookup of transparent surfaces (volumetric-fog-fragment.ts), without the far field.
    const profile = fog.rayDistanceSampling ? { compositeSampling: rayDistanceQuadraticSamplingWgsl(), compositeBody: rayDistanceCompositeBodyWgsl() } : null;
    const sampling = fog.temporalReprojection && !profile ? volumetricFogCubicSamplingWgsl() : null;
    return wgsl`${SCENE_UBO_WGSL}
${fogParamsStructWgsl()}
@group(0) @binding(1) var<uniform> dust:array<vec4f,4>;
@group(0) @binding(2) var<uniform> fogParams:FogParams;
@group(0) @binding(3) var integrated:texture_3d<f32>;
@group(0) @binding(4) var integratedSampler:sampler;
@group(0) @binding(5) var<storage,read_write> drawArgs:array<atomic<u32>,4>;
@group(0) @binding(6) var<storage,read_write> visible:array<vec4u>;
${fogRayViewWgsl()}
${fogTransferLookupWgsl(fog.depthMapping, sampling, profile, null)}
fn fogDustHash(x:u32)->u32{
let h=x*747796405u+2891336453u;
let w=((h>>((h>>28u)+4u))^h)*277803737u;
return (w>>22u)^w;
}
fn fogDustRandom(seed:u32)->vec4f{
let a=fogDustHash(seed);
let b=fogDustHash(a);
let c=fogDustHash(b);
let d=fogDustHash(c);
return vec4f(vec4u(a,b,c,d)>>vec4u(8u))*(1.0/16777216.0);
}
@compute @workgroup_size(64) fn cull(@builtin(global_invocation_id) id:vec3u){
let mote=id.x+id.y*${DUST_ROW}u;
if(mote>=bitcast<u32>(dust[3].x)){return;}
let r0=fogDustRandom(3u*mote);
let r1=fogDustRandom(3u*mote+1u);
let r2=fogDustRandom(3u*mote+2u);
let radius=dust[1].x;
let box=2.0*radius;
let t=dust[0].w;
let rate=mix(vec3f(0.2),vec3f(0.6),r1.xyz);
let wander=dust[2].x*(sin(t*rate+6.283185307*r2.xyz)+0.5*sin(2.3*t*rate+6.283185307*r2.zxy));
let eye=scene.vEyePosition.xyz;
// World-stable positions, wrapped into a box that follows the camera; motes fade out near its faces.
let offset=(fract((r0.xyz*box+dust[0].xyz+wander-eye)/box+vec3f(0.5))-vec3f(0.5))*box;
let fade=1.0-smoothstep(0.75,1.0,max(abs(offset.x),max(abs(offset.y),abs(offset.z)))/radius);
let clip=scene.viewProjection*vec4f(eye+offset,1.0);
if(fade<=0.0||clip.w<=0.0||clip.z<0.0||clip.z>clip.w||any(abs(clip.xy)>vec2f(1.02*clip.w))){return;}
let ndc=clip.xyz/clip.w;
let pixel=(ndc.xy*vec2f(0.5,-0.5)+vec2f(0.5))*fogParams.screen.xy;
let coord=clamp(vec2i(pixel),vec2i(0),vec2i(fogParams.screen.xy)-vec2i(1));
let nearZ=fogParams.depth.x;
let farZ=fogParams.screen.z;
let ortho=fogParams.screen.w>0.0;
var moteDepth=${profile ? "length(offset)" : "clip.w"};
if(ortho){moteDepth=farZ-ndc.z*(farZ-nearZ);}
// The fog's radiance scattered toward the camera per unit extinction, from its integrated transfer one froxel slice
// on each side of the mote: for constant radiance L, the in-scattering S and transmittance T satisfy dS = -L dT.
let slice=clamp(viewVolumeDepthToSlice(moteDepth,nearZ,fogParams.depth.y,fogParams.grid.z),0.0,fogParams.grid.z);
let front=viewVolumeSliceToDepth(max(slice-1.0,0.0),nearZ,fogParams.depth.y,fogParams.grid.z);
let back=viewVolumeSliceToDepth(min(slice+1.0,fogParams.grid.z),nearZ,fogParams.depth.y,fogParams.grid.z);
// Both samples stay in the mote's fog column. Convert the radial shell distances (if used) to axial Z on that column.
let viewZs=vec2f(front,back)${profile ? "*fogRayView((vec2f(coord)+vec2f(0.5))/fogParams.screen.xy).z" : ""};
var deviceDepths=(vec2f(farZ)-viewZs)/(farZ-nearZ);
if(!ortho){deviceDepths*=vec2f(nearZ)/viewZs;}
let before=fogTransferAtDepth(coord,deviceDepths.x);
let after=fogTransferAtDepth(coord,deviceDepths.y);
let extinction=before.a-after.a;
if(extinction<1e-6){return;}
// Scattered radiance, attenuated by the fog between the camera and the mote.
let scattered=max(after.rgb-before.rgb,vec3f(0.0))/extinction*mix(before.a,after.a,clamp((moteDepth-front)/max(back-front,1e-4),0.0,1.0));
// Tumbling flakes flash as they catch the light: 0.5 to 2 short flashes per second (c^16 lasts about an eighth of
// a period). 7.145 = 1 / E[c^16] keeps the mean brightness at 1, so only how the light is spread in time changes.
let c=0.5+0.5*sin(t*mix(3.0,12.0,r1.w)+6.283185307*r0.w);
let c4=c*c*c*c;
let c16=c4*c4*c4*c4;
let twinkle=1.0-dust[1].w+7.145*dust[1].w*c16;
let pixels=dust[1].y*mix(0.5,1.5,r2.w)*fogParams.depth.w*0.5*fogParams.screen.y/clip.w;
// Footprints stay at least 3 pixels wide and dim with the mote's area: a Gaussian conserving a disc's flux.
let footprint=max(pixels,3.0);
let color=scattered*(dust[1].z*fade*twinkle*4.038*pixels*pixels/(footprint*footprint));
let peak=max(color.r,max(color.g,color.b));
if(peak<1e-5){return;}
let index=atomicAdd(&drawArgs[1],1u);
if(index>=arrayLength(&visible)){return;}
// 16 bytes per visible mote: NDC xy (unorm16 over [-1.02, 1.02]), depth, chromaticity, then footprint and peak (f16).
visible[index]=vec4u(pack2x16unorm(ndc.xy/2.04+vec2f(0.5)),bitcast<u32>(ndc.z),pack4x8unorm(vec4f(color/peak,0.0)),pack2x16float(vec2f(footprint,min(peak,65504.0))));
}
@compute @workgroup_size(1) fn clampCount(){
atomicMin(&drawArgs[1],arrayLength(&visible));
}`;
}

/** @internal Render stage: one Gaussian quad per visible mote, read from the compact list. */
export function volumetricFogDustDrawWgsl(): string {
    return wgsl`@group(0) @binding(0) var<storage,read> visible:array<vec4u>;
@group(0) @binding(1) var<uniform> dust:array<vec4f,4>;
struct FogDustVarying{
@builtin(position) position:vec4f,
@location(0) corner:vec2f,
@location(1) @interpolate(flat) color:vec3f,
};
@vertex fn vs(@builtin(vertex_index) vertex:u32,@builtin(instance_index) mote:u32)->FogDustVarying{
let entry=visible[mote];
let ndc=(unpack2x16unorm(entry.x)-vec2f(0.5))*2.04;
let shape=unpack2x16float(entry.w);
let corner=vec2f(f32(vertex&1u),f32(vertex>>1u))*2.0-vec2f(1.0);
var out:FogDustVarying;
out.position=vec4f(ndc+corner*shape.x*dust[3].zw,bitcast<f32>(entry.y),1.0);
out.corner=corner;
out.color=unpack4x8unorm(entry.z).rgb*shape.y;
return out;
}
@fragment fn fs(input:FogDustVarying)->@location(0) vec4f{
return vec4f(input.color*exp(-4.0*dot(input.corner,input.corner)),0.0);
}`;
}

/**
 * Create a task that draws procedural dust motes lit by the fog: each mote scatters the light that the fog scatters at
 * its position, scaled by `intensity`, so motes glint in lit shafts, take the colour of the light and vanish in shadow.
 * Insert it after the fog has run: between `afterOpaqueTask` and `transparentTask` of `splitLinearSceneTasks`, or
 * after the scene task when the scene is not split (the motes are then drawn over transparent surfaces).
 * @param fog - The volumetric fog lighting the motes.
 * @param options - Initial values of the editable fields.
 * @returns The dust task, which adds the motes to the fog's scene target.
 */
export function createVolumetricFogDustTask(fog: VolumetricFog, options: VolumetricFogDustOptions = {}): VolumetricFogDustTask {
    if (fog._disposed) {
        throw new Error("Volumetric fog dust requires live fog.");
    }
    const renderTask = fog._task;
    const engine = renderTask.engine;
    const scene = renderTask.scene;
    const name = options.name ?? "volumetric-fog-dust";
    const cullCode = volumetricFogDustCullWgsl(fog);
    const uniforms = new Float32Array(16);
    const uniformWords = new Uint32Array(uniforms.buffer);
    const driftOffset = [0, 0, 0];
    let device: GPUDevice | null = null;
    let uniformBuffer: GPUBuffer | null = null;
    let drawArgs: GPUBuffer | null = null;
    let visible: GPUBuffer | null = null;
    let capacity = 0;
    let cullLayout: GPUBindGroupLayout | null = null;
    let drawLayout: GPUBindGroupLayout | null = null;
    let cullPipeline: GPUComputePipeline | null = null;
    let clampPipeline: GPUComputePipeline | null = null;
    let drawModule: GPUShaderModule | null = null;
    let drawPipeline: GPURenderPipeline | null = null;
    let pipelineSignature: RenderTargetSignature | null = null;
    let cullBindings: GPUBindGroup | null = null;
    let drawBindings: GPUBindGroup | null = null;
    let boundState: object | null = null;
    let boundSceneUbo: GPUBuffer | null = null;
    const colorAttachment: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, loadOp: "load", storeOp: "store" };
    const depthAttachment: GPURenderPassDepthStencilAttachment = { view: undefined as unknown as GPUTextureView, depthReadOnly: true };
    const descriptor: GPURenderPassDescriptor = { label: name, colorAttachments: [colorAttachment], depthStencilAttachment: depthAttachment };

    const release = (): void => {
        uniformBuffer?.destroy();
        drawArgs?.destroy();
        visible?.destroy();
        uniformBuffer = drawArgs = visible = null;
        capacity = 0;
        cullLayout = drawLayout = cullPipeline = clampPipeline = drawModule = drawPipeline = pipelineSignature = null;
        cullBindings = drawBindings = boundState = boundSceneUbo = null;
    };

    const ensureDevice = (): GPUDevice => {
        const gpu = engine._device;
        if (gpu !== device) {
            release();
            device = gpu;
            uniformBuffer = gpu.createBuffer({ label: name, size: uniforms.byteLength, usage: BU.UNIFORM | BU.COPY_DST });
            // Indirect draw arguments: 4 vertices (one quad), the visible count written by the cull pass, 0, 0.
            drawArgs = gpu.createBuffer({ label: `${name}-draw`, size: 16, usage: BU.INDIRECT | BU.STORAGE | BU.COPY_DST, mappedAtCreation: true });
            new Uint32Array(drawArgs.getMappedRange()).set([4, 0, 0, 0]);
            drawArgs.unmap();
            const compute = SS.COMPUTE;
            cullLayout = gpu.createBindGroupLayout({
                label: `${name}-cull`,
                entries: [
                    { binding: 0, visibility: compute, buffer: { type: "uniform" } },
                    { binding: 1, visibility: compute, buffer: { type: "uniform" } },
                    { binding: 2, visibility: compute, buffer: { type: "uniform" } },
                    { binding: 3, visibility: compute, texture: { sampleType: "float", viewDimension: "3d" } },
                    { binding: 4, visibility: compute, sampler: { type: "filtering" } },
                    { binding: 5, visibility: compute, buffer: { type: "storage" } },
                    { binding: 6, visibility: compute, buffer: { type: "storage" } },
                ],
            });
            drawLayout = gpu.createBindGroupLayout({
                label: `${name}-draw`,
                entries: [
                    { binding: 0, visibility: SS.VERTEX, buffer: { type: "read-only-storage" } },
                    { binding: 1, visibility: SS.VERTEX, buffer: { type: "uniform" } },
                ],
            });
            const cullModule = gpu.createShaderModule({ label: `${name}-cull`, code: cullCode });
            const cullPipelineLayout = gpu.createPipelineLayout({ bindGroupLayouts: [cullLayout] });
            cullPipeline = gpu.createComputePipeline({ label: `${name}-cull`, layout: cullPipelineLayout, compute: { module: cullModule, entryPoint: "cull" } });
            clampPipeline = gpu.createComputePipeline({ label: `${name}-clamp`, layout: cullPipelineLayout, compute: { module: cullModule, entryPoint: "clampCount" } });
            drawModule = gpu.createShaderModule({ label: `${name}-draw`, code: volumetricFogDustDrawWgsl() });
        }
        return gpu;
    };

    /** Room for every mote, rounded up, within the device's storage-binding and buffer limits. */
    const ensureCapacity = (gpu: GPUDevice): void => {
        const limit = Math.floor(Math.min(gpu.limits.maxStorageBufferBindingSize, gpu.limits.maxBufferSize) / 16);
        const wanted = Math.min(Math.ceil(task.count / DUST_CAPACITY_STEP) * DUST_CAPACITY_STEP, limit);
        if (wanted !== capacity) {
            visible?.destroy();
            visible = gpu.createBuffer({ label: `${name}-visible`, size: wanted * 16, usage: BU.STORAGE });
            capacity = wanted;
            cullBindings = drawBindings = null;
        }
    };

    const ensureDrawPipeline = (gpu: GPUDevice): GPURenderPipeline => {
        const signature = renderTask._targetSignature;
        if (drawPipeline && signature === pipelineSignature) {
            return drawPipeline;
        }
        const color = signature._colorFormat;
        const depth = signature._depthStencilFormat;
        if (!color || !depth) {
            throw new Error("Volumetric fog dust requires the fog's scene target to have colour and depth.");
        }
        drawPipeline = gpu.createRenderPipeline({
            label: name,
            layout: gpu.createPipelineLayout({ bindGroupLayouts: [drawLayout!] }),
            vertex: { module: drawModule!, entryPoint: "vs" },
            fragment: {
                module: drawModule!,
                entryPoint: "fs",
                targets: [
                    {
                        format: color,
                        blend: {
                            color: { srcFactor: "one", dstFactor: "one", operation: "add" },
                            alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" },
                        },
                    },
                ],
            },
            primitive: { topology: "triangle-strip" },
            depthStencil: { format: depth, depthWriteEnabled: false, depthCompare: signature._depthCompare ?? REVERSE_DEPTH_COMPARE },
            multisample: { count: signature._sampleCount },
        });
        depthAttachment.stencilReadOnly = depth.includes("stencil");
        pipelineSignature = signature;
        return drawPipeline;
    };

    const task: VolumetricFogDustTask = {
        name,
        engine,
        scene,
        _passes: [],
        fog,
        outputTexture: renderTask._config.rt,
        count: options.count ?? 16384,
        radius: options.radius ?? 8,
        size: options.size ?? 0.003,
        intensity: options.intensity ?? 8,
        drift: options.drift ?? [0.008, 0.004, 0.004],
        turbulence: options.turbulence ?? 0.05,
        twinkle: options.twinkle ?? 0.6,
        timeScale: options.timeScale ?? 1,
        time: 0,
        record(): void {
            const tasks = scene._frameGraph._tasks;
            const producer = tasks.indexOf(renderTask._afterOpaqueTask ?? renderTask);
            const position = tasks.indexOf(task);
            if (producer < 0 || position <= producer) {
                throw new Error(`Volumetric fog dust "${name}" must run after the task that produces fog transfer.`);
            }
            ensureDevice();
        },
        execute(): number {
            validateDust(task);
            const dt = Math.min(engine._currentDelta, 100) * 0.001 * task.timeScale;
            const box = 2 * task.radius;
            task.time += dt;
            for (let axis = 0; axis < 3; axis++) {
                const offset = (driftOffset[axis]! + task.drift[axis]! * dt) % box;
                driftOffset[axis] = offset < 0 ? offset + box : offset;
            }
            const state = fog._gpu;
            const encoder = engine._currentEncoder;
            if (task.count === 0 || task.intensity === 0 || !encoder || !state?.localTransferEnabled || state.transferEncoder !== encoder || !didLinearOpaquePhaseRun(renderTask)) {
                return 0;
            }
            const gpu = ensureDevice();
            if (state.device !== gpu) {
                throw new Error("Volumetric fog dust requires current-device fog resources.");
            }
            const sceneUbo = renderTask._sceneUBO;
            const target = renderTask._config.rt;
            const depthView = (renderTask._config.depth ?? target)._depthView;
            if (!target._colorView || !depthView || target._width <= 0 || target._height <= 0) {
                throw new Error("Volumetric fog dust requires the fog's recorded scene target.");
            }
            const renderPipeline = ensureDrawPipeline(gpu);
            ensureCapacity(gpu);
            if (!cullBindings || boundState !== state || boundSceneUbo !== sceneUbo) {
                cullBindings = gpu.createBindGroup({
                    label: `${name}-cull`,
                    layout: cullLayout!,
                    entries: [
                        { binding: 0, resource: { buffer: sceneUbo } },
                        { binding: 1, resource: { buffer: uniformBuffer! } },
                        { binding: 2, resource: { buffer: state.paramsBuffer } },
                        { binding: 3, resource: state.integrated.view },
                        { binding: 4, resource: state.integrated.sampler },
                        { binding: 5, resource: { buffer: drawArgs! } },
                        { binding: 6, resource: { buffer: visible! } },
                    ],
                });
                boundState = state;
                boundSceneUbo = sceneUbo;
            }
            drawBindings ??= gpu.createBindGroup({
                label: `${name}-draw`,
                layout: drawLayout!,
                entries: [
                    { binding: 0, resource: { buffer: visible! } },
                    { binding: 1, resource: { buffer: uniformBuffer! } },
                ],
            });
            uniforms[0] = driftOffset[0]!;
            uniforms[1] = driftOffset[1]!;
            uniforms[2] = driftOffset[2]!;
            uniforms[3] = task.time;
            uniforms[4] = task.radius;
            uniforms[5] = task.size;
            uniforms[6] = task.intensity;
            uniforms[7] = task.twinkle;
            uniforms[8] = task.turbulence;
            uniformWords[12] = task.count;
            uniforms[14] = 1 / target._width;
            uniforms[15] = 1 / target._height;
            gpu.queue.writeBuffer(uniformBuffer!, 0, uniforms);
            // Cull and light every mote once; the visible ones are appended to the list and counted as instances.
            encoder.clearBuffer(drawArgs!, 4, 4);
            const cull = encoder.beginComputePass({ label: `${name}-cull` });
            cull.setPipeline(cullPipeline!);
            cull.setBindGroup(0, cullBindings);
            const groups = Math.ceil(task.count / 64);
            const rowGroups = DUST_ROW / 64;
            cull.dispatchWorkgroups(Math.min(groups, rowGroups), Math.ceil(groups / rowGroups));
            if (capacity < task.count) {
                cull.setPipeline(clampPipeline!);
                cull.dispatchWorkgroups(1);
            }
            cull.end();
            colorAttachment.view = target._colorView;
            depthAttachment.view = depthView;
            const pass = encoder.beginRenderPass(descriptor);
            pass.setPipeline(renderPipeline);
            pass.setBindGroup(0, drawBindings);
            pass.drawIndirect(drawArgs!, 0);
            pass.end();
            return 1;
        },
        dispose(): void {
            release();
            device = null;
        },
    };
    validateDust(task);
    return task;
}
