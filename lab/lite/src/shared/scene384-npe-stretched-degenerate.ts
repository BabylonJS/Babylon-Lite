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
    manualEmitCount?: number;
    url?: string;
    value?: number | number[];
}

/**
 * The five systems scene 384 builds per stretched mode:
 *
 * - `moving`: a control with lateral directions.
 * - `still`: zero emit power, so every direction is zero.
 * - `aligned`: born on the Z axis and moving straight at the camera.
 * - `off-axis`: never moving, born on an off-axis eye ray with a direction along that ray.
 * - `low-power`: a control whose direction is only `1e-17` long.
 */
export type Scene384Variant = "moving" | "still" | "aligned" | "off-axis" | "low-power";

export interface Scene384System {
    readonly mode: 8 | 9;
    readonly variant: Scene384Variant;
}

const VARIANTS: readonly Scene384Variant[] = ["moving", "still", "aligned", "off-axis", "low-power"];
export const SCENE384_SYSTEMS: readonly Scene384System[] = ([8, 9] as const).flatMap((mode) => VARIANTS.map((variant) => ({ mode, variant })));
export const SCENE384_CLEAR_COLOR = [0.05, 0.06, 0.08, 1] as const;
/** On the Z axis, so the eye-to-particle direction of a particle on that axis is exactly `(0, 0, 1)`. */
export const SCENE384_CAMERA_POSITION = [0, 0, -10] as const;
export const SCENE384_STEPS = 150;

interface VariantSettings {
    readonly boxMin: number[];
    readonly boxMax: number[];
    readonly direction: number[];
    readonly power: number;
}

function variantSettings({ mode, variant }: Scene384System): VariantSettings {
    const x = mode === 8 ? [-3.4, -0.6] : [0.6, 3.4];
    switch (variant) {
        case "moving":
            return { boxMin: [x[0]!, -1.5, -0.8], boxMax: [x[1]!, 1.5, 0.8], direction: [], power: 0.25 };
        case "still":
            return { boxMin: [x[0]!, -1.5, -0.8], boxMax: [x[1]!, 1.5, 0.8], direction: [], power: 0 };
        case "aligned":
            return { boxMin: [0, 0, 0], boxMax: [0, 0, 0], direction: [0, 0, -1], power: 0.25 };
        case "off-axis": {
            // The particle minus the eye is exactly the direction's axis, `(1, -1, 8)` or `(-1, 1, 8)`.
            const sign = mode === 8 ? -1 : 1;
            return { boxMin: [sign, -sign, -2], boxMax: [sign, -sign, -2], direction: [sign, -sign, 8], power: 0.25 };
        }
        case "low-power":
            // Mode 8 sits on the Z axis with a direction 1e-6 radians off it, so its unnormalized cross product with the
            // eye-to-particle direction is about 1e-23 long. Mode 9 turns its quads up the direction itself, which the
            // same input would show edge-on, so its direction points sideways. It sits above the drifting controls, so no two drawn systems overlap.
            return mode === 8
                ? { boxMin: [0, 0, -0.8], boxMax: [0, 0, 0.8], direction: [1e-6, 0, 1], power: 1e-17 }
                : { boxMin: [x[0]!, 2.8, -0.8], boxMax: [x[1]!, 3.4, 0.8], direction: [0, 1, 0], power: 1e-17 };
    }
}

function setBlockValue(blocks: MutableBlock[], name: string, value: number | number[]): void {
    blocks.find((block) => block.name === name)!.value = value;
}

/**
 * Scene 384 - the stretched billboard modes' degenerate inputs, derived from the canonical scene 262 graph and seen
 * from a camera on the Z axis, with the five systems of `Scene384Variant` per mode (8 left, 9 right).
 *
 * The `still`, `aligned`, and `off-axis` directions leave Babylon.js's stretched right axis undefined: the direction is
 * zero, or its normalized cross product with the eye-to-particle direction is exactly zero. Babylon.js draws none of
 * those particles. The `off-axis` systems never move (`updateSpeed` 0, emitted through `manualEmitCount`), so each
 * particle stays exactly on its eye ray. The `low-power` controls must stay visible: their directions are tiny but
 * well defined once normalized.
 */
export function createScene384NpeJson(system: Scene384System): unknown {
    const graph = structuredClone(SCENE262_NPE_JSON) as unknown as { blocks: MutableBlock[] };
    const systemBlock = graph.blocks.find((block) => block.customType === "BABYLON.SystemBlock")!;
    systemBlock.capacity = 80;
    systemBlock.blendMode = 1;
    systemBlock.updateSpeed = 0.02;
    systemBlock.billBoardMode = system.mode;
    systemBlock.inputs.find((input) => input.name === "emitRate")!.value = 20;
    if (system.variant === "off-axis") {
        systemBlock.updateSpeed = 0;
        systemBlock.manualEmitCount = 12;
    }
    graph.blocks.find((block) => block.customType === "BABYLON.ParticleTextureSourceBlock")!.url = "";

    const settings = variantSettings(system);
    setBlockValue(graph.blocks, "Min Emit Power", settings.power);
    setBlockValue(graph.blocks, "Max Emit Power", settings.power);
    setBlockValue(graph.blocks, "Direction 1", settings.direction.length ? settings.direction : [-1, -0.6, -0.3]);
    setBlockValue(graph.blocks, "Direction 2", settings.direction.length ? settings.direction : [1, 1, 0.3]);
    setBlockValue(graph.blocks, "Min Lifetime", 1.5);
    setBlockValue(graph.blocks, "Max Lifetime", 2.5);
    setBlockValue(graph.blocks, "Min size", 0.5);
    setBlockValue(graph.blocks, "Max size", 0.9);
    setBlockValue(graph.blocks, "Min Scale", [1, 1]);
    setBlockValue(graph.blocks, "Max Scale", [1, 1.4]);
    setBlockValue(graph.blocks, "Min Rotation", 0.35);
    setBlockValue(graph.blocks, "Max Rotation", 1.2);
    setBlockValue(graph.blocks, "Min Emit Box", settings.boxMin);
    setBlockValue(graph.blocks, "Max Emit Box", settings.boxMax);
    return graph;
}
