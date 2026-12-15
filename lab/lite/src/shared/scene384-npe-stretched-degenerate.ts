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

/** The six systems of scene 384: per stretched mode, a moving control, a still one, and one moving along the view axis. */
export type Scene384Variant = "moving" | "still" | "aligned";

export interface Scene384System {
    readonly mode: 8 | 9;
    readonly variant: Scene384Variant;
}

export const SCENE384_SYSTEMS: readonly Scene384System[] = [
    { mode: 8, variant: "moving" },
    { mode: 8, variant: "still" },
    { mode: 8, variant: "aligned" },
    { mode: 9, variant: "moving" },
    { mode: 9, variant: "still" },
    { mode: 9, variant: "aligned" },
];
export const SCENE384_CLEAR_COLOR = [0.05, 0.06, 0.08, 1] as const;
/** On the Z axis, so the eye-to-particle direction of a particle on that axis is exactly `(0, 0, 1)`. */
export const SCENE384_CAMERA_POSITION = [0, 0, -10] as const;
export const SCENE384_STEPS = 150;

function setBlockValue(blocks: MutableBlock[], name: string, value: number | number[]): void {
    blocks.find((block) => block.name === name)!.value = value;
}

/**
 * Scene 384 - the stretched billboard modes' degenerate inputs, derived from the canonical scene 262 graph and seen
 * from a camera on the Z axis. Mode 8 fills the left half and mode 9 the right, each with three systems:
 *
 * - `moving`: a control with lateral directions, so each half shows its mode's ordinary stretched quads.
 * - `still`: zero emit power over the same area, so every direction is zero.
 * - `aligned`: born at the origin and moving straight at the camera, so every direction is parallel to the eye-to-
 *   particle direction and their cross product is exactly zero.
 *
 * Both degenerate inputs leave Babylon.js's stretched right axis undefined, and Babylon.js draws none of those
 * particles. The still systems overlap the controls and the aligned ones sit alone at the center, so a quad drawn for
 * either changes the image.
 */
export function createScene384NpeJson(system: Scene384System): unknown {
    const graph = structuredClone(SCENE262_NPE_JSON) as unknown as { blocks: MutableBlock[] };
    const systemBlock = graph.blocks.find((block) => block.customType === "BABYLON.SystemBlock")!;
    systemBlock.capacity = 80;
    systemBlock.blendMode = 1;
    systemBlock.updateSpeed = 0.02;
    systemBlock.billBoardMode = system.mode;
    systemBlock.inputs.find((input) => input.name === "emitRate")!.value = 20;
    graph.blocks.find((block) => block.customType === "BABYLON.ParticleTextureSourceBlock")!.url = "";

    const { variant } = system;
    const aligned = variant === "aligned";
    const x = system.mode === 8 ? [-3.4, -0.6] : [0.6, 3.4];
    const power = variant === "still" ? 0 : 0.25;
    setBlockValue(graph.blocks, "Min Emit Power", power);
    setBlockValue(graph.blocks, "Max Emit Power", power);
    setBlockValue(graph.blocks, "Direction 1", aligned ? [0, 0, -1] : [-1, -0.6, -0.3]);
    setBlockValue(graph.blocks, "Direction 2", aligned ? [0, 0, -1] : [1, 1, 0.3]);
    setBlockValue(graph.blocks, "Min Lifetime", 1.5);
    setBlockValue(graph.blocks, "Max Lifetime", 2.5);
    setBlockValue(graph.blocks, "Min size", 0.5);
    setBlockValue(graph.blocks, "Max size", 0.9);
    setBlockValue(graph.blocks, "Min Scale", [1, 1]);
    setBlockValue(graph.blocks, "Max Scale", [1, 1.4]);
    setBlockValue(graph.blocks, "Min Rotation", 0.35);
    setBlockValue(graph.blocks, "Max Rotation", 1.2);
    setBlockValue(graph.blocks, "Min Emit Box", aligned ? [0, 0, 0] : [x[0]!, -1.5, -0.8]);
    setBlockValue(graph.blocks, "Max Emit Box", aligned ? [0, 0, 0] : [x[1]!, 1.5, 0.8]);
    return graph;
}
