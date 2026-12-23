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
    url?: string;
    value?: number | number[];
}

export const SCENE377_CLEAR_COLOR = [0.05, 0.06, 0.08, 1] as const;
export const SCENE377_CAMERA_RADIUS = 7;
export const SCENE377_STEPS = 150;
export const SCENE377_TEXTURE_SIZE = 32;

/**
 * A white "F" on transparent texels, rows top to bottom. The glyph has no mirror or rotational symmetry, so a flipped
 * texture or an opposite rotation direction changes every particle.
 */
export function buildScene377TexturePixels(): Uint8Array {
    const size = SCENE377_TEXTURE_SIZE;
    const pixels = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const stem = x >= 7 && x < 13 && y >= 4 && y < 28;
            const top = y >= 4 && y < 10 && x >= 7 && x < 26;
            const middle = y >= 14 && y < 19 && x >= 7 && x < 21;
            const offset = (y * size + x) * 4;
            pixels[offset] = 255;
            pixels[offset + 1] = 255;
            pixels[offset + 2] = 255;
            pixels[offset + 3] = stem || top || middle ? 255 : 0;
        }
    }
    return pixels;
}

function setBlockValue(blocks: MutableBlock[], name: string, value: number | number[]): void {
    blocks.find((block) => block.name === name)!.value = value;
}

/**
 * Scene 377 - standard alpha blending (mode 1) with rotated, overlapping, opaque particles, derived from the canonical
 * scene 262 graph. Particles spread through depth and some die before the frame freezes, so both the swap-remove
 * buffer order and the draw order decide which particle ends up on top where they overlap. Every rotation is positive,
 * so Babylon.js turns every glyph counter-clockwise.
 */
export function createScene377NpeJson(): unknown {
    const graph = structuredClone(SCENE262_NPE_JSON) as unknown as { blocks: MutableBlock[] };
    const system = graph.blocks.find((block) => block.customType === "BABYLON.SystemBlock")!;
    system.capacity = 200;
    system.blendMode = 1;
    system.updateSpeed = 0.02;
    system.inputs.find((input) => input.name === "emitRate")!.value = 40;
    graph.blocks.find((block) => block.customType === "BABYLON.ParticleTextureSourceBlock")!.url = "";

    setBlockValue(graph.blocks, "Min Emit Power", 0);
    setBlockValue(graph.blocks, "Max Emit Power", 0);
    setBlockValue(graph.blocks, "Min Lifetime", 1.5);
    setBlockValue(graph.blocks, "Max Lifetime", 2.5);
    setBlockValue(graph.blocks, "Min size", 0.35);
    setBlockValue(graph.blocks, "Max size", 0.7);
    setBlockValue(graph.blocks, "Min Scale", [1, 1]);
    setBlockValue(graph.blocks, "Max Scale", [1, 1]);
    setBlockValue(graph.blocks, "Min Rotation", 0.35);
    setBlockValue(graph.blocks, "Max Rotation", 1.2);
    setBlockValue(graph.blocks, "Color 1", [1, 0.55, 0.1, 1]);
    setBlockValue(graph.blocks, "Color 2", [0.15, 0.65, 1, 1]);
    setBlockValue(graph.blocks, "Dead Color", [1, 1, 1, 1]);
    setBlockValue(graph.blocks, "Min Emit Box", [-3.2, -1.3, -1.5]);
    setBlockValue(graph.blocks, "Max Emit Box", [3.2, 1.3, 1.5]);
    return graph;
}
