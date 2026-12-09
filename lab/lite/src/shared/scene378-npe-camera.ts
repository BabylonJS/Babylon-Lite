import { SCENE262_NPE_JSON } from "./scene262-npe.js";

interface MutableInput {
    name: string;
    value?: number | number[];
    inputName?: string;
    targetBlockId?: number;
    targetConnectionName?: string;
}

interface MutableBlock {
    customType: string;
    id: number;
    name: string;
    inputs: MutableInput[];
    outputs?: { name: string }[];
    capacity?: number;
    blendMode?: number;
    updateSpeed?: number;
    url?: string;
    value?: number | number[];
    [key: string]: unknown;
}

export const SCENE378_CLEAR_COLOR = [0.03, 0.04, 0.07, 1] as const;
/** A camera off every axis, so the view transform changes every projected direction. */
export const SCENE378_CAMERA = { alpha: -Math.PI / 2 + 0.6, beta: Math.PI / 2 - 0.45, radius: 8 } as const;
export const SCENE378_STEPS = 150;
export const SCENE378_TEXTURE_SIZE = 32;
/**
 * Turns the arrow texture's +Y along each particle's projected direction: Babylon.js rotates sprites counter-clockwise,
 * so its 90° default points +Y against the direction. It differs from the default by half a turn, so a dropped
 * serialized value flips every arrow.
 */
export const SCENE378_ALIGNMENT = (3 * Math.PI) / 2;

/**
 * A white arrow pointing to the texture top with a flag on its right, rows top to bottom. Texels outside the glyph are
 * transparent black, because the scene's one-one blend adds texel colour regardless of alpha. The flag breaks the
 * mirror symmetry, so a flipped texture or a mirrored angle changes every particle.
 */
export function buildScene378TexturePixels(): Uint8Array {
    const size = SCENE378_TEXTURE_SIZE;
    const pixels = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const head = y >= 3 && y < 13 && Math.abs(x - 15.5) <= (y - 3) * 0.9 + 0.5;
            const shaft = x >= 13 && x < 19 && y >= 13 && y < 30;
            const flag = x >= 19 && x < 27 && y >= 20 && y < 26;
            pixels.fill(head || shaft || flag ? 255 : 0, (y * size + x) * 4, (y * size + x + 1) * 4);
        }
    }
    return pixels;
}

function setBlockValue(blocks: MutableBlock[], name: string, value: number | number[]): void {
    blocks.find((block) => block.name === name)!.value = value;
}

function connect(target: MutableBlock, input: string, source: number, output = "output"): void {
    const existing = target.inputs.find((entry) => entry.name === input);
    const connection: MutableInput = { name: input, inputName: input, targetBlockId: source, targetConnectionName: output };
    if (existing) {
        Object.assign(existing, connection);
    } else {
        target.inputs.push(connection);
    }
}

function inputBlock(id: number, name: string, fields: Record<string, unknown>): MutableBlock {
    return { customType: "BABYLON.ParticleInputBlock", id, name, inputs: [], outputs: [{ name: "output" }], contextualValue: 0, systemSource: 0, ...fields };
}

function operationBlock(customType: string, id: number, name: string, inputs: Record<string, number>, fields: Record<string, unknown> = {}): MutableBlock {
    const block: MutableBlock = { customType, id, name, inputs: [], outputs: [{ name: "output" }], ...fields };
    for (const [input, source] of Object.entries(inputs)) {
        connect(block, input, source);
    }
    return block;
}

/**
 * Scene 378 - the camera-dependent node-particle blocks, derived from the canonical scene 262 graph. Particles fly out
 * in every direction while `AlignAngleBlock`, last in the update chain, turns each arrow along its direction as
 * projected into the camera view. Each particle's colour blends from near to far by its distance to the
 * `CameraPosition` system source.
 */
export function createScene378NpeJson(): unknown {
    const graph = structuredClone(SCENE262_NPE_JSON) as unknown as { blocks: MutableBlock[] };
    const blocks = graph.blocks;
    const system = blocks.find((block) => block.customType === "BABYLON.SystemBlock")!;
    system.capacity = 300;
    system.updateSpeed = 0.02;
    system.inputs.find((input) => input.name === "emitRate")!.value = 60;
    blocks.find((block) => block.customType === "BABYLON.ParticleTextureSourceBlock")!.url = "";

    setBlockValue(blocks, "Min Emit Power", 0.8);
    setBlockValue(blocks, "Max Emit Power", 1.4);
    setBlockValue(blocks, "Min Lifetime", 1.5);
    setBlockValue(blocks, "Max Lifetime", 2.5);
    setBlockValue(blocks, "Min size", 0.3);
    setBlockValue(blocks, "Max size", 0.45);
    setBlockValue(blocks, "Min Scale", [1, 1]);
    setBlockValue(blocks, "Max Scale", [1, 1]);
    setBlockValue(blocks, "Min Rotation", 0.4);
    setBlockValue(blocks, "Max Rotation", 0.9);
    setBlockValue(blocks, "Direction 1", [-1, -0.3, -1]);
    setBlockValue(blocks, "Direction 2", [1, 1.2, 1]);
    setBlockValue(blocks, "Min Emit Box", [-0.2, -0.2, -0.2]);
    setBlockValue(blocks, "Max Emit Box", [0.2, 0.2, 0.2]);

    const positionUpdate = blocks.find((block) => block.customType === "BABYLON.UpdatePositionBlock")!;
    const colorUpdate = blocks.find((block) => block.customType === "BABYLON.UpdateColorBlock")!;
    const position = blocks.find((block) => block.name === "Position")!;
    blocks.push(
        operationBlock("BABYLON.AlignAngleBlock", 50, "Align Angle", { particle: positionUpdate.id }, { alignment: SCENE378_ALIGNMENT }),
        inputBlock(51, "Camera Position", { type: 8, systemSource: 4 }),
        operationBlock("BABYLON.ParticleVectorMathBlock", 52, "Camera Distance", { left: position.id, right: 51 }, { operation: 1 }),
        inputBlock(53, "Near Distance", { type: 2, valueType: "number", value: 6 }),
        operationBlock("BABYLON.ParticleMathBlock", 54, "Distance Past Near", { left: 52, right: 53 }, { operation: 1 }),
        inputBlock(55, "Distance Scale", { type: 2, valueType: "number", value: 0.3 }),
        operationBlock("BABYLON.ParticleMathBlock", 56, "Scaled Distance", { left: 54, right: 55 }, { operation: 2 }),
        operationBlock("BABYLON.ParticleClampBlock", 57, "Distance Gradient", { value: 56 }),
        inputBlock(58, "Near Color", { type: 128, valueType: "BABYLON.Color4", value: [0.7, 0.35, 0.08, 1] }),
        inputBlock(59, "Far Color", { type: 128, valueType: "BABYLON.Color4", value: [0.1, 0.28, 0.7, 1] }),
        operationBlock("BABYLON.ParticleLerpBlock", 60, "Distance Color", { left: 58, right: 59, gradient: 57 })
    );
    connect(system, "particle", 50);
    connect(colorUpdate, "color", 60);
    return graph;
}
