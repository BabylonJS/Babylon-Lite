/**
 * Parented Havok bodies: world ⇄ local pose conversion (`havok-parented-bodies.ts`) and its use by the
 * core step, `setPhysicsBodyTransform`, and the floating-origin runtime. The mock stores transforms
 * in float32 (like the WASM solver) and resets a body's transform on add.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { startEngine } from "../../../packages/babylon-lite/src/engine/engine";
import { createNullEngine } from "../../../packages/babylon-lite/src/engine/null-engine";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import { createSceneContext, registerScene } from "../../../packages/babylon-lite/src/scene/scene-core";
import type { SceneNode } from "../../../packages/babylon-lite/src/scene/scene-node";
import type { Mat4Storage, Quat, Vec3 } from "../../../packages/babylon-lite/src/math/types";
import { createSceneNode, createSceneNodeFromMatrix } from "../../../packages/babylon-lite/src/scene/scene-node";
import { setParent } from "../../../packages/babylon-lite/src/scene/set-parent";
import { _resetMatrixAllocatorForTests, _setHpmAllocator } from "../../../packages/babylon-lite/src/math/_matrix-allocator";
import { allocateF64Mat4 } from "../../../packages/babylon-lite/src/math/_mat4-storage-f64";
import { composeMat4 } from "../../../packages/babylon-lite/src/math/compose-mat4";
import { createTranslationMat4 } from "../../../packages/babylon-lite/src/math/create-translation-mat4";
import { mat4Determinant3 } from "../../../packages/babylon-lite/src/math/mat4-determinant3";
import { multiplyMat4 } from "../../../packages/babylon-lite/src/math/multiply-mat4";
import { createHavokParentContext } from "../../../packages/babylon-lite/src/physics/havok-parented-bodies";
import { writeRigidRotation } from "../../../packages/babylon-lite/src/physics/rigid-pose";
import type { Mesh } from "../../../packages/babylon-lite/src/mesh/mesh";
import type { PhysicsBody } from "../../../packages/babylon-lite/src/physics/havok";
import {
    createHavokWorld,
    createPhysicsAggregate,
    createPhysicsBody,
    createPhysicsShape,
    disposePhysics,
    enableHavokFloatingOrigin,
    enableHavokParentedPhysics,
    enableHavokThinInstancePhysics,
    getPhysicsBodyAngularVelocity,
    getPhysicsBodyLinearVelocity,
    PhysicsShapeType,
    releasePhysicsShape,
    removePhysicsBody,
    setPhysicsBodyAngularVelocity,
    setPhysicsBodyLinearVelocity,
    setPhysicsBodyMotionType,
    setPhysicsBodyPreStep,
    setPhysicsBodyPrestepType,
    setPhysicsBodyShape,
    setPhysicsBodyTransform,
} from "../../../packages/babylon-lite/src/physics/havok";
import { onPhysicsCollision } from "../../../packages/babylon-lite/src/physics/havok-collision";
import { onPhysicsTrigger, onPhysicsTriggerBodies } from "../../../packages/babylon-lite/src/physics/havok-trigger";
import { PhysicsMotionType, PhysicsPrestepType } from "../../../packages/babylon-lite/src/physics/physics-motion-types";

const DEG = Math.PI / 180;

function yaw(deg: number): [number, number, number, number] {
    return [0, Math.sin((deg * DEG) / 2), 0, Math.cos((deg * DEG) / 2)];
}

function node(name: string, x = 0, y = 0, z = 0, q = yaw(0), sx = 1, sy = 1, sz = 1, parent?: SceneNode): SceneNode {
    const n = createSceneNode(name, x, y, z, q[0], q[1], q[2], q[3], sx, sy, sz);
    if (parent) {
        n.parent = parent;
        parent.children.push(n);
    }
    return n;
}

/** Same rotation regardless of quaternion sign. */
function expectQuat(actual: ArrayLike<number> | Quat, expected: ArrayLike<number>, digits = 6): void {
    const a = "w" in actual ? [actual.x, actual.y, actual.z, actual.w] : Array.from(actual);
    const sign = a[0]! * expected[0]! + a[1]! * expected[1]! + a[2]! * expected[2]! + a[3]! * expected[3]! < 0 ? -1 : 1;
    for (let i = 0; i < 4; i++) {
        expect(sign * a[i]!).toBeCloseTo(expected[i]!, digits);
    }
}

function rotationDistance(a: number[], b: number[]): number {
    const dot = a.reduce((sum, component, index) => sum + component * b[index]!, 0);
    return (2 * Math.acos(Math.min(1, Math.abs(dot) / (Math.hypot(...a) * Math.hypot(...b))))) / DEG;
}

function worldPosition(n: SceneNode): number[] {
    const m = n.worldMatrix;
    return [m[12]!, m[13]!, m[14]!];
}

