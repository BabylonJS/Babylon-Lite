/**
 * HDR IBL Pipeline (GPU compute)
 *
 * GPU compute shaders for equirect→cubemap conversion and BRDF LUT generation; the GGX prefiltering is
 * `prefilterCubeTexture`'s.
 */

import { F32, U32 } from "../engine/typed-arrays.js";
import { TU } from "../engine/gpu-flags.js";
import type { HdrImage } from "./hdr-parser.js";
import type { EngineContext } from "../engine/engine.js";
import { createUniformBuffer } from "../resource/uniform-buffer.js";
import type { CubeTexture } from "../texture/cube-texture.js";
import { prefilterCubeTexture } from "../texture/prefilter-cube-texture.js";
// Re-exported for the lazily imported HDR recovery path, so the environment-recovery chunk does not import the prefilter.
export { PREFILTER_LOD_GENERATION_SCALE } from "../texture/prefilter-cube-texture.js";
import equirectToCubeWGSL from "../../shaders/hdr-equirect-to-cube.compute.wgsl?raw";
import brdfLutWGSL from "../../shaders/hdr-brdf-lut.compute.wgsl?raw";

export function equirectToCubemapGPU(engine: EngineContext, hdr: HdrImage, faceSize: number): GPUTexture {
    const device = engine._device;
    // Upload equirect as a 2D texture
    const equirectTex = device.createTexture({
        size: [hdr.width, hdr.height],
        format: "rgba32float",
        usage: TU.TEXTURE_BINDING | TU.COPY_DST,
    });
    {
        const rgba = new F32(hdr.width * hdr.height * 4);
        for (let i = 0; i < hdr.width * hdr.height; i++) {
            rgba[i * 4] = hdr.data[i * 3]!;
            rgba[i * 4 + 1] = hdr.data[i * 3 + 1]!;
            rgba[i * 4 + 2] = hdr.data[i * 3 + 2]!;
            rgba[i * 4 + 3] = 1;
        }
        device.queue.writeTexture({ texture: equirectTex }, rgba.buffer, { bytesPerRow: hdr.width * 16 }, { width: hdr.width, height: hdr.height });
    }

    // Create the output cubemap
    const cubeTex = device.createTexture({
        size: [faceSize, faceSize, 6],
        format: "rgba16float",
        usage: TU.TEXTURE_BINDING | TU.STORAGE_BINDING | TU.COPY_SRC,
        dimension: "2d",
    });

    // Run compute shader (uses BJS face corners + CalcProjectionSpherical)
    const module = device.createShaderModule({ code: equirectToCubeWGSL });
    const pipeline = device.createComputePipeline({
        layout: "auto",
        compute: { module, entryPoint: "main" },
    });
    const paramBuf = createUniformBuffer(engine, new U32([faceSize, hdr.width, hdr.height, 0]));

    const bg = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
            { binding: 0, resource: equirectTex.createView() },
            // A six-layer 2D texture defaults to a 2D-array view spanning all layers.
            { binding: 1, resource: cubeTex.createView() },
            { binding: 2, resource: { buffer: paramBuf } },
        ],
    });

    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(faceSize / 8), Math.ceil(faceSize / 8), 6);
    pass.end();
    device.queue.submit([enc.finish()]);

    equirectTex.destroy();
    paramBuf.destroy();
    return cubeTex;
}

// ─── Cubemap Prefiltering ───────────────────────────────────────────────────

/** GGX-prefilter the linear equirect cube (mip 0 copied exactly) and destroy it. */
export function prefilterHdrCubemap(engine: EngineContext, source: GPUTexture): GPUTexture {
    const specular = prefilterCubeTexture({ _texture: source, _view: source.createView({ dimension: "cube" }), _engine: engine } as CubeTexture, { gammaSpace: false })._texture;
    source.destroy();
    return specular;
}

// ─── BRDF LUT ───────────────────────────────────────────────────────────────

let _brdfPipeline: GPUComputePipeline | null = null;
let _brdfPipelineDevice: GPUDevice | null = null;

export function generateBrdfLut(engine: EngineContext): GPUTexture {
    const device = engine._device;
    if (!_brdfPipeline || _brdfPipelineDevice !== device) {
        _brdfPipeline = device.createComputePipeline({
            layout: "auto",
            compute: { module: device.createShaderModule({ code: brdfLutWGSL }), entryPoint: "main" },
        });
        _brdfPipelineDevice = device;
    }
    const size = 256;
    const texture = device.createTexture({
        size: { width: size, height: size },
        format: "rgba16float",
        usage: TU.TEXTURE_BINDING | TU.STORAGE_BINDING,
    });
    const bindGroup = device.createBindGroup({
        layout: _brdfPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: texture.createView() }],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(_brdfPipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(size / 8), Math.ceil(size / 8));
    pass.end();
    device.queue.submit([encoder.finish()]);
    return texture;
}
