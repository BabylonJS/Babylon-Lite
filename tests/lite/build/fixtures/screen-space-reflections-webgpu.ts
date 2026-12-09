import { createArcRotateCamera } from "../../../../packages/babylon-lite/src/camera/arc-rotate.js";
import { getProjectionMatrix } from "../../../../packages/babylon-lite/src/camera/camera.js";
import { enableOrthographicCamera } from "../../../../packages/babylon-lite/src/camera/orthographic.js";
import type { EngineContext } from "../../../../packages/babylon-lite/src/engine/engine.js";
import { buildRenderTarget, createRenderTarget, disposeRenderTarget } from "../../../../packages/babylon-lite/src/engine/render-target.js";
import { createMipMappedRenderTarget } from "../../../../packages/babylon-lite/src/engine/render-target-mipmaps.js";
import { createDepthPyramid, createDepthPyramidTask } from "../../../../packages/babylon-lite/src/frame-graph/depth-pyramid.js";
import { invertMat4 } from "../../../../packages/babylon-lite/src/math/invert-mat4.js";
import type { EnvironmentTextures } from "../../../../packages/babylon-lite/src/loader-env/load-env.js";
import { createScreenSpaceReflectionCompositeTask } from "../../../../packages/babylon-lite/src/post-process/screen-space-reflection-composite.js";
import { createScreenSpaceReflectionTask, type ScreenSpaceReflectionTask } from "../../../../packages/babylon-lite/src/post-process/screen-space-reflections.js";
import { enableScreenSpaceReflectionReducedResolution } from "../../../../packages/babylon-lite/src/post-process/screen-space-reflections-reduced-resolution.js";
import type { SceneContext } from "../../../../packages/babylon-lite/src/scene/scene-core.js";
import { recordMipmaps } from "../../../../packages/babylon-lite/src/texture/generate-mipmaps.js";
import type { CubeTexture } from "../../../../packages/babylon-lite/src/texture/cube-texture.js";
import { prefilterCubeTexture } from "../../../../packages/babylon-lite/src/texture/prefilter-cube-texture.js";

export interface SsrGpuCase {
    perspective?: boolean;
    vertical?: boolean;
    reverse?: boolean;
    width?: number;
    height?: number;
    edgeHit?: boolean;
    backface?: boolean;
    empty?: boolean;
    roughness?: number;
    /** Roughness of the measured receiver pixel alone; its neighbours keep `roughness` (mirrors by default). */
    targetRoughness?: number;
    zeroNormal?: boolean;
    zeroF0?: boolean;
    maxSteps?: number;
    maxDistance?: number;
    wallDepth?: number;
    horizontal?: boolean;
    disabled?: boolean;
    /** Trace at half resolution (`enableScreenSpaceReflectionReducedResolution`), or at a quarter. */
    half?: boolean;
    quarter?: boolean;
    stencilDepth?: boolean;
    halfInputs?: boolean;
    /** Orthographic only: the wall is a steep plane and the ray crosses it near the target texel's entry edge. */
    steepWall?: boolean;
    /** Forward rays only: a green camera-facing occluder near the camera spans the gap before the wall; the ray passes far behind it. */
    occluder?: boolean;
    /** Wall columns alternate between STRIPE_A and STRIPE_B radiance, so a roughness blur mixes them. */
    stripes?: boolean;
    roughnessBlur?: number;
    minReflectance?: number;
    /** The radiance source is an rgba16float mipmapped render target with its mip chain generated (rough hits read it). */
    mipmapped?: boolean;
    /** A uniform ENVIRONMENT radiance cube is the fallback where confidence is missing. */
    environment?: boolean;
}

export const STRIPE_A = [4, 2, 1] as const;
export const STRIPE_B = [1, 2, 4] as const;
export const ENVIRONMENT = [0.5, 0.25, 0.125] as const;

/** View-space depth gained per unit of view X along the steep wall; its normal is normalize(-SLOPE, 0, -1). */
const STEEP_WALL_SLOPE = 2;

let devicePromise: Promise<GPUDevice> | null = null;

async function getDevice(): Promise<GPUDevice> {
    devicePromise ??= (async () => {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
            throw new Error("SSR numerical tests require an available WebGPU adapter.");
        }
        return adapter.requestDevice();
    })();
    return devicePromise;
}

