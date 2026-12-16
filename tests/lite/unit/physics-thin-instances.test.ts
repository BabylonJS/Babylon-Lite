import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

import { mat4Determinant3 } from "../../../packages/babylon-lite/src/math/mat4-determinant3";
import type { Mesh } from "../../../packages/babylon-lite/src/mesh/mesh";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import { CharacterCollisionObservable, PhysicsCharacterController } from "../../../packages/babylon-lite/src/physics/character-controller";
import { onPhysicsCollision, setPhysicsBodyCollisionEventsEnabled } from "../../../packages/babylon-lite/src/physics/havok-collision";
import { physicsRaycast } from "../../../packages/babylon-lite/src/physics/havok-queries";
import { lockPhysicsBodyRotationAxes, unlockPhysicsBodyRotationAxes } from "../../../packages/babylon-lite/src/physics/havok-rotation-locks";
import { onPhysicsTriggerBodies } from "../../../packages/babylon-lite/src/physics/havok-trigger";
import {
    applyPhysicsBodyImpulse,
    applyPhysicsImpulse,
    createHavokWorld as createBaseHavokWorld,
    createPhysicsAggregate,
    createPhysicsBody,
    disposePhysics,
    enableHavokParentedPhysics,
    enableHavokThinInstancePhysics,
    getPhysicsBodyInstanceCount,
    getPhysicsBodyWorld,
    getPhysicsBodies,
    PhysicsMotionType,
    PhysicsPrestepType,
    PhysicsShapeType,
    onPhysicsAfterStep,
    removePhysicsBody,
    setPhysicsBodyAngularVelocity,
    setPhysicsBodyLinearVelocity,
    setPhysicsBodyMass,
    setPhysicsBodyMotionType,
    setPhysicsBodyPrestepType,
    setPhysicsBodyShape,
    setPhysicsBodyTransform,
} from "../../../packages/babylon-lite/src/physics/havok";
import { setPhysicsBodyMassProperties } from "../../../packages/babylon-lite/src/physics/havok-body-mass-properties";
import { enableHavokThinInstancePhysicsSync } from "../../../packages/babylon-lite/src/physics/enable-havok-thin-instance-physics-sync";
import { enableHavokThinInstanceAdvancedPhysics } from "../../../packages/babylon-lite/src/physics/havok-thin-instance-advanced";
import { capturePhysicsBodyInstanceResetState, resetPhysicsBodyInstances } from "../../../lab/lite/src/demos/playroom/physics-instances";
import type { PhysicsBody, PhysicsShape } from "../../../packages/babylon-lite/src/physics/havok";

function createHavokWorld(...args: Parameters<typeof createBaseHavokWorld>): ReturnType<typeof createBaseHavokWorld> {
    const world = createBaseHavokWorld(...args);
    enableHavokThinInstanceAdvancedPhysics(world);
    return world;
}

function makeMockHknp() {
    let nextBody = 1;
    const transforms = new Map<number, [number[], number[]]>();
    const bodyShapes = new Map<number, string[]>();
    const massProperties = new Map<number, any[]>();
    const shapeMassProperties = (shape: string[]): any[] =>
        shape[0] === "scaled-shape" ? [[0, 2, 0], 1, [2 / 3, 2 / 3, 2 / 3], [0, 0, 0, 1]] : [[0, 1, 0], 1, [1 / 6, 1 / 6, 1 / 6], [0, 0, 0, 1]];
    return {
        transforms,
        MotionType: { STATIC: 0, KINEMATIC: 1, DYNAMIC: 2 },
        ActivationState: { ACTIVE: 0, INACTIVE: 1 },
        Result: { RESULT_OK: 0 },
        MaterialCombine: { MINIMUM: 0, MAXIMUM: 1 },
        HP_World_Create: vi.fn(() => [0, { id: "world" }]),
        HP_World_SetGravity: vi.fn(),
        HP_World_AddBody: vi.fn(),
        HP_World_RemoveBody: vi.fn(),
        HP_World_Step: vi.fn(),
        HP_World_Release: vi.fn(),
        HP_Body_Create: vi.fn(() => [0, [nextBody++]]),
        HP_Body_SetMotionType: vi.fn(),
        HP_Body_SetLinearVelocity: vi.fn(),
        HP_Body_SetAngularVelocity: vi.fn(),
        HP_Body_SetActivationState: vi.fn(),
        HP_Body_ApplyImpulse: vi.fn(),
        HP_Body_SetQTransform: vi.fn((body: number[], transform: [number[], number[]]) => {
            transforms.set(body[0]!, [transform[0].slice(), transform[1].slice()]);
            return 0;
        }),
        HP_Body_SetTargetQTransform: vi.fn<(handle: number[], pose: [number[], number[]]) => number>(() => 0),
        HP_Body_GetQTransform: vi.fn((body: number[]) => [0, transforms.get(body[0]!)!]),
        HP_Shape_CreateBox: vi.fn(() => [0, ["shape"]]),
        HP_Shape_CreateContainer: vi.fn(() => [0, ["scaled-shape"]]),
        HP_Shape_AddChild: vi.fn(),
        HP_Shape_SetMaterial: vi.fn(),
        HP_Body_SetShape: vi.fn((body: number[], shape: string[]) => bodyShapes.set(body[0]!, shape)),
        HP_Body_GetShape: vi.fn((body: number[]) => [0, bodyShapes.get(body[0]!) ?? ["shape"]]),
        HP_Shape_BuildMassProperties: vi.fn((shape: string[]) => [0, shapeMassProperties(shape)]),
        HP_Body_SetMassProperties: vi.fn((body: number[], properties: any[]) => {
            massProperties.set(
                body[0]!,
                properties.map((value) => (Array.isArray(value) ? [...value] : value))
            );
        }),
        HP_Body_GetMassProperties: vi.fn((body: number[]) => [0, massProperties.get(body[0]!) ?? shapeMassProperties(bodyShapes.get(body[0]!) ?? ["shape"])]),
        HP_Body_Release: vi.fn(),
        HP_Shape_Release: vi.fn(),
        HP_QueryCollector_Release: vi.fn(),
    };
}

function makeScene(): SceneContext {
    return { _beforeRender: [], _disposables: [] } as unknown as SceneContext;
}

function makeThinMesh(): Mesh {
    const matrices = new Float32Array(32);
    matrices[0] = matrices[5] = matrices[10] = matrices[15] = 1;
    matrices[12] = -2;
    matrices[13] = 5;
    matrices[16] = matrices[21] = matrices[26] = matrices[31] = 1;
    matrices[28] = 3;
    matrices[29] = 8;
    return {
        name: "thin carrier",
        _gpu: {},
        _cpuPositions: new Float32Array(),
        worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        worldMatrixVersion: 0,
        position: { x: 50, y: 60, z: 70, set: vi.fn() },
        rotationQuaternion: { x: 0, y: 0, z: 0, w: 1, set: vi.fn() },
        scaling: { x: 1, y: 1, z: 1 },
        thinInstances: {
            matrices,
            count: 2,
            _capacity: 2,
            _version: 1,
            _gpuBuffer: null,
            _gpuVersion: 0,
            _dirtyMin: 0,
            _dirtyMax: 2,
            _colorVersion: 0,
            _colorDirtyMin: 0,
            _colorDirtyMax: 0,
            _colorGpuBuffer: null,
            _colorGpuBufferStorage: false,
            _colorGpuVersion: 0,
            _gpuCullingEnabled: false,
        },
    } as unknown as Mesh;
}

function stepFrame(scene: SceneContext): void {
    for (const cb of [...scene._beforeRender]) {
        cb(1000 / 60);
    }
}

function multiplyMatrices(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
    const result = new Array<number>(16);
    for (let column = 0; column < 4; column++) {
        for (let row = 0; row < 4; row++) {
            result[column * 4 + row] = a[row]! * b[column * 4]! + a[row + 4]! * b[column * 4 + 1]! + a[row + 8]! * b[column * 4 + 2]! + a[row + 12]! * b[column * 4 + 3]!;
        }
    }
    return result;
}

function determinant3(matrix: ArrayLike<number>): number {
    return (
        matrix[0]! * (matrix[5]! * matrix[10]! - matrix[6]! * matrix[9]!) +
        matrix[1]! * (matrix[6]! * matrix[8]! - matrix[4]! * matrix[10]!) +
        matrix[2]! * (matrix[4]! * matrix[9]! - matrix[5]! * matrix[8]!)
    );
}

