import { SCENE262_NPE_JSON } from "./scene262-npe.js";

interface MutableInput {
    name: string;
    inputName?: string;
    targetBlockId?: number;
    targetConnectionName?: string;
    valueType?: string;
    value?: number | number[];
}

interface MutableBlock {
    customType: string;
    id: number;
    name: string;
    inputs: MutableInput[];
    outputs?: Array<{ name: string }>;
    value?: number | number[];
    [key: string]: unknown;
}

/** Deterministic simulation steps after start; the Lite page and the Babylon.js reference must agree. */
export const SCENE372_STEPS = 40;

// Babylon.js NodeParticleBlockConnectionPointTypes, NodeParticleContextualSources and ParticleMathBlockOperations ids.
const FLOAT = 2;
const VECTOR2 = 4;
const AGE = 3;
const AGE_GRADIENT = 8;
const DIRECTION_SCALE = 0x20;
const ADD = 0;
const MULTIPLY = 2;

function link(name: string, targetBlockId: number, targetConnectionName = "output"): MutableInput {
    return { name, inputName: name, targetBlockId, targetConnectionName };
}

function inputBlock(id: number, name: string, type: number, fields: Record<string, unknown>): MutableBlock {
    return { customType: "BABYLON.ParticleInputBlock", id, name, inputs: [], outputs: [{ name: "output" }], type, contextualValue: 0, systemSource: 0, ...fields };
}

function updateBlock(customType: string, id: number, name: string, inputs: MutableInput[]): MutableBlock {
    return { customType: `BABYLON.${customType}`, id, name, inputs, outputs: [{ name: "output" }] };
}

function mathBlock(id: number, name: string, operation: number, leftId: number, rightId: number): MutableBlock {
    return { ...updateBlock("ParticleMathBlock", id, name, [link("left", leftId), link("right", rightId)]), operation };
}

function findInput(block: MutableBlock, name: string): MutableInput {
    return block.inputs.find((input) => input.name === name)!;
}

function findSystem(blocks: MutableBlock[]): MutableBlock {
    return blocks.find((block) => block.customType === "BABYLON.SystemBlock")!;
}

/** Clone the canonical scene 262 system with every block id shifted by `offset`, then apply the edits. */
function cloneSystem(offset: number, name: string, emitRate: number, settings: Record<string, unknown>, values: Record<string, number | number[]>): MutableBlock[] {
    const blocks = (structuredClone(SCENE262_NPE_JSON) as unknown as { blocks: MutableBlock[] }).blocks;
    for (const block of blocks) {
        block.id += offset;
        for (const input of block.inputs) {
            if (input.targetBlockId !== undefined) {
                input.targetBlockId += offset;
            }
        }
        if (block.name in values) {
            block.value = values[block.name];
        }
    }
    const system = findSystem(blocks);
    Object.assign(system, { name }, settings);
    findInput(system, "emitRate").value = emitRate;
    return blocks;
}

/** Drop the blocks the SystemBlock no longer reaches, so a rewired update chain leaves no orphans behind. */
function pruneUnreachable(blocks: MutableBlock[]): MutableBlock[] {
    const byId = new Map(blocks.map((block) => [block.id, block]));
    const reached = new Set<number>();
    const pending = blocks.filter((block) => block.customType === "BABYLON.SystemBlock").map((block) => block.id);
    while (pending.length) {
        const id = pending.pop()!;
        if (reached.has(id)) {
            continue;
        }
        reached.add(id);
        for (const input of byId.get(id)!.inputs) {
            if (input.targetBlockId !== undefined) {
                pending.push(input.targetBlockId);
            }
        }
    }
    return blocks.filter((block) => reached.has(block.id));
}

/**
 * System A — a pre-warmed fountain driven by the default-converter update blocks: BasicPositionUpdate and
 * BasicColorUpdate replace scene 262's math chain, UpdateAge ages particles 1.5× faster
 * (`Age + DirectionScale × 0.5`), and UpdateScale stretches them with their age gradient.
 */
