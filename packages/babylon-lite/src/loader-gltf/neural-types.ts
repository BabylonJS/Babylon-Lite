/** Options for the experimental glTF neural material texture codec. */
export interface NeuralTextureOptions {
    decodeInShader?: boolean;
    bakeMips?: "generate" | "neural";
    runtimeFilter?: "nearest" | "bilinear" | "trilinear" | "stochastic";
    lodBias?: number;
    runtimeWeights?: "texture" | "uniform";
    runtimePrecision?: "f32" | "f16";
    /** Accepted for compatibility; Lite uses a GPU-only decoder. */
    allowCPUFallback?: boolean;
    timing?: boolean;
}

export interface NeuralTextureMaterialFactors {
    readonly occlusionStrength?: number;
    readonly specularFactor?: readonly [number, number, number];
    readonly glossinessFactor?: number;
}

/** Reject malformed controls supplied by JavaScript callers instead of choosing a silent default. */
export function validateNeuralTextureOptions(options: NeuralTextureOptions): void {
    const invalid = (name: keyof NeuralTextureOptions): never => {
        throw new TypeError(`BABYLON_materials_neural_texture: invalid ${name} option`);
    };
    if (options.lodBias !== undefined && (!Number.isFinite(options.lodBias) || !Number.isFinite(Math.fround(options.lodBias)))) {
        invalid("lodBias");
    }
    if (options.bakeMips !== undefined && options.bakeMips !== "generate" && options.bakeMips !== "neural") {
        invalid("bakeMips");
    }
    if (
        options.runtimeFilter !== undefined &&
        options.runtimeFilter !== "nearest" &&
        options.runtimeFilter !== "bilinear" &&
        options.runtimeFilter !== "trilinear" &&
        options.runtimeFilter !== "stochastic"
    ) {
        invalid("runtimeFilter");
    }
    if (options.runtimeWeights !== undefined && options.runtimeWeights !== "texture" && options.runtimeWeights !== "uniform") {
        invalid("runtimeWeights");
    }
    if (options.runtimePrecision !== undefined && options.runtimePrecision !== "f32" && options.runtimePrecision !== "f16") {
        invalid("runtimePrecision");
    }
    for (const flag of ["decodeInShader", "allowCPUFallback", "timing"] as const) {
        if (options[flag] !== undefined && typeof options[flag] !== "boolean") {
            invalid(flag);
        }
    }
}

type Size = readonly [number, number];
type Codec = "babylon-ntc-v1" | "babylon-ntc-v2" | "babylon-ntc-v4";
export type NeuralGroup = "baseColor" | "normal" | "occlusion" | "roughness" | "metallic" | "emissive" | "diffuse" | "specular" | "glossiness";

const SLOTS = {
    baseColorTexture: { baseColor: [3, 4] },
    normalTexture: { normal: [2] },
    occlusionTexture: { occlusion: [1] },
    metallicRoughnessTexture: { roughness: [1], metallic: [1] },
    emissiveTexture: { emissive: [3] },
    "KHR_materials_pbrSpecularGlossiness.diffuseTexture": { diffuse: [3, 4] },
    "KHR_materials_pbrSpecularGlossiness.specularGlossinessTexture": { specular: [3], glossiness: [1] },
} as const;

export type NeuralSlot = keyof typeof SLOTS;
export interface NeuralGrid {
    readonly resolution: Size;
    readonly channels: number;
    readonly bits: 2 | 4;
    readonly textures: readonly number[];
}

export interface NeuralLayer {
    readonly in: number;
    readonly inStride: number;
    readonly out: number;
}

export type NeuralChannel = { readonly const: number } | { readonly net: number; readonly activation: "none" | "sigmoid" };

export interface NeuralTextureDefinition {
    readonly version: 1;
    readonly codec: Codec;
    readonly resolution: Size;
    readonly hiResolution?: Size;
    readonly loResolution?: Size;
    readonly latentTextures: readonly { readonly index: number }[];
    readonly weights: { readonly bufferView: number; readonly byteLength: number; readonly componentType?: 5126; readonly count?: number };
    readonly network: { readonly inputs: number; readonly layers: readonly NeuralLayer[]; readonly outputs: number };
    /** Logical channel lists, normalized from v1 lists or v2/v4 ranges. */
    readonly outputs: Readonly<Partial<Record<NeuralGroup, readonly number[]>>>;
    readonly replacedSlots: readonly NeuralSlot[];
    readonly mipCount: number;
    readonly levels: number;
    readonly grids?: readonly [NeuralGrid, NeuralGrid];
    readonly channels: readonly NeuralChannel[];
}

function fail(field: string): never {
    throw new Error(`BABYLON_materials_neural_texture: invalid ${field}`);
}

function record(value: unknown, field: string): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        fail(field);
    }
    return value as Record<string, unknown>;
}

function array(value: unknown, field: string): unknown[] {
    if (!Array.isArray(value)) {
        fail(field);
    }
    return value;
}

function integer(value: unknown, field: string, min = 0, max = 0x7fffffff): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        fail(field);
    }
    return value;
}

