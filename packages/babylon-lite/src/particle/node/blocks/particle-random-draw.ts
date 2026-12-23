import type { Vec2, Vec3, Color4 } from "../../../math/types.js";
import type { NpeBuildContext } from "../npe-context.js";
import type { ParsedParticleBlock } from "../npe-types.js";
import type { NpeGetter } from "../npe-value.js";

function randomBetween(min: number, max: number): number {
    return min + Math.random() * (max - min);
}

/** Build the zero-allocation random draw for a block's min/max getters. */
export function createRandomDraw(minGetter: NpeGetter, maxGetter: NpeGetter): NpeGetter {
    const vector3: Vec3 = { x: 0, y: 0, z: 0 };
    const color4: Color4 = { r: 0, g: 0, b: 0, a: 0 };
    const vector2: Vec2 = { x: 0, y: 0 };

    return (i) => {
        const min = minGetter(i);
        if (typeof min === "number") {
            const max = maxGetter(i);
            const hi = typeof max === "number" ? max : 0;
            return randomBetween(min, hi);
        }
        if ("r" in min) {
            const minR = min.r;
            const minG = min.g;
            const minB = min.b;
            const minA = min.a;
            const max = maxGetter(i);
            const hi = typeof max !== "number" && "r" in max ? max : null;
            color4.r = randomBetween(minR, hi?.r ?? 0);
            color4.g = randomBetween(minG, hi?.g ?? 0);
            color4.b = randomBetween(minB, hi?.b ?? 0);
            color4.a = randomBetween(minA, hi?.a ?? 0);
            return color4;
        }
        if ("z" in min) {
            const minX = min.x;
            const minY = min.y;
            const minZ = min.z;
            const max = maxGetter(i);
            const hi = typeof max !== "number" && "z" in max ? max : null;
            vector3.x = randomBetween(minX, hi?.x ?? 0);
            vector3.y = randomBetween(minY, hi?.y ?? 0);
            vector3.z = randomBetween(minZ, hi?.z ?? 0);
            return vector3;
        }
        const minX = min.x;
        const minY = min.y;
        const max = maxGetter(i);
        const hi = typeof max !== "number" && !("r" in max) && !("z" in max) ? max : null;
        vector2.x = randomBetween(minX, hi?.x ?? 0);
        vector2.y = randomBetween(minY, hi?.y ?? 0);
        return vector2;
    };
}

export function createBlockDraw(block: ParsedParticleBlock, ctx: NpeBuildContext): NpeGetter {
    return createRandomDraw(
        ctx.input(block, "min", () => 0),
        ctx.input(block, "max", () => 1)
    );
}
