import type { Camera } from "../camera/camera.js";
import { getEffectiveAspectRatio, getViewProjectionMatrix } from "../camera/camera.js";
import { BU, SS } from "../engine/gpu-flags.js";
import type { EngineContext } from "../engine/engine.js";
import { packMat4IntoF32 } from "../math/pack-mat4-into-f32.js";
import type { ViewVolumeDepthMapping, ViewVolumeGrid } from "../render/volume/view-volume-grid.js";
import { createVolumeTexture3D, disposeVolumeTexture3D, type VolumeTexture3D } from "../render/volume/volume-texture.js";
import { buildViewVolumeDepthWgsl } from "../render/volume/view-volume-grid-wgsl.js";
import { wgsl, type WgslSource } from "../shader/wgsl.js";
import { fogFroxelRayWgsl, fogParamsWgsl, type FogSamplingProfile } from "./volumetric-fog-wgsl.js";
import { volumetricFogCubicSamplingWgsl } from "./volumetric-fog-sampling-wgsl.js";

const TEMPORAL_FLOATS = 28;
const TEMPORAL_PHASES = 8;

export interface VolumetricFogTemporalState {
    readonly device: GPUDevice;
    readonly pipeline: GPUComputePipeline;
    readonly histories: readonly [VolumeTexture3D, VolumeTexture3D];
    readonly paramsBuffer: GPUBuffer;
    readonly paramsData: Float32Array;
    readonly bindings: readonly [GPUBindGroup, GPUBindGroup];
    readonly integrateBindings: readonly [GPUBindGroup, GPUBindGroup];
    readonly previousViewProjection: Float32Array;
    readonly nextViewProjection: Float32Array;
    readonly phaseCount: number;
    readIndex: 0 | 1;
    historyValid: boolean;
    frameIndex: number;
    previousCamera: Camera | null;
    previousShadowsEnabled: boolean;
    previousNear: number;
    previousFar: number;
    previousCameraFar: number;
    previousOrthographic: number;
    previousWidth: number;
    previousHeight: number;
    previousCameraX: number;
    previousCameraY: number;
    previousCameraZ: number;
    nextNear: number;
    nextFar: number;
    nextCameraFar: number;
    nextOrthographic: number;
    nextWidth: number;
    nextHeight: number;
    nextCameraX: number;
    nextCameraY: number;
    nextCameraZ: number;
    readonly samplingProfile: FogSamplingProfile | null;
}

export interface VolumetricFogTemporalFrame {
    readonly camera: Camera;
    readonly grid: ViewVolumeGrid;
    readonly historyWeight: number;
    readonly reset: boolean;
    readonly shadowsEnabled?: boolean;
}

export interface PreparedVolumetricFogTemporal {
    readonly device: GPUDevice;
    readonly layout: GPUBindGroupLayout;
    readonly pipeline: GPUComputePipeline;
    readonly injectionSampling: WgslSource;
    readonly injectionLightingSetup: WgslSource | null;
    readonly compositeSampling: WgslSource;
    jitter(phase: number): readonly [number, number, number];
    createState(
        engine: EngineContext,
        grid: ViewVolumeGrid,
        fogParamsBuffer: GPUBuffer,
        injected: VolumeTexture3D,
        integrated: VolumeTexture3D,
        integrationLayout: GPUBindGroupLayout
    ): VolumetricFogTemporalState;
    beginFrame(state: VolumetricFogTemporalState, frame: VolumetricFogTemporalFrame): number;
    execute(state: VolumetricFogTemporalState, encoder: GPUCommandEncoder, grid: ViewVolumeGrid): GPUBindGroup;
    dispose(state: VolumetricFogTemporalState): void;
}

function halton(index: number, base: number): number {
    let result = 0;
    let fraction = 1;
    let value = index;
    while (value > 0) {
        fraction /= base;
        result += fraction * (value % base);
        value = Math.floor(value / base);
    }
    return result;
}