describe("thin-instance physics bodies", () => {
    it("rejects a Float64 carrier whose inverse cofactors are lost to cancellation", async () => {
        const scene = makeScene();
        const hknp = makeMockHknp();
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        const n = 134217728;
        // The determinant is exactly one, but the X cofactor from double products rounds to zero.
        const illConditioned = new Float64Array([1, 0, 0, 0, 0, n, n - 1, 0, 0, n + 1, n, 0, 0, 0, 0, 1]);
        const mesh = makeThinMesh();
        const invalid = Object.assign(makeThinMesh(), { worldMatrix: illConditioned });
        invalid.thinInstances!.matrices = new Float64Array(invalid.thinInstances!.matrices);
        expect(() => createPhysicsBody(world, invalid, PhysicsMotionType.DYNAMIC)).toThrow("nonsingular carrier world transform");
        expect(hknp.HP_Body_Create).not.toHaveBeenCalled();

        const body = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        const matrices = mesh.thinInstances!.matrices;
        const before = matrices.slice();
        hknp.HP_Body_SetQTransform(body._hkBody, [
            [7, 0, 0],
            [0, 0, 0, 1],
        ]);
        Object.assign(mesh, { worldMatrix: illConditioned, worldMatrixVersion: 1 });
        stepFrame(scene);
        expect(matrices).toEqual(before);
    });

    it("preflights a Float64 carrier at Float32 instance precision before creating native bodies", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const carrier = new Float64Array([1, 0, 0, 0, 1, -1e-7, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        const mesh = Object.assign(makeThinMesh(), { worldMatrix: carrier });
        expect(() => createPhysicsBody(world, mesh, PhysicsMotionType.ANIMATED)).toThrow("nonsingular carrier world transform");
        expect(hknp.HP_Body_Create).not.toHaveBeenCalled();
        expect(hknp.HP_Body_SetQTransform).not.toHaveBeenCalled();

        mesh.thinInstances!.matrices = new Float64Array(mesh.thinInstances!.matrices);
        createPhysicsBody(world, mesh, PhysicsMotionType.ANIMATED);
        expect(hknp.HP_Body_SetQTransform).toHaveBeenCalledTimes(2);
        expect(hknp.transforms.get(1)![1][2]).toBeGreaterThan(0.38);
    });

    it.each(["thin carrier", undefined])("rolls back bodies and their implicit shape when Havok rejects the second initial pose (%s)", async (name) => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        Object.defineProperty(mesh, "name", { value: name });
        const create = () => createPhysicsAggregate(world, mesh, PhysicsShapeType.BOX, { mass: 1 });
        const writePose = hknp.HP_Body_SetQTransform.getMockImplementation()!;
        hknp.HP_Body_SetQTransform.mockImplementation((handle, pose) => (handle[0] === 2 ? -1 : writePose(handle, pose)));

        expect(create).toThrow(`Cannot create thin-instance physics for "${name ?? "unnamed mesh"}": Havok rejected an initial body pose.`);
        expect(hknp.HP_Body_Create).toHaveBeenCalledTimes(2);
        expect(hknp.HP_World_RemoveBody.mock.calls).toEqual([
            [world._hkWorld, [1]],
            [world._hkWorld, [2]],
        ]);
        expect(hknp.HP_Body_Release.mock.calls).toEqual([[[1]], [[2]]]);
        expect(hknp.HP_Shape_Release.mock.calls).toEqual([[["shape"]]]);
        expect(hknp.HP_Body_SetShape).not.toHaveBeenCalled();
        expect(getPhysicsBodies(world)).toHaveLength(0);
        expect(world._thin!.resolve(1)).toBeNull();
        expect(world._thin!.resolve(2)).toBeNull();

        hknp.HP_Body_SetQTransform.mockImplementation(writePose);
        const { body } = create();
        expect(getPhysicsBodies(world)).toEqual([body]);
        expect(world._thin!.resolve(4)?.[0]).toBe(body);
        expect(hknp.transforms.get(3)![0][0]).toBe(-2);
        expect(hknp.transforms.get(4)![0][0]).toBe(3);
    });

    it("keeps a nearly dependent mirrored instance mirrored on the first stationary write-back", async () => {
        const scene = makeScene();
        const world = createHavokWorld(scene, makeMockHknp());
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        const { matrices } = mesh.thinInstances!;
        matrices.set([1, -1e-7, 0], 4);
        const before = Math.sign(determinant3(matrices));
        expect(before).toBe(-1);
        createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        stepFrame(scene);
        expect(Math.sign(determinant3(matrices))).toBe(before);
    });

    it("preserves renderer mirroring on stationary write-back for both adjacent Float32 bases", async () => {
        const scene = makeScene();
        const world = createHavokWorld(scene, makeMockHknp());
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        const { matrices } = mesh.thinInstances!;
        for (const [i, t] of [2.7755573961267688e-17, 2.7755575615628914e-17].entries()) {
            matrices.set([1, 1, t, 0, 1, 2, 1, 0, 5, 6, 1, 0, 0, 0, 0, 1], i * 16);
            expect(mat4Determinant3(matrices.subarray(i * 16))).toBeLessThan(0);
        }
        createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        stepFrame(scene);
        expect(mat4Determinant3(matrices)).toBeLessThan(0);
        expect(mat4Determinant3(matrices.subarray(16))).toBeLessThan(0);
    });

    it("does not partially send a TELEPORT when a later thin instance has a non-finite target", async () => {
        const scene = makeScene();
        const hknp = makeMockHknp();
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        createPhysicsBody(world, mesh, PhysicsMotionType.ANIMATED);
        hknp.HP_Body_SetQTransform.mockClear();
        const { matrices } = mesh.thinInstances!;
        matrices[12] = 45;
        matrices[28] = Infinity;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
            stepFrame(scene);
            expect(warn).toHaveBeenCalledOnce();
            expect(hknp.HP_Body_SetQTransform).not.toHaveBeenCalled();
            expect(hknp.transforms.get(1)![0][0]).toBe(-2);
            matrices[28] = 7;
            stepFrame(scene);
            expect(hknp.transforms.get(1)![0][0]).toBe(45);
            expect(hknp.transforms.get(2)![0][0]).toBe(7);
        } finally {
            warn.mockRestore();
        }
    });

    it("creates one native body per matrix and ignores the carrier mesh transform", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);

        expect(world._hknp).not.toBe(hknp);
        expect(Object.getPrototypeOf(world._hknp)).toBe(hknp);
        expect(getPhysicsBodyInstanceCount(body)).toBe(2);
        expect(getPhysicsBodyWorld(body)).toBe(world);
        expect(getPhysicsBodies(world)).toEqual([body]);
        expect(hknp.HP_Body_Create).toHaveBeenCalledTimes(2);
        expect(hknp.HP_World_AddBody).toHaveBeenCalledTimes(2);
        expect(Array.from(hknp.transforms.values())).toEqual([
            [
                [-2, 5, 0],
                [0, 0, 0, 1],
            ],
            [
                [3, 8, 0],
                [0, 0, 0, 1],
            ],
        ]);
    });

    it("rejects an empty thin-instance buffer instead of creating an ordinary body", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        mesh.thinInstances!.count = 0;

        expect(() => createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC)).toThrow("non-empty matrix buffer");
        expect(hknp.HP_Body_Create).not.toHaveBeenCalled();
    });

    it("validates thin aggregates before allocating an owned shape", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        mesh.thinInstances!.count = 0;

        expect(() => createPhysicsAggregate(world, mesh, PhysicsShapeType.BOX, { mass: 1 })).toThrow("non-empty matrix buffer");
        expect(hknp.HP_Shape_CreateBox).not.toHaveBeenCalled();

        mesh.thinInstances!.count = 2;
        Object.assign(world, { _fo: {} });
        expect(() => createPhysicsAggregate(world, mesh, PhysicsShapeType.BOX, { mass: 1 })).toThrow("floating-origin worlds");
        expect(hknp.HP_Shape_CreateBox).not.toHaveBeenCalled();
    });

    it("removes positive and mirrored scale before extracting native body rotations", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        const matrices = mesh.thinInstances!.matrices;
        matrices[0] = 0;
        matrices[1] = 2;
        matrices[4] = -2;
        matrices[5] = 0;
        matrices[10] = 2;
        matrices[16] = -2;
        matrices[21] = 2;
        matrices[26] = 2;

        createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);

        const scaledRotation = hknp.transforms.get(1)![1];
        expect(scaledRotation[0]).toBeCloseTo(0);
        expect(scaledRotation[1]).toBeCloseTo(0);
        expect(scaledRotation[2]).toBeCloseTo(Math.SQRT1_2);
        expect(scaledRotation[3]).toBeCloseTo(Math.SQRT1_2);
        const mirroredRotation = hknp.transforms.get(2)![1];
        expect(mirroredRotation[0]).toBeCloseTo(0);
        expect(mirroredRotation[1]).toBeCloseTo(0);
        expect(mirroredRotation[2]).toBeCloseTo(1);
        expect(mirroredRotation[3]).toBeCloseTo(0);
    });

    it("preserves carrier-world placement and signed instance scale across native write-back", async () => {
        const hknp = makeMockHknp();
        const scene = makeScene();
        const mesh = makeThinMesh();
        mesh.thinInstances!.count = 1;
        Object.defineProperty(mesh, "worldMatrix", { value: new Float32Array([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1]) });
        mesh.thinInstances!.matrices.set([-2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 5, 6, 7, 1]);
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        const nativeIdentity = world._thin!.instance(body, 0);

        expect(hknp.transforms.get(1)![0]).toEqual([4, 25, 37]);

        hknp.transforms.set(1, [
            [8, 9, 10],
            [0, Math.SQRT1_2, 0, Math.SQRT1_2],
        ]);
        stepFrame(scene);

        const effective = multiplyMatrices(mesh.worldMatrix, mesh.thinInstances!.matrices);
        expect(effective.slice(12, 15)).toEqual([8, 9, 10]);
        expect(Math.hypot(effective[0]!, effective[1]!, effective[2]!)).toBeCloseTo(2);
        expect(Math.hypot(effective[4]!, effective[5]!, effective[6]!)).toBeCloseTo(3);
        expect(Math.hypot(effective[8]!, effective[9]!, effective[10]!)).toBeCloseTo(4);
        expect(determinant3(effective)).toBeCloseTo(-24);
        expect([
            effective[0]! + 2 * effective[4]! + 3 * effective[8]! + effective[12]!,
            effective[1]! + 2 * effective[5]! + 3 * effective[9]! + effective[13]!,
            effective[2]! + 2 * effective[6]! + 3 * effective[10]! + effective[14]!,
        ]).toEqual([20, 3, 8]);
        expect(world._thin!.instance(body, 0)).toBe(nativeIdentity);
    });

    it("retains authored sub-picoradian basis components during native write-back", async () => {
        const hknp = makeMockHknp();
        const scene = makeScene();
        const mesh = makeThinMesh();
        mesh.thinInstances!.count = 1;
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        hknp.transforms.set(1, [
            [0, 0, 0],
            [0, 0, 2.5e-13, 1],
        ]);

        stepFrame(scene);

        expect(Math.abs(mesh.thinInstances!.matrices[1]!)).toBeGreaterThan(4.9e-13);
        expect(Math.abs(mesh.thinInstances!.matrices[4]!)).toBeGreaterThan(4.9e-13);
    });

    it("retains significant world rotation components under an extremely small independent carrier axis", async () => {
        const hknp = makeMockHknp();
        const scene = makeScene();
        const mesh = makeThinMesh();
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        (mesh.worldMatrix as unknown as Float32Array)[0] = Math.cos(Math.PI / 2);
        Object.assign(mesh, { worldMatrixVersion: 1 });
        hknp.transforms.set(1, [
            [0, 0, 0],
            [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)],
        ]);

        stepFrame(scene);

        const effective = multiplyMatrices(mesh.worldMatrix, mesh.thinInstances!.matrices);
        expect(effective[0]).toBeCloseTo(Math.SQRT1_2, 6);
        expect(effective[1]).toBeCloseTo(Math.SQRT1_2, 6);
        expect(effective[4]).toBeCloseTo(-Math.SQRT1_2, 6);
        expect(effective[5]).toBeCloseTo(Math.SQRT1_2, 6);
    });

    it.each(["async", "sync"])("rejects thin teleports without touching poses or matrices when teleport is disabled (%s enabler)", async (variant) => {
        const hknp = makeMockHknp();
        const world = createBaseHavokWorld(makeScene(), hknp);
        if (variant === "sync") {
            enableHavokThinInstancePhysicsSync(world, { teleport: false });
        } else {
            await enableHavokThinInstancePhysics(world, { teleport: false });
        }
        const mesh = makeThinMesh();
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.STATIC);
        const thin = mesh.thinInstances!;
        const before = thin.matrices.slice();
        const version = thin._version;
        const previous = [...hknp.transforms];
        hknp.HP_Body_SetQTransform.mockClear();
        hknp.HP_Body_GetQTransform.mockClear();

        expect(() => setPhysicsBodyTransform(world, body, { x: 7, y: 5, z: 3 }, { x: 0, y: 0, z: 0, w: 1 })).toThrow("Thin-instance teleport support is disabled");
        expect(hknp.HP_Body_SetQTransform).not.toHaveBeenCalled();
        expect(hknp.HP_Body_GetQTransform).not.toHaveBeenCalled();
        expect([...hknp.transforms]).toEqual(previous);
        expect(thin.matrices).toEqual(before);
        expect(thin._version).toBe(version);
        expect(mesh.position.set).not.toHaveBeenCalled();
    });

    it("installs explicit thin teleports with the synchronous enabler", () => {
        const hknp = makeMockHknp();
        const world = createBaseHavokWorld(makeScene(), hknp);
        enableHavokThinInstancePhysicsSync(world);
        const mesh = makeThinMesh();
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.STATIC);

        setPhysicsBodyTransform(world, body, { x: 7, y: 5, z: 3 }, { x: 0, y: 0, z: 0, w: 1 });
        expect([...hknp.transforms.values()].map(([position]) => position)).toEqual([
            [7, 5, 3],
            [7, 5, 3],
        ]);
        expect(mesh.thinInstances!.matrices[12]).toBe(7);
        expect(mesh.thinInstances!.matrices[28]).toBe(7);
    });

    it("warns without committing a rejected thin-only teleport", async () => {
        const hknp = makeMockHknp();
        const world = createBaseHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.STATIC);
        const thin = mesh.thinInstances!;
        const before = thin.matrices.slice();
        const version = thin._version;
        const previous = [...hknp.transforms];
        const write = hknp.HP_Body_SetQTransform;
        const position = { x: 7, y: 5, z: 3 };
        const rotation = { x: 0, y: 0, z: 0, w: 1 };
        write.mockClear();

        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            expect(() => setPhysicsBodyTransform(world, body, position, { ...rotation, w: 0.9 })).not.toThrow();
            expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining("unit quaternion") }));
            expect(() => setPhysicsBodyTransform(world, body, { ...position, x: Number.MAX_VALUE }, rotation)).not.toThrow();
            expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining("not representable in Float32") }));
            expect(write).not.toHaveBeenCalled();
            expect([...hknp.transforms]).toEqual(previous);
            expect(thin.matrices).toEqual(before);
            expect(thin._version).toBe(version);

            write.mockImplementationOnce(write.getMockImplementation()!).mockReturnValueOnce(-2147024809);
            expect(() => setPhysicsBodyTransform(world, body, position, rotation)).not.toThrow();
            expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringMatching(/Havok rejected.*-2147024809/) }));
            expect(warn).toHaveBeenCalledTimes(3);
            expect(write.mock.calls.map(([handle]) => handle)).toEqual([[1], [2], [1]]);
            expect([...hknp.transforms]).toEqual(previous);
            expect(thin.matrices).toEqual(before);
            expect(thin._version).toBe(version);
        } finally {
            warn.mockRestore();
        }
    });

    it.each([false, true])("throws when thin teleport rollback fails (parented physics: %s)", async (parented) => {
        const hknp = makeMockHknp();
        const world = createBaseHavokWorld(makeScene(), hknp);
        if (parented) {
            await enableHavokParentedPhysics(world);
        }
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.STATIC);
        const thin = mesh.thinInstances!;
        const before = thin.matrices.slice();
        const version = thin._version;
        const write = hknp.HP_Body_SetQTransform;
        write.mockClear().mockImplementationOnce(write.getMockImplementation()!).mockReturnValueOnce(-2147024809).mockReturnValueOnce(-2147024809);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            expect(() => setPhysicsBodyTransform(world, body, { x: 7, y: 5, z: 3 }, { x: 0, y: 0, z: 0, w: 1 })).toThrow("could not restore all instances");
            expect(warn).not.toHaveBeenCalled();
            expect(write.mock.calls.map(([handle]) => handle)).toEqual([[1], [2], [1]]);
            expect([...hknp.transforms.values()].map(([position]) => position[0])).toEqual([7, 3]);
            expect(thin.matrices).toEqual(before);
            expect(thin._version).toBe(version);
        } finally {
            warn.mockRestore();
        }
    });

    it.each([false, true])("propagates unexpected thin teleport exceptions (parented physics: %s)", async (parented) => {
        const hknp = makeMockHknp();
        const world = createBaseHavokWorld(makeScene(), hknp);
        if (parented) {
            await enableHavokParentedPhysics(world);
        }
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.STATIC);
        const thin = mesh.thinInstances!;
        const version = thin._version;
        const failure = new Error("unexpected native transform failure");
        hknp.HP_Body_SetQTransform.mockImplementationOnce(() => {
            throw failure;
        });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            expect(() => setPhysicsBodyTransform(world, body, { x: 7, y: 5, z: 3 }, { x: 0, y: 0, z: 0, w: 1 })).toThrow(failure);
            expect(warn).not.toHaveBeenCalled();
            expect(thin._version).toBe(version);
        } finally {
            warn.mockRestore();
        }
    });

    it("leaves all native poses and matrices unchanged when an explicit teleport rejects the carrier", async () => {
        const hknp = makeMockHknp();
        const mesh = makeThinMesh();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        const matrices = mesh.thinInstances!.matrices;
        const before = matrices.slice();
        (mesh.worldMatrix as unknown as Float32Array)[0] = 0;
        Object.assign(mesh, { worldMatrixVersion: 1 });
        hknp.HP_Body_SetQTransform.mockClear();

        expect(() => setPhysicsBodyTransform(world, body, { x: 7, y: 5, z: 3 }, { x: 0, y: 0, z: 0, w: 1 })).toThrow("nonsingular carrier world transform");
        expect(hknp.HP_Body_SetQTransform).not.toHaveBeenCalled();
        expect(matrices).toEqual(before);
    });

    it("rejects local Float32 overflow without partially writing back earlier instances", async () => {
        const hknp = makeMockHknp();
        const scene = makeScene();
        const mesh = makeThinMesh();
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        const thin = mesh.thinInstances!;
        const before = thin.matrices.slice();
        (mesh.worldMatrix as unknown as Float32Array)[0] = 2e-38;
        Object.assign(mesh, { worldMatrixVersion: 1 });
        hknp.transforms.set(1, [
            [1, 2, 3],
            [0, 0, 0, 1],
        ]);
        hknp.transforms.set(2, [
            [20, 5, 6],
            [0, 0, 0, 1],
        ]);

        stepFrame(scene);
        expect(thin.matrices).toEqual(before);
        hknp.HP_Body_SetQTransform.mockClear();
        expect(() => setPhysicsBodyTransform(world, body, { x: 20, y: 5, z: 6 }, { x: 0, y: 0, z: 0, w: 1 })).toThrow("nonsingular carrier world transform");
        expect(hknp.HP_Body_SetQTransform).not.toHaveBeenCalled();
        expect(thin.matrices).toEqual(before);

        thin.matrices = new Float64Array(before);
        stepFrame(scene);
        expect(multiplyMatrices(mesh.worldMatrix, thin.matrices.subarray(16))[12]).toBeCloseTo(20);
    });

    it.each(["dynamic write-back", "explicit teleport"])("rejects cross-realm Float32 overflow during %s", async (operation) => {
        const hknp = makeMockHknp();
        const scene = makeScene();
        const mesh = makeThinMesh();
        const thin = mesh.thinInstances!;
        const matrices = runInNewContext("new Float32Array(16)") as Float32Array;
        matrices.set(thin.matrices.subarray(0, 16));
        thin.matrices = matrices;
        thin.count = 1;
        const before = Array.from(matrices);
        const carrier = mesh.worldMatrix as unknown as Float32Array;
        carrier[0] = carrier[5] = carrier[10] = 2e-38;
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        hknp.HP_Body_SetQTransform.mockClear();

        if (operation === "dynamic write-back") {
            hknp.transforms.set(1, [
                [20, 0, 0],
                [0, 0, 0, 1],
            ]);
            stepFrame(scene);
        } else {
            expect(() => setPhysicsBodyTransform(world, body, { x: 20, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 })).toThrow("nonsingular carrier world transform");
        }
        expect(hknp.HP_Body_SetQTransform).not.toHaveBeenCalled();
        expect(Array.from(matrices)).toEqual(before);
    });

    it("activates thin detection only after explicit enable and validates in the installed seam", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        const mesh = makeThinMesh();

        const ordinary = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        expect(getPhysicsBodyInstanceCount(ordinary)).toBe(1);

        await enableHavokThinInstancePhysics(world);
        mesh.thinInstances!.count = 0;
        expect(() => createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC)).toThrow("non-empty matrix buffer");

        mesh.thinInstances!.count = 2;
        Object.assign(world, { _fo: {} });
        expect(() => createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC)).toThrow("floating-origin worlds");
    });

    it("keeps one thin context across concurrent enable calls", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        const firstEnable = enableHavokThinInstancePhysics(world);
        const secondEnable = enableHavokThinInstancePhysics(world);

        await firstEnable;
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);
        await secondEnable;

        expect(getPhysicsBodyInstanceCount(body)).toBe(2);
        expect(world._thin!.resolve(2)?.[0]).toBe(body);
    });

    it.each([undefined, { teleport: false }])("uses the first concurrent enable call's options: %j", async (firstOptions) => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        const secondOptions = firstOptions ? undefined : { teleport: false };
        await Promise.all([enableHavokThinInstancePhysics(world, firstOptions), enableHavokThinInstancePhysics(world, secondOptions)]);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.STATIC);
        const teleport = () => setPhysicsBodyTransform(world, body, { x: 7, y: 5, z: 3 }, { x: 0, y: 0, z: 0, w: 1 });
        hknp.HP_Body_SetQTransform.mockClear();

        if (firstOptions) {
            expect(teleport).toThrow("Thin-instance teleport support is disabled");
            expect(hknp.HP_Body_SetQTransform).not.toHaveBeenCalled();
        } else {
            teleport();
            expect(hknp.HP_Body_SetQTransform).toHaveBeenCalledTimes(2);
        }
    });

    it.each([PhysicsPrestepType.TELEPORT, PhysicsPrestepType.ACTION])("writes back both dynamic instances after a native prestep %s rejection", async (prestep) => {
        const hknp = makeMockHknp();
        const scene = makeScene();
        const mesh = makeThinMesh();
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        setPhysicsBodyPrestepType(body, prestep);
        const action = prestep === PhysicsPrestepType.ACTION;
        const submit = action ? hknp.HP_Body_SetTargetQTransform : hknp.HP_Body_SetQTransform;
        const writePose = hknp.HP_Body_SetQTransform.getMockImplementation()!;
        let rejectFirst = true;
        submit.mockImplementation((handle, pose) => (rejectFirst && handle[0] === 1 ? -1 : writePose(handle, pose)));
        hknp.HP_World_Step.mockImplementation(() => {
            for (const [position] of hknp.transforms.values()) {
                position[0]! += 1;
            }
        });
        const matrices = mesh.thinInstances!.matrices;
        matrices[12] = 4;
        matrices[28] = 9;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            submit.mockClear();
            stepFrame(scene);
            expect(submit.mock.calls.map(([handle]) => handle)).toEqual([[1], [2]]);
            expect([matrices[12], matrices[28]]).toEqual([-1, action ? 1 : 10]);
            stepFrame(scene);
            expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Havok rejected an instance pose"));
            rejectFirst = false;
            stepFrame(scene);
            rejectFirst = true;
            stepFrame(scene);
            expect(warn).toHaveBeenCalledTimes(2);
        } finally {
            warn.mockRestore();
        }
    });

    it.each([PhysicsPrestepType.TELEPORT, PhysicsPrestepType.ACTION])("holds only the animated instance whose native prestep %s is rejected", async (prestep) => {
        const hknp = makeMockHknp();
        const scene = makeScene();
        const mesh = makeThinMesh();
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.ANIMATED);
        setPhysicsBodyPrestepType(body, prestep);
        const action = prestep === PhysicsPrestepType.ACTION;
        const target = hknp.HP_Body_SetTargetQTransform;
        target.mockImplementation(hknp.HP_Body_SetQTransform.getMockImplementation()!);
        const submit = action ? target : hknp.HP_Body_SetQTransform;
        submit.mockReturnValueOnce(-1);
        mesh.thinInstances!.matrices[28] = 9;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            stepFrame(scene);
            expect(target.mock.calls.map(([handle]) => handle)).toEqual(action ? [[1], [1], [2]] : [[1]]);
            expect(hknp.transforms.get(1)![0][0]).toBe(-2);
            expect(hknp.transforms.get(2)![0][0]).toBe(action ? 0 : 9);
            expect(warn).toHaveBeenCalledOnce();
        } finally {
            warn.mockRestore();
        }
    });

    it("cancels the previous ACTION drive for both a rejected and a committed TELEPORT", async () => {
        const hknp = makeMockHknp();
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        const mesh = makeThinMesh();
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.ANIMATED);
        const dt = 1 / 60;
        const velocities = new Map<number, number>();
        hknp.HP_Body_SetTargetQTransform.mockImplementation(([id], [[x]]) => {
            velocities.set(id!, (x! - hknp.transforms.get(id!)![0][0]!) / dt);
            return 0;
        });
        hknp.HP_World_Step.mockImplementation(() => {
            for (const [id, velocity] of velocities) {
                hknp.transforms.get(id)![0][0]! += velocity * dt;
            }
        });
        const positions = () => [...hknp.transforms.values()].map(([position]) => position[0]);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
            (mesh.worldMatrix as unknown as Float32Array)[12] = 1;
            Object.defineProperty(mesh, "worldMatrixVersion", { value: 1 });
            stepFrame(scene);
            expect(positions()).toEqual([1, 1]);
            expect([...velocities.values()]).toEqual([180, -120]);

            setPhysicsBodyPrestepType(body, PhysicsPrestepType.TELEPORT);
            mesh.thinInstances!.matrices[12] = 1;
            mesh.thinInstances!.matrices[28] = 4;
            hknp.HP_Body_SetQTransform.mockReturnValueOnce(-1);
            stepFrame(scene);
            expect(positions()).toEqual([1, 5]);
            expect(hknp.HP_Body_GetQTransform).toHaveBeenCalledTimes(2);
            hknp.HP_Body_GetQTransform.mockClear();
            hknp.HP_Body_SetTargetQTransform.mockClear();
            hknp.HP_Body_SetQTransform.mockClear();
            for (let frame = 0; frame < 10; frame++) {
                stepFrame(scene);
            }
            expect(positions()).toEqual([2, 5]);
            expect(hknp.HP_Body_GetQTransform).not.toHaveBeenCalled();
            expect(hknp.HP_Body_SetTargetQTransform).not.toHaveBeenCalled();
            const calls = hknp.HP_Body_SetQTransform.mock.calls;
            expect(calls).toHaveLength(20);
            const pose = calls[0]![1];
            const [position, rotation] = pose;
            for (const [, submitted] of calls) {
                expect(submitted).toBe(pose);
                expect(submitted[0]).toBe(position);
                expect(submitted[1]).toBe(rotation);
            }
            expect(warn).toHaveBeenCalledOnce();
        } finally {
            warn.mockRestore();
        }
    });

    it.each([false, true])("stops prior ACTION velocities on thin TELEPORT (first pose rejected: %s)", async (rejectFirst) => {
        const require = createRequire(resolve("lab/package.json"));
        const HavokPhysics = require("@babylonjs/havok") as (options: { wasmBinary: Uint8Array }) => Promise<any>;
        const hknp = await HavokPhysics({ wasmBinary: readFileSync(resolve("lab/public/HavokPhysics.wasm")) });
        const create = vi.spyOn(hknp, "HP_Body_Create");
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp, { x: 0, y: 0, z: 0 });
        const mesh = makeThinMesh();
        const matrices = mesh.thinInstances!.matrices;
        matrices[12] = -1;
        matrices[13] = matrices[29] = 0;
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.ANIMATED);
        const handles = create.mock.results.map(({ value }) => value[1]);
        const positions = () => handles.map((handle) => hknp.HP_Body_GetQTransform(handle)[1][0][0]);
        const velocities = () => handles.map((handle) => hknp.HP_Body_GetLinearVelocity(handle)[1][0]);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            stepFrame(scene);
            setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
            (mesh.worldMatrix as unknown as Float32Array)[12] = 1;
            Object.defineProperty(mesh, "worldMatrixVersion", { value: 1 });
            stepFrame(scene);
            expect(positions()[0]).toBeCloseTo(1);
            expect(positions()[1]).toBeCloseTo(1);
            expect(velocities().every((velocity) => Math.abs(velocity) > 1)).toBe(true);

            setPhysicsBodyPrestepType(body, PhysicsPrestepType.TELEPORT);
            matrices[12] = 1;
            matrices[28] = 4;
            if (rejectFirst) {
                vi.spyOn(hknp, "HP_Body_SetQTransform").mockReturnValueOnce(hknp.Result.RESULT_INVALIDARGS);
            }
            stepFrame(scene);
            expect(positions()[0]).toBeCloseTo(rejectFirst ? 1 : 2);
            expect(positions()[1]).toBeCloseTo(5);
            expect(velocities()).toEqual([0, 0]);

            stepFrame(scene);
            expect(positions()[0]).toBeCloseTo(2);
            expect(positions()[1]).toBeCloseTo(5);
            expect(velocities()).toEqual([0, 0]);

            setPhysicsBodyLinearVelocity(world, body, { x: 6, y: 0, z: 0 });
            setPhysicsBodyAngularVelocity(world, body, { x: 0, y: 2, z: 0 });
            stepFrame(scene);
            expect(velocities()).toEqual([6, 6]);
            for (const handle of handles) {
                expect(hknp.HP_Body_GetAngularVelocity(handle)[1][1]).toBeCloseTo(2);
            }
        } finally {
            warn.mockRestore();
            disposePhysics(world);
        }
    });

    it.each([1, 2])("preserves velocity after thin ACTION rejects %i instances", async (rejectedCount) => {
        const require = createRequire(resolve("lab/package.json"));
        const HavokPhysics = require("@babylonjs/havok") as (options: { wasmBinary: Uint8Array }) => Promise<any>;
        const hknp = await HavokPhysics({ wasmBinary: readFileSync(resolve("lab/public/HavokPhysics.wasm")) });
        const create = vi.spyOn(hknp, "HP_Body_Create");
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp, { x: 0, y: 0, z: 0 });
        const mesh = makeThinMesh();
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.ANIMATED);
        const handles = create.mock.results.map(({ value }) => value[1]);
        const submit = hknp.HP_Body_SetTargetQTransform;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            stepFrame(scene);
            setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
            const carrier = mesh.worldMatrix as unknown as Float32Array;
            carrier[12] = 1;
            Object.defineProperty(mesh, "worldMatrixVersion", { value: 1 });
            stepFrame(scene);

            const target = vi.spyOn(hknp, "HP_Body_SetTargetQTransform");
            for (let i = 0; i < rejectedCount; i++) {
                target.mockReturnValueOnce(hknp.Result.RESULT_INVALIDARGS).mockImplementationOnce(submit);
            }
            carrier[12] = 2;
            stepFrame(scene);
            expect(warn).toHaveBeenCalledOnce();

            setPhysicsBodyPrestepType(body, PhysicsPrestepType.TELEPORT);
            setPhysicsBodyLinearVelocity(world, body, { x: 6, y: 0, z: 0 });
            setPhysicsBodyAngularVelocity(world, body, { x: 0, y: 2, z: 0 });
            const readPose = vi.spyOn(hknp, "HP_Body_GetQTransform");
            stepFrame(scene);
            expect(readPose.mock.calls.map(([handle]) => handle)).toEqual(handles.slice(rejectedCount));
            for (const [index, handle] of handles.entries()) {
                expect(hknp.HP_Body_GetLinearVelocity(handle)[1][0]).toBeCloseTo(index < rejectedCount ? 6 : 0);
                expect(hknp.HP_Body_GetAngularVelocity(handle)[1][1]).toBeCloseTo(index < rejectedCount ? 2 : 0);
            }
        } finally {
            warn.mockRestore();
            disposePhysics(world);
        }
    });

    it("reuses one TELEPORT payload when ACTION was selected but never submitted", async () => {
        const hknp = makeMockHknp();
        const scene = makeScene();
        const mesh = makeThinMesh();
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.ANIMATED);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.TELEPORT);
        mesh.thinInstances!.matrices[12] = 4;
        mesh.thinInstances!.matrices[28] = 9;
        for (const offset of [0, 16]) {
            mesh.thinInstances!.matrices[offset] = 0;
            mesh.thinInstances!.matrices[offset + 1] = 1;
            mesh.thinInstances!.matrices[offset + 4] = -1;
            mesh.thinInstances!.matrices[offset + 5] = 0;
        }

        stepFrame(scene);

        expect(hknp.HP_Body_SetQTransform.mock.calls[2]![1]).toBe(hknp.HP_Body_SetQTransform.mock.calls[3]![1]);
        expect(hknp.HP_Body_SetQTransform.mock.calls[2]![1][1][2]).toBeCloseTo(Math.SQRT1_2);
        expect(hknp.HP_Body_GetQTransform).not.toHaveBeenCalled();
        expect(hknp.HP_Body_SetTargetQTransform).not.toHaveBeenCalled();
        expect(hknp.HP_Body_SetQTransform.mock.calls[2]![1][1][3]).toBeCloseTo(Math.SQRT1_2);
        expect(hknp.transforms.get(1)![0][0]).toBe(4);
        expect(hknp.transforms.get(2)![0][0]).toBe(9);
    });

    it("reuses the mirrored carrier's ACTION pose across instances and steps", async () => {
        const hknp = makeMockHknp();
        const scene = makeScene();
        const mesh = makeThinMesh();
        (mesh.worldMatrix as unknown as Float32Array).set([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 50, 60, 70, 1]);
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.ANIMATED);
        setPhysicsBodyPrestepType(body, PhysicsPrestepType.ACTION);

        stepFrame(scene);

        expect(hknp.HP_Body_SetTargetQTransform).toHaveBeenCalledTimes(2);
        const pose = hknp.HP_Body_SetTargetQTransform.mock.calls[0]![1];
        const [position, rotation] = pose;
        expect(pose).toEqual([
            [50, 60, 70],
            [0, 0, 1, 0],
        ]);

        stepFrame(scene);

        expect(hknp.HP_Body_SetTargetQTransform).toHaveBeenCalledTimes(4);
        for (const [, target] of hknp.HP_Body_SetTargetQTransform.mock.calls) {
            expect(target).toBe(pose);
            expect(target[0]).toBe(position);
            expect(target[1]).toBe(rotation);
        }
    });

    it("propagates a shared shape and mass to every native instance", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);
        const shape = { _hkShape: ["shape"], _type: PhysicsShapeType.BOX } as PhysicsShape;

        setPhysicsBodyShape(world, body, shape);
        setPhysicsBodyMass(world, body, 2);

        expect(hknp.HP_Body_SetShape).toHaveBeenCalledTimes(2);
        expect(hknp.HP_Body_SetMassProperties).toHaveBeenCalledTimes(2);
        expect(hknp.HP_Body_SetMassProperties.mock.calls.map((call) => call[1][1])).toEqual([2, 2]);
    });

    it("derives mass properties from each attached differently scaled shape", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        mesh.thinInstances!.matrices[16] = 2;
        mesh.thinInstances!.matrices[21] = 2;
        mesh.thinInstances!.matrices[26] = 2;
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        const shape = { _hkShape: ["shape"], _type: PhysicsShapeType.BOX } as PhysicsShape;
        setPhysicsBodyShape(world, body, shape);

        setPhysicsBodyMass(world, body, 1);

        const properties = hknp.HP_Body_SetMassProperties.mock.calls.slice(-2).map((call) => call[1]);
        expect(properties[0]).toEqual([[0, 1, 0], 1, [1 / 6, 1 / 6, 1 / 6], [0, 0, 0, 1]]);
        expect(properties[1]).toEqual([[0, 2, 0], 1, [2 / 3, 2 / 3, 2 / 3], [0, 0, 0, 1]]);
    });

    it("applies explicit overrides and rotation locks to each instance's derived properties", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        mesh.thinInstances!.matrices[16] = 2;
        mesh.thinInstances!.matrices[21] = 2;
        mesh.thinInstances!.matrices[26] = 2;
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        setPhysicsBodyShape(world, body, { _hkShape: ["shape"], _type: PhysicsShapeType.BOX } as PhysicsShape);

        setPhysicsBodyMassProperties(world, body, {
            centerOfMass: { x: 7, y: 8, z: 9 },
            mass: 3,
            inertia: { x: 4, y: 5, z: 6 },
        });
        expect(hknp.HP_Body_SetMassProperties.mock.calls.slice(-2).map((call) => call[1])).toEqual([
            [[7, 8, 9], 3, [4, 5, 6], [0, 0, 0, 1]],
            [[7, 8, 9], 3, [4, 5, 6], [0, 0, 0, 1]],
        ]);

        lockPhysicsBodyRotationAxes(world, body, ["z"]);
        setPhysicsBodyMassProperties(world, body, { mass: 4 });
        expect(hknp.HP_Body_SetMassProperties.mock.calls.slice(-2).map((call) => call[1])).toEqual([
            [[0, 1, 0], 4, [1 / 6, 1 / 6, 0], [0, 0, 0, 1]],
            [[0, 2, 0], 4, [2 / 3, 2 / 3, 0], [0, 0, 0, 1]],
        ]);

        unlockPhysicsBodyRotationAxes(world, body, ["z"]);
        expect(hknp.HP_Body_SetMassProperties.mock.calls.slice(-2).map((call) => call[1])).toEqual([
            [[0, 1, 0], 4, [1 / 6, 1 / 6, 1 / 6], [0, 0, 0, 1]],
            [[0, 2, 0], 4, [2 / 3, 2 / 3, 2 / 3], [0, 0, 0, 1]],
        ]);
    });

    it("scales shared collider geometry to each effective non-unit instance basis", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        mesh.thinInstances!.count = 1;
        Object.defineProperty(mesh, "worldMatrix", { value: new Float32Array([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1]) });
        mesh.thinInstances!.matrices.set([-2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 5, 6, 7, 1]);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        const shape = { _hkShape: ["shape"], _type: PhysicsShapeType.BOX } as PhysicsShape;

        setPhysicsBodyShape(world, body, shape);

        expect(hknp.HP_Shape_CreateContainer).toHaveBeenCalledTimes(1);
        expect(hknp.HP_Shape_AddChild).toHaveBeenCalledWith(
            ["scaled-shape"],
            ["shape"],
            [
                [0, 0, 0],
                [0, 0, 0, 1],
                [2, -3, 4],
            ]
        );
        expect(hknp.HP_Body_SetShape).toHaveBeenCalledWith([1], ["scaled-shape"]);
    });

    it.each([
        { name: "uniform", scale: [2, 2, 2], nativeScale: [2, 2, 2] },
        { name: "non-uniform", scale: [2, 3, 4], nativeScale: [2, 3, 4] },
        { name: "mirrored", scale: [-2, 3, 4], nativeScale: [2, -3, 4] },
    ])("applies $name carrier scale exactly once for aggregate primitives", async ({ scale, nativeScale }) => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const mesh = makeThinMesh();
        mesh.thinInstances!.count = 1;
        Object.assign(mesh.scaling, { x: scale[0]!, y: scale[1]!, z: scale[2]! });
        Object.defineProperty(mesh, "worldMatrix", {
            value: new Float32Array([scale[0]!, 0, 0, 0, 0, scale[1]!, 0, 0, 0, 0, scale[2]!, 0, 0, 0, 0, 1]),
        });

        createPhysicsAggregate(world, mesh, PhysicsShapeType.BOX, { mass: 0 });

        expect(hknp.HP_Shape_CreateBox).toHaveBeenCalledWith([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
        expect(hknp.HP_Shape_AddChild).toHaveBeenCalledWith(["scaled-shape"], ["shape"], [[0, 0, 0], [0, 0, 0, 1], nativeScale]);
    });

    it("keeps carrier scale baked when advanced support is enabled without thin-instance physics", () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        const mesh = makeThinMesh();
        Object.assign(mesh.scaling, { x: 2, y: 3, z: 4 });

        createPhysicsAggregate(world, mesh, PhysicsShapeType.BOX, { mass: 0 });

        expect(hknp.HP_Shape_CreateBox).toHaveBeenCalledWith([0, 0, 0], [0, 0, 0, 1], [2, 3, 4]);
        expect(hknp.HP_Shape_CreateContainer).not.toHaveBeenCalled();
    });

    it("fans direct body controls only for a thin primary handle", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);
        hknp.HP_Body_SetMotionType.mockClear();

        applyPhysicsBodyImpulse(body, { x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 6 });
        setPhysicsBodyLinearVelocity(world, body, { x: 7, y: 8, z: 9 });
        setPhysicsBodyAngularVelocity(world, body, { x: 10, y: 11, z: 12 });
        setPhysicsBodyMotionType(world, body, PhysicsMotionType.ANIMATED);

        expect(hknp.HP_Body_ApplyImpulse).toHaveBeenCalledTimes(2);
        expect(hknp.HP_Body_SetLinearVelocity).toHaveBeenCalledTimes(2);
        expect(hknp.HP_Body_SetAngularVelocity).toHaveBeenCalledTimes(2);
        expect(hknp.HP_Body_SetMotionType).toHaveBeenCalledTimes(2);

        const instanceHandle = world._thin!.resolve(1)![1];
        hknp.HP_Body_ApplyImpulse.mockClear();
        world._hknp.HP_Body_ApplyImpulse(instanceHandle, [4, 5, 6], [1, 2, 3]);
        expect(hknp.HP_Body_ApplyImpulse).toHaveBeenCalledTimes(1);
        expect(hknp.HP_Body_ApplyImpulse).toHaveBeenCalledWith(instanceHandle, [4, 5, 6], [1, 2, 3]);
    });

    it("applies an implicit-point impulse at each instance position", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);
        hknp.HP_Body_ApplyImpulse.mockClear();

        applyPhysicsImpulse(world, body, { x: 1, y: 2, z: 3 });

        expect(hknp.HP_Body_ApplyImpulse.mock.calls.map((call) => call[1])).toEqual([
            [-2, 5, 0],
            [3, 8, 0],
        ]);
    });

    it("delegates the implicit-point impulse to the optional thin seam without enumerating instances in core", async () => {
        const world = createHavokWorld(makeScene(), makeMockHknp());
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);
        const count = vi.spyOn(world._thin!, "count");
        const instance = vi.spyOn(world._thin!, "instance");
        const impulse = vi.spyOn(world._thin!, "impulse");
        const value = { x: 1, y: 2, z: 3 };
        applyPhysicsImpulse(world, body, value);
        expect(impulse).toHaveBeenCalledWith(body, value);
        expect(count).not.toHaveBeenCalled();
        expect(instance).not.toHaveBeenCalled();
    });

    it("fans a public transform through the facade and flushes every thin matrix", async () => {
        const hknp = makeMockHknp();
        const mesh = makeThinMesh();
        mesh.position.set = vi.fn((x, y, z) => Object.assign(mesh.position, { x, y, z }));
        mesh.rotationQuaternion.set = vi.fn((x, y, z, w) => Object.assign(mesh.rotationQuaternion, { x, y, z, w }));
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);

        setPhysicsBodyTransform(world, body, { x: 7, y: 8, z: 9 }, { x: 0, y: 0, z: 0, w: 1 });

        expect(hknp.transforms.get(1)![0]).toEqual([7, 8, 9]);
        expect(hknp.transforms.get(2)![0]).toEqual([7, 8, 9]);
        expect(Array.from(mesh.thinInstances!.matrices.slice(12, 15))).toEqual([7, 8, 9]);
        expect(Array.from(mesh.thinInstances!.matrices.slice(28, 31))).toEqual([7, 8, 9]);
        expect(mesh.thinInstances!._version).toBe(2);
        expect(mesh.position).toMatchObject({ x: 50, y: 60, z: 70 });
        expect(mesh.rotationQuaternion).toMatchObject({ x: 0, y: 0, z: 0, w: 1 });
        expect(mesh.position.set).not.toHaveBeenCalled();
        expect(mesh.rotationQuaternion.set).not.toHaveBeenCalled();
    });

    it("restores captured thin transforms and velocities without replacing resources", async () => {
        const hknp = makeMockHknp();
        const scene = makeScene();
        const mesh = makeThinMesh();
        const matrices = mesh.thinInstances!.matrices;
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        capturePhysicsBodyInstanceResetState(world, body);
        hknp.transforms.set(1, [
            [20, 21, 22],
            [0, 0, 0, 1],
        ]);
        hknp.transforms.set(2, [
            [30, 31, 32],
            [0, 0, 0, 1],
        ]);
        stepFrame(scene);

        resetPhysicsBodyInstances(world, body);

        expect(hknp.HP_Body_Create).toHaveBeenCalledTimes(2);
        expect(hknp.HP_Body_Release).not.toHaveBeenCalled();
        expect(mesh.thinInstances!.matrices).toBe(matrices);
        expect(Array.from(hknp.transforms.values())).toEqual([
            [
                [-2, 5, 0],
                [0, 0, 0, 1],
            ],
            [
                [3, 8, 0],
                [0, 0, 0, 1],
            ],
        ]);
        expect(hknp.HP_Body_SetLinearVelocity.mock.calls.slice(-2).map((call) => call[1])).toEqual([
            [0, 0, 0],
            [0, 0, 0],
        ]);
        expect(hknp.HP_Body_SetAngularVelocity.mock.calls.slice(-2).map((call) => call[1])).toEqual([
            [0, 0, 0],
            [0, 0, 0],
        ]);
        expect(hknp.HP_Body_SetActivationState).toHaveBeenCalledTimes(2);
        expect(hknp.HP_Body_SetActivationState).toHaveBeenLastCalledWith([2], 1);
    });

    it("restores multiple signed-scale instances through an unchanged carrier", async () => {
        const hknp = makeMockHknp();
        const scene = makeScene();
        const mesh = makeThinMesh();
        Object.defineProperty(mesh, "worldMatrix", { value: new Float32Array([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1]) });
        mesh.thinInstances!.matrices.set([-2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 5, 6, 7, 1], 0);
        mesh.thinInstances!.matrices.set([2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, -5, -6, -7, 1], 16);
        const authoredMatrices = mesh.thinInstances!.matrices.slice();
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        capturePhysicsBodyInstanceResetState(world, body);
        const authoredNative = [...hknp.transforms.values()].map(([position, rotation]) => [position.slice(), rotation.slice()]);
        hknp.transforms.set(1, [
            [20, 21, 22],
            [0, 0, 0, 1],
        ]);
        hknp.transforms.set(2, [
            [30, 31, 32],
            [0, 0, 0, 1],
        ]);
        stepFrame(scene);
        hknp.HP_Body_SetQTransform.mockClear();

        resetPhysicsBodyInstances(world, body);

        expect(hknp.HP_Body_SetQTransform).toHaveBeenCalledTimes(2);
        expect([...hknp.transforms.values()]).toEqual(authoredNative);
        expect(mesh.thinInstances!.matrices).not.toBe(authoredMatrices);
        expect(mesh.thinInstances!.matrices).toEqual(authoredMatrices);

        (mesh.worldMatrix as unknown as Float32Array)[12] = 11;
        expect(() => resetPhysicsBodyInstances(world, body)).toThrow("carrier world transform");
    });

    it("rejects reset capture for ordinary and disposed bodies", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const ordinaryMesh = makeThinMesh();
        ordinaryMesh.thinInstances = undefined;
        const ordinary = createPhysicsBody(world, ordinaryMesh, PhysicsMotionType.DYNAMIC);
        expect(() => capturePhysicsBodyInstanceResetState(world, ordinary)).toThrow("thin-instance physics body");

        const thin = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);
        capturePhysicsBodyInstanceResetState(world, thin);
        removePhysicsBody(world, thin);
        expect(() => resetPhysicsBodyInstances(world, thin)).toThrow("does not belong");
    });

    it("writes every simulated transform back to the matrix slab once per step", async () => {
        const hknp = makeMockHknp();
        const scene = makeScene();
        const mesh = makeThinMesh();
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        hknp.transforms.set(1, [
            [1, 2, 3],
            [0, 0, 0, 1],
        ]);
        hknp.transforms.set(2, [
            [4, 5, 6],
            [0, 0, 0, 1],
        ]);

        stepFrame(scene);

        expect(Array.from(mesh.thinInstances!.matrices.slice(12, 15))).toEqual([1, 2, 3]);
        expect(Array.from(mesh.thinInstances!.matrices.slice(28, 31))).toEqual([4, 5, 6]);
        expect(mesh.thinInstances!._version).toBe(2);
        expect(mesh.thinInstances!._dirtyMin).toBe(0);
        expect(mesh.thinInstances!._dirtyMax).toBe(2);
        expect(mesh.position.set).not.toHaveBeenCalled();
    });

    it("removes and releases every native instance during disposal", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);
        expect(body._thinPendingActions).toBeInstanceOf(Uint8Array);

        disposePhysics(world);

        expect(body._thinPendingActions).toBeUndefined();
        expect(hknp.HP_World_RemoveBody).toHaveBeenCalledTimes(2);
        expect(hknp.HP_Body_Release).toHaveBeenCalledTimes(2);
    });

    it("removes and releases thin instances immediately outside after-step draining", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);
        expect(body._thinPendingActions).toBeInstanceOf(Uint8Array);

        removePhysicsBody(world, body);

        expect(body._thinPendingActions).toBeUndefined();
        expect(hknp.HP_World_RemoveBody).toHaveBeenCalledTimes(2);
        expect(hknp.HP_Body_Release).toHaveBeenCalledTimes(2);
        expect(world._thin!.resolve(1)).toBeNull();
        expect(world._thin!.resolve(2)).toBeNull();
    });

    it("reports Babylon.js-compatible collider indices for native collision events", async () => {
        const hknp = makeMockHknp();
        const memory = new ArrayBuffer(256);
        const address = 16;
        const ints = new Int32Array(memory, address);
        const floats = new Float32Array(memory, address);
        ints[0] = 1;
        ints[2] = 2;
        ints[18] = 1;
        floats[10] = 3;
        floats[11] = 8;
        floats[12] = 0;
        floats[13] = 1;
        floats[14] = 0;
        floats[15] = 0;
        floats[26] = 2.75;
        floats[27] = 8;
        floats[28] = 0;
        floats[34] = 4.5;
        const setEventMask = vi.fn();
        Object.assign(hknp, {
            HEAPU8: new Uint8Array(memory),
            EventType: {
                COLLISION_STARTED: { value: 1 },
                COLLISION_CONTINUED: { value: 2 },
                COLLISION_FINISHED: { value: 4 },
            },
            HP_World_GetCollisionEvents: vi.fn(() => [0, address]),
            HP_World_GetNextCollisionEvent: vi.fn(() => 0),
            HP_Body_SetEventMask: setEventMask,
        });

        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);
        const received = vi.fn();

        setPhysicsBodyCollisionEventsEnabled(world, body, true);
        onPhysicsCollision(world, received);
        const thinScan = vi.spyOn(world._thin!, "resolve");
        world._afterStep![0]!(1 / 60);

        expect(setEventMask).toHaveBeenCalledTimes(2);
        expect(thinScan).not.toHaveBeenCalled();
        expect(received).toHaveBeenCalledWith({
            collider: body,
            colliderIndex: 1,
            collidedAgainst: body,
            collidedAgainstIndex: 0,
            type: "STARTED",
            point: { x: 3, y: 8, z: 0 },
            normal: { x: 1, y: 0, z: 0 },
            impulse: 4.5,
            distance: -0.25,
        });
    });

    it("reports thin-instance indices from trigger events", async () => {
        const hknp = makeMockHknp();
        const memory = new ArrayBuffer(64);
        const address = 16;
        const event = new Int32Array(memory, address);
        event[0] = 8;
        event[2] = 2;
        event[6] = 1;
        Object.assign(hknp, {
            HEAPU8: new Uint8Array(memory),
            HP_World_GetTriggerEvents: vi.fn(() => [0, address]),
            HP_World_GetNextTriggerEvent: vi.fn(() => 0),
        });
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.STATIC);
        const received = vi.fn();

        onPhysicsTriggerBodies(world, received);
        world._afterStep![0]!(1 / 60);

        expect(received).toHaveBeenCalledWith({ type: "ENTERED", bodyA: body, bodyAIndex: 1, bodyB: body, bodyBIndex: 0 });
    });

    it("reports collisions when a participant is removed before event draining", async () => {
        const hknp = makeMockHknp();
        const releasedIds: number[] = [];
        let nextBodyId = 1;
        hknp.HP_Body_Create.mockImplementation(() => [0, [releasedIds.pop() ?? nextBodyId++]]);
        hknp.HP_Body_Release.mockImplementation((handle: number[]) => {
            releasedIds.push(handle[0]!);
        });
        const memory = new ArrayBuffer(256);
        const address = 16;
        const ints = new Int32Array(memory, address);
        ints[0] = 1;
        ints[2] = 2;
        ints[18] = 1;
        Object.assign(hknp, {
            HEAPU8: new Uint8Array(memory),
            EventType: {
                COLLISION_STARTED: { value: 1 },
                COLLISION_CONTINUED: { value: 2 },
                COLLISION_FINISHED: { value: 4 },
            },
            HP_World_GetCollisionEvents: vi.fn(() => [0, address]),
            HP_World_GetNextCollisionEvent: vi.fn(() => 0),
        });
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);
        const received = vi.fn();
        onPhysicsAfterStep(world, () => {
            removePhysicsBody(world, body);
            expect(hknp.HP_Body_Release).not.toHaveBeenCalled();
            createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);
        });
        onPhysicsCollision(world, received);

        stepFrame(scene);

        expect(received).toHaveBeenCalledWith(expect.objectContaining({ collider: body, colliderIndex: 1, collidedAgainst: body, collidedAgainstIndex: 0 }));
        expect(world._thin!.resolve(3)?.[2]).toBe(0);
        expect(world._thin!.resolve(4)?.[2]).toBe(1);
        expect(hknp.HP_Body_Release).toHaveBeenCalledTimes(2);
        const reusedBody = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);
        expect(world._thin!.resolve(2)).toEqual([reusedBody, expect.any(Array), 0]);
        expect(world._thin!.resolve(1)).toEqual([reusedBody, expect.any(Array), 1]);
    });

    it("matches ordinary collision body handles across number and BigInt IDs", () => {
        const hknp = makeMockHknp();
        const memory = new ArrayBuffer(256);
        const address = 16;
        const ints = new Int32Array(memory, address);
        ints[0] = 1;
        ints[2] = 1;
        ints[18] = 1;
        Object.assign(hknp, {
            HEAPU8: new Uint8Array(memory),
            EventType: {
                COLLISION_STARTED: { value: 1 },
                COLLISION_CONTINUED: { value: 2 },
                COLLISION_FINISHED: { value: 4 },
            },
            HP_World_GetCollisionEvents: vi.fn(() => [0, address]),
            HP_World_GetNextCollisionEvent: vi.fn(() => 0),
        });
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        const mesh = makeThinMesh();
        mesh.thinInstances = undefined;
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.STATIC);
        body._hkBody[0] = BigInt(1);
        const received = vi.fn();
        onPhysicsCollision(world, received);

        stepFrame(scene);

        expect(received).toHaveBeenCalledWith(expect.objectContaining({ collider: body, collidedAgainst: body }));
    });

    it("reports ordinary collisions when a participant is removed before event draining", () => {
        const hknp = makeMockHknp();
        const memory = new ArrayBuffer(256);
        const address = 16;
        const ints = new Int32Array(memory, address);
        ints[0] = 1;
        ints[2] = 1;
        ints[18] = 1;
        Object.assign(hknp, {
            HEAPU8: new Uint8Array(memory),
            EventType: {
                COLLISION_STARTED: { value: 1 },
                COLLISION_CONTINUED: { value: 2 },
                COLLISION_FINISHED: { value: 4 },
            },
            HP_World_GetCollisionEvents: vi.fn(() => [0, address]),
            HP_World_GetNextCollisionEvent: vi.fn(() => 0),
        });
        const scene = makeScene();
        const world = createHavokWorld(scene, hknp);
        const mesh = makeThinMesh();
        mesh.thinInstances = undefined;
        const body = createPhysicsBody(world, mesh, PhysicsMotionType.DYNAMIC);
        const received = vi.fn();
        onPhysicsAfterStep(world, () => {
            removePhysicsBody(world, body);
            expect(hknp.HP_Body_Release).not.toHaveBeenCalled();
        });
        onPhysicsCollision(world, received);

        stepFrame(scene);

        expect(received).toHaveBeenCalledWith(expect.objectContaining({ collider: body, collidedAgainst: body }));
        expect(hknp.HP_Body_Release).toHaveBeenCalledWith(body._hkBody);
        expect(world._bodies).not.toContain(body);
    });

    it("reports the thin-instance index from a raycast hit", async () => {
        const hknp = makeMockHknp();
        Object.assign(hknp, {
            HP_QueryCollector_Create: vi.fn(() => [0, ["collector"]]),
            HP_World_CastRayWithCollector: vi.fn(),
            HP_QueryCollector_GetNumHits: vi.fn(() => [0, 1]),
            HP_QueryCollector_GetCastRayResult: vi.fn(() => [0, [0.5, [[2], null, null, [0, 4, 0], [0, 1, 0], -1]]]),
        });
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.STATIC);

        const result = physicsRaycast(world, { x: 0, y: 10, z: 0 }, { x: 0, y: 0, z: 0 });

        expect(result.body).toBe(body);
        expect(result.bodyIndex).toBe(1);
    });

    it("applies character-controller impulses to the struck native instance", async () => {
        const hknp = makeMockHknp();
        const getLinearVelocity = vi.fn(() => [0, [-1, 0, 0]]);
        const applyImpulse = vi.fn();
        Object.assign(hknp, {
            HP_Body_GetMassProperties: vi.fn(() => [0, [[0, 0, 0], 2]]),
            HP_Body_GetQTransform: vi.fn(() => [
                0,
                [
                    [3, 8, 0],
                    [0, 0, 0, 1],
                ],
            ]),
            HP_Body_GetAngularVelocity: vi.fn(() => [0, [0, 0, 0]]),
            HP_Body_GetLinearVelocity: getLinearVelocity,
            HP_Body_ApplyImpulse: applyImpulse,
        });
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.DYNAMIC);
        const firstHandle = world._thin!.resolve(1)![1];
        const secondHandle = world._thin!.resolve(2)![1];
        expect(firstHandle).not.toBe(body._hkBody);
        expect(world._thin!.resolve(1)![1]).toBe(firstHandle);
        interface MutableController {
            _manifold: unknown[];
            _velocity: { x: number; y: number; z: number };
            _world: typeof world;
            _findBody(id: unknown, contact: { nativeBody: unknown; instanceIndex: number }): PhysicsBody | null;
            _getComWorld(body: PhysicsBody, nativeBody: unknown): { x: number; y: number; z: number };
            _resolveContacts(deltaTime: number, gravity: { x: number; y: number; z: number }): void;
            characterStrength: number;
            characterMass: number;
            onTriggerCollisionObservable: CharacterCollisionObservable;
        }
        const controller = Object.create(PhysicsCharacterController.prototype) as MutableController;
        controller._world = world;
        controller._velocity = { x: 0, y: 0, z: 0 };
        controller._manifold = [
            {
                position: { x: 3, y: 8, z: 0 },
                normal: { x: 1, y: 0, z: 0 },
                distance: 0,
                fraction: 0,
                body,
                nativeBody: firstHandle,
                instanceIndex: 0,
                allowedPenetration: 0,
            },
        ];
        controller.characterStrength = 1;
        controller.characterMass = 1;
        controller.onTriggerCollisionObservable = new CharacterCollisionObservable();
        const collision = vi.fn();
        controller.onTriggerCollisionObservable.add(collision);

        const resolvedFirst = { nativeBody: null, instanceIndex: -1 };
        expect(controller._findBody(firstHandle[0], resolvedFirst)).toBe(body);
        expect(resolvedFirst).toEqual({ nativeBody: firstHandle, instanceIndex: 0 });
        const resolvedSecond = { nativeBody: null, instanceIndex: -1 };
        expect(controller._findBody(secondHandle[0], resolvedSecond)).toBe(body);
        expect(resolvedSecond).toEqual({ nativeBody: secondHandle, instanceIndex: 1 });
        expect(controller._getComWorld(body, firstHandle)).toEqual({ x: 3, y: 8, z: 0 });
        controller._resolveContacts(1 / 60, { x: 0, y: 0, z: 0 });

        expect(collision).toHaveBeenCalledWith(expect.objectContaining({ collider: body, colliderIndex: 0 }));
        expect(getLinearVelocity).toHaveBeenCalledWith(firstHandle);
        expect(applyImpulse).toHaveBeenCalledTimes(1);
        expect(applyImpulse).toHaveBeenCalledWith(firstHandle, [3, 8, 0], expect.any(Array));
        expect(applyImpulse).not.toHaveBeenCalledWith(secondHandle, expect.anything(), expect.anything());
    });

    it("drops tracked instance handles and contacts on controller disposal", async () => {
        const hknp = makeMockHknp();
        const world = createHavokWorld(makeScene(), hknp);
        await enableHavokThinInstancePhysics(world);
        const body = createPhysicsBody(world, makeThinMesh(), PhysicsMotionType.ANIMATED);
        const instanceHandle = world._thin!.resolve(2)![1] as object;
        interface DisposableController {
            _world: typeof world;
            _body: PhysicsBody;
            _shape: PhysicsShape;
            _startCollector: unknown;
            _castCollector: unknown;
            _bodyTracking: WeakMap<object, { prev: number[]; frameId: number }>;
            _manifold: unknown[];
            dispose(): void;
        }
        const controller = Object.create(PhysicsCharacterController.prototype) as DisposableController;
        controller._world = world;
        controller._body = body;
        controller._shape = { _hkShape: ["shape"], _type: PhysicsShapeType.CAPSULE };
        controller._startCollector = ["start"];
        controller._castCollector = ["cast"];
        controller._bodyTracking = new WeakMap([[instanceHandle, { prev: new Array(16), frameId: 1 }]]);
        controller._manifold = [{ body, nativeBody: instanceHandle }];

        controller.dispose();

        expect(controller._bodyTracking.has(instanceHandle)).toBe(false);
        expect(controller._manifold).toHaveLength(0);
    });
});
