import { randomRange } from "../../../math/random-range.js";
import { transformCoordinatesToRef, transformNormalToRef } from "../../../math/mat4-transform.js";
import type { Vec3 } from "../../../math/types.js";
import type { NpeBlockEvaluator, NpeInitializer } from "../npe-build.js";

/** `PointShapeBlock` — emit at the origin with a random direction range. */
export const npeBlock: NpeBlockEvaluator = {
    build(block, ctx) {
        if (ctx.state.isLocal) {
            return import("./point-shape-local.js").then((m) => m.initialize);
        }
        initialize(block, ctx);
    },
};

export const initialize: NpeInitializer = (block, ctx) => {
    const state = ctx.state;
    const system = state.system!;
    const buffer = state.buffer!;
    const emitterWorldMatrix = state.emitterWorldMatrix;
    const defaultDirection: Vec3 = { x: 0, y: 1, z: 0 };
    const getDefaultDirection = () => defaultDirection;
    const direction1Getter = ctx.input(block, "direction1", getDefaultDirection);
    const direction2Getter = ctx.input(block, "direction2", getDefaultDirection);
    const scratch: Vec3 = { x: 0, y: 0, z: 0 };
    system.createPosition = (i) => {
        transformCoordinatesToRef(0, 0, 0, emitterWorldMatrix, scratch);
        buffer.posX[i] = scratch.x;
        buffer.posY[i] = scratch.y;
        buffer.posZ[i] = scratch.z;
    };
    system.createDirection = (i) => {
        const direction1 = direction1Getter(i) as Vec3;
        const minX = direction1.x;
        const minY = direction1.y;
        const minZ = direction1.z;
        const direction2 = direction2Getter(i) as Vec3;
        const x = randomRange(minX, direction2.x);
        const y = randomRange(minY, direction2.y);
        const z = randomRange(minZ, direction2.z);
        transformNormalToRef(x, y, z, emitterWorldMatrix, scratch);
        buffer.dirX[i] = scratch.x;
        buffer.dirY[i] = scratch.y;
        buffer.dirZ[i] = scratch.z;
    };
};
