import type { Camera } from "../camera/camera.js";
import { BU, SS, TU } from "../engine/gpu-flags.js";
import { retireGpuResources } from "../engine/gpu-resource-retirement.js";
import { writeWorldLightDirection } from "../light/light-base.js";
import type { _PbrTaskContributor } from "../material/pbr/pbr-flags.js";
import { _installShaderTextureViewDimension } from "../shader/shader-composer.js";
import { wgsl } from "../shader/wgsl.js";
import type { VolumetricFog } from "./volumetric-fog.js";
import { installVolumetricFogSurfaceExtension } from "./volumetric-fog-surface.js";
import { fogBaseDensityWgsl, fogParamsWgsl } from "./volumetric-fog-wgsl.js";

/** Editable fog self-shadowing. */
export interface VolumetricFogSelfShadowing {
    /** Shadow strength in [0, 1]; 0 disables it at run time. Default 1. */
    strength: number;
}

/** Injection bindings: transmittance volume, sampler, light-space mapping. The pass writes binding 73. */
const BINDING = 72;
const SPACE_BYTES = 64;
const STRENGTH_OFFSET = 60;
// right/up/forward: light-space axes; right.w = 1 / box width. origin.xyz: box centre; origin.w: strength.
const SPACE_WGSL = `struct FogSelfShadowSpace{right:vec4f,up:vec4f,forward:vec4f,origin:vec4f,};`;
const LOOKUP_WGSL = `fn fogSelfShadowTransmittance(position:vec3f)->f32{
let space=fogSelfShadowSpace;
if(space.origin.w<=0.0){return 1.0;}
let d=position-space.origin.xyz;
let uvw=vec3f(dot(d,space.right.xyz),dot(d,space.up.xyz),dot(d,space.forward.xyz))*space.right.w+vec3f(0.5);
let lateral=max(abs(uvw.x-0.5),abs(uvw.y-0.5))*2.0;
if(uvw.z<0.0||lateral>=1.0){return 1.0;}
let t=textureSampleLevel(fogSelfShadowVolume,fogSelfShadowSampler,vec3f(uvw.xy,min(uvw.z,1.0)),0.0).r;
return mix(1.0,t,space.origin.w*(1.0-smoothstep(0.8,1.0,lateral)));
}`;

/** Marches each light-space column from the upstream face, storing transmittance at cell centres. Fog
 *  volumes receive the all-ones froxel id, which samples them without froxel culling. */
function marchWgsl(fog: VolumetricFog): string {
    const model = fog._densityShader ?? "fn fogDensityAt(worldPosition:vec3f)->f32{return fogBaseDensity(worldPosition);}";
    return `${fogParamsWgsl()}
${fogBaseDensityWgsl()}
${model}
${SPACE_WGSL}
@group(0)@binding(${BINDING + 1})var fogSelfShadowOut:texture_storage_3d<rgba16float,write>;
@group(0)@binding(${BINDING + 2})var<uniform> fogSelfShadowSpace:FogSelfShadowSpace;
@compute @workgroup_size(8,8,1) fn main(@builtin(global_invocation_id) gid:vec3u){
let size=textureDimensions(fogSelfShadowOut);
if(any(gid.xy>=size.xy)){return;}
let space=fogSelfShadowSpace;
let cell=1.0/(space.right.w*f32(size.z));
let id=vec3u(4294967295u);
var depth=0.0;
for(var z=0u;z<size.z;z++){
let local=(vec3f(vec2f(gid.xy),f32(z))+vec3f(0.5))/vec3f(size)-vec3f(0.5);
let worldPosition=space.origin.xyz+(local.x*space.right.xyz+local.y*space.up.xyz+local.z*space.forward.xyz)/space.right.w;
let step=clamp(${fog._densitySource?.sampleExpression ?? "fogDensityAt(worldPosition)"},0.0,fogParams.fog.w)*cell;
textureStore(fogSelfShadowOut,vec3i(vec3u(gid.xy,z)),vec4f(exp(-(depth+0.5*step)),0.0,0.0,1.0));
depth+=step;
}
}`;
}

/**
 * Let the medium shadow the fog sun: a sun-aligned transmittance volume (`resolution`³ cells, a cube of
 * `2 * extent` metres centred on the camera, snapped to its cells) is rebuilt by marching the actual fog density
 * toward the light whenever the fog volume is recomputed; a static view reuses it. Dense media (wind gusts,
 * density sources, fog volumes, masks) then darken the fog behind them and, with `surfaces`, the PBR surfaces
 * under them. Install it after any fog-light selection and fog volumes, before registration.
 *
 * Only the fog sun is attenuated, and only by media inside the box; volumes outside the camera view are culled
 * and cast no shadow. With `surfaces`, all direct PBR lighting is attenuated, so the sun should be the only
 * directional, point or spot light (hemispheric fill is attenuated too, like sky occlusion by the fog).
 */