function size(value: unknown, field: string): Size {
    const parts = array(value, field);
    if (parts.length !== 2) {
        fail(field);
    }
    return [integer(parts[0], field, 1), integer(parts[1], field, 1)];
}

function equals(value: unknown, expected: readonly unknown[]): boolean {
    return Array.isArray(value) && value.length === expected.length && expected.every((item, i) => item === value[i]);
}

/** Normalize the source format. A recognized codec with an unsupported network layout is ignored. */
export function validateNeuralTexture(value: unknown): NeuralTextureDefinition | null {
    const raw = record(value, "definition");
    const codec = raw.codec;
    if (raw.version === undefined || typeof codec !== "string") {
        fail("version or codec");
    }
    if (raw.version !== 1 || (codec !== "babylon-ntc-v1" && codec !== "babylon-ntc-v2" && codec !== "babylon-ntc-v4")) {
        return null;
    }
    const v1 = codec === "babylon-ntc-v1";
    const v4 = codec === "babylon-ntc-v4";
    const resolution = size(raw.resolution, "resolution");
    const mipCount = Math.floor(Math.log2(Math.max(...resolution))) + 1;
    const net = record(raw.network, "network");
    const encoding = record(net.positionalEncoding, "network.positionalEncoding");
    if (typeof net.activation !== "string" || !Array.isArray(net.hidden)) {
        fail("network.hidden or network.activation");
    }
    if (v4) {
        if (typeof net.weightFormat !== "string" || !Array.isArray(net.inputLayout) || typeof encoding.type !== "string" || !Array.isArray(encoding.periods)) {
            fail("network input or weight format");
        }
        if (
            net.activation !== "hardgelu" ||
            net.weightFormat !== "float16" ||
            !equals(net.hidden, [64, 64]) ||
            !equals(net.inputLayout, ["grid0", "grid1", "posenc", "lod"]) ||
            encoding.type !== "triangle" ||
            !equals(encoding.periods, [8, 4, 2])
        ) {
            return null;
        }
    } else {
        if (!Array.isArray(encoding.frequencies) || typeof encoding.scale !== "string") {
            fail("network.positionalEncoding");
        }
        if (
            net.activation !== "relu" ||
            !equals(net.hidden, [32, 32]) ||
            !equals(encoding.frequencies, [1, 2]) ||
            encoding.scale !== "hiResolution" ||
            (net.weightLayout !== undefined && net.weightLayout !== "W0[in][out],b0,W1,b1,W2,b2 float32")
        ) {
            return null;
        }
    }
    const latentTextures = array(raw.latentTextures, "latentTextures").map((item) => ({ index: integer(record(item, "latentTextures").index, "latentTextures.index") }));
    const netOutputs = integer(net.outputs, "network.outputs", v4 ? 0 : 1, 20);
    const inputs = integer(net.inputs, "network.inputs", 1);
    const bufferView = integer(record(raw.weights, "weights").bufferView, "weights.bufferView");
    const weightInfo = record(raw.weights, "weights");
    let weights: NeuralTextureDefinition["weights"];
    let layers: NeuralLayer[];
    let levels = 1;
    let grids: NeuralTextureDefinition["grids"];
    let hiResolution: Size | undefined;
    let loResolution: Size | undefined;
    let channels: NeuralChannel[];
    if (v4) {
        if (raw.mipCount !== mipCount) {
            fail("mipCount");
        }
        const gs = array(raw.grids, "grids");
        if (gs.length !== 2) {
            fail("grids");
        }
        let nextTexture = 0;
        function readGrid(value: unknown, g: number): NeuralGrid {
            const grid = record(value, `grids[${g}]`);
            const bits = grid.bits;
            if ((bits !== 2 && bits !== 4) || grid.sampling !== (g === 0 ? "concat2x2" : "bilinear")) {
                fail(`grids[${g}] packing`);
            }
            const channels = integer(grid.channels, `grids[${g}].channels`, 1, 128);
            const textures = array(grid.textures, `grids[${g}].textures`).map((texture) => integer(texture, "grid texture index", 0, latentTextures.length - 1));
            if (textures.length !== Math.ceil((channels * bits) / 32) || textures.some((index) => index !== nextTexture++)) {
                fail(`grids[${g}].textures`);
            }
            return { resolution: size(grid.resolution, `grids[${g}].resolution`), channels, bits, textures };
        }
        const hi = readGrid(gs[0], 0);
        const lo = readGrid(gs[1], 1);
        const scale = resolution[0] / hi.resolution[0];
        if (
            (scale !== 2 && scale !== 4) ||
            hi.resolution[1] * scale !== resolution[1] ||
            !hi.resolution.every((axis, i) => axis === lo.resolution[i]! * 2) ||
            resolution.some((axis) => axis % 8 !== 0)
        ) {
            fail("pyramid grid resolutions");
        }
        if (nextTexture !== latentTextures.length || inputs !== hi.channels * 4 + lo.channels + 13) {
            fail("pyramid input layout");
        }
        while (lo.resolution.every((axis) => axis % 4 ** levels === 0)) {
            levels++;
        }
        if (levels !== raw.levels) {
            fail("levels");
        }
        grids = [hi, lo];
        layers = [
            { in: inputs, inStride: Math.ceil(inputs / 4) * 4, out: 64 },
            { in: 64, inStride: 64, out: 64 },
            { in: 64, inStride: 64, out: netOutputs },
        ];
        const rawLayers = array(net.layers, "network.layers");
        if (
            rawLayers.length !== layers.length ||
            layers.some((layer, i) => {
                const declared = record(rawLayers[i], `network.layers[${i}]`);
                return declared.in !== layer.in || declared.inStride !== layer.inStride || declared.out !== layer.out;
            })
        ) {
            fail("network layer dimensions");
        }
        const byteLength = 2 * layers.reduce((sum, layer) => sum + (layer.inStride + 1) * layer.out, 0);
        if (weightInfo.byteLength !== byteLength) {
            fail("weights.byteLength");
        }
        weights = { bufferView, byteLength };
        let next = 0;
        channels = array(raw.channels, "channels").map((value, i) => {
            const ch = record(value, `channels[${i}]`);
            if (typeof ch.const === "number" && ch.const >= 0 && ch.const <= 1 && ch.net === undefined) {
                return { const: ch.const };
            }
            if (ch.const === undefined && ch.net === next && next < netOutputs && (ch.activation === "none" || ch.activation === "sigmoid")) {
                return { net: next++, activation: ch.activation };
            }
            return fail(`channels[${i}]`);
        });
        if (next !== netOutputs || channels.length < 1 || channels.length > 20) {
            fail("channels");
        }
    } else {
        if (inputs !== 24 || latentTextures.length !== 4 || raw.latentChannels !== 8 || (v1 && netOutputs !== 9)) {
            fail("legacy network shape");
        }
        hiResolution = size(raw.hiResolution, "hiResolution");
        loResolution = size(raw.loResolution, "loResolution");
        if (!resolution.every((axis, i) => Math.ceil(axis / 4) === hiResolution![i] && Math.ceil(axis / 16) === loResolution![i])) {
            fail("legacy grid resolutions");
        }
        layers = [
            { in: 24, inStride: 24, out: 32 },
            { in: 32, inStride: 32, out: 32 },
            { in: 32, inStride: 32, out: netOutputs },
        ];
        const count = 1856 + 33 * netOutputs;
        if (weightInfo.count !== count || weightInfo.componentType !== 5126) {
            fail("weights.count or weights.componentType");
        }
        weights = { bufferView, byteLength: count * 4, count, componentType: 5126 };
        channels = Array.from({ length: netOutputs }, (_, net) => ({ net, activation: "none" }));
    }
    const rawSlots = array(raw.replacedSlots, "replacedSlots");
    const replacedSlots = rawSlots.map((slot) => {
        if (typeof slot !== "string" || !Object.hasOwn(SLOTS, slot)) {
            fail("replacedSlots");
        }
        return slot as NeuralSlot;
    });
    if (!replacedSlots.length || new Set(replacedSlots).size !== replacedSlots.length) {
        fail("replacedSlots");
    }
    const rawOutputs = record(raw.outputs, "outputs");
    const outputs: Partial<Record<NeuralGroup, readonly number[]>> = {};
    const occupied = new Set<number>();
    for (const [slot, groups] of Object.entries(SLOTS)) {
        const replaced = replacedSlots.includes(slot as NeuralSlot);
        for (const [key, counts] of Object.entries(groups)) {
            if (!replaced && (!v1 || rawOutputs[key] === undefined)) {
                continue;
            }
            if (v1 && (key === "diffuse" || key === "specular" || key === "glossiness" || key === "emissive")) {
                fail(`outputs.${key}`);
            }
            const field = `outputs.${key}`;
            const spec = array(rawOutputs[key], field);
            const count = v1 ? spec.length : integer(spec[1], field, 1, 4);
            if (!(counts as readonly number[]).includes(count) || (!v1 && spec.length !== 2)) {
                fail(field);
            }
            const start = integer(spec[0], field, 0, channels.length - 1);
            const indices = v1 ? spec.map((i) => integer(i, field, 0, channels.length - 1)) : Array.from({ length: count }, (_, i) => start + i);
            for (const i of indices) {
                if (i >= channels.length || occupied.has(i)) {
                    fail(field);
                }
                occupied.add(i);
            }
            if (replaced) {
                outputs[key as NeuralGroup] = indices;
            }
        }
    }
    if (!v1 && (occupied.size !== channels.length || Object.keys(outputs).length !== Object.keys(rawOutputs).length)) {
        fail("outputs coverage");
    }
    return {
        version: 1,
        codec,
        resolution,
        hiResolution,
        loResolution,
        latentTextures,
        weights,
        network: { inputs, layers, outputs: netOutputs },
        outputs,
        replacedSlots,
        mipCount,
        levels,
        grids,
        channels,
    };
}