/** Centered eight-phase XY Hammersley samples, ordered in antipodal pairs; Z stays fixed. */
export function volumetricFogTemporalJitter(phase: number): readonly [number, number, number] {
    const frame = Math.max(0, Math.floor(phase)) % TEMPORAL_PHASES;
    const index = frame % 2 === 0 ? Math.floor(frame / 2) : TEMPORAL_PHASES - 1 - Math.floor(frame / 2);
    return [(index + 0.5) / TEMPORAL_PHASES - 0.5, halton(index, 2) + 0.5 / TEMPORAL_PHASES - 0.5, 0];
}

/** @internal Spatially staggered injection sampling, loaded only by temporal fog. */
export function volumetricFogTemporalSamplingWgsl(): WgslSource {
    const samples: string[] = [];
    for (let phase = 0; phase < TEMPORAL_PHASES; phase++) {
        const offset = volumetricFogTemporalJitter(phase);
        samples.push(`vec2f(${offset[0]},${offset[1]})`);
    }
    return wgsl`fn fogFroxelUv(id:vec2u)->vec2f{
let samples=array<vec2f,${TEMPORAL_PHASES}>(${samples.join(",")});
let phase=(u32(fogParams.ambient.w)+id.x+2u*id.y)%${TEMPORAL_PHASES}u;
return clamp((vec2f(id)+vec2f(0.5)+samples[phase])*fogParams.grid.w/fogParams.screen.xy,vec2f(0.0),vec2f(1.0));
}`;
}

export { volumetricFogCubicSamplingWgsl } from "./volumetric-fog-sampling-wgsl.js";

function temporalWgsl(depthMapping: ViewVolumeDepthMapping, profile: FogSamplingProfile | null): WgslSource {
    return wgsl`${fogParamsWgsl()}
${buildViewVolumeDepthWgsl(depthMapping)}
${fogFroxelRayWgsl()}
struct FogTemporalParams{
previousViewProjection:mat4x4f,
previousDepth:vec4f,
previousScreen:vec4f,
control:vec4f,
${profile?.temporalUniformFields ?? ""}
};
@group(0) @binding(1) var currentInjection:texture_3d<f32>;
@group(0) @binding(2) var historyInjection:texture_3d<f32>;
@group(0) @binding(3) var resolvedInjection:texture_storage_3d<rgba16float,write>;
@group(0) @binding(4) var historySampler:sampler;
@group(0) @binding(5) var<uniform> temporal:FogTemporalParams;
fn fogCurrentWorldPosition(id:vec3u)->vec3f{
let uv=clamp((vec2f(id.xy)+vec2f(0.5))*fogParams.grid.w/fogParams.screen.xy,vec2f(0.0),vec2f(1.0));
let viewRay=fogRayView(uv);
let worldRay=fogWorldRay(viewRay);
let sampleSlice=f32(id.z)+0.5;
let viewZ=viewVolumeSliceToDepth(sampleSlice,fogParams.depth.x,fogParams.depth.y,fogParams.grid.z)${profile?.viewZSuffix ?? ""};
var worldPosition=fogParams.cameraWorld[3].xyz+worldRay*(viewZ/viewRay.z);
if(fogParams.screen.w>0.0){
let ndc=vec2f(uv.x*2.0-1.0,1.0-uv.y*2.0);
let origin=(ndc-fogParams.projection.xy)/fogParams.depth.zw;
worldPosition=(fogParams.cameraWorld*vec4f(origin,viewZ,1.0)).xyz;
}
return worldPosition;
}
${
    profile?.temporalHistoryFilter === undefined
        ? wgsl`fn fogNeighborhoodClamp(id:vec3u,value:vec4f)->vec4f{
let size=vec3i(textureDimensions(currentInjection));
var minimum=textureLoad(currentInjection,vec3i(id),0);
var maximum=minimum;
for(var z=-1;z<=1;z++){
for(var y=-1;y<=1;y++){
for(var x=-1;x<=1;x++){
let coord=clamp(vec3i(id)+vec3i(x,y,z),vec3i(0),size-vec3i(1));
let sample=textureLoad(currentInjection,coord,0);
minimum=min(minimum,sample);
maximum=max(maximum,sample);
}
}
}
return clamp(value,minimum,maximum);
}`
        : ""
}
@compute @workgroup_size(8,8,1) fn main(@builtin(global_invocation_id) id:vec3u){
let size=vec3u(fogParams.grid.xyz);
if(any(id>=size)){return;}
let current=textureLoad(currentInjection,vec3i(id),0);
var resolved=current;
if(temporal.control.z>0.0){
let worldPosition=fogCurrentWorldPosition(id);
let clip=temporal.previousViewProjection*vec4f(worldPosition,1.0);
if(clip.w>0.0&&all(abs(clip.xy)<=vec2f(clip.w))){
let deviceDepth=clip.z/clip.w;
let previousUv=vec2f(clip.x/clip.w*0.5+0.5,0.5-clip.y/clip.w*0.5);
var previousViewZ=temporal.previousDepth.x*temporal.previousDepth.z/
(temporal.previousDepth.x+deviceDepth*(temporal.previousDepth.z-temporal.previousDepth.x));
if(temporal.previousDepth.w>0.0){
previousViewZ=temporal.previousDepth.z-deviceDepth*(temporal.previousDepth.z-temporal.previousDepth.x);
}
${profile?.temporalDepthConversion ?? ""}
if(previousViewZ>=temporal.previousDepth.x&&previousViewZ<=temporal.previousDepth.y){
let previousSlice=viewVolumeDepthToSlice(previousViewZ,temporal.previousDepth.x,temporal.previousDepth.y,fogParams.grid.z);
let historyUv=vec3f(
previousUv*temporal.previousScreen.xy/(fogParams.grid.w*fogParams.grid.xy),
previousSlice/fogParams.grid.z);
var history=textureSampleLevel(historyInjection,historySampler,historyUv,0.0);
history=vec4f(history.rgb*fogParams.radiance.y,history.a);
${profile?.temporalHistoryFilter ?? wgsl`history=fogNeighborhoodClamp(id,history);`}
resolved=mix(current,history,temporal.control.y);
}
}
}
textureStore(resolvedInjection,vec3i(id),resolved);
}`;
}

