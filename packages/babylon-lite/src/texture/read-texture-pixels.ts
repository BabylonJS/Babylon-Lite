import { BU } from "../engine/gpu-flags.js";

/** @internal Read fixed-size RGBA8 output known to fit in one staging buffer. */
export async function readSmallTexturePixels(device: GPUDevice, texture: GPUTexture): Promise<Uint8Array<ArrayBuffer>> {
    const { width, height } = texture;
    const rowBytes = width * 4;
    const bytesPerRow = Math.ceil(rowBytes / 256) * 256;
    const staging = device.createBuffer({ label: "texture-pixels-readback", size: bytesPerRow * height, usage: BU.MAP_READ | BU.COPY_DST });
    try {
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow, rowsPerImage: height }, [width, height]);
        device.queue.submit([encoder.finish()]);
        await staging.mapAsync(GPUMapMode.READ);
        const mapped = new Uint8Array(staging.getMappedRange());
        const pixels = new Uint8Array(rowBytes * height);
        for (let row = 0; row < height; row++) {
            pixels.set(mapped.subarray(row * bytesPerRow, row * bytesPerRow + rowBytes), row * rowBytes);
        }
        return pixels;
    } finally {
        staging.destroy();
    }
}

/** @internal Read RGBA8 level zero without flipping rows, dropping alpha, or flushing an active frame. */
export async function readTexturePixels(device: GPUDevice, texture: GPUTexture): Promise<Uint8Array<ArrayBuffer>> {
    const { width, height } = texture;
    const rowBytes = width * 4;
    const bytesPerRow = Math.ceil(rowBytes / 256) * 256;
    const maxBufferSize = device.limits.maxBufferSize;
    if (rowBytes > maxBufferSize) {
        throw new Error(`RGBA8 texture readback requires ${rowBytes} bytes per row, exceeding maxBufferSize (${maxBufferSize})`);
    }
    // The final row of each copy does not need padding.
    const batchRows = Math.min(height, 1 + Math.floor((maxBufferSize - rowBytes) / bytesPerRow));
    const staging = device.createBuffer({ label: "texture-pixels-readback", size: (batchRows - 1) * bytesPerRow + rowBytes, usage: BU.MAP_READ | BU.COPY_DST });
    try {
        const pixels = new Uint8Array(rowBytes * height);
        for (let y = 0; y < height; y += batchRows) {
            const rows = Math.min(batchRows, height - y);
            const encoder = device.createCommandEncoder();
            encoder.copyTextureToBuffer({ texture, origin: { y } }, { buffer: staging, bytesPerRow, rowsPerImage: rows }, [width, rows]);
            device.queue.submit([encoder.finish()]);
            await staging.mapAsync(GPUMapMode.READ);
            const mapped = new Uint8Array(staging.getMappedRange());
            for (let row = 0; row < rows; row++) {
                pixels.set(mapped.subarray(row * bytesPerRow, row * bytesPerRow + rowBytes), (y + row) * rowBytes);
            }
            staging.unmap();
        }
        return pixels;
    } finally {
        staging.destroy();
    }
}