function normalized(x: number, y: number, z: number): [number, number, number] {
    const length = Math.hypot(x, y, z);
    return length > 1e-8 ? [x / length, y / length, z / length] : [0, 1, 0];
}

function halfToFloat(value: number): number {
    const sign = value & 0x8000 ? -1 : 1;
    const exponent = (value >> 10) & 31;
    const fraction = value & 1023;
    if (exponent === 31) {
        return fraction ? NaN : sign * Infinity;
    }
    return exponent ? sign * 2 ** (exponent - 15) * (1 + fraction / 1024) : sign * 2 ** -14 * (fraction / 1024);
}

function floatToHalf(value: number): number {
    const sign = value < 0 ? 0x8000 : 0;
    const magnitude = Math.abs(value);
    if (magnitude < 2 ** -14) {
        return sign | Math.round(magnitude * 2 ** 24);
    }
    let exponent = Math.floor(Math.log2(magnitude)) + 15;
    let fraction = Math.round((magnitude * 2 ** (15 - exponent) - 1) * 1024);
    if (fraction === 1024) {
        exponent++;
        fraction = 0;
    }
    return sign | (exponent << 10) | fraction;
}

/** Runs the actual SSR task against analytic view-space planes; no screenshots or scene rendering. */
export async function runSsrGpuCase(options: SsrGpuCase): Promise<{ pixel: number[]; size: number[]; draws: number }> {
    const device = await getDevice();
    const width = options.width ?? 33;
    const height = options.height ?? 17;
    const dimension = options.vertical ? height : width;
    const start = Math.min(5, Math.floor(dimension / 6));
    const receiverAxis = options.reverse ? dimension - 1 - start : start;
    const receiverX = options.vertical ? Math.floor(width / 2) : receiverAxis;
    const receiverY = options.vertical ? receiverAxis : Math.floor(height / 2);
    const wallStart = options.edgeHit ? (options.reverse ? 1 : dimension - 1) : Math.floor(dimension / 2);
    const targetAxis = options.edgeHit ? (options.reverse ? 0 : dimension - 1) : Math.floor(dimension * (options.reverse ? 0.25 : 0.75));
    const targetX = options.vertical ? receiverX : targetAxis;
    const wallZ = options.horizontal ? 5 : (options.wallDepth ?? 8);
    const camera = createArcRotateCamera(0, Math.PI / 2, 5, { x: 0, y: 0, z: 0 });
    camera.nearPlane = 1;
    camera.farPlane = 20;
    camera.fov = 1.2;
    if (!options.perspective) {
        enableOrthographicCamera(camera, { left: -4, right: 4, bottom: -2, top: 2 });
    }
    const projection = getProjectionMatrix(camera, width / height);
    const inverse = invertMat4(projection)!;
    const depthAt = (z: number): number => (projection[10]! * z + projection[14]!) / (projection[11]! * z + projection[15]!);
    function viewAt(x: number, y: number, z: number): [number, number, number] {
        const cx = ((x + 0.5) / width) * 2 - 1;
        const cy = 1 - ((y + 0.5) / height) * 2;
        const cz = depthAt(z);
        const w = inverse[3]! * cx + inverse[7]! * cy + inverse[11]! * cz + inverse[15]!;
        return [
            (inverse[0]! * cx + inverse[4]! * cy + inverse[8]! * cz + inverse[12]!) / w,
            (inverse[1]! * cx + inverse[5]! * cy + inverse[9]! * cz + inverse[13]!) / w,
            (inverse[2]! * cx + inverse[6]! * cy + inverse[10]! * cz + inverse[14]!) / w,
        ];
    }
    const depthData = new Float32Array(width * height);
    const normalData = new Float32Array(width * height * 4);
    const colorData = new Float32Array(width * height * 4);
    const reflectivityData = new Float32Array(width * height * 4);
    const texelWidth = viewAt(1, 0, wallZ)[0] - viewAt(0, 0, wallZ)[0];
    const steepTargetX = viewAt(targetX, 0, wallZ)[0];
    // Aim 0.4 texel before the target center: the ray enters that texel behind its center depth yet in front of the plane.
    const steepAimX = steepTargetX - 0.4 * texelWidth;
    const steepDepth = (viewX: number): number => wallZ - STEEP_WALL_SLOPE * (viewX - steepTargetX);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const center = viewAt(options.vertical ? x : targetX, options.vertical ? targetAxis : y, wallZ);
            const target: [number, number, number] = options.steepWall ? [steepAimX, center[1], steepDepth(steepAimX)] : center;
            const index = y * width + x;
            const offset = index * 4;
            const axis = options.vertical ? y : x;
            const isReceiver = options.reverse ? axis >= receiverAxis - 1 : axis <= receiverAxis + 1;
            const isWall = options.reverse ? axis < wallStart : axis >= wallStart;
            if (isReceiver) {
                const view = viewAt(x, y, 5);
                const incident = options.perspective ? normalized(...view) : [0, 0, 1];
                const reflection = normalized(target[0] - view[0], target[1] - view[1], target[2] - view[2]);
                const normal = normalized(reflection[0] - incident[0]!, reflection[1] - incident[1]!, reflection[2] - incident[2]!);
                depthData[index] = depthAt(5);
                normalData.set(options.zeroNormal ? [0, 0, 0, 1] : [...normal, 1], offset);
                const f0 = options.zeroF0 ? 0 : 0.04;
                const roughness = options.targetRoughness !== undefined && x === receiverX && y === receiverY ? options.targetRoughness : (options.roughness ?? 0);
                reflectivityData.set([f0, f0, f0, 1 - roughness], offset);
            } else if (options.occluder && axis >= start + 3 && !isWall) {
                depthData[index] = depthAt(1.1);
                normalData.set([0, 0, -1, 1], offset);
                colorData.set([0, 1, 0, 1], offset);
            } else if (isWall && !options.empty) {
                if (options.steepWall) {
                    depthData[index] = depthAt(steepDepth(viewAt(x, y, wallZ)[0]));
                    normalData.set([...normalized(-STEEP_WALL_SLOPE, 0, -1), 1], offset);
                } else {
                    depthData[index] = depthAt(wallZ);
                    const normal = options.horizontal || wallZ < 5 ? [-1, 0, 0] : [0, 0, options.backface ? 1 : -1];
                    normalData.set([...normal, 1], offset);
                }
                colorData.set([...(options.stripes && x % 2 ? STRIPE_B : STRIPE_A), 1], offset);
            }
        }
    }

    const engine = { _device: device, _currentEncoder: device.createCommandEncoder() } as EngineContext;
    const half = options.halfInputs || options.mipmapped;
    const colorFormat = half ? "rgba16float" : "rgba32float";
    const depthFormat = options.stencilDepth ? "depth24plus-stencil8" : "depth32float";
    const sourceDescriptor = { lbl: "analytic-color", format: colorFormat, dFormat: depthFormat, samples: 1, size: { width, height } } as const;
    const source = options.mipmapped ? createMipMappedRenderTarget(sourceDescriptor) : createRenderTarget(sourceDescriptor);
    const normals = createRenderTarget({ lbl: "analytic-normals", format: colorFormat, samples: 1, size: { width, height } });
    const reflectivity = createRenderTarget({ lbl: "analytic-reflectivity", format: colorFormat, samples: 1, size: { width, height } });
    const depthPyramid = createDepthPyramid(engine, { width: 1, height: 1, reduce: "nearestFarthest" });
    // The render-target source path: the task wraps the depth attachment and resizes the pyramid to it.
    const hiz = createDepthPyramidTask(engine, undefined as unknown as SceneContext, { pyramid: depthPyramid, source: () => source });
    let environment: GPUTexture | null = null;
    if (options.environment) {
        environment = device.createTexture({
            size: { width: 4, height: 4, depthOrArrayLayers: 6 },
            format: "rgba16float",
            mipLevelCount: 3,
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        for (let mip = 0; mip < 3; mip++) {
            const size = 4 >> mip;
            const texels = Uint16Array.from({ length: size * size * 6 * 4 }, (_, i) => floatToHalf(i % 4 === 3 ? 1 : ENVIRONMENT[i % 4]!));
            device.queue.writeTexture(
                { texture: environment, mipLevel: mip },
                texels,
                { bytesPerRow: size * 8, rowsPerImage: size },
                { width: size, height: size, depthOrArrayLayers: 6 }
            );
        }
    }
    const task = createScreenSpaceReflectionTask(
        {
            sourceTexture: source,
            depthPyramid,
            environment: environment
                ? ({
                      specularCubeView: environment.createView({ dimension: "cube" }),
                      cubeSampler: device.createSampler({ minFilter: "linear", magFilter: "linear" }),
                      lodGenerationScale: 0.8,
                  } as EnvironmentTextures)
                : null,
            normalTexture: normals,
            reflectivityTexture: reflectivity,
            camera,
            edgeFade: 0,
            bias: options.horizontal ? 0 : 0.01,
            thickness: 0.2,
            maxSteps: options.maxSteps ?? 128,
            maxDistance: options.maxDistance ?? 30,
            roughnessBlur: options.roughnessBlur,
            minReflectance: options.minReflectance,
        },
        engine
    );
    if (options.half || options.quarter) {
        enableScreenSpaceReflectionReducedResolution(task).scale = options.quarter ? 0.25 : 0.5;
    }
    let depthUpload: GPUTexture | null = null;
    let readback: GPUBuffer | null = null;
    let scopeOpen = true;
    device.pushErrorScope("validation");
    try {
        for (const target of [source, normals, reflectivity]) {
            buildRenderTarget(target, engine);
        }
        const rowSize = width * (half ? 8 : 16);
        const upload = (data: Float32Array<ArrayBuffer>): Float32Array<ArrayBuffer> | Uint16Array<ArrayBuffer> => (half ? Uint16Array.from(data, floatToHalf) : data);
        device.queue.writeTexture({ texture: source._colorTexture! }, upload(colorData), { bytesPerRow: rowSize }, { width, height });
        device.queue.writeTexture({ texture: normals._colorTexture! }, upload(normalData), { bytesPerRow: rowSize }, { width, height });
        device.queue.writeTexture({ texture: reflectivity._colorTexture! }, upload(reflectivityData), { bytesPerRow: rowSize }, { width, height });

        depthUpload = device.createTexture({ size: { width, height }, format: "r32float", usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
        device.queue.writeTexture({ texture: depthUpload }, depthData, { bytesPerRow: width * 4 }, { width, height });
        const depthShader = device.createShaderModule({
            code: `@group(0)@binding(0)var depth:texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{
let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i];return vec4f(p,0,1);}
@fragment fn fs(@builtin(position)p:vec4f)->@builtin(frag_depth)f32{return textureLoad(depth,vec2i(p.xy),0).r;}`,
        });
        const depthLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } }] });
        const depthPipeline = device.createRenderPipeline({
            layout: device.createPipelineLayout({ bindGroupLayouts: [depthLayout] }),
            vertex: { module: depthShader, entryPoint: "vs" },
            fragment: { module: depthShader, entryPoint: "fs", targets: [] },
            depthStencil: { format: depthFormat, depthWriteEnabled: true, depthCompare: "always" },
        });
        const depthPass = engine._currentEncoder.beginRenderPass({
            colorAttachments: [],
            depthStencilAttachment: {
                view: source._depthView!,
                depthClearValue: 0,
                depthLoadOp: "clear",
                depthStoreOp: "store",
                ...(options.stencilDepth ? { stencilLoadOp: "clear", stencilStoreOp: "store", stencilClearValue: 0 } : {}),
            },
        });
        depthPass.setPipeline(depthPipeline);
        depthPass.setBindGroup(0, device.createBindGroup({ layout: depthLayout, entries: [{ binding: 0, resource: depthUpload.createView() }] }));
        depthPass.draw(3);
        depthPass.end();
        hiz.execute!();
        recordMipmaps(engine, source._colorTexture!, engine._currentEncoder);
        task.record();
        task.enabled = !options.disabled;
        const draws = task.execute!();
        const output = task.outputTexture;
        const rowBytes = Math.ceil((output._width * 8) / 256) * 256;
        readback = device.createBuffer({ size: rowBytes * output._height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        engine._currentEncoder.copyTextureToBuffer(
            { texture: output._colorTexture! },
            { buffer: readback, bytesPerRow: rowBytes },
            { width: output._width, height: output._height }
        );
        device.queue.submit([engine._currentEncoder.finish()]);
        const error = await device.popErrorScope();
        scopeOpen = false;
        if (error) {
            throw new Error(`SSR WebGPU validation failed: ${error.message}`);
        }
        await readback.mapAsync(GPUMapMode.READ);
        const data = new Uint16Array(readback.getMappedRange());
        const x = Math.min(output._width - 1, Math.floor(((receiverX + 0.5) / width) * output._width));
        const y = Math.min(output._height - 1, Math.floor(((receiverY + 0.5) / height) * output._height));
        const offset = (y * rowBytes) / 2 + x * 4;
        const pixel = Array.from(data.slice(offset, offset + 4), halfToFloat);
        readback.unmap();
        return { pixel, size: [output._width, output._height], draws };
    } finally {
        if (scopeOpen) {
            await device.popErrorScope();
        }
        readback?.destroy();
        depthUpload?.destroy();
        environment?.destroy();
        task.dispose();
        hiz.dispose();
        disposeRenderTarget(source);
        disposeRenderTarget(normals);
        disposeRenderTarget(reflectivity);
    }
}