function createPrewarmedFountain(offset: number): MutableBlock[] {
    const blocks = cloneSystem(
        offset,
        "Pre-warmed fountain",
        60,
        { preWarmCycles: 50, preWarmStepOffset: 2 },
        {
            "Min Emit Power": 1.5,
            "Max Emit Power": 2.5,
            "Min Lifetime": 1,
            "Max Lifetime": 2,
            "Color 1": [1, 0.5, 0.1, 1],
            "Color 2": [1, 0.85, 0.2, 1],
            "Dead Color": [0.1, 0.2, 1, 0],
            "Min size": 0.15,
            "Max size": 0.3,
            "Direction 1": [-0.4, 1, -0.4],
            "Direction 2": [0.4, 1, 0.4],
            "Min Emit Box": [-1.7, 0, -0.2],
            "Max Emit Box": [-1.3, 0.1, 0.2],
        }
    );
    const shapeId = 27 + offset;
    const id = (local: number): number => offset + 50 + local;
    blocks.push(
        updateBlock("BasicPositionUpdateBlock", id(0), "Basic position update", [link("particle", shapeId)]),
        updateBlock("BasicColorUpdateBlock", id(1), "Basic color update", [link("particle", id(0))]),
        updateBlock("UpdateAgeBlock", id(2), "Fast age", [link("particle", id(1)), link("age", id(3))]),
        mathBlock(id(3), "Age plus half step", ADD, id(4), id(5)),
        inputBlock(id(4), "Age", FLOAT, { contextualValue: AGE }),
        mathBlock(id(5), "Half step", MULTIPLY, id(6), id(7)),
        inputBlock(id(6), "Direction scale", FLOAT, { contextualValue: DIRECTION_SCALE }),
        inputBlock(id(7), "Half", FLOAT, { valueType: "number", value: 0.5 }),
        updateBlock("UpdateScaleBlock", id(8), "Stretch with age", [link("particle", id(2)), link("scale", id(9))]),
        updateBlock("ParticleLerpBlock", id(9), "Scale over life", [link("left", id(10)), link("right", id(11)), link("gradient", id(12))]),
        inputBlock(id(10), "Birth scale", VECTOR2, { valueType: "BABYLON.Vector2", value: [1, 1] }),
        inputBlock(id(11), "Death scale", VECTOR2, { valueType: "BABYLON.Vector2", value: [0.4, 1.6] }),
        inputBlock(id(12), "Age gradient", FLOAT, { contextualValue: AGE_GRADIENT })
    );
    Object.assign(findInput(findSystem(blocks), "particle"), link("particle", id(8)));
    return pruneUnreachable(blocks);
}

/**
 * Scene 372 - NPE SystemBlock lifecycle settings and the core update blocks, derived from the canonical scene 262
 * graph (the value edits depend on its block names). Four systems share one set, in this order:
 * A, a pre-warmed fountain (see {@link createPrewarmedFountain}); B, a 150-particle manual burst with dispose-on-stop
 * whose particles are still alive when the frame freezes; C, a `doNoStart` system; and D, a system whose start delay
 * outlasts the test. C and D are large and saturated, so any emission from either shows up as a parity failure.
 */
export function createScene372NpeJson(): unknown {
    const graph = structuredClone(SCENE262_NPE_JSON) as unknown as { blocks: MutableBlock[] };
    const hidden = (color: number[]): Record<string, number | number[]> => ({
        "Min Lifetime": 5,
        "Max Lifetime": 5,
        "Color 1": color,
        "Color 2": color,
        "Min size": 1.5,
        "Max size": 1.5,
        "Min Emit Box": [-0.5, 0.5, -0.5],
        "Max Emit Box": [0.5, 1.5, 0.5],
    });
    graph.blocks = [
        ...createPrewarmedFountain(100),
        // Babylon.js ignores the emit rate while a manual emit count is set.
        ...cloneSystem(
            200,
            "Manual burst",
            10,
            { manualEmitCount: 150, disposeOnStop: true },
            {
                "Min Emit Power": 1,
                "Max Emit Power": 2,
                "Min Lifetime": 1,
                "Max Lifetime": 2,
                "Color 1": [0.1, 1, 0.9, 1],
                "Color 2": [0.3, 1, 0.3, 1],
                "Dead Color": [0, 0.2, 0.1, 0],
                "Min size": 0.1,
                "Max size": 0.2,
                "Direction 1": [-1, -1, -1],
                "Direction 2": [1, 1, 1],
                "Min Emit Box": [1.45, 1.15, -0.05],
                "Max Emit Box": [1.55, 1.25, 0.05],
            }
        ),
        ...cloneSystem(300, "Never started", 100, { doNoStart: true }, hidden([1, 0, 0, 1])),
        ...cloneSystem(400, "Delayed start", 100, { startDelay: 600000 }, hidden([1, 0, 1, 1])),
    ];
    return graph;
}
