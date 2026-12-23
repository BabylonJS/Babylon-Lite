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
    renderingGroupId?: number;
    url?: string;
    value?: number | number[];
}

/** One system of scene 386: its rendering group, the centre of its emit box, and its two colours. */
interface Scene386System {
    readonly group: number;
    readonly center: readonly [number, number, number];
    readonly colors: readonly [number[], number[]];
}

/**
 * The four systems of scene 386, in registration order. Babylon.js draws rendering group 0 first, in this order (B,
 * then D, although D is the farther one), then group 1 (C) and group 2 (A), clearing depth before each, so C and A draw
 * over the box that hides part of B and D.
 */
export const SCENE386_SYSTEMS: readonly Scene386System[] = [
    {
        group: 2,
        center: [0.6, 0.3, 0],
        colors: [
            [1, 0.6, 0.25, 1],
            [1, 0.4, 0.2, 1],
        ],
    },
    {
        group: 0,
        center: [-0.6, 0, -0.6],
        colors: [
            [0.35, 1, 0.45, 1],
            [0.7, 1, 0.3, 1],
        ],
    },
    {
        group: 1,
        center: [0, -0.3, 0.3],
        colors: [
            [0.35, 0.65, 1, 1],
            [0.55, 0.45, 1, 1],
        ],
    },
    {
        group: 0,
        center: [-0.2, 0.4, 0.9],
        colors: [
            [1, 0.45, 0.85, 1],
            [1, 0.75, 0.9, 1],
        ],
    },
];

export const SCENE386_CLEAR_COLOR = [0.05, 0.06, 0.08, 1] as const;
export const SCENE386_CAMERA_ALPHA = -Math.PI / 2 + 0.5;
export const SCENE386_CAMERA_BETA = 1.0;
export const SCENE386_CAMERA_RADIUS = 9;
export const SCENE386_STEPS = 150;
/** An opaque box between the camera and the particles, hiding part of the group-0 systems. */
export const SCENE386_BOX_POSITION = [1.2, 0.6, -2.2] as const;
export const SCENE386_BOX_SIZE = 1.6;
export const SCENE386_BOX_COLOR = [0.55, 0.55, 0.6] as const;

function setBlockValue(blocks: MutableBlock[], name: string, value: number | number[]): void {
    blocks.find((block) => block.name === name)!.value = value;
}

/**
 * Scene 386 - SystemBlock `renderingGroupId` and the draw order between particle systems, derived from the canonical
 * scene 262 graph. Four overlapping systems of still, rotated, standard-blended glyphs (see {@link SCENE386_SYSTEMS}).
 */
export function createScene386NpeJson(index: number): unknown {
    const settings = SCENE386_SYSTEMS[index]!;
    const graph = structuredClone(SCENE262_NPE_JSON) as unknown as { blocks: MutableBlock[] };
    const system = graph.blocks.find((block) => block.customType === "BABYLON.SystemBlock")!;
    system.capacity = 60;
    system.blendMode = 1;
    system.updateSpeed = 0.02;
    system.renderingGroupId = settings.group;
    system.inputs.find((input) => input.name === "emitRate")!.value = 15;
    graph.blocks.find((block) => block.customType === "BABYLON.ParticleTextureSourceBlock")!.url = "";

    const [x, y, z] = settings.center;
    setBlockValue(graph.blocks, "Min Emit Power", 0);
    setBlockValue(graph.blocks, "Max Emit Power", 0);
    setBlockValue(graph.blocks, "Min Lifetime", 1.5);
    setBlockValue(graph.blocks, "Max Lifetime", 2.5);
    setBlockValue(graph.blocks, "Min size", 0.6);
    setBlockValue(graph.blocks, "Max size", 1);
    setBlockValue(graph.blocks, "Min Scale", [1, 1]);
    setBlockValue(graph.blocks, "Max Scale", [1, 1.3]);
    setBlockValue(graph.blocks, "Min Rotation", 0.35);
    setBlockValue(graph.blocks, "Max Rotation", 1.2);
    setBlockValue(graph.blocks, "Color 1", settings.colors[0]);
    setBlockValue(graph.blocks, "Color 2", settings.colors[1]);
    setBlockValue(graph.blocks, "Dead Color", [1, 1, 1, 1]);
    setBlockValue(graph.blocks, "Min Emit Box", [x - 1.6, y - 1, z - 0.4]);
    setBlockValue(graph.blocks, "Max Emit Box", [x + 1.6, y + 1, z + 0.4]);
    return graph;
}
