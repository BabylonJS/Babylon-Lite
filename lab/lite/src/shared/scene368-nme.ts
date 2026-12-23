/** Scene 368 — NME graph of the translucent cloud casters.
 *
 *  Graph:
 *    Vertex:   position ──► Transform × worldViewProjection ──► VertexOutput
 *    Fragment: uv ──► TextureBlock("diffuse")
 *              diffuse.a × opacity(0.5) ──► FragmentOutput.a
 *              diffuse.rgb               ──► FragmentOutput.rgb
 *
 *  The output alpha is what both engines dither into the shadow map: Lite reads it from the node graph, and the
 *  Babylon.js ShadowDepthWrapper is remapped onto the same variable. Blending is forced because the graph has no
 *  other way to say the material is translucent. The texture itself is injected after parse in both engines. */

type Link = { id: number; output: string };

const input = (name: string, link?: Link) => ({
    name,
    inputName: name,
    displayName: name,
    ...(link ? { targetBlockId: link.id, targetConnectionName: link.output } : {}),
    isExposedOnFrame: true,
    exposedPortPosition: -1,
});

const inputBlock = (id: number, name: string, target: number, type: number, extra: Record<string, unknown>) => ({
    customType: "BABYLON.InputBlock",
    id,
    name,
    comments: "",
    visibleInInspector: false,
    visibleOnFrame: false,
    target,
    inputs: [],
    outputs: [{ name: "output" }],
    type,
    animationType: 0,
    min: 0,
    max: 0,
    isBoolean: false,
    matrixMode: 0,
    isConstant: false,
    groupInInspector: "",
    convertToGammaSpace: false,
    convertToLinearSpace: false,
    ...extra,
});

const block = (customType: string, id: number, name: string, target: number, inputs: ReturnType<typeof input>[], outputs: string[], extra: Record<string, unknown> = {}) => ({
    customType: `BABYLON.${customType}`,
    id,
    name,
    comments: "",
    visibleInInspector: false,
    visibleOnFrame: false,
    target,
    inputs,
    outputs: outputs.map((output) => ({ name: output })),
    ...extra,
});

export const SCENE368_NME_JSON = {
    tags: null,
    ignoreAlpha: false,
    maxSimultaneousLights: 4,
    mode: 0,
    forceAlphaBlending: true,
    id: "scene368nm",
    name: "Scene368NME",
    customType: "BABYLON.NodeMaterial",
    checkReadyOnEveryCall: false,
    checkReadyOnlyOnce: false,
    state: "",
    alpha: 1,
    backFaceCulling: false,
    sideOrientation: 1,
    alphaMode: 2,
    _needAlphaBlending: false,
    _needAlphaTesting: false,
    forceDepthWrite: false,
    separateCullingPass: false,
    fogEnabled: false,
    pointSize: 1,
    zOffset: 0,
    zOffsetUnits: 0,
    pointsCloud: false,
    fillMode: 0,
    editorData: null,
    customBlocks: [],
    blocks: [
        inputBlock(1, "position", 1, 8, { mode: 1, systemValue: null }),
        inputBlock(2, "worldViewProjection", 1, 128, { mode: 0, systemValue: 6 }),
        block("TransformBlock", 3, "Transform", 1, [input("vector", { id: 1, output: "output" }), input("transform", { id: 2, output: "output" })], ["output", "xyz"], {
            complementZ: 0,
            complementW: 1,
        }),
        block("VertexOutputBlock", 4, "VertexOutput", 1, [input("vector", { id: 3, output: "output" })], []),
        inputBlock(5, "uv", 1, 4, { mode: 1, systemValue: null }),
        block(
            "TextureBlock",
            6,
            "diffuse",
            3,
            [input("uv", { id: 5, output: "output" }), input("source"), input("layer"), input("lod")],
            ["rgba", "rgb", "r", "g", "b", "a", "level"],
            { convertToGammaSpace: false, convertToLinearSpace: false, disableLevelMultiplication: false, texture: null }
        ),
        inputBlock(7, "opacity", 4, 1, { mode: 0, systemValue: null, valueType: "number", value: 0.5 }),
        block("MultiplyBlock", 8, "Opacity", 4, [input("left", { id: 6, output: "a" }), input("right", { id: 7, output: "output" })], ["output"]),
        block("FragmentOutputBlock", 9, "FragmentOutput", 2, [input("rgba"), input("rgb", { id: 6, output: "rgb" }), input("a", { id: 8, output: "output" })], [], {
            convertToGammaSpace: false,
            convertToLinearSpace: false,
            useLogarithmicDepth: false,
        }),
    ],
    outputNodes: [4, 9],
};
