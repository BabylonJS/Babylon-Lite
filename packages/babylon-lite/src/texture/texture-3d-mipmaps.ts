import type { EngineContext } from "../engine/engine.js";
import { TU } from "../engine/gpu-flags.js";
import { acquireTexture } from "../resource/texture-acquire.js";
import { getOrCreateSampler } from "../resource/texture-sampler-pool.js";
import { wgsl } from "../shader/wgsl.js";
import { _installTexture3DMipmaps, type PixelsTexture3DOptions, type Texture3D } from "./pixels-texture.js";

const MIPMAP_WGSL = wgsl`
@group(0) @binding(0) var src: texture_3d<f32>;
@group(0) @binding(1) var dst: texture_storage_3d<rgba8unorm,write>;
override encodeSRGB: bool;

@compute @workgroup_size(4,4,4)
fn downsample(@builtin(global_invocation_id) id: vec3<u32>) {
let targetSize = textureDimensions(dst);
if (any(id >= targetSize)) { return; }
let sourceSize = textureDimensions(src);

// Use integer edge coordinates with one source voxel spanning targetSize units.
let lo = id * sourceSize;
let hi = (id + vec3u(1)) * sourceSize;
let first = lo / targetSize;
let end = (hi + targetSize - vec3u(1)) / targetSize;
var result = vec4f(0);
for (var z = first.z; z < end.z; z++) {
for (var y = first.y; y < end.y; y++) {
for (var x = first.x; x < end.x; x++) {
let p = vec3u(x,y,z);
let coverage = vec3f(min((p + vec3u(1)) * targetSize, hi) - max(p * targetSize, lo)) / vec3f(sourceSize);
result += textureLoad(src, vec3i(p), 0) * (coverage.x * coverage.y * coverage.z);
}
}
}
if (encodeSRGB) {
let rgb = clamp(result.rgb, vec3f(0), vec3f(1));
result = vec4f(select(1.055 * pow(rgb, vec3f(1.0 / 2.4)) - 0.055, 12.92 * rgb, rgb <= vec3f(0.0031308)), result.a);
}
textureStore(dst, vec3i(id), result);
}`;

let _pipelines: WeakMap<GPUDevice, [GPUComputePipeline?, GPUComputePipeline?]> | undefined;

/**
 * Enable `PixelsTexture3DOptions.generateMipmaps` for later volume creation.
 * The WebGPU creation-time equivalent of lite-gl `generateTexture3DMipMaps`.
 * Call once before creating mipmapped volumes; this does not change any existing textures.
 */
export function enableTexture3DMipmaps(): void {
    _installTexture3DMipmaps(createMipmappedVolume);
}

function getPipeline(device: GPUDevice, srgb: boolean): GPUComputePipeline {
    const cache = (_pipelines ??= new WeakMap());
    let pipelines = cache.get(device);
    if (!pipelines) {
        pipelines = [];
        cache.set(device, pipelines);
    }
    return (pipelines[+srgb] ??= device.createComputePipeline({
        label: "volume-mipmap",
        layout: "auto",
        compute: {
            module: device.createShaderModule({ code: MIPMAP_WGSL }),
            entryPoint: "downsample",
            constants: { encodeSRGB: +srgb },
        },
    }));
}

function createMipmappedVolume(engine: EngineContext, data: Uint8Array, width: number, height: number, depth: number, options: PixelsTexture3DOptions): Texture3D {
    if (!Number.isInteger(width) || !Number.isInteger(height) || !Number.isInteger(depth)) {
        throw new Error("createTexture3DFromPixels: mipmapped volumes require integer dimensions");
    }
    const device = engine._device;
    const srgb = options.srgb === true;
    const sampledFormat = srgb ? "rgba8unorm-srgb" : "rgba8unorm";
    const size = { width, height, depthOrArrayLayers: depth };
    const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(width, height, depth)));
    const texture = device.createTexture({
        size,
        dimension: "3d",
        format: "rgba8unorm",
        viewFormats: srgb ? [sampledFormat] : undefined,
        mipLevelCount,
        usage: TU.TEXTURE_BINDING | TU.COPY_DST | TU.STORAGE_BINDING,
    });

    device.queue.writeTexture({ texture }, data as Uint8Array<ArrayBuffer>, { bytesPerRow: width * 4, rowsPerImage: height }, size);

    const pipeline = getPipeline(device, srgb);
    const layout = pipeline.getBindGroupLayout(0);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass({ label: "volume-mipmap" });
    pass.setPipeline(pipeline);
    let w = width;
    let h = height;
    let d = depth;
    for (let mip = 1; mip < mipLevelCount; mip++) {
        w = Math.max(1, w >> 1);
        h = Math.max(1, h >> 1);
        d = Math.max(1, d >> 1);
        const src = texture.createView({ dimension: "3d", format: sampledFormat, usage: TU.TEXTURE_BINDING, baseMipLevel: mip - 1, mipLevelCount: 1 });
        const dst = texture.createView({ dimension: "3d", usage: TU.STORAGE_BINDING, baseMipLevel: mip, mipLevelCount: 1 });
        pass.setBindGroup(
            0,
            device.createBindGroup({
                layout,
                entries: [
                    { binding: 0, resource: src },
                    { binding: 1, resource: dst },
                ],
            })
        );
        pass.dispatchWorkgroups(Math.ceil(w / 4), Math.ceil(h / 4), Math.ceil(d / 4));
    }
    pass.end();
    device.queue.submit([encoder.finish()]);

    const address = options.addressMode ?? "clamp-to-edge";
    const filter = options.filter ?? "linear";
    const sampler = getOrCreateSampler(engine, {
        addressModeU: address,
        addressModeV: address,
        addressModeW: address,
        minFilter: filter,
        magFilter: filter,
        mipmapFilter: filter,
    });
    const view = texture.createView({ dimension: "3d", format: sampledFormat, usage: TU.TEXTURE_BINDING });
    const tex: Texture3D = { texture, view, sampler, width, height, depth, _engine: engine };
    acquireTexture(tex);
    return tex;
}