/** Prepare the device-scoped temporal pipeline; called only when the fog option is enabled. */
export async function prepareVolumetricFogTemporal(
    device: GPUDevice,
    depthMapping: ViewVolumeDepthMapping,
    profile: FogSamplingProfile | null = null
): Promise<PreparedVolumetricFogTemporal> {
    const sampling = await profile?.prepareTemporalSampling?.();
    const uniformFloats = profile?.temporalFloatCount ?? TEMPORAL_FLOATS;
    const layout = device.createBindGroupLayout({
        entries: [
            { binding: 0, visibility: SS.COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: SS.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
            { binding: 2, visibility: SS.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
            { binding: 3, visibility: SS.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" } },
            { binding: 4, visibility: SS.COMPUTE, sampler: { type: "filtering" } },
            { binding: 5, visibility: SS.COMPUTE, buffer: { type: "uniform", minBindingSize: uniformFloats * 4 } },
        ],
    });
    const shader = device.createShaderModule({ label: "fog-temporal", code: temporalWgsl(depthMapping, profile) });
    const compilation = await shader.getCompilationInfo();
    const issue = compilation.messages.find((message) => message.type === "error");
    if (issue) {
        throw new Error(`temporal shader WGSL at ${issue.lineNum}:${issue.linePos}: ${issue.message}`);
    }
    const pipeline = await device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        compute: { module: shader, entryPoint: "main" },
    });
    return {
        device,
        layout,
        pipeline,
        injectionSampling: sampling?.injectionSampling ?? volumetricFogTemporalSamplingWgsl(),
        injectionLightingSetup: sampling?.lightingSetup ?? null,
        compositeSampling: profile?.compositeSampling ?? volumetricFogCubicSamplingWgsl(),
        jitter: sampling?.jitter ?? volumetricFogTemporalJitter,
        createState: (engine, grid, fogParamsBuffer, injected, integrated, integrationLayout) =>
            createTemporalState(engine, layout, pipeline, grid, fogParamsBuffer, injected, integrated, integrationLayout, profile, sampling?.phaseCount ?? TEMPORAL_PHASES),
        beginFrame,
        execute,
        dispose: disposeTemporalState,
    };
}

function createTemporalState(
    engine: EngineContext,
    layout: GPUBindGroupLayout,
    pipeline: GPUComputePipeline,
    grid: ViewVolumeGrid,
    fogParamsBuffer: GPUBuffer,
    injected: VolumeTexture3D,
    integrated: VolumeTexture3D,
    integrationLayout: GPUBindGroupLayout,
    profile: FogSamplingProfile | null,
    phaseCount: number
): VolumetricFogTemporalState {
    let historyA: VolumeTexture3D | null = null;
    let historyB: VolumeTexture3D | null = null;
    let paramsBuffer: GPUBuffer | null = null;
    try {
        historyA = createVolumeTexture3D(engine, { label: "fog-temporal-a", width: grid.width, height: grid.height, depth: grid.depth, format: "rgba16float" });
        historyB = createVolumeTexture3D(engine, { label: "fog-temporal-b", width: grid.width, height: grid.height, depth: grid.depth, format: "rgba16float" });
        const paramsData = new Float32Array(profile?.temporalFloatCount ?? TEMPORAL_FLOATS);
        paramsBuffer = engine._device.createBuffer({ label: "fog-temporal-params", size: paramsData.byteLength, usage: BU.UNIFORM | BU.COPY_DST });
        const histories = [historyA, historyB] as const;
        const bindings = histories.map((history, readIndex) =>
            engine._device.createBindGroup({
                layout,
                entries: [
                    { binding: 0, resource: { buffer: fogParamsBuffer } },
                    { binding: 1, resource: injected.view },
                    { binding: 2, resource: history.view },
                    { binding: 3, resource: histories[1 - readIndex]!.view },
                    { binding: 4, resource: history.sampler },
                    { binding: 5, resource: { buffer: paramsBuffer! } },
                ],
            })
        ) as [GPUBindGroup, GPUBindGroup];
        const integrateBindings = histories.map((history) =>
            engine._device.createBindGroup({
                layout: integrationLayout,
                entries: [
                    { binding: 0, resource: { buffer: fogParamsBuffer } },
                    { binding: 1, resource: history.view },
                    { binding: 2, resource: integrated.view },
                ],
            })
        ) as [GPUBindGroup, GPUBindGroup];
        return {
            device: engine._device,
            pipeline,
            histories,
            paramsBuffer,
            paramsData,
            bindings,
            integrateBindings,
            previousViewProjection: new Float32Array(16),
            nextViewProjection: new Float32Array(16),
            phaseCount,
            readIndex: 0,
            historyValid: false,
            frameIndex: 0,
            previousCamera: null,
            previousShadowsEnabled: true,
            previousNear: 0,
            previousFar: 0,
            previousCameraFar: 0,
            previousOrthographic: 0,
            previousWidth: 0,
            previousHeight: 0,
            previousCameraX: 0,
            previousCameraY: 0,
            previousCameraZ: 0,
            nextNear: 0,
            nextFar: 0,
            nextCameraFar: 0,
            nextOrthographic: 0,
            nextWidth: 0,
            nextHeight: 0,
            nextCameraX: 0,
            nextCameraY: 0,
            nextCameraZ: 0,
            samplingProfile: profile,
        };
    } catch (error) {
        paramsBuffer?.destroy();
        if (historyB) {
            disposeVolumeTexture3D(historyB);
        }
        if (historyA) {
            disposeVolumeTexture3D(historyA);
        }
        throw error;
    }
}

function beginFrame(state: VolumetricFogTemporalState, frame: VolumetricFogTemporalFrame): number {
    const { camera, grid } = frame;
    const cameraWorld = camera.worldMatrix;
    const dx = cameraWorld[12]! - state.previousCameraX;
    const dy = cameraWorld[13]! - state.previousCameraY;
    const dz = cameraWorld[14]! - state.previousCameraZ;
    const cameraJump = state.historyValid && Math.hypot(dx, dy, dz) > Math.max(1, grid.farDepth * 0.5);
    const shadowsEnabled = frame.shadowsEnabled ?? true;
    const sourceChanged = state.historyValid && (state.previousCamera !== camera || state.previousShadowsEnabled !== shadowsEnabled);
    const reset = frame.reset || cameraJump || sourceChanged;
    if (reset) {
        state.historyValid = false;
        state.frameIndex = 0;
    }
    state.previousCamera = camera;
    state.previousShadowsEnabled = shadowsEnabled;
    const data = state.paramsData;
    packMat4IntoF32(data, state.previousViewProjection);
    data[16] = state.previousNear;
    data[17] = state.previousFar;
    data[18] = state.previousCameraFar;
    data[19] = state.previousOrthographic;
    data[20] = state.previousWidth;
    data[21] = state.previousHeight;
    data[22] = data[23] = 0;
    data[24] = 0;
    data[25] = Math.min(frame.historyWeight, state.frameIndex / (state.frameIndex + 1));
    data[26] = state.historyValid ? 1 : 0;
    data[27] = 0;
    state.samplingProfile?.writeTemporalParams(data, state.previousCameraX, state.previousCameraY, state.previousCameraZ);
    const aspect = getEffectiveAspectRatio(camera, grid.targetWidth, grid.targetHeight);
    packMat4IntoF32(state.nextViewProjection, getViewProjectionMatrix(camera, aspect));
    state.nextNear = grid.nearDepth;
    state.nextFar = grid.farDepth;
    state.nextCameraFar = camera.farPlane;
    state.nextOrthographic = camera.ortho ? 1 : 0;
    state.nextWidth = grid.targetWidth;
    state.nextHeight = grid.targetHeight;
    state.nextCameraX = cameraWorld[12]!;
    state.nextCameraY = cameraWorld[13]!;
    state.nextCameraZ = cameraWorld[14]!;
    state.device.queue.writeBuffer(state.paramsBuffer, 0, data);
    return state.frameIndex % state.phaseCount;
}

function execute(state: VolumetricFogTemporalState, encoder: GPUCommandEncoder, grid: ViewVolumeGrid): GPUBindGroup {
    const pass = encoder.beginComputePass({ label: "volumetric-fog-temporal" });
    const readIndex = state.readIndex;
    const outputIndex = (1 - readIndex) as 0 | 1;
    pass.setPipeline(state.pipeline);
    pass.setBindGroup(0, state.bindings[readIndex]);
    pass.dispatchWorkgroups(Math.ceil(grid.width / 8), Math.ceil(grid.height / 8), grid.depth);
    pass.end();
    state.readIndex = outputIndex;
    state.previousViewProjection.set(state.nextViewProjection);
    state.previousNear = state.nextNear;
    state.previousFar = state.nextFar;
    state.previousCameraFar = state.nextCameraFar;
    state.previousOrthographic = state.nextOrthographic;
    state.previousWidth = state.nextWidth;
    state.previousHeight = state.nextHeight;
    state.previousCameraX = state.nextCameraX;
    state.previousCameraY = state.nextCameraY;
    state.previousCameraZ = state.nextCameraZ;
    state.historyValid = true;
    state.frameIndex++;
    return state.integrateBindings[outputIndex];
}

function disposeTemporalState(state: VolumetricFogTemporalState): void {
    state.paramsBuffer.destroy();
    disposeVolumeTexture3D(state.histories[0]);
    disposeVolumeTexture3D(state.histories[1]);
}