export function enableVolumetricFogSelfShadowing(
    fog: VolumetricFog,
    options: { readonly resolution?: number; readonly extent?: number; readonly surfaces?: boolean; readonly strength?: number } = {}
): VolumetricFogSelfShadowing {
    const task = fog._task;
    const scene = task.scene;
    const resolution = options.resolution ?? 64;
    const extent = options.extent ?? 40;
    const surfaces = options.surfaces === true;
    const handle: VolumetricFogSelfShadowing = { strength: options.strength ?? 1 };
    if (fog._disposed || task._disposed || scene._built || fog._injectionStarted || fog._preparedInjection || fog._lightTransport) {
        throw new Error("Volumetric fog self-shadowing requires live, unregistered fog without another light-transport feature.");
    }
    if (!Number.isSafeInteger(resolution) || resolution < 8 || resolution > 256 || !(extent > 0) || !Number.isFinite(extent)) {
        throw new RangeError("Volumetric fog self-shadowing requires an integer resolution in [8, 256] and a finite positive extent.");
    }
    const validate = (): void => {
        if (!(handle.strength >= 0 && handle.strength <= 1)) {
            throw new RangeError("Volumetric fog self-shadowing strength must be in [0, 1].");
        }
        if (!fog.sun) {
            throw new Error("Volumetric fog self-shadowing requires the fog sun.");
        }
        if (surfaces) {
            for (const light of scene.lights) {
                if (light !== fog.sun && light.lightType !== "hemispheric") {
                    throw new Error("Volumetric fog surface self-shadowing requires the fog sun as the only directional, point or spot light.");
                }
            }
        }
    };
    validate();
    const space = new Float32Array(16);
    const uploaded = new Float32Array(16).fill(NaN);
    const surfaceStrength = surfaces ? new Float32Array(1) : null;
    let device: GPUDevice | null = null;
    let volume: GPUTexture | null = null;
    let view: GPUTextureView | null = null;
    let sampler: GPUSampler | null = null;
    let spaceBuffer: GPUBuffer | null = null;
    let surfaceSpaceBuffer: GPUBuffer | null = null;
    let disabledBuffer: GPUBuffer | null = null;
    let pipeline: GPUComputePipeline | null = null;
    let passBindings: { params: GPUBuffer; group: GPUBindGroup } | null = null;
    let strength = NaN;
    let surfaceReady = false;
    const release = (): void => {
        if (volume) {
            const texture = volume;
            const injectionSpace = spaceBuffer;
            const surfaceSpace = surfaceSpaceBuffer;
            const disabledSpace = disabledBuffer;
            retireGpuResources(task.engine, () => {
                texture.destroy();
                injectionSpace?.destroy();
                surfaceSpace?.destroy();
                disabledSpace?.destroy();
            });
        }
        volume = view = sampler = spaceBuffer = surfaceSpaceBuffer = disabledBuffer = pipeline = passBindings = null;
        uploaded.fill(NaN);
        surfaceReady = false;
        surfaceStrength?.fill(0);
    };
    const ensure = (gpu: GPUDevice): void => {
        if (device === gpu && volume) {
            return;
        }
        release();
        device = gpu;
        const size = fog._disposed ? 1 : resolution;
        volume = gpu.createTexture({
            label: "fog-self-shadow",
            size: [size, size, size],
            dimension: "3d",
            format: "rgba16float",
            usage: TU.TEXTURE_BINDING | TU.STORAGE_BINDING,
        });
        view = volume.createView({ dimension: "3d" });
        sampler = gpu.createSampler({ label: "fog-self-shadow", magFilter: "linear", minFilter: "linear" });
        spaceBuffer = gpu.createBuffer({ label: "fog-self-shadow-space", size: SPACE_BYTES, usage: BU.UNIFORM | BU.COPY_DST | (surfaces ? BU.COPY_SRC : 0) });
        if (surfaces) {
            surfaceSpaceBuffer = gpu.createBuffer({ label: "fog-self-shadow-surface-space", size: SPACE_BYTES, usage: BU.UNIFORM | BU.COPY_DST });
        }
    };
    const resources = (gpu: GPUDevice): GPUBindGroupEntry[] => {
        ensure(gpu);
        return [
            { binding: BINDING, resource: view! },
            { binding: BINDING + 1, resource: sampler! },
            { binding: BINDING + 2, resource: { buffer: spaceBuffer! } },
        ];
    };
    const transportWgsl = (group: number) => wgsl`${SPACE_WGSL}
@group(${group})@binding(${BINDING})var fogSelfShadowVolume:texture_3d<f32>;
@group(${group})@binding(${BINDING + 1})var fogSelfShadowSampler:sampler;
@group(${group})@binding(${BINDING + 2})var<uniform> fogSelfShadowSpace:FogSelfShadowSpace;
${LOOKUP_WGSL}
fn fogLightTransmittance(position:vec3f)->f32{return fogSelfShadowTransmittance(position);}`;
    const layoutEntries: GPUBindGroupLayoutEntry[] = [
        { binding: BINDING, visibility: SS.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: BINDING + 1, visibility: SS.COMPUTE, sampler: { type: "filtering" } },
        { binding: BINDING + 2, visibility: SS.COMPUTE, buffer: { type: "uniform", minBindingSize: SPACE_BYTES } },
    ];
    fog._lightTransport = {
        validate,
        shader: transportWgsl(0),
        _layoutEntries: layoutEntries,
        _bindGroupEntries: resources,
        _integration: { shader: transportWgsl(1), layoutEntries, bindGroupEntries: resources },
        _beginFrame() {
            validate();
            // Strength is applied at injection, so an edit recomputes a reused volume.
            const changed = handle.strength !== strength;
            strength = handle.strength;
            return changed;
        },
        _beforeInjection(encoder: GPUCommandEncoder, params: GPUBuffer, densityParams: GPUBuffer | null, camera: Camera) {
            const gpu = task.engine._device;
            ensure(gpu);
            if (handle.strength === 0) {
                if (uploaded[15] !== 0) {
                    space[15] = uploaded[15] = 0;
                    gpu.queue.writeBuffer(spaceBuffer!, STRENGTH_OFFSET, space, 15, 1);
                }
                return;
            }
            const sun = fog.sun!;
            writeWorldLightDirection(space, 8, sun.worldMatrix, sun.direction);
            const fx = space[8]!,
                fy = space[9]!,
                fz = space[10]!;
            // Right = forward x worldUp (horizontal; worldX when the sun is vertical); up = right x forward.
            let rx = -fz,
                rz = fx;
            let length = Math.hypot(rx, rz);
            if (length < 1e-4) {
                rx = 1;
                rz = 0;
                length = 1;
            }
            rx /= length;
            rz /= length;
            const ux = -rz * fy,
                uy = rz * fx - rx * fz,
                uz = rx * fy;
            const width = 2 * extent;
            const cell = width / resolution;
            const x = camera.worldMatrix[12]!,
                y = camera.worldMatrix[13]!,
                z = camera.worldMatrix[14]!;
            // Snap the box to whole cells along each light axis so a moving camera does not shimmer the shadows.
            const a = Math.round((x * rx + z * rz) / cell) * cell;
            const b = Math.round((x * ux + y * uy + z * uz) / cell) * cell;
            const c = Math.round((x * fx + y * fy + z * fz) / cell) * cell;
            space[0] = rx;
            space[2] = rz;
            space[3] = 1 / width;
            space[4] = ux;
            space[5] = uy;
            space[6] = uz;
            space[12] = a * rx + b * ux + c * fx;
            space[13] = b * uy + c * fy;
            space[14] = a * rz + b * uz + c * fz;
            space[15] = handle.strength;
            let mappingChanged = false;
            for (let index = 0; index < 15; index++) {
                if (space[index] !== uploaded[index]) {
                    mappingChanged = true;
                    break;
                }
            }
            if (mappingChanged || space[15] !== uploaded[15]) {
                gpu.queue.writeBuffer(spaceBuffer!, 0, space);
                uploaded.set(space);
            }
            if (!pipeline) {
                const entries: GPUBindGroupLayoutEntry[] = [
                    { binding: 0, visibility: SS.COMPUTE, buffer: { type: "uniform" } },
                    ...(fog._densityUniformFloatCount ? [{ binding: 2, visibility: SS.COMPUTE, buffer: { type: "uniform" as const } }] : []),
                    ...(fog._densitySource?._layoutEntries ?? []),
                    { binding: BINDING + 1, visibility: SS.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" } },
                    { binding: BINDING + 2, visibility: SS.COMPUTE, buffer: { type: "uniform", minBindingSize: SPACE_BYTES } },
                ];
                pipeline = gpu.createComputePipeline({
                    label: "fog-self-shadow",
                    layout: gpu.createPipelineLayout({ bindGroupLayouts: [gpu.createBindGroupLayout({ entries })] }),
                    compute: { module: gpu.createShaderModule({ label: "fog-self-shadow", code: marchWgsl(fog) }), entryPoint: "main" },
                });
            }
            if (passBindings?.params !== params) {
                passBindings = {
                    params,
                    group: gpu.createBindGroup({
                        layout: pipeline.getBindGroupLayout(0),
                        entries: [
                            { binding: 0, resource: { buffer: params } },
                            ...(densityParams ? [{ binding: 2, resource: { buffer: densityParams } }] : []),
                            ...(fog._densitySource?._bindGroupEntries?.(gpu) ?? []),
                            { binding: BINDING + 1, resource: view! },
                            { binding: BINDING + 2, resource: { buffer: spaceBuffer! } },
                        ],
                    }),
                };
            }
            const pass = encoder.beginComputePass({ label: "volumetric-fog-self-shadow" });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, passBindings.group);
            pass.dispatchWorkgroups(Math.ceil(resolution / 8), Math.ceil(resolution / 8));
            pass.end();
            if (surfaceSpaceBuffer && mappingChanged) {
                // Opaque draws read the previous map and transform; publish the new transform in command order.
                encoder.copyBufferToBuffer(spaceBuffer!, 0, surfaceSpaceBuffer, 0, surfaceReady ? STRENGTH_OFFSET : SPACE_BYTES);
                if (!surfaceReady) {
                    surfaceStrength![0] = space[15]!;
                }
                surfaceReady = true;
            }
        },
    };
    if (surfaces) {
        installSurfaces();
    }
    const dispose = task.dispose.bind(task);
    task.dispose = () => {
        try {
            dispose();
        } finally {
            release();
        }
    };
    return handle;

    function installSurfaces(): void {
        _installShaderTextureViewDimension((type) => (type === "texture_3d<f32>" ? "3d" : undefined));
        let currentSpace: GPUBuffer | null = null;
        const extension: _PbrTaskContributor = {
            id: "volumetric-fog-self-shadow",
            phase: "fragment",
            frag: () => ({
                _id: "volumetric-fog-self-shadow",
                _bindings: [
                    { _name: "fogSelfShadowVolume", _type: { _kind: "texture", _textureType: "texture_3d<f32>" }, _visibility: SS.FRAGMENT },
                    { _name: "fogSelfShadowSampler", _type: { _kind: "sampler", _samplerType: "sampler" }, _visibility: SS.FRAGMENT },
                    { _name: "fogSelfShadowSpace", _type: { _kind: "uniform-buffer" }, _visibility: SS.FRAGMENT },
                ],
                _helperFunctions: wgsl`${SPACE_WGSL.replace("FogSelfShadowSpace", "fogSelfShadowSpaceUniforms")}
${LOOKUP_WGSL}`,
                _fragmentSlots: {
                    AD: wgsl`let fogSunShadow=fogSelfShadowTransmittance(input.worldPos);
directDiffuse*=fogSunShadow;
directSpecular*=fogSunShadow;`,
                },
            }),
            _prepareBindGroup(target): object {
                const gpu = task.engine._device;
                ensure(gpu);
                currentSpace =
                    target === task._targetSignature
                        ? surfaceSpaceBuffer!
                        : (disabledBuffer ??= gpu.createBuffer({ label: "fog-self-shadow-disabled", size: SPACE_BYTES, usage: BU.UNIFORM }));
                return currentSpace;
            },
            bind(_context, entries, binding) {
                if (!currentSpace || !view || !sampler) {
                    throw new Error("Volumetric fog self-shadow bindings were not prepared.");
                }
                entries.push({ binding, resource: view }, { binding: binding + 1, resource: sampler }, { binding: binding + 2, resource: { buffer: currentSpace } });
                return binding + 3;
            },
        };
        installVolumetricFogSurfaceExtension(fog, "lighting", extension);
        const execute = task.execute!.bind(task);
        task.execute = () => {
            const gpu = task.engine._device;
            // This also runs when the scene replays an opaque bundle without preparing any bindings.
            if (surfaceSpaceBuffer && device === gpu) {
                const next = surfaceReady && fog.enabled && !fog._disposed && handle.strength !== 0 && !fog._densitySource?.isEmpty?.() ? Math.fround(handle.strength) : 0;
                if (surfaceStrength![0] !== next) {
                    surfaceStrength![0] = next;
                    gpu.queue.writeBuffer(surfaceSpaceBuffer, STRENGTH_OFFSET, surfaceStrength!);
                }
            }
            return execute();
        };
    }
}