/** Primary colour of each face of the prefilter case's source cube, in WebGPU face order. */
export const PREFILTER_FACES = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [1, 1, 0],
    [0, 1, 1],
    [1, 0, 1],
] as const;

/** Prefilters a linear rgba16float cube without mips whose faces hold random brightnesses of PREFILTER_FACES; reports
 *  the mip-0 texels that differ from the source and the centre texel of every face at `centreMip`. */
export async function runPrefilterCubeCase(size: number, centreMip: number): Promise<{ mip0Mismatches: number; centres: number[][]; mips: number }> {
    const device = await getDevice();
    const engine = { _device: device, _currentEncoder: device.createCommandEncoder() } as EngineContext;
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST;
    const source = device.createTexture({ size: [size, size, 6], format: "rgba16float", usage });
    const reference = device.createTexture({ size: [size, size, 6], format: "rgba16float", usage });
    let seed = 1;
    const random = (): number => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
    for (let face = 0; face < 6; face++) {
        const color = PREFILTER_FACES[face]!;
        const texels = Uint16Array.from({ length: size * size * 4 }, (_, i) => floatToHalf(i % 4 === 3 ? 1 : color[i % 4]! * (0.5 + 4 * random())));
        for (const texture of [source, reference]) {
            device.queue.writeTexture({ texture, origin: [0, 0, face] }, texels, { bytesPerRow: size * 8 }, [size, size, 1]);
        }
    }
    device.pushErrorScope("validation");
    const prefiltered = prefilterCubeTexture({ _texture: source, _view: source.createView({ dimension: "cube" }), _engine: engine } as CubeTexture, { gammaSpace: false })._texture;
    source.destroy();
    const module = device.createShaderModule({
        code: `@group(0)@binding(0)var a:texture_2d_array<f32>;@group(0)@binding(1)var b:texture_2d_array<f32>;@group(0)@binding(2)var c:texture_2d_array<f32>;
struct Results{mismatches:atomic<u32>,centres:array<vec4f,6>}@group(0)@binding(3)var<storage,read_write>r:Results;
@compute @workgroup_size(8,8)fn main(@builtin(global_invocation_id)g:vec3u){let s=textureDimensions(a);if(g.x<s.x&&g.y<s.y&&any(textureLoad(a,g.xy,g.z,0)!=textureLoad(b,g.xy,g.z,0))){atomicAdd(&r.mismatches,1u);}
if(all(g.xy==vec2u(0))){let m=textureDimensions(c)/2u;r.centres[g.z]=textureLoad(c,m,g.z,0);}}`,
    });
    const pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
    const results = device.createBuffer({ size: 112, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const readback = device.createBuffer({ size: 112, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(
            0,
            device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: reference.createView({ dimension: "2d-array" }) },
                    { binding: 1, resource: prefiltered.createView({ dimension: "2d-array", baseMipLevel: 0, mipLevelCount: 1 }) },
                    { binding: 2, resource: prefiltered.createView({ dimension: "2d-array", baseMipLevel: centreMip, mipLevelCount: 1 }) },
                    { binding: 3, resource: { buffer: results } },
                ],
            })
        );
        pass.dispatchWorkgroups(Math.ceil(size / 8), Math.ceil(size / 8), 6);
        pass.end();
        encoder.copyBufferToBuffer(results, 0, readback, 0, 112);
        device.queue.submit([encoder.finish()]);
        const error = await device.popErrorScope();
        if (error) {
            throw new Error(error.message);
        }
        await readback.mapAsync(GPUMapMode.READ);
        const mip0Mismatches = new Uint32Array(readback.getMappedRange(0, 4))[0]!;
        const centre = new Float32Array(readback.getMappedRange(16, 96));
        const centres = PREFILTER_FACES.map((_, face) => Array.from(centre.slice(face * 4, face * 4 + 3)));
        readback.unmap();
        return { mip0Mismatches, centres, mips: prefiltered.mipLevelCount };
    } finally {
        readback.destroy();
        results.destroy();
        reference.destroy();
        prefiltered.destroy();
    }
}

