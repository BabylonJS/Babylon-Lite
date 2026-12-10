import { SCENE262_NPE_JSON } from "./scene262-npe.js";

interface MutableInput {
    name: string;
    value?: number | number[];
}

interface MutableBlock {
    customType: string;
    name: string;
    inputs: MutableInput[];
    capacity?: number;
    blendMode?: number;
    updateSpeed?: number;
    billBoardMode?: number;
    url?: string;
    value?: number | number[];
}

/** The two systems of scene 379: Y billboards with a pivot, and camera-facing billboards with a pivot and a mask. */
export type Scene379Variant = "billboard-y" | "texture-mask";

export const SCENE379_CLEAR_COLOR = [0.05, 0.06, 0.08, 1] as const;
export const SCENE379_CAMERA_ALPHA = -Math.PI / 2 + 0.5;
export const SCENE379_CAMERA_BETA = 1.0;
export const SCENE379_CAMERA_RADIUS = 9;
export const SCENE379_STEPS = 150;
export const SCENE379_TEXTURE_SIZE = 32;

/**
 * An orange "F" on transparent blue texels, rows top to bottom. The glyph has no mirror or rotational symmetry, so a
 * flipped texture or a mirrored pivot changes every particle, and the transparent texels carry a colour, so a texture
 * mask that raises their alpha shows them.
 */
export function buildScene379TexturePixels(): Uint8Array {
    const size = SCENE379_TEXTURE_SIZE;
    const pixels = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const stem = x >= 7 && x < 13 && y >= 4 && y < 28;
            const top = y >= 4 && y < 10 && x >= 7 && x < 26;
            const middle = y >= 14 && y < 19 && x >= 7 && x < 21;
            const glyph = stem || top || middle;
            const offset = (y * size + x) * 4;
            pixels[offset] = glyph ? 255 : 40;
            pixels[offset + 1] = glyph ? 90 : 110;
            pixels[offset + 2] = glyph ? 40 : 255;
            pixels[offset + 3] = glyph ? 255 : 0;
        }
    }
    return pixels;
}

function setBlockValue(blocks: MutableBlock[], name: string, value: number | number[]): void {
    blocks.find((block) => block.name === name)!.value = value;
}

/**
 * Scene 379 - the SystemBlock render settings that change the particle shader, derived from the canonical scene 262
 * graph. Particles stand still (emit power 0) at random positive angles, seen from an elevated camera.
 *
 * - `billboard-y`: Babylon.js `BILLBOARDMODE_Y` quads stand upright and turn only around world Y towards the eye, so
 *   from above they differ from camera-facing quads, and every particle's horizontal axis depends on its position.
 *   The pivot `(0.35, -0.2)` moves the rotation origin off the quad centre.
 * - `texture-mask`: camera-facing quads with the pivot `(-0.25, 0.3)` and the mask `(1, 0.35, 1, 0.55)`, which keeps
 *   red and blue, lifts green towards white, and gives the transparent texels 0.45 alpha.
 */
export function createScene379NpeJson(variant: Scene379Variant): unknown {
    const graph = structuredClone(SCENE262_NPE_JSON) as unknown as { blocks: MutableBlock[] };
    const system = graph.blocks.find((block) => block.customType === "BABYLON.SystemBlock")!;
    system.capacity = 120;
    system.blendMode = 1;
    system.updateSpeed = 0.02;
    system.inputs.find((input) => input.name === "emitRate")!.value = 25;
    const yMode = variant === "billboard-y";
    if (yMode) {
        system.billBoardMode = 2;
    }
    system.inputs.find((input) => input.name === "translationPivot")!.value = yMode ? [0.35, -0.2] : [-0.25, 0.3];
    if (!yMode) {
        system.inputs.find((input) => input.name === "textureMask")!.value = [1, 0.35, 1, 0.55];
    }
    graph.blocks.find((block) => block.customType === "BABYLON.ParticleTextureSourceBlock")!.url = "";

    setBlockValue(graph.blocks, "Min Emit Power", 0);
    setBlockValue(graph.blocks, "Max Emit Power", 0);
    setBlockValue(graph.blocks, "Min Lifetime", 1.5);
    setBlockValue(graph.blocks, "Max Lifetime", 2.5);
    setBlockValue(graph.blocks, "Min size", 0.5);
    setBlockValue(graph.blocks, "Max size", 0.9);
    setBlockValue(graph.blocks, "Min Scale", [1, 1]);
    setBlockValue(graph.blocks, "Max Scale", [1, 1.4]);
    setBlockValue(graph.blocks, "Min Rotation", 0.35);
    setBlockValue(graph.blocks, "Max Rotation", 1.2);
    setBlockValue(graph.blocks, "Color 1", yMode ? [1, 0.9, 0.8, 1] : [0.9, 1, 1, 1]);
    setBlockValue(graph.blocks, "Color 2", yMode ? [0.6, 1, 0.7, 1] : [1, 0.75, 1, 1]);
    setBlockValue(graph.blocks, "Dead Color", [1, 1, 1, 1]);
    setBlockValue(graph.blocks, "Min Emit Box", yMode ? [-3.6, -1.2, -1.6] : [0.4, -1.2, -1.6]);
    setBlockValue(graph.blocks, "Max Emit Box", yMode ? [-0.4, 1.2, 1.6] : [3.6, 1.2, 1.6]);
    return graph;
}
