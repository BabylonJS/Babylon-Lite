export type Scene371Resolution = "low" | "standard" | "depth" | "depth320" | "fine";

// Bound each grid to 80 MiB of logical texels. A viewport resize during a replacement can
// overlap the committed grid, the candidate's initial grid, and its resized grid (240 MiB).
const GRID_BUDGET = 80 * 1024 * 1024;
const MAX_TEXTURE_DIMENSION = 2048;

export function scene371DepthSlices(resolution: Scene371Resolution): number {
    return resolution === "low" ? 64 : resolution === "depth" ? 160 : resolution === "depth320" ? 320 : 80;
}

export function scene371TileSize(resolution: Scene371Resolution, width: number, height: number, depth: number, temporal: boolean): number {
    let tile = resolution === "low" ? 16 : resolution === "fine" ? 4 : 8;
    const bytesPerFroxel = temporal ? 32 : 16;
    for (;;) {
        const x = Math.ceil(width / tile);
        const y = Math.ceil(height / tile);
        if (x <= MAX_TEXTURE_DIMENSION && y <= MAX_TEXTURE_DIMENSION && x * y * depth * bytesPerFroxel <= GRID_BUDGET) {
            return tile;
        }
        tile *= 2;
    }
}
