/**
 * Shared, engine-agnostic content for GL Scene 18 (Depth Bias + Anisotropy) and
 * its Babylon.js ThinEngine reference. Both pages import these exact arrays, so
 * the geometry, texels and tints are byte-identical and the parity diff only
 * measures the two engines' GL state handling.
 *
 * Geometry is authored directly in homogeneous CLIP space (no camera object):
 * the two ground strips are view-space quads on the plane y = −1 pushed through
 * a fixed WebGL perspective, so their `w` varies with depth. That gives the
 * strips a real depth slope (exercising the polygon-offset FACTOR) and a strong
 * texture minification gradient (exercising anisotropic filtering). The card at
 * the top is screen-parallel (constant depth, zero slope), so only the polygon-
 * offset UNITS can lift its coplanar stripe.
 */

/** Interleaved vertex layout: clip position (vec4) + uv (vec2). */
export const FLOATS_PER_VERTEX = 6;
/** Bytes per interleaved vertex. */
export const STRIDE_BYTES = FLOATS_PER_VERTEX * 4;
/** Byte offset of the uv pair within a vertex. */
export const UV_OFFSET_BYTES = 16;

const NEAR = 1;
const FAR = 40;
/** cot(fov / 2) for a 60° vertical field of view. */
const FOCAL = 1 / Math.tan(Math.PI / 6);
const GROUND_Y = -1;
const STRIP_NEAR_Z = 2;
const STRIP_FAR_Z = 24;
/** Texture repeats along the strip depth — high enough to minify hard. */
const STRIP_V_REPEAT = 12;

/** View-space (x, y, z) → WebGL clip-space (x, y, z, w) with a [−1, 1] depth range. */
function toClip(x: number, y: number, z: number): [number, number, number, number] {
    return [x * FOCAL, y * FOCAL, (z * (FAR + NEAR) - 2 * FAR * NEAR) / (FAR - NEAR), z];
}

/** A receding quad on the ground plane spanning [x0, x1] × [near, far]. */
function groundQuad(x0: number, x1: number, uRepeat: number): number[] {
    return [
        ...toClip(x0, GROUND_Y, STRIP_NEAR_Z),
        0,
        0,
        ...toClip(x1, GROUND_Y, STRIP_NEAR_Z),
        uRepeat,
        0,
        ...toClip(x1, GROUND_Y, STRIP_FAR_Z),
        uRepeat,
        STRIP_V_REPEAT,
        ...toClip(x0, GROUND_Y, STRIP_FAR_Z),
        0,
        STRIP_V_REPEAT,
    ];
}

/** A screen-parallel quad at a constant clip depth (w = 1). */
function flatQuad(x0: number, y0: number, x1: number, y1: number, z: number): number[] {
    return [x0, y0, z, 1, 0, 0, x1, y0, z, 1, 1, 0, x1, y1, z, 1, 1, 1, x0, y1, z, 1, 0, 1];
}

/** Quad order inside {@link VERTICES}; each quad owns 6 indices. */
export const QUAD = {
    leftStrip: 0,
    rightStrip: 1,
    leftDecal: 2,
    rightDecal: 3,
    card: 4,
    cardStripe: 5,
} as const;

/** Indices per quad. */
export const QUAD_INDEX_COUNT = 6;

const CARD_Z = 0.5;

// The decals are the middle third of each strip on the SAME plane, so without a
// depth bias the LESS depth test rejects them; the stripe is coplanar with the card.
export const VERTICES = new Float32Array([
    ...groundQuad(-1.3, -0.1, 1),
    ...groundQuad(0.1, 1.3, 1),
    ...groundQuad(-0.9, -0.5, 1),
    ...groundQuad(0.5, 0.9, 1),
    ...flatQuad(-0.7, 0.35, 0.7, 0.85, CARD_Z),
    ...flatQuad(-0.7, 0.54, 0.7, 0.66, CARD_Z),
]);

/** Two CCW triangles per quad. */
export const INDICES = new Uint16Array(Array.from({ length: 6 }, (_, q) => [0, 1, 2, 0, 2, 3].map((i) => i + q * 4)).flat());

/** Checker texture edge length (texels). */
export const CHECKER_SIZE = 64;
const CHECKER_CELL = 4;

/** High-contrast RGBA checker; minifies to grey unless anisotropy keeps the detail. */
export const CHECKER_TEXELS = (() => {
    const data = new Uint8Array(CHECKER_SIZE * CHECKER_SIZE * 4);
    for (let y = 0; y < CHECKER_SIZE; y++) {
        for (let x = 0; x < CHECKER_SIZE; x++) {
            const light = ((Math.floor(x / CHECKER_CELL) + Math.floor(y / CHECKER_CELL)) & 1) === 0;
            const o = (y * CHECKER_SIZE + x) * 4;
            data[o] = light ? 240 : 20;
            data[o + 1] = light ? 236 : 24;
            data[o + 2] = light ? 220 : 40;
            data[o + 3] = 255;
        }
    }
    return data;
})();

/** Anisotropy requested for the left and right strip textures (clamped to the device max). */
export const ANISOTROPY = { left: 1, right: 16 } as const;

/** Depth biases: slope + constant for the oblique decals, constant only for the flat stripe. */
export const BIAS = {
    decal: { factor: -1, units: -1 },
    stripe: { factor: 0, units: -2 },
} as const;

/** `uTint` (rgb + texture-to-tint mix in w) per draw. */
export const TINT = {
    strip: [1, 1, 1, 0],
    decal: [0.95, 0.35, 0.2, 1],
    card: [0.16, 0.24, 0.42, 1],
    stripe: [0.3, 0.85, 0.55, 1],
} as const;

/** Opaque clear colour. */
export const CLEAR_COLOR = { r: 0.035, g: 0.043, b: 0.07, a: 1 };

/** Number of draws per frame. */
export const DRAW_CALLS = 6;