export interface SsrCompositeGpuCase {
    /** Linear PBR color. */
    color: readonly [number, number, number];
    /** ENVIRONMENT_SPECULAR: environment-specular share of the color (rgb) and its specular occlusion (a). */
    share: readonly [number, number, number, number];
    /** Reflection output: premultiplied radiance (plus any environment fallback) and confidence. */
    reflection: readonly [number, number, number, number];
    f0: number;
    roughness: number;
    /** Angle between the view-space normal and the view direction, in radians. */
    angle: number;
    /** The reflections carry an environment fallback. */
    environment?: boolean;
    /** The receiver has no valid geometry (VIEW_NORMAL alpha 0), so the tracer skips it. */
    invalidReceiver?: boolean;
    /** The receiver's normal is zero-length (valid alpha), which the tracer also skips. */
    zeroNormal?: boolean;
    disabled?: boolean;
    strength?: number;
}

/** Runs the PBR composite over one perspective centre pixel (incident view direction +Z) whose inputs are uploaded as is. */
export async function runSsrCompositeGpuCase(options: SsrCompositeGpuCase): Promise<number[]> {
    const device = await getDevice();
    const engine = { _device: device, _currentEncoder: device.createCommandEncoder() } as EngineContext;
    const camera = createArcRotateCamera(0, Math.PI / 2, 5, { x: 0, y: 0, z: 0 });
    camera.nearPlane = 1;
    camera.farPlane = 20;
    const size = { width: 1, height: 1 };
    const target = (lbl: string) => createRenderTarget({ lbl, format: "rgba32float", samples: 1, size });
    const color = target("composite-color");
    const share = target("composite-share");
    const normals = target("composite-normals");
    const reflectivity = target("composite-reflectivity");
    const reflections = target("composite-reflections");
    const inputs = [color, share, normals, reflectivity, reflections];
    for (const input of inputs) {
        buildRenderTarget(input, engine);
    }
    const write = (input: (typeof inputs)[number], values: readonly number[]): void => {
        device.queue.writeTexture({ texture: input._colorTexture! }, new Float32Array(values), { bytesPerRow: 16 }, size);
    };
    write(color, [...options.color, 1]);
    write(share, options.share);
    write(normals, options.zeroNormal ? [0, 0, 0, 1] : [0, Math.sin(options.angle), -Math.cos(options.angle), options.invalidReceiver ? 0 : 1]);
    write(reflectivity, [options.f0, options.f0, options.f0, 1 - options.roughness]);
    write(reflections, options.reflection);
    const ssr = {
        sourceTexture: color,
        normalTexture: normals,
        reflectivityTexture: reflectivity,
        outputTexture: reflections,
        camera,
        enabled: !options.disabled,
        environment: options.environment ? ({} as CubeTexture) : null,
        environmentIntensity: 1,
    } as unknown as ScreenSpaceReflectionTask;
    const task = createScreenSpaceReflectionCompositeTask({ reflections: ssr, specularTexture: share, strength: options.strength }, engine);
    let readback: GPUBuffer | null = null;
    let scopeOpen = true;
    device.pushErrorScope("validation");
    try {
        task.record();
        task.execute!();
        readback = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        engine._currentEncoder.copyTextureToBuffer({ texture: task.outputTexture._colorTexture! }, { buffer: readback, bytesPerRow: 256 }, size);
        device.queue.submit([engine._currentEncoder.finish()]);
        const error = await device.popErrorScope();
        scopeOpen = false;
        if (error) {
            throw new Error(`SSR composite WebGPU validation failed: ${error.message}`);
        }
        await readback.mapAsync(GPUMapMode.READ);
        const pixel = Array.from(new Uint16Array(readback.getMappedRange(0, 8)), halfToFloat);
        readback.unmap();
        return pixel;
    } finally {
        if (scopeOpen) {
            await device.popErrorScope();
        }
        readback?.destroy();
        task.dispose();
        for (const input of inputs) {
            disposeRenderTarget(input);
        }
    }
}
