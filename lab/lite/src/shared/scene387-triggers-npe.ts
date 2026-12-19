function link(name: string, targetBlockId: number, targetConnectionName = "output") {
    return { name, inputName: name, targetBlockId, targetConnectionName };
}

function literal(name: string, value: number | number[]) {
    return { name, value, valueType: typeof value === "number" ? "number" : value.length === 3 ? "BABYLON.Vector3" : "BABYLON.Color4" };
}

function block(id: number, type: string, name: string, inputs: object[], output = "output") {
    return { id, name, customType: `BABYLON.${type}`, inputs, outputs: [{ name: output }] };
}

/** Six rising particles reach the age threshold together. Only the first four should leave a burst behind. */
export function createScene387NpeJson() {
    return {
        customType: "BABYLON.NodeParticleSystemSet",
        name: "Particle triggers",
        blocks: [
            {
                ...block(1, "SystemBlock", "Risers", [link("particle", 5), link("texture", 9, "texture")], "system"),
                capacity: 6,
                manualEmitCount: 6,
                updateSpeed: 0.02,
                blendMode: 0,
            },
            block(2, "CreateParticleBlock", "Cyan lights", [literal("lifeTime", 2), literal("size", 0.42), literal("color", [0.1, 0.85, 1, 1])], "particle"),
            block(3, "BoxShapeBlock", "Launch line", [
                link("particle", 2, "particle"),
                literal("minEmitBox", [-2.5, -0.2, 0]),
                literal("maxEmitBox", [2.5, 0.2, 0]),
                literal("direction1", [0, 1.5, 0]),
                literal("direction2", [0, 2.5, 0]),
            ]),
            block(4, "BasicPositionUpdateBlock", "Rise", [link("particle", 3)]),
            { ...block(5, "ParticleTriggerBlock", "Burst", [link("input", 4), link("condition", 6), link("system", 10, "system")]), limit: 4, delay: 0 },
            block(6, "ParticleStepBlock", "Ready", [link("value", 7), literal("edge", 0.39)]),
            { ...block(7, "ParticleInputBlock", "Age", []), type: 2, contextualValue: 3, systemSource: 0 },
            { ...block(9, "ParticleTextureSourceBlock", "Flare", [], "texture"), url: "https://playground.babylonjs.com/textures/flare.png", invertY: true },
            {
                ...block(10, "SystemBlock", "Burst template", [link("particle", 13), link("texture", 9, "texture")], "system"),
                capacity: 90,
                manualEmitCount: 90,
                updateSpeed: 0.02,
                blendMode: 0,
                doNoStart: true,
            },
            block(11, "CreateParticleBlock", "Gold sparks", [literal("lifeTime", 1.5), literal("size", 0.15), literal("color", [1, 0.42, 0.04, 1])], "particle"),
            block(12, "PointShapeBlock", "Scatter", [link("particle", 11, "particle"), literal("direction1", [-1, -1, -1]), literal("direction2", [1, 1, 1])]),
            block(13, "BasicPositionUpdateBlock", "Spread", [link("particle", 12)]),
        ],
    };
}
