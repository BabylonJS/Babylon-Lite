function link(name: string, targetBlockId: number, targetConnectionName = "output") {
    return { name, inputName: name, targetBlockId, targetConnectionName };
}

function literal(name: string, value: number | number[]) {
    return { name, value, valueType: typeof value === "number" ? "number" : value.length === 3 ? "BABYLON.Vector3" : "BABYLON.Color4" };
}

function block(id: number, type: string, name: string, inputs: object[], output = "output") {
    return { id, name, customType: `BABYLON.${type}`, inputs, outputs: [{ name: output }] };
}

function shell(id: number, name: string, color: number[], count: number, power: number) {
    return [
        {
            ...block(id, "SystemBlock", name, [link("particle", id + 3), link("texture", 9, "texture")], "system"),
            doNoStart: true,
            manualEmitCount: count,
            capacity: count,
            updateSpeed: 0.025,
            blendMode: 0,
        },
        block(id + 1, "CreateParticleBlock", `${name} sparks`, [literal("lifeTime", 3), literal("size", 0.17), literal("color", color), literal("emitPower", power)], "particle"),
        block(id + 2, "SphereShapeBlock", `${name} shell`, [link("particle", id + 1, "particle"), literal("radius", 0.12), literal("radiusRange", 1)]),
        block(id + 3, "BasicPositionUpdateBlock", `${name} expansion`, [link("particle", id + 2)]),
    ];
}

export function createScene389NpeJson() {
    return {
        customType: "BABYLON.NodeParticleSystemSet",
        name: "System triggers",
        blocks: [
            {
                ...block(
                    1,
                    "SystemBlock",
                    "Trail",
                    [
                        link("particle", 4),
                        link("texture", 9, "texture"),
                        literal("emitRate", 80),
                        literal("targetStopDuration", 1),
                        link("onStart", 10, "system"),
                        link("onEnd", 20, "system"),
                    ],
                    "system"
                ),
                capacity: 160,
                updateSpeed: 0.025,
                blendMode: 0,
            },
            block(2, "CreateParticleBlock", "Violet trail", [literal("lifeTime", 3), literal("size", 0.15), literal("color", [0.62, 0.4, 1, 1])], "particle"),
            block(3, "PointShapeBlock", "Trail scatter", [link("particle", 2, "particle"), literal("direction1", [-0.08, -0.1, 0]), literal("direction2", [0.08, 0.1, 0])]),
            block(4, "BasicPositionUpdateBlock", "Drift", [link("particle", 3)]),
            { ...block(9, "ParticleTextureSourceBlock", "Flare", [], "texture"), url: "https://playground.babylonjs.com/textures/flare.png", invertY: true },
            ...shell(10, "Start", [0.06, 0.8, 1, 1], 160, 0.76),
            ...shell(20, "End", [1, 0.45, 0.04, 1], 120, 1.8),
        ],
    };
}
