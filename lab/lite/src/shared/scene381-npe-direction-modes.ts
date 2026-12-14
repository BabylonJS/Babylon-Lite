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
    isBillboardBased?: boolean;
    url?: string;
    value?: number | number[];
}

/** The four systems of scene 381, one per Babylon.js mode that turns its quads by the particle direction. */
export type Scene381Variant = "flat-still" | "flat-moving" | "stretched" | "stretched-local";

export const SCENE381_VARIANTS: readonly Scene381Variant[] = ["flat-still", "flat-moving", "stretched", "stretched-local"];
export const SCENE381_CLEAR_COLOR = [0.05, 0.06, 0.08, 1] as const;
export const SCENE381_CAMERA_ALPHA = -Math.PI / 2 + 0.5;
export const SCENE381_CAMERA_BETA = 1.05;
export const SCENE381_CAMERA_RADIUS = 10;
export const SCENE381_STEPS = 150;

function setBlockValue(blocks: MutableBlock[], name: string, value: number | number[]): void {
    blocks.find((block) => block.name === name)!.value = value;
}

/**
 * Scene 381 - the Babylon.js render modes that turn each quad by its particle's direction, derived from the canonical
 * scene 262 graph and seen from an elevated camera, one system per quadrant:
 *
 * - `flat-still` (top left): `isBillboardBased: false` with zero emit power, so each quad lies across the direction
 *   the particle was born with.
 * - `flat-moving` (top right): `isBillboardBased: false` with a non-zero emit power, so each quad lies across its
 *   current direction.
 * - `stretched` (bottom left): billboard mode 8, quads turned along the direction as seen from the eye.
 * - `stretched-local` (bottom right): billboard mode 9, whose quad up axis is the direction itself.
 *
 * The non-billboard directions spread around the direction towards the camera, so their quads are tilted but never seen\n * edge-on, where a hairline sliver's coverage would depend on float rounding. The particle angles stay positive and the\n * glyph has no symmetry, so a wrong axis, sign, or turn changes every quad.
 */
export function createScene381NpeJson(variant: Scene381Variant): unknown {
    const graph = structuredClone(SCENE262_NPE_JSON) as unknown as { blocks: MutableBlock[] };
    const system = graph.blocks.find((block) => block.customType === "BABYLON.SystemBlock")!;
    system.capacity = 80;
    system.blendMode = 1;
    system.updateSpeed = 0.02;
    system.inputs.find((input) => input.name === "emitRate")!.value = 20;
    const flat = variant === "flat-still" || variant === "flat-moving";
    if (flat) {
        system.isBillboardBased = false;
    } else {
        system.billBoardMode = variant === "stretched" ? 8 : 9;
    }
    graph.blocks.find((block) => block.customType === "BABYLON.ParticleTextureSourceBlock")!.url = "";

    const left = variant === "flat-still" || variant === "stretched";
    const top = flat;
    const x = left ? [-3.4, -0.6] : [0.6, 3.4];
    const y = top ? [0.5, 2] : [-2, -0.5];
    const power = variant === "flat-still" ? 0 : 0.25;
    setBlockValue(graph.blocks, "Min Emit Power", power);
    setBlockValue(graph.blocks, "Max Emit Power", power);
    setBlockValue(graph.blocks, "Direction 1", flat ? [0, 0.1, -1.15] : [-1, -0.6, -0.3]);
    setBlockValue(graph.blocks, "Direction 2", flat ? [0.8, 0.9, -0.35] : [1, 1, 0.3]);
    setBlockValue(graph.blocks, "Min Lifetime", 1.5);
    setBlockValue(graph.blocks, "Max Lifetime", 2.5);
    setBlockValue(graph.blocks, "Min size", 0.5);
    setBlockValue(graph.blocks, "Max size", 0.9);
    setBlockValue(graph.blocks, "Min Scale", [1, 1]);
    setBlockValue(graph.blocks, "Max Scale", [1, 1.4]);
    setBlockValue(graph.blocks, "Min Rotation", 0.35);
    setBlockValue(graph.blocks, "Max Rotation", 1.2);
    const colors: Record<Scene381Variant, [number[], number[]]> = {
        "flat-still": [
            [1, 0.75, 0.3, 1],
            [1, 0.45, 0.2, 1],
        ],
        "flat-moving": [
            [0.4, 1, 0.5, 1],
            [0.8, 1, 0.3, 1],
        ],
        stretched: [
            [0.35, 0.7, 1, 1],
            [0.6, 0.5, 1, 1],
        ],
        "stretched-local": [
            [1, 0.45, 0.85, 1],
            [1, 0.8, 0.9, 1],
        ],
    };
    setBlockValue(graph.blocks, "Color 1", colors[variant][0]);
    setBlockValue(graph.blocks, "Color 2", colors[variant][1]);
    setBlockValue(graph.blocks, "Dead Color", [1, 1, 1, 1]);
    setBlockValue(graph.blocks, "Min Emit Box", [x[0]!, y[0]!, -0.8]);
    setBlockValue(graph.blocks, "Max Emit Box", [x[1]!, y[1]!, 0.8]);
    return graph;
}
