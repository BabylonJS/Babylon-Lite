import type { PhysicsAggregateOptions, PhysicsShapeParameters } from "./havok.js";

/** Geometry type of a physics collision shape. */
export const PhysicsShapeType = {
    SPHERE: 0,
    CAPSULE: 1,
    CYLINDER: 2,
    BOX: 3,
    CONVEX_HULL: 4,
    CONTAINER: 5,
    MESH: 6,
    HEIGHTFIELD: 7,
} as const;
export type PhysicsShapeType = (typeof PhysicsShapeType)[keyof typeof PhysicsShapeType];

/** @internal Infer missing primitive dimensions from scaled bounds. */
export function inferPrimitiveShapeParams(
    type: PhysicsShapeType,
    options: PhysicsAggregateOptions,
    min: readonly [number, number, number],
    max: readonly [number, number, number],
    scaleX: number,
    scaleY: number,
    scaleZ: number,
    endpointX = 0,
    endpointZ = 0
): PhysicsShapeParameters {
    const extents = {
        x: (max[0] - min[0]) * Math.abs(scaleX),
        y: (max[1] - min[1]) * Math.abs(scaleY),
        z: (max[2] - min[2]) * Math.abs(scaleZ),
    };

    const params: PhysicsShapeParameters = { center: options.center, rotation: options.rotation };
    if (type === PhysicsShapeType.SPHERE || type === PhysicsShapeType.BOX) {
        if (type === PhysicsShapeType.SPHERE) {
            params.radius = options.radius ?? Math.max(extents.x, extents.y, extents.z) * 0.5;
        } else {
            params.extents = options.extents ?? extents;
        }
        params.center ??= {
            x: (min[0] + max[0]) * 0.5 * scaleX,
            y: (min[1] + max[1]) * 0.5 * scaleY,
            z: (min[2] + max[2]) * 0.5 * scaleZ,
        };
    } else if (type === PhysicsShapeType.CAPSULE || type === PhysicsShapeType.CYLINDER) {
        const radius = extents.x * 0.5;
        const inset = type === PhysicsShapeType.CAPSULE ? radius : 0;
        const lowY = min[1] * scaleY;
        params.radius = options.radius ?? radius;
        params.pointA = options.pointA ?? { x: endpointX, y: lowY + inset, z: endpointZ };
        params.pointB = options.pointB ?? { x: endpointX, y: lowY + extents.y - inset, z: endpointZ };
    }
    return params;
}
