/**
 * Parented Havok bodies: world ⇄ local pose conversion (`havok-parented-bodies.ts`) and its use by the
 * core step, `setPhysicsBodyTransform`, and the floating-origin runtime. Havok is replaced by a mock
 * that stores transforms in float32 (like the WASM solver) and resets a body's transform on add.
 */
import { describe, expect, it } from "vitest";

import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import type { SceneNode } from "../../../packages/babylon-lite/src/scene/scene-node";
import type { Quat } from "../../../packages/babylon-lite/src/math/types";
import { createSceneNode, createSceneNodeFromMatrix } from "../../../packages/babylon-lite/src/scene/scene-node";
import { createTranslationMat4 } from "../../../packages/babylon-lite/src/math/create-translation-mat4";
import { createHavokParentContext } from "../../../packages/babylon-lite/src/physics/havok-parented-bodies";
import type { PhysicsBody } from "../../../packages/babylon-lite/src/physics/havok";
import {
    createHavokWorld,
    createPhysicsBody,
    enableHavokFloatingOrigin,
    enableHavokParentedPhysics,
    setPhysicsBodyTransform,
} from "../../../packages/babylon-lite/src/physics/havok";
import { PhysicsMotionType } from "../../../packages/babylon-lite/src/physics/physics-motion-types";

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

function worldPosition(n: SceneNode): number[] {
    const m = n.worldMatrix;
    return [m[12]!, m[13]!, m[14]!];
}

describe("parented body pose conversion", () => {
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
        expect(ctx.write(child, p[0]!, p[1]!, p[2]!, q[0]!, q[1]!, q[2]!, q[3]!)).toBe(true);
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
        expect(ctx.write(root, 0, 0, 0, 0, 0, 0, 1)).toBe(false);
        expect(root.position.x).toBe(1);
    });

    it("converts a locked raw-matrix node to TRS once", () => {
        const ctx = createHavokParentContext();
        const matNode = createSceneNodeFromMatrix("m", createTranslationMat4(6, 3, 0));
        expect(matNode._localMatrixLocked).toBe(true);
        expect(ctx.read(matNode)).toBeNull();
        expect(matNode._localMatrixLocked).toBeFalsy();
        expect([matNode.position.x, matNode.position.y, matNode.position.z]).toEqual([6, 3, 0]);
        matNode.position.y = 1;
        expect(matNode.worldMatrix[13]).toBe(1);
    });

    it("orders bodies ancestors first and reuses the input when nothing is parented", () => {
        const ctx = createHavokParentContext();
        const a = node("a");
        const b = node("b", 0, 0, 0, yaw(0), 1, 1, 1, a);
        const c = node("c", 0, 0, 0, yaw(0), 1, 1, 1, b);
        const body = (n: SceneNode) => ({ node: n }) as PhysicsBody;
        const roots = [body(a)];
        expect(ctx.order(roots)).toBe(roots);
        const ordered = ctx.order([body(c), body(a), body(b)]);
        expect(ordered.map((x) => x.node.name)).toEqual(["a", "b", "c"]);
    });
});

/** Havok mock: float32 transform storage, transform reset on add, and an ordered call log. */
function makeFloat32Hknp() {
    const log: string[] = [];
    const f = (v: number[]) => v.map(Math.fround);
    let next = 0;
    const hknp = {
        log,
        MotionType: { STATIC: 0, KINEMATIC: 1, DYNAMIC: 2 },
        HP_World_Create: () => [0, { id: next++ }],
        HP_World_SetGravity: () => {},
        HP_World_GetSpeedLimit: () => [0, 100, 100],
        HP_World_SetSpeedLimit: () => {},
        HP_World_Step: () => {},
        HP_World_AddBody: (_w: unknown, b: any) => {
            log.push("add");
            b.t = [
                [0, 0, 0],
                [0, 0, 0, 1],
            ];
        },
        HP_World_RemoveBody: () => log.push("remove"),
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
            b.t = [f(t[0]!), f(t[1]!)];
        },
        HP_Body_SetTargetQTransform: (b: any, t: number[][]) => {
            b.t = [f(t[0]!), f(t[1]!)];
        },
        HP_Body_GetQTransform: (b: any) => [0, b.t],
        HP_Body_GetLinearVelocity: (b: any) => [0, b.lin],
        HP_Body_SetLinearVelocity: (b: any, v: number[]) => (b.lin = f(v)),
        HP_Body_GetAngularVelocity: (b: any) => [0, b.ang],
        HP_Body_SetAngularVelocity: (b: any, v: number[]) => (b.ang = f(v)),
    };
    return hknp;
}

function makeScene(): SceneContext {
    return { _beforeRender: [], _disposables: [], fixedDeltaMs: 1000 / 60, surface: { engine: { _currentDelta: 0 } } } as unknown as SceneContext;
}

describe("parented bodies in a Havok world", () => {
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
        const world = createHavokWorld(makeScene(), hknp);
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
        expect(moving.position.x).toBe(5_000_000.125);
    });
});