describe("parented body pose conversion", () => {
    it.each([
        [1, 1, 1],
        [2.5, 2.5, 2.5],
        [0.4, -2.5, 5],
        [0.4, 2.5, 0],
    ])("keeps the authored rotation and signed scales of an orthogonal (%s, %s, %s) basis", (sx, sy, sz) => {
        const expected = [1 / 15, 2 / 15, 5 / 15, Math.sqrt(195) / 15] as const;
        const matrix = composeMat4(0, 0, 0, ...expected, sx, sy, sz);
        const rotation = { x: 0, y: 0, z: 0, w: 1 };
        const scales = new Float64Array(3);
        expect(writeRigidRotation(matrix, 0, rotation, scales)).toBe(sy < 0);
        expectQuat(rotation, expected);
        for (const [index, scale] of [sx, sy, sz].entries()) {
            expect(scales[index]).toBeCloseTo(scale, 6);
        }
    });

    it("does not introduce a reflection when rescaling a rank-two Float32 basis", () => {
        const matrix = new Float32Array([1, 1, 1, 0, 1, 0, 2, 0, 2, 1, 3, 0, 0, 0, 0, 1]);
        const rotation = { x: 0, y: 0, z: 0, w: 1 };
        const scales = new Float64Array(3);
        expect(writeRigidRotation(matrix, 0, rotation, scales)).toBe(false);
        const reference = [rotation.x, rotation.y, rotation.z, rotation.w];
        const factor = 1 + 2 ** -20;
        matrix.set([2 * factor, factor, 3 * factor], 8); // Z is still exactly factor * (X + Y).
        expect(writeRigidRotation(matrix, 0, rotation, scales)).toBe(false);
        expect(scales[1]).toBeGreaterThan(0);
        expectQuat(rotation, reference);
    });

    it("keeps the singular polar fallback stable at adjacent Float32 Z scales", () => {
        const matrix = new Float32Array([1, 5, 0, 0, 5, 25, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
        const rotation = { x: 0, y: 0, z: 0, w: 1 };
        for (const height of [1.6670618224056435e-16, 1.6670619547545415e-16]) {
            matrix[10] = height;
            expect(writeRigidRotation(matrix, 0, rotation)).toBe(false);
            expectQuat(rotation, yaw(0));
        }
    });

    it("recovers a quarter turn with subnormal cofactors without inventing a reflection", () => {
        const tiny = 1e-310;
        const matrix = new Float64Array([0, 1, 0, 0, -tiny, 0, 0, 0, 0, 0, tiny, 0, 0, 0, 0, 1]);
        const rotation = { x: 0, y: 0, z: 0, w: 1 };
        const scales = new Float64Array(3);
        expect(writeRigidRotation(matrix, 0, rotation, scales)).toBe(false);
        expectQuat(rotation, [0, 0, Math.SQRT1_2, Math.SQRT1_2]);
        expect([...scales]).toEqual([1, tiny, tiny]);
        matrix[4] = tiny; // A negative geometric determinant rounds to zero for the renderer.
        expect(mat4Determinant3(matrix) < 0).toBe(false);
        expect(writeRigidRotation(matrix, 0, rotation, scales)).toBe(false);
        expect([...scales]).toEqual([1, tiny, tiny]);
    });

    it("uses an orthonormal parent orientation under non-uniform parent scale and round-trips", () => {
        const ctx = createHavokParentContext();
        const parent = node("parent", 8, 3, 0, yaw(55), 3, 0.5, 0.5);
        const child = node("child", 0.5, 0, -2, yaw(15), 1, 1, 1, parent);
        const expectedWorld = worldPosition(child);

        const pose = ctx.read(child)!;
        expect(pose[0][0]).toBeCloseTo(expectedWorld[0]!, 5);
        expect(pose[0][1]).toBeCloseTo(expectedWorld[1]!, 5);
        expect(pose[0][2]).toBeCloseTo(expectedWorld[2]!, 5);
        // 55° parent + 15° child: a naive scaled-basis decomposition gives ≈28.44° instead.
        expectQuat(pose[1], yaw(70));

        const [p, q] = [[...pose[0]], [...pose[1]]];
        const reusedPose = ctx.read(child)!;
        expect(reusedPose).toBe(pose);
        expect(reusedPose[0]).toBe(pose[0]);
        expect(reusedPose[1]).toBe(pose[1]);
        child.position.set(0, 0, 0);
        child.rotationQuaternion.set(0, 0, 0, 1);
        expect(ctx.write(child, p[0]!, p[1]!, p[2]!, q[0]!, q[1]!, q[2]!, q[3]!)).toBe("written");
        expect(child.position.x).toBeCloseTo(0.5, 5);
        expect(child.position.y).toBeCloseTo(0, 5);
        expect(child.position.z).toBeCloseTo(-2, 5);
        expectQuat(child.rotationQuaternion, yaw(15));

        const again = ctx.read(child)!;
        expect(again[0][0]).toBeCloseTo(expectedWorld[0]!, 5);
        expectQuat(again[1], yaw(70));
    });

    it("round-trips under a mirrored parent", () => {
        const ctx = createHavokParentContext();
        const root = node("root", 0, 0, 0, yaw(0), -1, 1, 1);
        const q40x: [number, number, number, number] = [Math.sin(20 * DEG), 0, 0, Math.cos(20 * DEG)];
        const child = node("child", 2, 3, 0, q40x, 1, 1, 1, root);
        const pose = ctx.read(child)!;
        expect(pose[0][0]).toBeCloseTo(-2, 5);
        expect(pose[0][1]).toBeCloseTo(3, 5);
        // Rendering the mirrored child is equivalent to a pure rotation of a mirrored mesh; the body
        // rotation must keep the world-space axes the mesh actually shows.
        const [p, q] = [[...pose[0]], [...pose[1]]];
        child.rotationQuaternion.set(0, 0, 0, 1);
        ctx.write(child, p[0]!, p[1]!, p[2]!, q[0]!, q[1]!, q[2]!, q[3]!);
        expectQuat(child.rotationQuaternion, q40x);
        expect(child.position.x).toBeCloseTo(2, 5);
    });

    it("round-trips through a nested, moved parent chain", () => {
        const ctx = createHavokParentContext();
        const a = node("a", 0, 0, 1);
        const b = node("b", 2, 3, 0, yaw(30), 2, 2, 2, a);
        const child = node("child", 0.5, 0, 0, yaw(10), 1, 1, 1, b);
        const pose = ctx.read(child)!;
        expectQuat(pose[1], yaw(40));
        const [p, q] = [[...pose[0]], [...pose[1]]];

        // Move the ancestors, then write the old world pose back: the node must stay in place in world.
        a.position.z = -4;
        b.rotationQuaternion.set(...yaw(-20));
        ctx.write(child, p[0]!, p[1]!, p[2]!, q[0]!, q[1]!, q[2]!, q[3]!);
        const world = worldPosition(child);
        expect(world[0]).toBeCloseTo(p[0]!, 5);
        expect(world[1]).toBeCloseTo(p[1]!, 5);
        expect(world[2]).toBeCloseTo(p[2]!, 5);
        expectQuat(child.rotationQuaternion, yaw(60));
    });

    it("leaves root nodes on the plain fast path", () => {
        const ctx = createHavokParentContext();
        const root = node("root", 1, 2, 3);
        expect(ctx.read(root)).toBeNull();
        expect(ctx.write(root, 0, 0, 0, 0, 0, 0, 1)).toBe("unparented");
        expect(root.position.x).toBe(1);
    });

    it("preserves the last local pose while the parent is singular, then resumes syncing", () => {
        const ctx = createHavokParentContext();
        const parent = node("parent", 0, 10, 0, yaw(0), 0, 1, 1);
        const child = node("child", 0, 2, 0, yaw(0), 1, 1, 1, parent);
        const matrix = child.worldMatrix;
        const local = [child.position.x, child.position.y, child.position.z];

        expect(ctx.write(child, 3, 12, 0, ...yaw(20))).toBe("singular");
        expect([child.position.x, child.position.y, child.position.z]).toEqual(local);
        expect(child.worldMatrix).toBe(matrix);

        parent.scaling.x = 1;
        expect(ctx.write(child, 3, 15, 0, ...yaw(20))).toBe("written");
        expect(child.position.y).toBeCloseTo(5, 5);
        expect(worldPosition(child)[1]).toBeCloseTo(15, 5);
        expectQuat(child.rotationQuaternion, yaw(20));
    });

    it("writes through a near-parallel Float32 parent whose inverse is reliable in double", () => {
        const ctx = createHavokParentContext();
        const root = node("scaled", 0, 0, 0, yaw(0), 1, 1e-7, 1);
        const halfAngle = Math.PI / 8;
        const parent = node("rotated", 0, 0, 0, [0, 0, Math.sin(halfAngle), Math.cos(halfAngle)], 1, 1, 1, root);
        const child = node("child", 0, 2, 0, yaw(20), 1, 1, 1, parent);
        expect(ctx.write(child, 1, 0, 0, ...yaw(0))).toBe("written");
        expect(ctx.read(child)![0][0]).toBeCloseTo(1);
        expect(ctx.read(child)![0][1]).toBeCloseTo(0);
        expectQuat(ctx.read(child)![1], yaw(0));
    });

    it("round-trips an ordinary body through a near-parallel but invertible Float64 parent", () => {
        const ctx = createHavokParentContext();
        const matrix = new Float64Array([1, 1, 0, 0, 1, 1 + 1e-11, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        const parent = createSceneNodeFromMatrix("parent", matrix as unknown as SceneNode["worldMatrix"]);
        const child = node("child", 0, 0, 0, yaw(0), 1, 1, 1, parent);

        expect(ctx.write(child, 2, 2 + 1e-11, 7, ...yaw(20))).toBe("written");
        expect(child.position.x).toBeCloseTo(1, 3);
        expect(child.position.y).toBeCloseTo(1, 3);
        expect(ctx.read(child)![0][0]).toBeCloseTo(2, 8);
        expect(ctx.read(child)![0][1]).toBeCloseTo(2 + 1e-11, 8);
        expect(ctx.read(child)![0][2]).toBe(7);
        expectQuat(ctx.read(child)![1], yaw(20));
    });

    it("reads a locked raw-matrix node without unlocking it, then converts it on write", () => {
        const ctx = createHavokParentContext();
        const matNode = createSceneNodeFromMatrix("m", createTranslationMat4(6, 3, 0));
        expect(matNode._localMatrixLocked).toBe(true);
        expect(ctx.read(matNode)?.[0]).toEqual([6, 3, 0]);
        expect(matNode._localMatrixLocked).toBe(true);
        expect(ctx.write(matNode, 1, 2, 3, 0, 0, 0, 1)).toBe("unparented");
        expect(matNode._localMatrixLocked).toBeFalsy();
        expect([matNode.position.x, matNode.position.y, matNode.position.z]).toEqual([6, 3, 0]);
        matNode.position.y = 1;
        expect(matNode.worldMatrix[13]).toBe(1);
    });

    it("reads a static sheared matrix node without changing its authored matrix", async () => {
        const matrix = createTranslationMat4(6, 3, 0);
        const matrixStorage = matrix as unknown as Mat4Storage;
        matrixStorage[4] = 0.5;
        matrixStorage[5] = 1;
        const matNode = createSceneNodeFromMatrix("sheared", matrix);
        const child = node("descendant", 0, 2, 0, yaw(0), 1, 1, 1, matNode);
        const expectedChildWorld = Array.from(child.worldMatrix as unknown as Mat4Storage);
        const ctx = createHavokParentContext();
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokParentedPhysics(world);

        const body = createPhysicsBody(world, matNode, PhysicsMotionType.STATIC);

        expect(body).toBeDefined();
        expect(matNode._localMatrixLocked).toBe(true);
        expect(matNode._localMatrix).toBe(matrix);
        expect(Array.from(matrixStorage)).toEqual([1, 0, 0, 0, 0.5, 1, 0, 0, 0, 0, 1, 0, 6, 3, 0, 1]);
        expect(Array.from(child.worldMatrix as unknown as Mat4Storage)).toEqual(expectedChildWorld);
        expect(() => ctx.validateWritable(matNode)).toThrow(/contains shear/);
        expect(ctx.write(matNode, 1, 2, 3, 0, 0, 0, 1)).toBe("singular");
    });

    it("reads a mirrored raw-matrix node like its equivalent TRS node and round-trips the write", () => {
        const ctx = createHavokParentContext();
        const root = node("root");
        const c = Math.cos(40 * DEG);
        const s = Math.sin(40 * DEG);
        // Rx(40°) * scale(1, -1, 1), column-major.
        const matrix = createTranslationMat4(0, 0, 0);
        (matrix as unknown as Mat4Storage).set([1, 0, 0, 0, 0, -c, -s, 0, 0, -s, c, 0, 0, 0, 0, 1]);
        const matNode = createSceneNodeFromMatrix("mirrored", matrix);
        matNode.parent = root;
        root.children.push(matNode);
        const q40x: [number, number, number, number] = [Math.sin(20 * DEG), 0, 0, Math.cos(20 * DEG)];
        const trs = node("trs", 0, 0, 0, q40x, 1, -1, 1, root);

        const pose = ctx.read(matNode)!;
        expectQuat(pose[1], q40x);
        expectQuat(ctx.read(trs)![1], q40x);

        const q = [...pose[1]];
        expect(ctx.write(matNode, 0, 0, 0, q[0]!, q[1]!, q[2]!, q[3]!)).toBe("written");
        expectQuat(matNode.rotationQuaternion, q40x);
        expect(matNode.scaling.y).toBeCloseTo(-1, 6);
    });

    it("orders bodies ancestors first and reuses the input when nothing is parented", () => {
        const ctx = createHavokParentContext();
        const a = node("a");
        const b = node("b", 0, 0, 0, yaw(0), 1, 1, 1, a);
        const c = node("c", 0, 0, 0, yaw(0), 1, 1, 1, b);
        const body = (n: SceneNode) => ({ node: n, motionType: PhysicsMotionType.DYNAMIC, _world: {} }) as PhysicsBody;
        const roots = [body(a)];
        expect(ctx.order(roots)).toBe(roots);
        const ordered = ctx.order([body(c), body(a), body(b)]);
        expect(ordered.map((x) => x.node.name)).toEqual(["a", "b", "c"]);
        ctx.releaseOrder();
        expect(ordered).toEqual([]);
    });

    it("stops ordering at a cyclic custom parent chain", () => {
        const ctx = createHavokParentContext();
        const child = node("child");
        const a = { worldMatrix: child.worldMatrix, worldMatrixVersion: 0 } as SceneNode;
        const b = { worldMatrix: child.worldMatrix, worldMatrixVersion: 0 } as SceneNode;
        a.parent = b;
        b.parent = a;
        child.parent = a;
        const bodies = [{ node: child, motionType: PhysicsMotionType.DYNAMIC, _world: {} }] as PhysicsBody[];

        expect(ctx.order(bodies)).toEqual([]);
        ctx.releaseOrder();
    });
});

/** Havok mock: float32 transform storage, transform reset on add, and an ordered call log. */
function makeFloat32Hknp(integrateAction = false) {
    const log: string[] = [];
    const stepSnapshots: { worldId: number; transforms: number[][][] }[] = [];
    const f = (v: number[]) => v.map(Math.fround);
    let next = 0;
    const hknp = {
        log,
        stepSnapshots,
        MotionType: { STATIC: 0, KINEMATIC: 1, DYNAMIC: 2 },
        HP_World_Create: () => [0, { id: next++, bodies: [] as any[] }],
        HP_World_SetGravity: () => {},
        HP_World_GetSpeedLimit: () => [0, 100, 100],
        HP_World_SetSpeedLimit: () => {},
        HP_World_Release: vi.fn(),
        HP_World_Step: (w: any, dt: number) => {
            if (integrateAction) {
                for (const b of w.bodies) {
                    if (b.actionRate) {
                        b.t = b.t.map((row: number[], i: number) => f(row.map((v, j) => v + b.actionRate[i][j] * dt)));
                    }
                }
            }
            stepSnapshots.push({
                worldId: w.id,
                transforms: w.bodies.map((b: any) => [f(b.t[0]), f(b.t[1])]),
            });
        },
        HP_World_AddBody: (w: any, b: any) => {
            log.push("add");
            w.bodies.push(b);
            b.t = [
                [0, 0, 0],
                [0, 0, 0, 1],
            ];
        },
        HP_World_RemoveBody: (w: any, b: any) => {
            log.push("remove");
            const index = w.bodies.indexOf(b);
            if (index >= 0) {
                w.bodies.splice(index, 1);
            }
        },
        HP_Body_Create: () => [
            0,
            {
                t: [
                    [0, 0, 0],
                    [0, 0, 0, 1],
                ],
                lin: [0, 0, 0],
                ang: [0, 0, 0],
            },
        ],
        HP_Body_SetMotionType: () => {},
        HP_Body_SetQTransform: (b: any, t: number[][]) => {
            log.push("set");
            if (t.some((row) => row.some((value) => !Number.isFinite(Math.fround(value))))) {
                return -2147024809;
            }
            b.t = [f(t[0]!), f(t[1]!)];
            return 0;
        },
        HP_Body_SetTargetQTransform: (b: any, t: number[][]) => {
            if (integrateAction) {
                b.actionRate = t.map((row, i) => row.map((value, j) => (Math.fround(value) - b.t[i][j]) * 60));
            } else {
                b.t = [f(t[0]!), f(t[1]!)];
            }
            return 0;
        },
        HP_Body_GetQTransform: (b: any) => [0, b.t],
        HP_Body_GetLinearVelocity: (b: any) => [0, b.lin],
        HP_Body_SetLinearVelocity: (b: any, v: number[]) => (b.lin = f(v)),
        HP_Body_GetAngularVelocity: (b: any) => [0, b.ang],
        HP_Body_SetAngularVelocity: (b: any, v: number[]) => (b.ang = f(v)),
        HP_Body_Release: () => {},
        HP_Body_SetShape: () => {},
        HP_Shape_CreateBox: () => [0, {}],
        HP_Shape_CreateCapsule: () => [0, {}],
        HP_Shape_CreateCylinder: () => [0, {}],
        HP_Shape_SetMaterial: () => {},
        HP_Shape_Release: vi.fn(),
        MaterialCombine: { MINIMUM: 0, MAXIMUM: 1, ARITHMETIC_MEAN: 2, GEOMETRIC_MEAN: 3, MULTIPLY: 4 },
        HP_World_GetCollisionEvents: vi.fn(() => [0, 0]),
        EventType: { COLLISION_STARTED: { value: 1 }, COLLISION_CONTINUED: { value: 2 }, COLLISION_FINISHED: { value: 4 } },
    };
    return hknp;
}

function makeScene(): SceneContext {
    return { _beforeRender: [], _disposables: [], fixedDeltaMs: 1000 / 60, surface: { engine: { _currentDelta: 0 } } } as unknown as SceneContext;
}

function thinCarrier(parent: SceneNode, localX: number, ...instanceXs: number[]): Mesh {
    const matrices = new Float32Array(instanceXs.length * 16);
    for (const [i, x] of instanceXs.entries()) {
        matrices.set(createTranslationMat4(x, 0, 0) as unknown as Mat4Storage, i * 16);
    }
    return Object.assign(node("carrier", localX, 0, 0, yaw(0), 1, 1, 1, parent), {
        thinInstances: { matrices, count: instanceXs.length, _version: 0 },
    }) as unknown as Mesh;
}

describe("parented bodies in a Havok world", () => {
    it("keeps the effective thin-instance world matrix at its simulated pose when a dynamic ancestor moves", async () => {
        const scene = makeScene();
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(scene, hknp);
        await enableHavokParentedPhysics(world);
        await enableHavokThinInstancePhysics(world);
        const parent = node("parent");
        const carrier = thinCarrier(parent, 0, 1);
        const thin = createPhysicsBody(world, carrier, PhysicsMotionType.DYNAMIC);
        // Register the dynamic parent last so simulation order alone would sync the carrier first.
        const parentBody = createPhysicsBody(world, parent, PhysicsMotionType.DYNAMIC);
        hknp.HP_Body_SetQTransform(parentBody._hkBody, [[10, 0, 0], yaw(0)]);

        scene._beforeRender[0]!(1000 / 60);
        expect(parent.position.x).toBe(10);
        const instance = multiplyMat4(carrier.worldMatrix, carrier.thinInstances!.matrices as unknown as Mesh["worldMatrix"]);
        expect(Array.from(instance as unknown as Mat4Storage)).toEqual(Array.from(createTranslationMat4(1, 0, 0) as unknown as Mat4Storage));
        expect(hknp.HP_Body_GetQTransform(thin._hkBody)[1][0]).toEqual([1, 0, 0]);
    });

    it("sends the same parented carrier world pose to every thin instance during ACTION", async () => {
        const scene = makeScene();
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(scene, hknp);
        await enableHavokParentedPhysics(world);
        await enableHavokThinInstancePhysics(world);
        const parent = node("parent", 12);
        const carrier = thinCarrier(parent, 1, 3, 5);
        const body = createPhysicsBody(world, carrier, PhysicsMotionType.ANIMATED);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);

        scene._beforeRender[0]!(1000 / 60);
        expect(hknp.stepSnapshots[0]!.transforms.map((pose) => pose[0])).toEqual([
            [13, 0, 0],
            [13, 0, 0],
        ]);
        parent.rotationQuaternion.set(...yaw(90));
        scene._beforeRender[0]!(1000 / 60);
        for (const [p, q] of hknp.stepSnapshots[1]!.transforms) {
            expect(p![0]).toBeCloseTo(12);
            expect(p![2]).toBeCloseTo(-1);
            expectQuat(q!, yaw(90));
        }
    });

    it("keeps a stationary mirrored carrier's ACTION target at the seeded identity-instance pose", async () => {
        const scene = makeScene();
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(scene, hknp);
        await enableHavokParentedPhysics(world);
        await enableHavokThinInstancePhysics(world);
        const parent = node("half-turn", 12, 0, 0, [0, 1, 0, 0]);
        const carrier = thinCarrier(parent, 1, 0);
        carrier.scaling.set(-1, 1, -1);
        const body = createPhysicsBody(world, carrier, PhysicsMotionType.ANIMATED);
        const seeded = hknp.HP_Body_GetQTransform(body._hkBody)[1];
        expectQuat(seeded[1], yaw(0));
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);

        scene._beforeRender[0]!(1000 / 60);
        const [position, rotation] = hknp.stepSnapshots[0]!.transforms[0]!;
        expect(position).toEqual(seeded[0]);
        expectQuat(rotation!, seeded[1]);
    });

    it("keeps scheduling frames after rejected thin ACTION, TELEPORT and dynamic write-back, then recovers", async () => {
        const frames: FrameRequestCallback[] = [];
        vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
            const engine = createNullEngine();
            Object.assign(engine, {
                canvas: {},
                format: "bgra8unorm",
                scRT: {},
                _context: { getCurrentTexture: () => ({ width: 1, height: 1, createView: () => ({}) }) },
                _device: { createCommandEncoder: () => ({ finish: () => ({}) }), queue: { submit: vi.fn() } },
            });
            const scene = createSceneContext(engine, { defaultRenderTask: false });
            scene.fixedDeltaMs = 1000 / 60;
            await registerScene(scene);
            vi.spyOn(scene, "_record").mockReturnValue(0);
            const hknp = makeFloat32Hknp(true);
            const targets = vi.spyOn(hknp, "HP_Body_SetTargetQTransform");
            const world = createHavokWorld(scene, hknp);
            await enableHavokThinInstancePhysics(world);
            const parent = node("mirrored scale", 0, 0, 0, yaw(0), 1, -0.01, 1);
            const animated = thinCarrier(parent, 0, 0, 2);
            const dynamic = thinCarrier(parent, 0, 0);
            for (const carrier of [animated, dynamic]) {
                carrier.rotationQuaternion.set(0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8));
            }
            const body = createPhysicsBody(world, animated, PhysicsMotionType.ANIMATED);
            const simulated = createPhysicsBody(world, dynamic, PhysicsMotionType.DYNAMIC);
            const ordinary = node("ordinary");
            createPhysicsBody(world, ordinary, PhysicsMotionType.ANIMATED);
            setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
            parent.position.x = 0.1;
            animated.rotationQuaternion.set(0, 0, Math.sin(Math.PI / 6), Math.cos(Math.PI / 6));

            const started = startEngine(engine);
            const frame = (time: number) => {
                expect(frames).toHaveLength(1);
                frames.shift()!(time);
                expect(frames).toHaveLength(1);
            };
            frame(1);
            await started;
            expect(targets).toHaveBeenCalledTimes(2);
            const previousPoses = hknp.stepSnapshots[0]!.transforms.slice(0, 2);
            expect(previousPoses[0]![0]![0]).toBeCloseTo(0.1);
            expect(body._hkBody.actionRate[1]).not.toEqual([0, 0, 0, 0]);
            const previousMatrices = dynamic.thinInstances!.matrices.slice();

            parent.scaling.y = -1e-7;
            setPhysicsBodyPrestepType(body, PhysicsPrestepType.TELEPORT);
            ordinary.position.x = 2;
            hknp.HP_Body_SetQTransform(simulated._hkBody, [
                [5, 0, 0],
                [0, 0, 0, 1],
            ]);
            frame(17);
            ordinary.position.x = 3;
            frame(33);
            ordinary.position.x = 4;
            frame(49);
            expect(targets).toHaveBeenCalledTimes(8);
            expect(dynamic.thinInstances!.matrices).toEqual(previousMatrices);
            expect(warn).toHaveBeenCalledTimes(2); // one episode for each rejected carrier
            for (const [i, x] of [2, 3, 4].entries()) {
                const transforms = hknp.stepSnapshots[i + 1]!.transforms;
                expect(transforms.slice(0, 2)).toEqual(previousPoses);
                expect(transforms.at(-1)![0]![0]).toBe(x);
            }

            parent.scaling.y = -0.01;
            setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
            frame(65);
            expect(targets).toHaveBeenCalledTimes(10);
            expect(hknp.stepSnapshots[4]!.transforms.slice(0, 2)).toEqual(previousPoses);
            expect(Math.hypot(...body._hkBody.actionRate.flat())).toBe(0);
            const effective = multiplyMat4(dynamic.worldMatrix, dynamic.thinInstances!.matrices as unknown as SceneNode["worldMatrix"]);
            expect(effective[12]).toBeCloseTo(5);

            parent.scaling.y = -1e-7;
            frame(81);
            expect(warn).toHaveBeenCalledTimes(4);
        } finally {
            warn.mockRestore();
            vi.unstubAllGlobals();
        }
    });

    it.each([PhysicsPrestepType.ACTION, PhysicsPrestepType.TELEPORT])("holds animated thin bodies when Havok rejects prestep %s", async (prestep) => {
        const scene = makeScene();
        const require = createRequire(resolve("lab/package.json"));
        const HavokPhysics = require("@babylonjs/havok") as (options: { wasmBinary: Uint8Array }) => Promise<any>;
        const hknp = await HavokPhysics({ wasmBinary: readFileSync(resolve("lab/public/HavokPhysics.wasm")) });
        const world = createHavokWorld(scene, hknp, { x: 0, y: 0, z: 0 });
        await enableHavokThinInstancePhysics(world);
        const carrier = thinCarrier(node("parent"), 0, 0);
        const body = createPhysicsBody(world, carrier, PhysicsMotionType.ANIMATED);
        const shape = createPhysicsShape(world, { type: PhysicsShapeType.BOX, parameters: { extents: { x: 1, y: 1, z: 1 } } });
        setPhysicsBodyShape(world, body, shape);
        const step = () => scene._beforeRender[0]!(1000 / 60);
        const nativePose = () => hknp.HP_Body_GetQTransform(body._hkBody)[1] as [number[], number[]];
        const speed = () => Math.hypot(...hknp.HP_Body_GetLinearVelocity(body._hkBody)[1]);
        const angularSpeed = () => Math.hypot(...hknp.HP_Body_GetAngularVelocity(body._hkBody)[1]);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
        carrier.position.x = 1;
        carrier.rotationQuaternion.set(...yaw(20));
        step();
        const previous = nativePose();
        expect(previous[0][0]).toBeCloseTo(1);
        expect(speed()).toBeGreaterThan(0);
        expect(angularSpeed()).toBeGreaterThan(0);

        setPhysicsBodyPrestepType(body, prestep);
        const submit = vi.spyOn(hknp, prestep === PhysicsPrestepType.ACTION ? "HP_Body_SetTargetQTransform" : "HP_Body_SetQTransform");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            carrier.position.x = 2;
            carrier.rotationQuaternion.set(...yaw(40));
            const reject = () => {
                submit.mockReturnValueOnce(hknp.Result.RESULT_INVALIDARGS);
                step();
            };
            reject();
            reject();
            expect(nativePose()[0]).toEqual(previous[0]);
            expectQuat(nativePose()[1], previous[1]);
            expect(speed()).toBeCloseTo(0);
            expect(angularSpeed()).toBeCloseTo(0);
            expect(warn).toHaveBeenCalledOnce();
            step();
            expect(nativePose()[0][0]).toBeCloseTo(2);
            reject();
            expect(warn).toHaveBeenCalledTimes(2);
        } finally {
            warn.mockRestore();
            releasePhysicsShape(world, shape);
            disposePhysics(world);
        }
    });

    it.each([
        ["rotated", () => node("parent", 0, 0, 0, yaw(30)), 60],
        ["nonuniform", () => node("parent", 0, 0, 0, yaw(30), 4, 1, 1), 60],
        ["mirrored", () => node("parent", 0, 0, 0, yaw(30), -4, 1, 1), 60],
        ["nested", () => node("parent", 0, 0, 0, yaw(37), 0.6, 2, 1.3, node("grandparent", 0, 0, 0, yaw(30), 4, 1, 2)), 60],
        ["far Float64", () => node("parent", 5_000_000, 0, 0, yaw(30)), 5_000_001],
    ] as const)("writes accurate world positions through a %s parent", async (kind, createParent, x) => {
        const scene = makeScene();
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(scene, hknp);
        await enableHavokParentedPhysics(world);
        const far = kind === "far Float64";
        if (far) {
            _setHpmAllocator(allocateF64Mat4);
        }
        try {
            const child = node("child", 0, 0, 0, yaw(0), 1, 1, 1, createParent());
            const body = createPhysicsBody(world, child, PhysicsMotionType.DYNAMIC);
            const expectPose = () => {
                const [actualX, y, z] = worldPosition(child) as [number, number, number];
                expect(Math.hypot(actualX - x, y, z)).toBeLessThan(far ? 1e-8 : 1e-5);
                expect(hknp.HP_Body_GetQTransform(body._hkBody)[1][0]).toEqual([x, 0, 0]);
            };

            setPhysicsBodyTransform(world, body, { x, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 });
            expectPose();
            child.position.set(0, 0, 0);
            scene._beforeRender[0]!(1000 / 60);
            expectPose();
        } finally {
            if (far) {
                _resetMatrixAllocatorForTests();
            }
        }
    });

    it("rejects an explicit pose that loses world position to Float32 cancellation before touching Havok", async () => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokParentedPhysics(world);
        const parent = createSceneNodeFromMatrix("parent", new Float32Array([1, 0, 0, 0, 1, 2 ** -25, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) as unknown as SceneNode["worldMatrix"]);
        const child = node("child", 2, 0, 0, yaw(0), 1, 1, 1, parent);
        const body = createPhysicsBody(world, child, PhysicsMotionType.STATIC);
        const previous = hknp.HP_Body_GetQTransform(body._hkBody)[1];
        const nativeWrite = vi.spyOn(hknp, "HP_Body_SetQTransform");

        expect(() => setPhysicsBodyTransform(world, body, { x: 1, y: 1, z: 0 }, { x: 0, y: 0, z: 0, w: 1 })).toThrow("local pose is not representable");
        expect(nativeWrite).not.toHaveBeenCalled();
        expect(hknp.HP_Body_GetQTransform(body._hkBody)[1]).toEqual(previous);
        expect(worldPosition(child)).toEqual([2, 0, 0]);
    });

    it("accepts a cancelling translation when the lazy local TRS uses Float64 but world storage uses Float32", async () => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokParentedPhysics(world);
        const parent = createSceneNodeFromMatrix("parent", new Float32Array([1, 0, 0, 0, 1, 2 ** -25, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) as unknown as SceneNode["worldMatrix"]);
        const child = node("child", 2, 0, 0, yaw(0), 1, 1, 1, parent);
        _setHpmAllocator(allocateF64Mat4);
        try {
            const body = createPhysicsBody(world, child, PhysicsMotionType.STATIC);
            expect((child.worldMatrix as unknown as Mat4Storage).BYTES_PER_ELEMENT).toBe(4);
            setPhysicsBodyTransform(world, body, { x: 1, y: 1, z: 0 }, { x: 0, y: 0, z: 0, w: 1 });
            expect(hknp.HP_Body_GetQTransform(body._hkBody)[1][0]).toEqual([1, 1, 0]);
            expect(worldPosition(child)).toEqual([1, 1, 0]);
        } finally {
            _resetMatrixAllocatorForTests();
        }
    });

    it("keeps the previous dynamic write-back through Float32 cancellation and re-arms after recovery", async () => {
        const hknp = makeFloat32Hknp();
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        await enableHavokParentedPhysics(world);
        const parent = createSceneNodeFromMatrix("parent", new Float32Array([1, 0, 0, 0, 1, 2 ** -25, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) as unknown as SceneNode["worldMatrix"]);
        const child = node("child", 2, 0, 0, yaw(0), 1, 1, 1, parent);
        const body = createPhysicsBody(world, child, PhysicsMotionType.DYNAMIC);
        const simulate = (x: number) => {
            hknp.HP_Body_SetQTransform(body._hkBody, [[x, 1, 0], yaw(0)]);
            scene._beforeRender[0]!(1000 / 60);
        };
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            simulate(1);
            simulate(1);
            expect(worldPosition(child)).toEqual([2, 0, 0]);
            expect(warn).toHaveBeenCalledOnce();
            simulate(2);
            expect(worldPosition(child)).toEqual([2, 1, 0]);
            simulate(1);
            expect(worldPosition(child)).toEqual([2, 1, 0]);
            expect(warn).toHaveBeenCalledTimes(2);
        } finally {
            warn.mockRestore();
        }
    });

    it("matches the renderer's negative determinant for adjacent Float32 parent bases without rotating discontinuously", () => {
        const ctx = createHavokParentContext();
        const child = node("child");
        const rotations = [2.7755573961267688e-17, 2.7755575615628914e-17].map((t) => {
            const matrix = new Float32Array([1, 1, t, 0, 1, 2, 1, 0, 5, 6, 1, 0, 0, 0, 0, 1]);
            child.parent = createSceneNodeFromMatrix("parent", matrix as unknown as SceneNode["worldMatrix"]);
            expect(mat4Determinant3(child.parent.worldMatrix)).toBeLessThan(0);
            const rotation = { x: 0, y: 0, z: 0, w: 1 };
            const scales = new Float64Array(3);
            expect(writeRigidRotation(child.parent.worldMatrix, 0, rotation, scales)).toBe(true);
            expect(scales[1]).toBeLessThan(0);
            return ctx.read(child)![1].slice();
        });
        expect(rotationDistance(rotations[0]!, rotations[1]!)).toBeLessThan(0.001);
    });

    it("keeps ordinary ACTION targets mirrored across the former Float32 inverse cutoff", async () => {
        const scene = makeScene();
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(scene, hknp);
        await enableHavokParentedPhysics(world);
        const parent = (t: number) =>
            createSceneNodeFromMatrix("parent", new Float32Array([1, 0, 0, 0, 1, -t, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) as unknown as SceneNode["worldMatrix"]);
        const child = node("animated", 0, 0, 0, yaw(0), 1, 1, 1, parent(8e-6));
        setPhysicsBodyPrestepType(createPhysicsBody(world, child, PhysicsMotionType.ANIMATED), PhysicsPrestepType.ACTION);
        scene._beforeRender[0]!(1000 / 60);
        child.parent = parent(7e-6);
        scene._beforeRender[0]!(1000 / 60);
        const [above, below] = hknp.stepSnapshots.map(({ transforms }) => transforms[0]![1]!);
        expect(above![2]).toBeGreaterThan(0.38);
        expect(rotationDistance(above!, below!)).toBeLessThan(0.001);
    });

    it("teleports an ordinary static body atomically through an invertible parent and rejects an unsafe inverse", async () => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokParentedPhysics(world);
        const parent = (t: number) =>
            createSceneNodeFromMatrix("parent", new Float32Array([1, 0, 0, 0, 1, t, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) as unknown as SceneNode["worldMatrix"]);
        const child = node("static", 0, 0, 0, yaw(0), 1, 1, 1, parent(1e-6));
        const body = createPhysicsBody(world, child, PhysicsMotionType.STATIC);
        const [x, y, z, w] = yaw(20);
        const rotation = { x, y, z, w };
        setPhysicsBodyTransform(world, body, { x: 4, y: 0, z: 7 }, rotation);
        const [acceptedPosition, acceptedRotation] = hknp.HP_Body_GetQTransform(body._hkBody)[1];
        expect(worldPosition(child)).toEqual(acceptedPosition);
        expectQuat(world._parent!.read(child)![1], acceptedRotation);
        expect(child.position.x).toBeCloseTo(4);

        expect(() => setPhysicsBodyTransform(world, body, { x: 0, y: 1e34, z: 0 }, rotation)).toThrow("local pose is not representable");
        child.parent = parent(1e-15);
        const before = [child.position.x, child.position.y, child.position.z];
        const localRotation = child.rotationQuaternion;
        const beforeRotation = [localRotation.x, localRotation.y, localRotation.z, localRotation.w];
        const beforeWorld = worldPosition(child);
        expect(beforeWorld).toEqual(acceptedPosition);
        expect(() => setPhysicsBodyTransform(world, body, { x: 12, y: 3, z: 8 }, { x: 0, y: 0, z: 0, w: 1 })).toThrow("parent transform is singular");
        expect(hknp.HP_Body_GetQTransform(body._hkBody)[1]).toEqual([acceptedPosition, acceptedRotation]);
        expect([child.position.x, child.position.y, child.position.z]).toEqual(before);
        expectQuat(child.rotationQuaternion, beforeRotation);
        expect(worldPosition(child)).toEqual(beforeWorld);
    });

    it("rejects native Float32 overflow and Havok errors without changing the parented node", async () => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokParentedPhysics(world);
        const child = node("child", 2, 3, 4, yaw(10), 1, 1, 1, node("scaled parent", 0, 0, 0, yaw(0), 10));
        const body = createPhysicsBody(world, child, PhysicsMotionType.STATIC);
        const write = vi.spyOn(hknp, "HP_Body_SetQTransform");
        const before = Array.from(child.worldMatrix);
        const native = hknp.HP_Body_GetQTransform(body._hkBody)[1];
        const rotation = { x: 0, y: 0, z: 0, w: 1 };
        expect(() => setPhysicsBodyTransform(world, body, { x: 1e39, y: 0, z: 0 }, rotation)).toThrow("native pose is not representable");
        expect(() => setPhysicsBodyTransform(world, body, { x: 10, y: 0, z: 0 }, { ...rotation, y: 1e39 })).toThrow("native pose is not representable");
        expect(() => setPhysicsBodyTransform(world, body, { x: 10, y: 0, z: 0 }, { x: 0, y: 0.35355339, z: 0, w: 0.85355339 })).toThrow("unit quaternion");
        expect(write).not.toHaveBeenCalled();

        write.mockReturnValueOnce(-2147024809);
        expect(() => setPhysicsBodyTransform(world, body, { x: 10, y: 0, z: 0 }, rotation)).toThrow("Havok rejected the teleport");
        expect(hknp.HP_Body_GetQTransform(body._hkBody)[1]).toEqual(native);
        expect(Array.from(child.worldMatrix)).toEqual(before);
    });

    it("rejects non-unit thin teleports and rolls back earlier instances if a later native write fails", async () => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokParentedPhysics(world);
        await enableHavokThinInstancePhysics(world);
        const mesh = thinCarrier(node("parent"), 0, 0, 1, 2);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.STATIC);
        const handles = world._hkWorld.bodies;
        const nativePoses = () => handles.map((handle: unknown) => hknp.HP_Body_GetQTransform(handle)[1]);
        const matrices = mesh.thinInstances!.matrices;
        const before = matrices.slice();
        const previous = nativePoses();
        const setTransform = hknp.HP_Body_SetQTransform;
        const write = vi.spyOn(hknp, "HP_Body_SetQTransform");
        const position = { x: 5, y: 0, z: 0 };
        expect(() => setPhysicsBodyTransform(world, body, position, { x: 0, y: 0.35355339, z: 0, w: 0.85355339 })).toThrow("unit quaternion");
        expect(write).not.toHaveBeenCalled();
        expect(nativePoses()).toEqual(previous);
        expect(matrices).toEqual(before);

        write.mockImplementationOnce(setTransform).mockReturnValueOnce(-2147024809);
        const rotation = { x: 0, y: 0, z: 0, w: 1 };
        expect(() => setPhysicsBodyTransform(world, body, position, rotation)).toThrow(/Havok rejected the teleport.*-2147024809/);
        expect(write.mock.calls.map(([handle]) => handle)).toEqual([handles[0], handles[1], handles[0]]);
        expect(nativePoses()).toEqual(previous);
        expect(matrices).toEqual(before);

        setPhysicsBodyTransform(world, body, position, rotation);
        expect(nativePoses().map((pose: number[][]) => pose[0]![0])).toEqual([5, 5, 5]);
        expect([matrices[12], matrices[28], matrices[44]]).toEqual([5, 5, 5]);
    });

    it("rejects cancellation-prone Float32 thin carriers and keeps ordinary reads continuous", async () => {
        const scene = makeScene();
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(scene, hknp);
        await enableHavokParentedPhysics(world);
        await enableHavokThinInstancePhysics(world);
        const rawParent = (a: number) =>
            // Both have exact determinant 2^-30, despite nearly parallel columns.
            createSceneNodeFromMatrix(
                "raw parent",
                new Float32Array([a, a, 1 - 2 * a, 0, a + 1, a, -2 * a, 0, a, a + 1, -2 * a, 0, 0, 0, 0, 1024].map((x) => x / 1024)) as unknown as Mesh["worldMatrix"]
            );
        const carrier = thinCarrier(rawParent(131099), 0, 0);
        const child = node("ordinary child", 0, 0, 0, yaw(0), 1, 1, 1, carrier);
        expect(() => createPhysicsBody(world, carrier, PhysicsMotionType.ANIMATED)).toThrow("nonsingular carrier world transform");
        const ordinary = createPhysicsBody(world, child, PhysicsMotionType.ANIMATED);
        setPhysicsBodyPrestepType(ordinary, PhysicsPrestepType.ACTION);
        // Proper polar factor from an independent SVD of the first basis; the second changes by < 1e-6°.
        const expected = [-0.85355313, -0.35355403, 0.14644507, 0.35355403];
        expectQuat(hknp.HP_Body_GetQTransform(ordinary._hkBody)[1][1], expected, 5);
        scene._beforeRender[0]!(1000 / 60);
        carrier.parent = rawParent(131100);
        scene._beforeRender[0]!(1000 / 60);
        for (const { transforms } of hknp.stepSnapshots) {
            expect(transforms).toHaveLength(1);
            expectQuat(transforms[0]![1]!, expected, 5);
        }
    });

    it.each([4, -4])("keeps thin ACTION rotations continuous through shear from parent X scale %s", async (scaleX) => {
        const scene = makeScene();
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(scene, hknp);
        await enableHavokParentedPhysics(world);
        await enableHavokThinInstancePhysics(world);
        const parent = node("parent", 0, 0, 0, yaw(0), scaleX);
        const carrier = thinCarrier(parent, 1, 0, 3);
        const rotateCarrier = (deg: number) => carrier.rotationQuaternion.set(0, 0, Math.sin((deg * DEG) / 2), Math.cos((deg * DEG) / 2));
        rotateCarrier(110);
        const body = createPhysicsBody(world, carrier, PhysicsMotionType.ANIMATED);
        const seeded = hknp.HP_Body_GetQTransform(body._hkBody)[1];
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);

        let previousRotation: number[] | undefined;
        const steps: number[] = [];
        for (let angle = 110; angle <= 120; angle++) {
            rotateCarrier(angle);
            scene._beforeRender[0]!(1000 / 60);
            const [[position, rotation], [otherPosition, otherRotation]] = hknp.stepSnapshots.at(-1)!.transforms as [[number[], number[]], [number[], number[]]];
            expect(otherPosition).toEqual(position);
            expectQuat(otherRotation, rotation);
            if (previousRotation) {
                steps.push(rotationDistance(rotation, previousRotation));
            } else {
                expect(position).toEqual(seeded[0]);
                expectQuat(rotation, seeded[1]);
            }
            previousRotation = rotation;
        }
        const peakStep = Math.max(...steps);
        const angleBeforePeak = 110 + steps.indexOf(peakStep);
        expect(peakStep, `native ACTION rotation changed ${peakStep.toFixed(2)}° from ${angleBeforePeak}° to ${angleBeforePeak + 1}°`).toBeLessThan(3);
        expect(Math.min(...steps)).toBeGreaterThan(0.5);
        // The polar factor of a positive diagonal scale times a rotation recovers that rotation.
        // A negative X scale adds the X reflection on the left and the canonical Y reflection on the right.
        const halfAngle = ((scaleX < 0 ? 180 - 120 : 120) * DEG) / 2;
        expectQuat(previousRotation!, [0, 0, Math.sin(halfAngle), Math.cos(halfAngle)]);
    });

    it.each([
        ["thin", 1, 0.01, 1, 45],
        ["thin", 1, -0.01, 1, 45],
        ["ordinary", 1, 0.01, 1, 45],
        ["ordinary", 1, -0.01, 1, 45],
        ["thin", 3.7, 0.0004, 0.23, 32],
        ["thin", 0.64, -0.00002, 2.3, 118],
    ] as const)("keeps consecutive %s ACTION targets stable at parent scale (%s, %s, %s), carrier Z %s°", async (kind, sx, sy, sz, zAngle) => {
        const scene = makeScene();
        const hknp = makeFloat32Hknp();
        const targets = vi.spyOn(hknp, "HP_Body_SetTargetQTransform");
        const world = createHavokWorld(scene, hknp);
        await enableHavokParentedPhysics(world);
        const parent = node("scaled parent", 0, 0, 0, yaw(0), sx, sy, sz);
        const carrier = kind === "thin" ? thinCarrier(parent, 0, 0) : node("carrier", 0, 0, 0, yaw(0), 1, 1, 1, parent);
        if (kind === "thin") {
            await enableHavokThinInstancePhysics(world);
        }
        const bodyNode = kind === "thin" ? carrier : node("child", 0, 0, 0, yaw(0), 1, 1, 1, carrier);
        const cz = Math.cos((zAngle * DEG) / 2);
        const szRot = Math.sin((zAngle * DEG) / 2);
        carrier.rotationQuaternion.set(0, 0, szRot, cz);
        const body = createPhysicsBody(world, bodyNode, PhysicsMotionType.ANIMATED);
        const seeded = hknp.HP_Body_GetQTransform(body._hkBody)[1][1];
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
        const rotations: number[][] = [];
        for (let step = 0; step <= 20; step++) {
            const cx = Math.cos((step * 0.1 * DEG) / 2);
            const sxRot = Math.sin((step * 0.1 * DEG) / 2);
            // Rz(zAngle) * Rx(step * 0.1°) below the non-uniformly scaled ancestor.
            carrier.rotationQuaternion.set(cz * sxRot, szRot * sxRot, szRot * cx, cz * cx);
            scene._beforeRender[0]!(1000 / 60);
            rotations.push(hknp.stepSnapshots.at(-1)!.transforms[0]![1]!);
        }
        expect(targets).toHaveBeenCalledTimes(21);
        expectQuat(rotations[0]!, seeded);
        const peakStep = Math.max(...rotations.slice(1).map((rotation, i) => rotationDistance(rotation, rotations[i]!)));
        const drift = rotationDistance(rotations[0]!, rotations[8]!);
        expect(peakStep, `peak step ${peakStep.toFixed(2)}°, 0° to 0.8° drift ${drift.toFixed(2)}°`).toBeLessThan(2);
        expect(drift).toBeCloseTo(0.8, 4);
    });

    it("keeps the thin ACTION orientation unchanged across the old Z scale cutoff", async () => {
        const scene = makeScene();
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(scene, hknp);
        await enableHavokParentedPhysics(world);
        await enableHavokThinInstancePhysics(world);
        const carrier = thinCarrier(node("parent", 0, 0, 0, yaw(0), 4), 0, 0);
        const halfAngle = (115 * DEG) / 2;
        carrier.rotationQuaternion.set(0, 0, Math.sin(halfAngle), Math.cos(halfAngle));
        carrier.scaling.set(1, 1, 1.01e-8);
        const body = createPhysicsBody(world, carrier, PhysicsMotionType.ANIMATED);
        const seeded = hknp.HP_Body_GetQTransform(body._hkBody)[1][1];
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);

        scene._beforeRender[0]!(1000 / 60);
        const above = hknp.stepSnapshots[0]!.transforms[0]![1]!;
        expectQuat(above, seeded);
        carrier.scaling.set(1, 1, 0.99e-8);
        scene._beforeRender[0]!(1000 / 60);
        const below = hknp.stepSnapshots[1]!.transforms[0]![1]!;
        expectQuat(below, above);
    });

    it("seeds Havok with the world pose and writes back the local pose", async () => {
        const hknp = makeFloat32Hknp();
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        await enableHavokParentedPhysics(world);
        const parent = node("parent", 8, 3, 0, yaw(55), 3, 0.5, 0.5);
        const child = node("child", 0.5, 0, -2, yaw(15), 1, 1, 1, parent);
        const body = createPhysicsBody(world, child, PhysicsMotionType.DYNAMIC);
        const t = (body._hkBody as { t: number[][] }).t;
        const expected = worldPosition(child);
        expect(t[0]![0]).toBeCloseTo(expected[0]!, 5);
        expectQuat(t[1]!, yaw(70));

        setPhysicsBodyTransform(world, body, { x: 8, y: 1, z: 0 }, { x: 0, y: 0, z: 0, w: 1 });
        expect(worldPosition(child)[1]).toBeCloseTo(1, 5);
        expectQuat(child.rotationQuaternion, yaw(-55));
    });

    it("syncs a child created before its dynamic parent without changing the child's world pose", async () => {
        const hknp = makeFloat32Hknp();
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        await enableHavokParentedPhysics(world);
        const parent = node("parent");
        const child = node("child", 1, 0, 0, yaw(0), 1, 1, 1, parent);
        const childBody = createPhysicsBody(world, child, PhysicsMotionType.DYNAMIC);
        const parentBody = createPhysicsBody(world, parent, PhysicsMotionType.DYNAMIC);

        // The parent moves in Havok while the child retains its own world-space body pose.
        const parentTransform = (parentBody._hkBody as { t: number[][] }).t;
        parentTransform[0]![0] = 10;

        for (const beforeRender of [...scene._beforeRender]) {
            beforeRender(1000 / 60);
        }

        expect(parent.position.x).toBeCloseTo(10, 5);
        expect(child.position.x).toBeCloseTo(-9, 5);
        expect(worldPosition(child)[0]).toBeCloseTo(1, 5);
        expect((childBody._hkBody as { t: number[][] }).t[0]![0]).toBeCloseTo(1, 5);
    });

    it("teleports across floating-origin regions without losing float32 precision", async () => {
        const hknp = makeFloat32Hknp();
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        await enableHavokFloatingOrigin(world, 1000);
        await enableHavokParentedPhysics(world);
        const far = node("far", 5_000_000, 0, 0);
        createPhysicsBody(world, far, PhysicsMotionType.STATIC);
        const moving = node("moving");
        const body = createPhysicsBody(world, moving, PhysicsMotionType.DYNAMIC);
        const hk = body._hkBody as { t: number[][]; lin: number[]; ang: number[] };
        hk.lin = [1, 2, 3];
        hk.ang = [0, 0.5, 0];
        hknp.log.length = 0;

        setPhysicsBodyTransform(world, body, { x: 5_000_000.125, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 });

        expect(body._region!.origin.x).toBe(5_000_000);
        expect(hk.t[0]![0]).toBe(0.125);
        expect(hknp.log).toEqual(["remove", "add", "set"]);
        expect(hk.lin).toEqual([1, 2, 3]);
        expect(hk.ang).toEqual([0, 0.5, 0]);

        moving.position.x = -100;
        for (const beforeRender of [...scene._beforeRender]) {
            beforeRender(1000 / 60);
        }

        expect(moving.position.x).toBe(5_000_000.125);
    });

    it.each([false, true])("restores the original region and reports a rejected cross-region teleport (rollback rejected: %s)", async (rollbackRejected) => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokFloatingOrigin(world, 1000);
        await enableHavokParentedPhysics(world);
        const child = node("child", 2, 0, 0, yaw(10), 1, 1, 1, node("parent", 1));
        const body = createPhysicsBody(world, child, PhysicsMotionType.STATIC);
        const region = body._region!;
        const before = Array.from(child.worldMatrix);
        const native = hknp.HP_Body_GetQTransform(body._hkBody)[1];
        const write = vi.spyOn(hknp, "HP_Body_SetQTransform");
        const target = { x: 5_000_000, y: 0, z: 0 };
        const rotation = { x: 0, y: 0, z: 0, w: 1 };
        hknp.log.length = 0;
        expect(() => setPhysicsBodyTransform(world, body, target, { ...rotation, y: 1e39 })).toThrow("native pose is not representable");
        expect(hknp.log).toEqual([]);
        expect(world._fo!.regions).toEqual([region]);

        write.mockReturnValueOnce(-2147024809);
        if (rollbackRejected) {
            write.mockReturnValueOnce(-2147024809);
        }
        expect(() => setPhysicsBodyTransform(world, body, target, rotation)).toThrow(
            rollbackRejected ? "could not restore its previous native pose" : 'Havok rejected the teleport for "child" (result -2147024809).'
        );
        expect(Array.from(child.worldMatrix)).toEqual(before);
        expect(body._region).toBe(region);
        expect(world._fo!.regions).toEqual([region]);
        expect(hknp.HP_Body_GetQTransform(body._hkBody)[1]).toEqual(rollbackRejected ? [[0, 0, 0], yaw(0)] : native);
        expect(region._world.bodies).toEqual([body._hkBody]);
        expect(hknp.HP_World_Release).toHaveBeenCalledOnce();
    });

    it.each(["single world", "same region", "different region"])("holds a moving animated body on ACTION to rejected TELEPORT (%s)", async (destination) => {
        const hknp = makeFloat32Hknp(true);
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        if (destination !== "single world") {
            await enableHavokFloatingOrigin(world, 1000);
        }
        await enableHavokParentedPhysics(world);
        const child = node("child", 0, 0, 0, yaw(0), 1, 1, 1, node("parent"));
        const body = createPhysicsBody(world, child, PhysicsMotionType.ANIMATED);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
        child.position.x = 1;
        child.rotationQuaternion.set(...yaw(20));
        scene._beforeRender[0]!(1000 / 60);
        const previous = hknp.HP_Body_GetQTransform(body._hkBody)[1];
        const region = body._region;
        expect(previous[0][0]).toBe(1);
        expect(body._hkBody.actionRate[1]).not.toEqual([0, 0, 0, 0]);

        setPhysicsBodyPrestepType(body, PhysicsPrestepType.TELEPORT);
        child.position.x = destination === "different region" ? 5000 : 2;
        vi.spyOn(hknp, "HP_Body_SetQTransform").mockReturnValueOnce(-2147024809);
        scene._beforeRender[0]!(1000 / 60);
        expect(hknp.HP_Body_GetQTransform(body._hkBody)[1]).toEqual(previous);
        expect(body._region).toBe(region);
        if (region) {
            expect(world._fo!.regions).toEqual([region]);
        }
        const target = vi.spyOn(hknp, "HP_Body_SetTargetQTransform");
        scene._beforeRender[0]!(1000 / 60);
        expect(target).not.toHaveBeenCalled();
        expect(body._region ? body._region.origin.x + hknp.HP_Body_GetQTransform(body._hkBody)[1][0][0] : hknp.HP_Body_GetQTransform(body._hkBody)[1][0][0]).toBe(child.position.x);
    });

    it.each(["single world", "same region", "different region"])("clears the animated ACTION drive only on the first successful TELEPORT (%s)", async (destination) => {
        const hknp = makeFloat32Hknp(true);
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        const floatingOrigin = destination !== "single world";
        if (floatingOrigin) {
            await enableHavokFloatingOrigin(world, 1000);
        }
        await enableHavokParentedPhysics(world);
        const child = node("child", 0, 0, 0, yaw(0), 1, 1, 1, node("parent"));
        const body = createPhysicsBody(world, child, PhysicsMotionType.ANIMATED);
        const step = () => scene._beforeRender[0]!(1000 / 60);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
        child.position.x = 1;
        child.rotationQuaternion.set(...yaw(20));
        step();
        expect(Math.hypot(...body._hkBody.actionRate.flat())).toBeGreaterThan(0);

        const target = vi.spyOn(hknp, "HP_Body_SetTargetQTransform");
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.TELEPORT);
        child.position.x = destination === "different region" ? 5000 : 2;
        step();
        expect(target).toHaveBeenCalledOnce();
        expect(Math.hypot(...body._hkBody.actionRate.flat())).toBe(0);
        expect((body._region?.origin.x ?? 0) + body._hkBody.t[0][0]).toBe(child.position.x);

        const getPose = vi.spyOn(hknp, "HP_Body_GetQTransform");
        child.position.x++;
        step();
        expect(target).toHaveBeenCalledOnce();
        // Floating origin still reads the pose once for its usual drift/migration check.
        expect(getPose).toHaveBeenCalledTimes(floatingOrigin ? 1 : 0);
        expect((body._region?.origin.x ?? 0) + body._hkBody.t[0][0]).toBe(child.position.x);
    });

    it.each([false, true])("clears retained ordinary ACTION state on removal and disposal (floating origin: %s)", async (floatingOrigin) => {
        const scene = makeScene();
        const world = createHavokWorld(scene, makeFloat32Hknp(true));
        if (floatingOrigin) {
            await enableHavokFloatingOrigin(world, 1000);
        }
        await enableHavokParentedPhysics(world);
        const parent = node("parent");
        const removed = createPhysicsBody(world, node("removed", 0, 0, 0, yaw(0), 1, 1, 1, parent), PhysicsMotionType.ANIMATED);
        const disposed = createPhysicsBody(world, node("disposed", 5000, 0, 0, yaw(0), 1, 1, 1, parent), PhysicsMotionType.ANIMATED);
        setPhysicsBodyPrestepType(removed, PhysicsPrestepType.ACTION);
        setPhysicsBodyPrestepType(disposed, PhysicsPrestepType.ACTION);
        scene._beforeRender[0]!(1000 / 60);
        expect(removed._actionVelocityPending).toBe(true);
        expect(disposed._actionVelocityPending).toBe(true);

        removePhysicsBody(world, removed);
        expect(removed._actionVelocityPending).toBeUndefined();
        expect(disposed._actionVelocityPending).toBe(true);

        disposePhysics(world);
        expect(disposed._actionVelocityPending).toBeUndefined();
    });

    it.each(["thin", "ordinary parented", "floating origin"])("retires the ACTION drive when the %s body changes motion type", async (kind) => {
        const require = createRequire(resolve("lab/package.json"));
        const HavokPhysics = require("@babylonjs/havok") as (options: { wasmBinary: Uint8Array }) => Promise<any>;
        const hknp = await HavokPhysics({ wasmBinary: readFileSync(resolve("lab/public/HavokPhysics.wasm")) });
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp, { x: 0, y: 0, z: 0 });
        await enableHavokParentedPhysics(world);
        if (kind === "floating origin") {
            await enableHavokFloatingOrigin(world, 1000);
        } else if (kind === "thin") {
            await enableHavokThinInstancePhysics(world);
        }
        const parent = node("parent");
        const child = kind === "thin" ? thinCarrier(parent, 0, 0) : node("child", 0, 0, 0, yaw(0), 1, 1, 1, parent);
        const body = createPhysicsBody(world, child, PhysicsMotionType.ANIMATED);
        const step = () => scene._beforeRender[0]!(1000 / 60);
        try {
            step();
            setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
            child.position.x = 1;
            child.rotationQuaternion.set(...yaw(20));
            step();
            expect(getPhysicsBodyLinearVelocity(world, body).x).toBeGreaterThan(0);
            expect(getPhysicsBodyAngularVelocity(world, body).y).toBeGreaterThan(0);

            const target = vi.spyOn(hknp, "HP_Body_SetTargetQTransform");
            setPhysicsBodyMotionType(world, body, PhysicsMotionType.DYNAMIC);
            setPhysicsBodyPreStep(body, true);
            setPhysicsBodyPrestepType(body, PhysicsPrestepType.TELEPORT);
            step();
            setPhysicsBodyMotionType(world, body, PhysicsMotionType.ANIMATED);
            setPhysicsBodyLinearVelocity(world, body, { x: 6, y: 0, z: 0 });
            setPhysicsBodyAngularVelocity(world, body, { x: 0, y: 2, z: 0 });
            step();
            expect(getPhysicsBodyLinearVelocity(world, body).x).toBeCloseTo(6);
            expect(getPhysicsBodyAngularVelocity(world, body).y).toBeCloseTo(2);
            expect(target).not.toHaveBeenCalled();
        } finally {
            disposePhysics(world);
        }
    });

    it("reports failed automatic region rollback once until a successful teleport, without stopping simulation", async () => {
        const hknp = makeFloat32Hknp(true);
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        await enableHavokFloatingOrigin(world, 1000);
        const child = node("animated");
        const body = createPhysicsBody(world, child, PhysicsMotionType.ANIMATED);
        const original = body._region!;
        const step = () => scene._beforeRender[0]!(1000 / 60);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
        child.position.x = 1;
        child.rotationQuaternion.set(...yaw(20));
        step();
        expect(hknp.HP_Body_GetQTransform(body._hkBody)[1][0][0]).toBe(1);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.TELEPORT);
        const write = vi.spyOn(hknp, "HP_Body_SetQTransform");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const failRollback = () => {
            const before = hknp.stepSnapshots.length;
            child.position.x = 5000;
            write.mockReturnValueOnce(-2147024809).mockReturnValueOnce(-2147024809);
            step();
            expect(hknp.stepSnapshots).toHaveLength(before + 1);
            expect(body._region).toBe(original);
            expect(world._fo!.regions).toEqual([original]);
            expect(hknp.HP_Body_GetQTransform(body._hkBody)[1][0]).toEqual([0, 0, 0]);
            expect(Math.hypot(...body._hkBody.actionRate.flat())).toBe(0);
        };
        try {
            failRollback();
            failRollback();
            expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("could not restore its previous native pose"));
            child.position.x = 3;
            step();
            expect(hknp.HP_Body_GetQTransform(body._hkBody)[1][0][0]).toBe(3);
            failRollback();
            expect(warn).toHaveBeenCalledTimes(2);
            expect(hknp.HP_World_Release).toHaveBeenCalledTimes(3);
        } finally {
            warn.mockRestore();
        }
    });

    it.each(["floating origin", "parenting"])("preflights the destination's native coordinates (%s enabled first)", async (firstFeature) => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        if (firstFeature === "floating origin") {
            await enableHavokFloatingOrigin(world, 1000);
            await enableHavokParentedPhysics(world);
        } else {
            await enableHavokParentedPhysics(world);
            await enableHavokFloatingOrigin(world, 1000);
        }
        _setHpmAllocator(allocateF64Mat4);
        try {
            const child = node("child", 0, 0, 0, yaw(0), 1, 1, 1, node("parent"));
            const body = createPhysicsBody(world, child, PhysicsMotionType.STATIC);
            const x = 1e39;
            setPhysicsBodyTransform(world, body, { x, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 });
            expect(body._region!.origin.x).toBe(x);
            expect(hknp.HP_Body_GetQTransform(body._hkBody)[1][0]).toEqual([0, 0, 0]);
            expect(worldPosition(child)).toEqual([x, 0, 0]);
        } finally {
            _resetMatrixAllocatorForTests();
        }
    });

    it("migrates a parented TELEPORT before the destination region steps", async () => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokFloatingOrigin(world, 1000);
        await enableHavokParentedPhysics(world);
        const far = node("far", 5_000_000, 0, 0);
        createPhysicsBody(world, far, PhysicsMotionType.STATIC);

        const parent = node("parent");
        const child = node("child", 0.125, 0, 0, yaw(0), 1, 1, 1, parent);
        const body = createPhysicsBody(world, child, PhysicsMotionType.DYNAMIC);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.TELEPORT);
        parent.position.x = 5_000_000;

        for (const beforeRender of [...world._scene._beforeRender]) {
            beforeRender(1000 / 60);
        }

        const region = body._region!;
        const bodyTransform = (body._hkBody as { t: number[][] }).t;
        const destinationStep = hknp.stepSnapshots.find((step) => step.worldId === (region._world as { id: number }).id);
        expect(region.origin.x).toBe(5_000_000);
        expect(bodyTransform[0]![0]).toBe(0.125);
        expect(destinationStep?.transforms).toContainEqual([
            [0.125, 0, 0],
            [0, 0, 0, 1],
        ]);
    });

    it.each([false, true])("reuses the nested native pose for same-region automatic TELEPORT (parented: %s)", async (parented) => {
        const hknp = makeFloat32Hknp();
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        await enableHavokFloatingOrigin(world, 1000);
        if (parented) {
            await enableHavokParentedPhysics(world);
        }
        const child = node("child", 0, 0, 0, yaw(0), 1, 1, 1, parented ? node("parent", 5000) : undefined);
        const body = createPhysicsBody(world, child, PhysicsMotionType.ANIMATED);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.TELEPORT);
        const submit = hknp.HP_Body_SetQTransform;
        const arrays: (number[][] | number[] | undefined)[][] = [];
        vi.spyOn(hknp, "HP_Body_SetQTransform").mockImplementation((handle, pose) => {
            arrays.push([pose, pose[0], pose[1]]);
            return submit(handle, pose);
        });
        for (let x = 1; x <= 3; x++) {
            child.position.x = x;
            scene._beforeRender[0]!(1000 / 60);
            expect(hknp.HP_Body_GetQTransform(body._hkBody)[1][0][0]).toBe(x);
        }
        expect(arrays).toHaveLength(3);
        const [firstPose, firstPosition, firstRotation] = arrays[0]!;
        for (const [pose, position, rotation] of arrays.slice(1)) {
            expect(pose).toBe(firstPose);
            expect(position).toBe(firstPosition);
            expect(rotation).toBe(firstRotation);
        }
    });

    it("places a parented sub-unit offset precisely in a far floating-origin region", async () => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokFloatingOrigin(world, 1000);
        await enableHavokParentedPhysics(world);
        const far = node("far", 5_000_000, 0, 0);
        createPhysicsBody(world, far, PhysicsMotionType.STATIC);
        const parent = node("parent", 5_000_000);
        const child = node("child", 0.125, 0, 0, yaw(0), 1, 1, 1, parent);

        const body = createPhysicsBody(world, child, PhysicsMotionType.STATIC);
        const transform = (body._hkBody as { t: number[][] }).t;

        expect(transform[0]![0]).toBe(0.125);
        expect(worldPosition(child)[0]).toBe(5_000_000);
        expect(world._parent!.read(child)![0][0]).toBe(5_000_000.125);
    });

    it("rejects writable bodies on a sheared locked matrix before mutating Havok or the node", async () => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokParentedPhysics(world);
        const matrix = createTranslationMat4(6, 3, 0);
        (matrix as unknown as Mat4Storage)[4] = 0.5;
        const matNode = createSceneNodeFromMatrix("sheared", matrix);
        const authored = Array.from(matrix as unknown as Mat4Storage);

        hknp.log.length = 0;
        expect(() => createPhysicsBody(world, matNode, PhysicsMotionType.DYNAMIC)).toThrow(/contains shear/);
        expect(hknp.log).toEqual([]);
        expect(world._bodies).toEqual([]);

        const body = createPhysicsBody(world, matNode, PhysicsMotionType.STATIC);
        const hk = body._hkBody as { t: number[][] };
        const seeded = JSON.stringify(hk.t);
        expect(() => setPhysicsBodyMotionType(world, body, PhysicsMotionType.DYNAMIC)).toThrow(/contains shear/);
        expect(body.motionType).toBe(PhysicsMotionType.STATIC);
        expect(() => setPhysicsBodyTransform(world, body, { x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: 0, w: 1 })).toThrow(/contains shear/);
        expect(JSON.stringify(hk.t)).toBe(seeded);
        expect(matNode._localMatrixLocked).toBe(true);
        expect(Array.from(matNode._localMatrix as unknown as Mat4Storage)).toEqual(authored);
    });

    it("lets an ANIMATED body follow a sheared locked matrix under a moving parent", async () => {
        const world = createHavokWorld(makeScene(), makeFloat32Hknp());
        await enableHavokParentedPhysics(world);
        const parent = node("parent", 10, 0, 0);
        const matrix = createTranslationMat4(1, 0, 0);
        (matrix as unknown as Mat4Storage)[4] = 0.5;
        const matNode = createSceneNodeFromMatrix("sheared", matrix);
        matNode.parent = parent;
        parent.children.push(matNode);
        const authored = Array.from(matrix as unknown as Mat4Storage);

        const body = createPhysicsBody(world, matNode, PhysicsMotionType.ANIMATED);
        setPhysicsBodyMotionType(world, body, PhysicsMotionType.ANIMATED);
        parent.position.x = 20;
        for (const beforeRender of [...world._scene._beforeRender]) {
            beforeRender(1000 / 60);
        }
        const simulated = (body._hkBody as { t: number[][] }).t.map((row) => row.slice());
        expect(simulated[0]![0]).toBe(21);
        expect(() => setPhysicsBodyTransform(world, body, { x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: 0, w: 1 })).toThrow(/contains shear/);
        expect((body._hkBody as { t: number[][] }).t).toEqual(simulated);
        expect(matNode._localMatrixLocked).toBe(true);
        expect(Array.from(matNode._localMatrix as unknown as Mat4Storage)).toEqual(authored);
    });

    it("reads an unlocked raw matrix (partial TRS seed) and keeps its scale on write", async () => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokParentedPhysics(world);
        const c = Math.cos(30 * DEG);
        const s = Math.sin(30 * DEG);
        // Ry(30°) * scale(2), translated to (1, 2, 3), column-major.
        const matrix = createTranslationMat4(0, 0, 0);
        (matrix as unknown as Mat4Storage).set([2 * c, 0, -2 * s, 0, 0, 2, 0, 0, 2 * s, 0, 2 * c, 0, 1, 2, 3, 1]);
        const matNode = createSceneNodeFromMatrix("seeded", matrix, { x: 1, y: 2, z: 3 });
        expect(matNode._localMatrixLocked).toBeFalsy();

        const body = createPhysicsBody(world, matNode, PhysicsMotionType.DYNAMIC);
        expectQuat((body._hkBody as { t: number[][] }).t[1]!, yaw(30));

        setPhysicsBodyTransform(world, body, { x: 4, y: 5, z: 6 }, { x: 0, y: 0, z: 0, w: 1 });
        expect(matNode._localMatrix).toBeUndefined();
        expect([matNode.scaling.x, matNode.scaling.y, matNode.scaling.z].map((v) => +v.toFixed(6))).toEqual([2, 2, 2]);
        expect(worldPosition(matNode)).toEqual([4, 5, 6]);
    });

    it("sizes aggregate colliders from the inherited scale and mirroring", async () => {
        const world = createHavokWorld(makeScene(), makeFloat32Hknp());
        await enableHavokParentedPhysics(world);
        const scaled = node("scaled", 0, 0, 0, yaw(0), 2, 2, 2);
        const box = node("box", 0, 0, 0, yaw(0), 1, 1, 1, scaled) as Mesh;
        expect(createPhysicsAggregate(world, box, PhysicsShapeType.BOX, { mass: 0 }).shape._parameters?.extents).toEqual({ x: 2, y: 2, z: 2 });

        const mirrored = node("mirrored", 0, 0, 0, yaw(0), -1, 1, 1);
        const offset = Object.assign(node("offset", 0, 0, 0, yaw(0), 1, 1, 1, mirrored), { boundMin: [0.5, 0.5, -0.5], boundMax: [1.5, 1.5, 0.5] }) as unknown as Mesh;
        const worldCenterOf = (aggregate: { shape: { _parameters?: { center?: { x: number; y: number; z: number } } }; body: { _hkBody: unknown } }): number[] => {
            const center = aggregate.shape._parameters!.center!;
            // Rotate the body-local center by the body orientation: it must land where the mirrored mesh renders.
            const [qx, qy, qz, qw] = (aggregate.body._hkBody as { t: number[][] }).t[1]! as [number, number, number, number];
            const tx = 2 * (qy * center.z - qz * center.y);
            const ty = 2 * (qz * center.x - qx * center.z);
            const tz = 2 * (qx * center.y - qy * center.x);
            const world = [center.x + qw * tx + (qy * tz - qz * ty), center.y + qw * ty + (qz * tx - qx * tz), center.z + qw * tz + (qx * ty - qy * tx)];
            return world.map((v) => +v.toFixed(5) + 0);
        };
        expect(worldCenterOf(createPhysicsAggregate(world, offset, PhysicsShapeType.BOX, { mass: 0 }))).toEqual([-1, 1, 0]);

        // Y-mirrored parent with an X-mirrored child: the world determinant is positive, yet both axes flip.
        const mirroredY = node("mirroredY", 0, 0, 0, yaw(0), 1, -1, 1);
        const doubleMirror = Object.assign(node("doubleMirror", 0, 0, 0, yaw(0), -1, 1, 1, mirroredY), {
            boundMin: [0.5, 0.5, -0.5],
            boundMax: [1.5, 1.5, 0.5],
        }) as unknown as Mesh;
        expect(worldCenterOf(createPhysicsAggregate(world, doubleMirror, PhysicsShapeType.BOX, { mass: 0 }))).toEqual([-1, -1, 0]);
    });

    it("snapshots an explicit pose that aliases a locked matrix node's TRS", async () => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokParentedPhysics(world);
        const matNode = createSceneNodeFromMatrix("matrix", composeMat4(6, 0, 0, ...yaw(90), 1, 1, 1));
        const body = createPhysicsBody(world, matNode, PhysicsMotionType.DYNAMIC);

        setPhysicsBodyTransform(world, body, matNode.position, matNode.rotationQuaternion);

        expect(hknp.HP_Body_GetQTransform(body._hkBody)[1]).toEqual([[0, 0, 0], yaw(0)]);
        expect(worldPosition(matNode)).toEqual([0, 0, 0]);
        expectQuat(matNode.rotationQuaternion, yaw(0));
    });

    it.each([false, true])("centers inferred capsule and cylinder endpoints under a double mirror (thin instance: %s)", async (thin) => {
        const world = createHavokWorld(makeScene(), makeFloat32Hknp());
        await enableHavokParentedPhysics(world);
        if (thin) {
            await enableHavokThinInstancePhysics(world);
        }
        const doubleMirror = (name: string): Mesh => {
            const parent = node(`${name}Parent`, 0, 0, 0, yaw(0), 1, -1, 1);
            const child = thin ? thinCarrier(parent, 0, 0) : node(name, 0, 0, 0, yaw(0), 1, 1, 1, parent);
            child.scaling.x = -1;
            return Object.assign(child, { boundMin: [0.5, 0.5, 1.5], boundMax: [1.5, 2.5, 2.5] }) as unknown as Mesh;
        };
        const endpoints = (type: PhysicsShapeType): number[][] => {
            const aggregate = createPhysicsAggregate(world, doubleMirror(`m${type}`), type, { mass: 0 });
            const { pointA, pointB } = aggregate.shape._parameters as { pointA: Vec3; pointB: Vec3 };
            const [p, q] = (aggregate.body._hkBody as { t: [[number, number, number], [number, number, number, number]] }).t;
            const rigid = composeMat4(...p, ...q, 1, 1, 1);
            return [pointA, pointB]
                .map((point) => {
                    const matrix = multiplyMat4(rigid, createTranslationMat4(point.x, point.y, point.z));
                    return Array.from(matrix as unknown as Mat4Storage, (value) => +value.toFixed(5)).slice(12, 15);
                })
                .sort((a, b) => a[1]! - b[1]!);
        };
        expect(endpoints(PhysicsShapeType.CYLINDER)).toEqual([
            [-1, -2.5, 2],
            [-1, -0.5, 2],
        ]);
        expect(endpoints(PhysicsShapeType.CAPSULE)).toEqual([
            [-1, -2, 2],
            [-1, -1, 2],
        ]);

        const pointA = { x: 1, y: 7, z: 2 };
        const pointB = { x: 3, y: 9, z: 4 };
        const explicit = createPhysicsAggregate(world, doubleMirror("explicit"), PhysicsShapeType.CAPSULE, { mass: 0, pointA, pointB });
        expect(explicit.shape._parameters?.pointA).toBe(pointA);
        expect(explicit.shape._parameters?.pointB).toBe(pointB);
    });

    it.each([
        [PhysicsShapeType.CAPSULE, "HP_Shape_CreateCapsule", 3, 9],
        [PhysicsShapeType.CYLINDER, "HP_Shape_CreateCylinder", 2, 10],
    ] as const)("preserves getter-backed endpoints for parented shape %s and centers only missing ones", async (type, createShape, yA, yB) => {
        const hknp = makeFloat32Hknp();
        const create = vi.spyOn(hknp, createShape);
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokParentedPhysics(world);
        const parent = node("parent");

        for (const [hasA, hasB] of [
            [true, true],
            [true, false],
            [false, true],
        ] as const) {
            const mesh = Object.assign(node("child", 0, 0, 0, yaw(0), 1, 1, 1, parent), { boundMin: [0, 2, 1], boundMax: [2, 10, 3] }) as unknown as Mesh;
            const getA = vi.fn(() => (hasA ? { x: 3, y: 4, z: 5 } : undefined));
            const getB = vi.fn(() => (hasB ? { x: 7, y: 8, z: 9 } : undefined));
            createPhysicsAggregate(world, mesh, type, {
                mass: 0,
                get pointA() {
                    return getA();
                },
                get pointB() {
                    return getB();
                },
            });

            expect(create).toHaveBeenLastCalledWith(hasA ? [3, 4, 5] : [1, yA, 2], hasB ? [7, 8, 9] : [1, yB, 2], 1);
            expect(getA).toHaveBeenCalledTimes(1);
            expect(getB).toHaveBeenCalledTimes(1);
        }
    });

    it("keeps Babylon.js's zero X/Z inferred endpoints on root TRS meshes even when parenting is enabled", async () => {
        const world = createHavokWorld(makeScene(), makeFloat32Hknp());
        const check = () => {
            for (const [type, yA, yB] of [
                [PhysicsShapeType.CAPSULE, 4, 8],
                [PhysicsShapeType.CYLINDER, 3, 9],
            ] as const) {
                const mesh = Object.assign(node("root", 0, 0, 0, yaw(0), 2, 3, 4), { boundMin: [1, 1, 2], boundMax: [2, 3, 3] }) as unknown as Mesh;
                const { shape } = createPhysicsAggregate(world, mesh, type, { mass: 0 });
                expect(shape._parameters?.pointA).toEqual({ x: 0, y: yA, z: 0 });
                expect(shape._parameters?.pointB).toEqual({ x: 0, y: yB, z: 0 });
            }
        };
        check();
        await enableHavokParentedPhysics(world);
        check();
    });

    it.each([
        [PhysicsShapeType.CAPSULE, 4, 8],
        [PhysicsShapeType.CYLINDER, 3, 9],
    ] as const)("keeps inferred endpoints for shape %s unchanged after detaching a scaled mesh", async (type, yA, yB) => {
        const world = createHavokWorld(makeScene(), makeFloat32Hknp());
        await enableHavokParentedPhysics(world);
        const bounds = { boundMin: [1, 1, 2], boundMax: [2, 3, 3] };
        const mesh = Object.assign(node("detached", 0, 0, 0, yaw(0), 2, 3, 4), bounds) as unknown as Mesh;
        const initialMatrix = Array.from(mesh.worldMatrix as unknown as Mat4Storage);
        setParent(mesh, node("identityParent"));
        setParent(mesh, null);
        expect(Array.from(mesh.worldMatrix as unknown as Mat4Storage)).toEqual(initialMatrix);

        const rawMesh = Object.assign(createSceneNodeFromMatrix("raw", mesh.worldMatrix), bounds) as unknown as Mesh;
        for (const root of [mesh, rawMesh]) {
            const { shape } = createPhysicsAggregate(world, root, type, { mass: 0 });
            expect(shape._parameters?.pointA).toEqual({ x: 0, y: yA, z: 0 });
            expect(shape._parameters?.pointB).toEqual({ x: 0, y: yB, z: 0 });
        }
    });

    it("uses completed shape parameters from the parenting seam without re-inferring them", async () => {
        const hknp = makeFloat32Hknp();
        const cylinder = vi.spyOn(hknp, "HP_Shape_CreateCylinder");
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokParentedPhysics(world);
        const params = { radius: 2, pointA: { x: 3, y: 4, z: 5 }, pointB: { x: 3, y: 8, z: 5 } };
        vi.spyOn(world._parent!, "shapeParams").mockReturnValue(params);

        const { shape } = createPhysicsAggregate(world, node("child", 0, 0, 0, yaw(0), 1, 1, 1, node("parent")) as Mesh, PhysicsShapeType.CYLINDER, { mass: 0 });

        expect(shape._parameters).toBe(params);
        expect(cylinder).toHaveBeenCalledWith([3, 4, 5], [3, 8, 5], 2);
    });

    it("releases an implicit aggregate shape when the node cannot host the body", async () => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokParentedPhysics(world);
        const matrix = createTranslationMat4(0, 0, 0);
        (matrix as unknown as Mat4Storage)[4] = 0.5;
        const sheared = createSceneNodeFromMatrix("sheared", matrix) as unknown as Mesh;
        const release = hknp.HP_Shape_Release;

        expect(() => createPhysicsAggregate(world, sheared, PhysicsShapeType.BOX, { mass: 1 })).toThrow(/contains shear/);
        expect(release).toHaveBeenCalledTimes(1);
        expect(world._bodies).toEqual([]);
    });

    it("removes a body from its destination region after a cross-region teleport", async () => {
        const hknp = makeFloat32Hknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokFloatingOrigin(world, 1000);
        await enableHavokParentedPhysics(world);
        createPhysicsBody(world, node("far", 5_000_000, 0, 0), PhysicsMotionType.STATIC);
        const body = createPhysicsBody(world, node("moving"), PhysicsMotionType.DYNAMIC);
        setPhysicsBodyTransform(world, body, { x: 5_000_000, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 });
        const destination = body._region!._world as { bodies: unknown[] };
        expect(destination).not.toBe(world._hkWorld);
        expect(destination.bodies).toContain(body._hkBody);

        removePhysicsBody(world, body);

        expect(destination.bodies).not.toContain(body._hkBody);
    });

    it("warns once per body's out-of-region ACTION episode while other bodies still step", async () => {
        const hknp = makeFloat32Hknp();
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        await enableHavokFloatingOrigin(world, 1000);
        await enableHavokParentedPhysics(world);
        const actionBody = (name: string, initialX: number) => {
            const parent = node(`${name}Parent`, initialX);
            const child = node(name, 0, 0, 0, yaw(0), 1, 1, 1, parent);
            const body = createPhysicsBody(world, child, PhysicsMotionType.DYNAMIC);
            setPhysicsBodyPreStep(body, true);
            setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
            return { parent, child };
        };
        const bodies = [actionBody("first", 1), actionBody("second", 2), actionBody("valid", 3)];
        const step = (targets: number[], expected: number[]) => {
            for (const [i, { parent, child }] of bodies.entries()) {
                parent.position.x = targets[i]!;
                // Post-step write-back may have changed the local pose since the last frame.
                child.position.x = 0;
            }
            const steps = hknp.stepSnapshots.length;
            scene._beforeRender[0]!(1000 / 60);
            expect(hknp.stepSnapshots).toHaveLength(steps + 1);
            expect(hknp.stepSnapshots[steps]!.transforms.map(([p]) => p![0])).toEqual(expected);
            expect(bodies.map(({ child }) => worldPosition(child)[0])).toEqual(expected);
        };

        const far = 5_000_000;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            step([far, 20, 30], [1, 20, 30]);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn).toHaveBeenNthCalledWith(1, expect.stringMatching(/"first".*use PhysicsPrestepType\.TELEPORT/));
            step([far, far, 40], [1, 20, 40]);
            expect(warn).toHaveBeenCalledTimes(2);
            expect(warn).toHaveBeenNthCalledWith(2, expect.stringContaining('"second"'));
            step([10, far, 50], [10, 20, 50]);
            expect(warn).toHaveBeenCalledTimes(2);
            step([far, far, 60], [10, 20, 60]);
            expect(warn).toHaveBeenCalledTimes(3);
            expect(warn).toHaveBeenNthCalledWith(3, expect.stringContaining('"first"'));
            step([far, 21, 70], [10, 21, 70]);
            expect(warn).toHaveBeenCalledTimes(3);
            step([far, far, 80], [10, 21, 80]);
            expect(warn).toHaveBeenCalledTimes(4);
            expect(warn).toHaveBeenNthCalledWith(4, expect.stringContaining('"second"'));
        } finally {
            warn.mockRestore();
        }
    });

    it("reuses the floating-origin ACTION pose and accepts the radial boundary", async () => {
        const hknp = makeFloat32Hknp(true);
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        await enableHavokFloatingOrigin(world, 1000);
        const child = node("child", 0);
        const body = createPhysicsBody(world, child, PhysicsMotionType.ANIMATED);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
        const submit = vi.spyOn(hknp, "HP_Body_SetTargetQTransform");
        const frame = scene._beforeRender[0]!;
        child.position.set(360, 480, 800);
        frame(1000 / 60);
        const pose = submit.mock.calls[0]![1];
        const [position, rotation] = pose;
        child.position.set(720, 960, 0);
        frame(1000 / 60);
        expect(submit).toHaveBeenCalledTimes(2);
        const edgePose = submit.mock.calls[1]![1];
        expect(edgePose).toBe(pose);
        expect(edgePose[0]).toBe(position);
        expect(edgePose[1]).toBe(rotation);
        expect(hknp.HP_Body_GetQTransform(body._hkBody)[1][0]).toEqual([720, 960, 0]);

        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            child.position.set(720, 960, 1);
            frame(1000 / 60);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining("lies outside its floating-origin region"));
            expect(hknp.HP_Body_GetQTransform(body._hkBody)[1][0]).toEqual([720, 960, 0]);
        } finally {
            warn.mockRestore();
        }
    });

    it("holds an animated ordinary body's native pose while its floating-origin ACTION target is out of range", async () => {
        const hknp = makeFloat32Hknp(true);
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        await enableHavokFloatingOrigin(world, 1000);
        await enableHavokParentedPhysics(world);
        const parent = node("parent");
        const child = node("child", 0, 0, 0, yaw(0), 1, 1, 1, parent);
        const body = createPhysicsBody(world, child, PhysicsMotionType.ANIMATED);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
        const step = () => scene._beforeRender[0]!(1000 / 60);
        parent.position.x = 0.1;
        parent.rotationQuaternion.set(...yaw(20));
        step();
        const lastValid = hknp.stepSnapshots[0]!.transforms[0]!;
        expect(lastValid[0]![0]).toBeCloseTo(0.1);
        expectQuat(lastValid[1]!, yaw(20));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
            parent.position.x = 5000;
            step();
            step();
            parent.position.x = 0.1;
            step();
            expect(hknp.stepSnapshots.slice(1).map(({ transforms }) => transforms[0])).toEqual([lastValid, lastValid, lastValid]);
            expect(Math.hypot(...body._hkBody.actionRate.flat())).toBe(0);
            expect(warn).toHaveBeenCalledOnce();
        } finally {
            warn.mockRestore();
        }
    });

    it.each([false, true])("holds only animated ACTION targets on native rejection (floating origin: %s)", async (floatingOrigin) => {
        const hknp = makeFloat32Hknp(true);
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        if (floatingOrigin) {
            await enableHavokFloatingOrigin(world, 1000);
        }
        await enableHavokParentedPhysics(world);
        const parent = node("parent");
        const animated = node("animated", 0, 0, 0, yaw(0), 1, 1, 1, parent);
        const dynamic = node("dynamic", 0, 0, 0, yaw(0), 1, 1, 1, parent);
        setPhysicsBodyPrestepType(createPhysicsBody(world, animated, PhysicsMotionType.ANIMATED), PhysicsPrestepType.ACTION);
        const dynamicBody = createPhysicsBody(world, dynamic, PhysicsMotionType.DYNAMIC);
        setPhysicsBodyPreStep(dynamicBody, true);
        setPhysicsBodyPrestepType(dynamicBody, PhysicsPrestepType.ACTION);
        const submit = hknp.HP_Body_SetTargetQTransform;
        vi.spyOn(hknp, "HP_Body_SetTargetQTransform").mockImplementation((handle, pose) => (pose[0]![0] === 2 ? -2147024809 : submit(handle, pose)));
        const step = (x: number) => {
            animated.position.x = dynamic.position.x = x;
            scene._beforeRender[0]!(1000 / 60);
            return hknp.stepSnapshots.at(-1)!.transforms.map(([position]) => position![0]);
        };
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            expect(step(1)).toEqual([1, 1]);
            expect(step(2)).toEqual([1, 2]);
            expect(step(2)).toEqual([1, 3]);
            expect(warn).toHaveBeenCalledTimes(2);
            expect(step(4)).toEqual([4, 4]);
            expect(step(2)).toEqual([4, 5]);
            expect(warn).toHaveBeenCalledTimes(4);
        } finally {
            warn.mockRestore();
        }
    });

    it.each([false, true])("preflights invalid native ACTION poses and cancels stale animated velocity (floating origin: %s)", async (floatingOrigin) => {
        const hknp = makeFloat32Hknp(true);
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        if (floatingOrigin) {
            await enableHavokFloatingOrigin(world, 1000);
        }
        await enableHavokParentedPhysics(world);
        const parent = node("scaled parent", 0, 0, 0, yaw(0), 10);
        const child = node("child", 0, 0, 0, yaw(0), 1, 1, 1, parent);
        const body = createPhysicsBody(world, child, PhysicsMotionType.ANIMATED);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
        child.position.x = 0.01;
        scene._beforeRender[0]!(1000 / 60);
        const previous = hknp.HP_Body_GetQTransform(body._hkBody)[1];
        expect(previous[0][0]).toBeCloseTo(0.1);
        if (floatingOrigin) {
            child.rotationQuaternion.set(0, 0.35355339, 0, 0.85355339);
        } else {
            child.position.x = 1e38;
        }
        const target = vi.spyOn(hknp, "HP_Body_SetTargetQTransform");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            scene._beforeRender[0]!(1000 / 60);
            scene._beforeRender[0]!(1000 / 60);
            expect(target.mock.calls).toEqual([
                [body._hkBody, previous],
                [body._hkBody, previous],
            ]);
            expect(hknp.HP_Body_GetQTransform(body._hkBody)[1]).toEqual(previous);
            expect(warn).toHaveBeenCalledOnce();
        } finally {
            warn.mockRestore();
        }
    });

    it("rejects collision and trigger subscriptions on floating-origin worlds and skips existing drains", async () => {
        const hknp = makeFloat32Hknp();
        const foWorld = createHavokWorld(makeScene(), hknp);
        await enableHavokFloatingOrigin(foWorld, 1000);
        expect(() => onPhysicsCollision(foWorld, () => {})).toThrow(/floating-origin/);
        expect(() => onPhysicsTrigger(foWorld, () => {})).toThrow(/floating-origin/);
        expect(() => onPhysicsTriggerBodies(foWorld, () => {})).toThrow(/floating-origin/);

        const world = createHavokWorld(makeScene(), hknp);
        onPhysicsCollision(world, () => {});
        await enableHavokFloatingOrigin(world, 1000);
        for (const beforeRender of [...world._scene._beforeRender]) {
            beforeRender(1000 / 60);
        }
        expect(hknp.HP_World_GetCollisionEvents).not.toHaveBeenCalled();
    });
});
