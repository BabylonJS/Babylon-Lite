import { describe, expect, it, vi } from "vitest";
import { allocateF64Mat4 } from "../../../packages/babylon-lite/src/math/_mat4-storage-f64";
import { _resetMatrixAllocatorForTests, _setHpmAllocator } from "../../../packages/babylon-lite/src/math/_matrix-allocator";
import { composeMat4IntoBuffer } from "../../../packages/babylon-lite/src/math/compose-mat4-into-buffer";
import { createSceneContext, onBeforeRender, registerScene, unregisterScene, type SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import type { PhysicsBody, PhysicsConstraint } from "../../../packages/babylon-lite/src/physics/havok";
import type { Mesh } from "../../../packages/babylon-lite/src/mesh/mesh";
import { PhysicsMotionType } from "../../../packages/babylon-lite/src/physics/physics-motion-types";
import { renderFrame, type EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import type { RenderTargetSignature } from "../../../packages/babylon-lite/src/engine/render-target";
import { createFreeCamera } from "../../../packages/babylon-lite/src/camera/free-camera";
import { addTask } from "../../../packages/babylon-lite/src/frame-graph/frame-graph-actions";
import { createFrameGraphContext, registerFrameGraphContext } from "../../../packages/babylon-lite/src/frame-graph/frame-graph-context";
import { createRenderTask } from "../../../packages/babylon-lite/src/frame-graph/render-task";
import type { DrawUpdateContext, Renderable } from "../../../packages/babylon-lite/src/render/renderable";
import { createPhysicsDebugLineMaterial, physicsDebugLineGroupBuilder } from "../../../packages/babylon-lite/src/physics/physics-debug-line-material";
import { createTransformNode } from "../../../packages/babylon-lite/src/scene/transform-node";
import { onSceneChange } from "../../../packages/babylon-lite/src/scene/scene-change";
import {
    createHavokWorld,
    createPhysicsBody,
    disposePhysics,
    enableHavokThinInstancePhysics,
    releasePhysicsConstraint,
    PhysicsConstraintType,
} from "../../../packages/babylon-lite/src/physics/havok";
import {
    _copyPhysicsBodyPose,
    createPhysicsViewer,
    disposePhysicsViewer,
    getPhysicsConstraintDebug,
    hidePhysicsConstraint,
    showPhysicsConstraint,
} from "../../../packages/babylon-lite/src/physics/physics-viewer";

function setup() {
    const hknp = {
        HP_World_Create: vi.fn(() => [0, {}]),
        HP_World_SetGravity: vi.fn(),
        HP_World_Release: vi.fn(),
        HP_Body_GetQTransform: vi.fn(() => [
            0,
            [
                [2, 3, 4],
                [0, 0, 0, 1],
            ],
        ]),
        HP_Constraint_SetEnabled: vi.fn(),
        HP_Constraint_Release: vi.fn(),
    };
    const scene = {
        surface: {
            engine: {
                _retirements: null,
                _device: {
                    createBuffer: ({ size }: { size: number }) => ({
                        getMappedRange: () => new ArrayBuffer(size),
                        unmap: vi.fn(),
                        destroy: vi.fn(),
                    }),
                    queue: { writeBuffer: vi.fn() },
                },
            },
        },
        meshes: [],
        lights: [],
        shadowGenerators: [],
        _beforeRender: [],
        _disposables: [],
        _renderables: [],
        _materialSwapQueue: [],
        _groups: new Map(),
        _meshDisposables: new Map(),
        _deferredBuilders: [],
        _renderableVersion: 0,
        _frameGraph: { _tasks: [] },
    } as unknown as SceneContext;
    const world = createHavokWorld(scene, hknp);
    const viewer = createPhysicsViewer(scene, world);
    const body = { node: createTransformNode("body"), _world: world } as unknown as PhysicsBody;
    function constraint(bodyA: PhysicsBody = body, options: PhysicsConstraint["options"] = {}): PhysicsConstraint {
        const c: PhysicsConstraint = {
            _hkConstraint: {},
            _isDisposed: false,
            bodyA,
            bodyB: body,
            type: PhysicsConstraintType.BALL_AND_SOCKET,
            options,
        };
        (world._constraints ??= []).push(c);
        return c;
    }
    return { hknp, scene, world, viewer, constraint };
}

function setupDebugLineDevice() {
    const createBuffer = vi.fn(({ size }: { size: number }) => ({ getMappedRange: () => new ArrayBuffer(size), unmap: vi.fn(), destroy: vi.fn() }));
    const contents = new Map<object, Float32Array>();
    const device = {
        createBuffer,
        createBindGroup: vi.fn((desc: { entries: { resource: { buffer: object } }[] }) => ({ meshBuffer: desc.entries[0]!.resource.buffer })),
        createBindGroupLayout: vi.fn(() => ({})),
        createPipelineLayout: vi.fn(() => ({})),
        createShaderModule: vi.fn(() => ({})),
        createRenderPipeline: vi.fn(() => ({})),
        queue: { writeBuffer: vi.fn((buffer: object, _offset: number, data: Float32Array) => contents.set(buffer, data.slice())), submit: vi.fn() },
    };
    const pass = { setVertexBuffer: vi.fn(), setIndexBuffer: vi.fn(), setBindGroup: vi.fn(), drawIndexed: vi.fn() };
    const drawnOffset = (): number => contents.get((pass.setBindGroup.mock.lastCall![1] as { meshBuffer: object }).meshBuffer)![12]!;
    return { createBuffer, contents, device, pass, drawnOffset };
}

function createDebugLineMesh(): Mesh {
    const mesh = createTransformNode("line", 100, 0, 0) as unknown as Mesh;
    (mesh as { _gpu: unknown })._gpu = { positionBuffer: {}, indexBuffer: {}, indexFormat: "uint32", indexCount: 2, _baseVertex: 0 };
    mesh.material = createPhysicsDebugLineMaterial([1, 0, 0, 1]);
    return mesh;
}

describe("physics constraint viewer", () => {
    function anchorA(viewer: ReturnType<typeof setup>["viewer"]): [number, number, number] {
        // First line is constraintAxisAX; its first endpoint is the pivotA anchor.
        const { mesh, positions: p } = viewer._constraintLines[0]!;
        return [mesh.worldMatrix[12]! + p[0]!, mesh.worldMatrix[13]! + p[1]!, mesh.worldMatrix[14]! + p[2]!];
    }

    it("places anchors in the unscaled rigid frame of a scaled body without native calls", () => {
        const { viewer, world, hknp, constraint } = setup();
        const scaled = { node: createTransformNode("scaled", 5, 0, 0, 0, 0, 0, 1, 2, 0.03, 1), _world: world } as unknown as PhysicsBody;
        const calls = Object.values(hknp).reduce((n, fn) => n + fn.mock.calls.length, 0);
        showPhysicsConstraint(viewer, getPhysicsConstraintDebug(constraint(scaled, { pivotA: { x: 1, y: 0, z: 0 } })));
        const [x, y, z] = anchorA(viewer);
        expect(x).toBeCloseTo(6);
        expect(y).toBeCloseTo(0);
        expect(z).toBeCloseTo(0);
        expect(Object.values(hknp).reduce((n, fn) => n + fn.mock.calls.length, 0)).toBe(calls);
    });

    describe("physics body viewer", () => {
        it("uses the simulated world pose rather than a moved parent's rendered pose", () => {
            const { hknp, world } = setup();
            const parent = createTransformNode("parent", 10, 0, 0);
            const child = createTransformNode("child", 1, 0, 0);
            child.parent = parent;
            parent.children.push(child);
            const body = { node: child, _world: world, _hkBody: {}, motionType: PhysicsMotionType.STATIC } as unknown as PhysicsBody;
            world._bodies.push(body);
            const mesh = createTransformNode("debug") as unknown as Mesh;

            expect(_copyPhysicsBodyPose(body, mesh)).toBe(true);
            expect([mesh.position.x, mesh.position.y, mesh.position.z]).toEqual([2, 3, 4]);
            parent.position.x = 20;
            expect(_copyPhysicsBodyPose(body, mesh)).toBe(true);
            expect(mesh.position.x).toBe(2);
            expect(hknp.HP_Body_GetQTransform).toHaveBeenCalledTimes(2);
        });

        it("adds the floating-origin region and skips removed or disposed bodies", () => {
            const { hknp, world } = setup();
            const body = { node: createTransformNode("body"), _world: world, _hkBody: {}, _region: { origin: { x: 5_000_000, y: 0, z: 0 } } } as unknown as PhysicsBody;
            world._bodies.push(body);
            const mesh = createTransformNode("debug") as unknown as Mesh;

            expect(_copyPhysicsBodyPose(body, mesh)).toBe(true);
            expect(mesh.position.x).toBe(5_000_002);
            body._removed = true;
            hknp.HP_Body_GetQTransform.mockClear();
            expect(_copyPhysicsBodyPose(body, mesh)).toBe(false);
            body._removed = false;
            world._disposed = true;
            expect(_copyPhysicsBodyPose(body, mesh)).toBe(false);
            expect(hknp.HP_Body_GetQTransform).not.toHaveBeenCalled();
        });

        it("keeps the caller's debug-mesh scale and reads each body once per update", () => {
            const { hknp, world, viewer, constraint } = setup();
            const body = { node: createTransformNode("body"), _world: world, _hkBody: {}, motionType: PhysicsMotionType.STATIC } as unknown as PhysicsBody;
            world._bodies.push(body);
            const mesh = createTransformNode("debug") as unknown as Mesh;
            mesh.scaling.set(1.05, 1.05, 1.05);
            viewer._bodies.push(body);
            viewer._meshes.push(mesh);
            showPhysicsConstraint(viewer, getPhysicsConstraintDebug(constraint(body, { pivotA: { x: 1, y: 0, z: 0 } })));
            hknp.HP_Body_GetQTransform.mockClear();

            viewer._update();
            expect([mesh.position.x, mesh.position.y, mesh.position.z]).toEqual([2, 3, 4]);
            expect([mesh.scaling.x, mesh.scaling.y, mesh.scaling.z]).toEqual([1.05, 1.05, 1.05]);
            expect(anchorA(viewer)).toEqual([3, 3, 4]);
            // One read each for the shown body (mesh + constraint A frame) and the constraint's body B.
            expect(hknp.HP_Body_GetQTransform).toHaveBeenCalledTimes(2);
            viewer._update();
            expect(hknp.HP_Body_GetQTransform).toHaveBeenCalledTimes(4);
        });
    });

    it("anchors parented constraint frames to the simulated pose once the viewer updates", () => {
        const { viewer, world, hknp, constraint } = setup();
        const parent = createTransformNode("parent", 10, 0, 0);
        const child = createTransformNode("child", 1, 0, 0);
        child.parent = parent;
        parent.children.push(child);
        const body = { node: child, _world: world, _hkBody: {}, motionType: PhysicsMotionType.STATIC } as unknown as PhysicsBody;
        world._bodies.push(body);
        const calls = hknp.HP_Body_GetQTransform.mock.calls.length;
        showPhysicsConstraint(viewer, getPhysicsConstraintDebug(constraint(body, { pivotA: { x: 1, y: 0, z: 0 } })));
        expect(hknp.HP_Body_GetQTransform.mock.calls.length).toBe(calls);

        viewer._update();
        expect(anchorA(viewer)).toEqual([3, 3, 4]);
        expect(hknp.HP_Body_GetQTransform.mock.calls.length).toBeGreaterThan(calls);
        parent.position.x = 20;
        viewer._update();
        expect(anchorA(viewer)).toEqual([3, 3, 4]);
    });

    it("preserves sub-metre constraint axes at floating-origin coordinates on show and update", () => {
        // Floating-origin engines require high-precision world matrices.
        _setHpmAllocator(allocateF64Mat4);
        try {
            const { viewer, world, hknp, constraint } = setup();
            const originX = 5_000_000;
            const body = {
                node: createTransformNode("far body", originX, 0, 0),
                _world: world,
                _region: { origin: { x: originX, y: 0, z: 0 } },
            } as unknown as PhysicsBody;
            showPhysicsConstraint(viewer, getPhysicsConstraintDebug(constraint(body, { pivotA: { x: 0.3, y: 0, z: 0 } })));
            const { mesh, positions } = viewer._constraintLines[0]!;
            const cameraRelativeX = (endpoint: number) => mesh.worldMatrix[12]! - originX + positions[3 * endpoint]!;
            expect(cameraRelativeX(0)).toBeCloseTo(0.3, 6);
            expect(cameraRelativeX(1)).toBeCloseTo(0.7, 6);

            hknp.HP_Body_GetQTransform.mockReturnValue([
                0,
                [
                    [0.125, 0, 0],
                    [0, 0, 0, 1],
                ],
            ]);
            viewer._update();
            expect(cameraRelativeX(0)).toBeCloseTo(0.425, 6);
            expect(cameraRelativeX(1)).toBeCloseTo(0.825, 6);
        } finally {
            _resetMatrixAllocatorForTests();
        }
    });

    it.each(["task", "scene"])("keeps each camera's debug-line offset and disposes every %s-owned buffer", async (owner) => {
        const { createBuffer, contents, device, pass, drawnOffset } = setupDebugLineDevice();
        const engine = { _device: device } as unknown as EngineContext;
        const scene = { surface: { engine }, _disposables: [], _meshDisposables: new Map() } as unknown as SceneContext;
        const nextFrame = (): void => {
            engine._currentEncoder = {} as GPUCommandEncoder;
        };
        nextFrame();
        const mesh = createDebugLineMesh();
        const resources = { _lifetimeDisposers: [] as (() => void)[] };
        const { rebuildSingle, renderables } = await physicsDebugLineGroupBuilder(scene, owner === "scene" ? [mesh] : []);
        const renderable = owner === "task" ? (rebuildSingle!(scene, mesh, undefined, resources as never) as Renderable) : renderables[0]!;
        const signature = { _colorFormat: "bgra8unorm", _sampleCount: 1 } as RenderTargetSignature;
        const camera = (x: number) =>
            ({ _useFloatingOrigin: true, worldMatrixVersion: 1, worldMatrix: createTransformNode("camera", x, 0, 0).worldMatrix }) as unknown as DrawUpdateContext["_camera"];
        const cameraA = camera(10);
        const cameraB = camera(40);

        // Both views record before either draw executes, as two render tasks do within one frame.
        const viewA = renderable.bind(engine, signature);
        const viewB = renderable.bind(engine, signature);
        viewA.update!({ _camera: cameraA } as DrawUpdateContext);
        viewB.update!({ _camera: cameraB } as DrawUpdateContext);
        viewA.draw(pass as unknown as GPURenderPassEncoder, engine);
        expect(drawnOffset()).toBe(90);
        viewB.draw(pass as unknown as GPURenderPassEncoder, engine);
        expect(drawnOffset()).toBe(60);

        const buffers = createBuffer.mock.calls.length;
        nextFrame();
        const rebound = renderable.bind(engine, signature);
        rebound.update!({ _camera: cameraA } as DrawUpdateContext);
        rebound.draw(pass as unknown as GPURenderPassEncoder, engine);
        expect(drawnOffset()).toBe(90);
        expect(createBuffer.mock.calls.length).toBe(buffers);

        // Replacing the camera every frame recycles the previous frame's slots instead of growing history.
        for (let i = 0; i < 5; i++) {
            nextFrame();
            viewA.update!({ _camera: camera(i) } as DrawUpdateContext);
            viewA.draw(pass as unknown as GPURenderPassEncoder, engine);
            expect(drawnOffset()).toBe(100 - i);
        }
        // Absolute (non-floating-origin) views are camera-independent and share one slot.
        nextFrame();
        viewA.update!({ _camera: null } as DrawUpdateContext);
        viewB.update!({ _camera: { worldMatrixVersion: 1 } } as unknown as DrawUpdateContext);
        viewB.draw(pass as unknown as GPURenderPassEncoder, engine);
        expect(drawnOffset()).toBe(100);
        expect(createBuffer.mock.calls.length).toBe(buffers);

        // Only A ran last frame; this frame runs B, A, C. A repeating must not end the frame early, so C
        // cannot take B's buffer before the shared submit.
        nextFrame();
        viewA.update!({ _camera: cameraA } as DrawUpdateContext);
        nextFrame();
        const viewC = renderable.bind(engine, signature);
        const cameraC = camera(70);
        viewB.update!({ _camera: cameraB } as DrawUpdateContext);
        viewA.update!({ _camera: cameraA } as DrawUpdateContext);
        viewC.update!({ _camera: cameraC } as DrawUpdateContext);
        const submitted = [viewB, viewA, viewC].map((view) => {
            view.draw(pass as unknown as GPURenderPassEncoder, engine);
            return pass.setBindGroup.mock.lastCall![1] as { meshBuffer: object };
        });
        expect(new Set(submitted.map((group) => group.meshBuffer)).size).toBe(3);
        expect(submitted.map((group) => contents.get(group.meshBuffer)![12])).toEqual([60, 90, 30]);

        const disposers = owner === "task" ? resources._lifetimeDisposers : scene._meshDisposables.get(mesh);
        expect(disposers).toHaveLength(4); // material + initial slot + two slots allocated during drawing
        for (const dispose of disposers!) {
            dispose();
        }
        for (const { value: buffer } of createBuffer.mock.results) {
            expect(buffer.destroy).toHaveBeenCalledTimes(1);
        }
    });

    it("reuses debug-line slots when a standalone graph replaces cameras after unregistering the source scene", async () => {
        const { createBuffer, device, pass, drawnOffset } = setupDebugLineDevice();
        const engine = {
            _device: {
                ...device,
                createCommandEncoder: () => ({ beginRenderPass: () => ({ ...pass, setPipeline: vi.fn(), executeBundles: vi.fn(), end: vi.fn() }), finish: () => ({}) }),
                createRenderBundleEncoder: () => ({ setBindGroup: vi.fn(), finish: () => ({}) }),
            },
            canvas: { width: 64, height: 64 },
            format: "bgra8unorm",
            scRT: { _eager: true, _descriptor: { format: "bgra8unorm", samples: 1 }, _width: 64, _height: 64 },
            _context: { getCurrentTexture: () => ({ width: 64, height: 64, createView: () => ({}) }) },
            _cbs: [],
            _renderingContexts: [],
        } as unknown as EngineContext;
        Object.assign(engine, { engine, surfaces: [engine] });
        const scene = createSceneContext(engine, { defaultRenderTask: false });
        const mesh = createDebugLineMesh();
        const { renderables } = await physicsDebugLineGroupBuilder(scene, [mesh]);
        scene._renderables.push(...renderables);
        const sceneUpdate = vi.fn();
        onBeforeRender(scene, sceneUpdate);
        await registerScene(scene);
        const graph = createFrameGraphContext(engine);
        const task = createRenderTask({ name: "borrowed lines", rt: engine.scRT, sharedRt: true }, engine, scene);
        addTask(graph.frameGraph, task);
        registerFrameGraphContext(graph);

        const replaceCamera = (x: number): void => {
            const camera = createFreeCamera({ x, y: 0, z: 0 }, { x, y: 0, z: 1 });
            camera._useFloatingOrigin = true;
            task.config.cam = camera;
        };
        replaceCamera(10);
        renderFrame(engine, 16);
        expect(drawnOffset()).toBe(90);
        const buffers = createBuffer.mock.calls.length;
        unregisterScene(scene);

        for (const x of [20, 30, 40]) {
            replaceCamera(x);
            renderFrame(engine, 16);
            expect(drawnOffset()).toBe(100 - x);
        }
        expect(sceneUpdate).toHaveBeenCalledTimes(1);
        expect(device.queue.submit).toHaveBeenCalledTimes(4);
        expect(createBuffer.mock.calls.length).toBe(buffers);
    });

    it("ignores mirroring scale on ordinary bodies, matching the position/rotation Havok simulates", () => {
        const { viewer, world, constraint } = setup();
        const mirrored = { node: createTransformNode("mirrored", 0, 0, 0, 0, 0, 0, 1, -1, 1, 1), _world: world } as unknown as PhysicsBody;
        showPhysicsConstraint(viewer, getPhysicsConstraintDebug(constraint(mirrored, { pivotA: { x: 0, y: 1, z: 0 } })));
        const [x, y, z] = anchorA(viewer);
        expect(x).toBeCloseTo(0);
        expect(y).toBeCloseTo(1);
        expect(z).toBeCloseTo(0);
    });

    it("places thin-body anchors at instance 0's rigid pose", () => {
        const { viewer, world, constraint } = setup();
        // Instance 0: 90° about Z, uniform scale 3, translated (0, 2, 0); carrier translated (10, 0, 0).
        const matrices = new Float32Array(32);
        matrices.set([0, 3, 0, 0, -3, 0, 0, 0, 0, 0, 3, 0, 0, 2, 0, 1]);
        const carrier = Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1]);
        const thinWorld = { ...world, _thin: { count: () => 2 } };
        const thin = { node: { worldMatrix: carrier, thinInstances: { matrices, count: 2 } }, _world: thinWorld } as unknown as PhysicsBody;
        showPhysicsConstraint(viewer, getPhysicsConstraintDebug(constraint(thin, { pivotA: { x: 1, y: 0, z: 0 } })));
        const [x, y, z] = anchorA(viewer);
        expect(x).toBeCloseTo(10);
        expect(y).toBeCloseTo(3);
        expect(z).toBeCloseTo(0);
    });

    it.each([2, -2])("matches native thin constraint anchors and axes with sheared carrier scale X = %s", async (scaleX) => {
        const { viewer, world, hknp, constraint } = setup();
        const seedTransform = vi.fn<(handle: object, pose: [number[], number[]]) => void>();
        Object.assign(hknp, {
            MotionType: { STATIC: 0 },
            HP_Body_Create: () => [0, {}],
            HP_Body_SetMotionType: vi.fn(),
            HP_World_AddBody: vi.fn(),
            HP_Body_SetQTransform: seedTransform,
        });
        await enableHavokThinInstancePhysics(world);
        // Instance 0 rotated 45° about Z under nonuniform carrier scale gives a sheared basis.
        const c = Math.SQRT1_2;
        const matrices = Float32Array.from([c, c, 0, 0, -c, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        const carrier = createTransformNode("carrier", 3, 5, 0, 0, 0, 0, 1, scaleX, 1, 1);
        Object.assign(carrier, { thinInstances: { matrices, count: 1 } });
        const thin = createPhysicsBody(world, carrier, PhysicsMotionType.STATIC);
        const [p, q] = seedTransform.mock.lastCall![1];
        const native = new Float64Array(16);
        composeMat4IntoBuffer(native, 0, p[0]!, p[1]!, p[2]!, q[0]!, q[1]!, q[2]!, q[3]!, 1, 1, 1);

        showPhysicsConstraint(viewer, getPhysicsConstraintDebug(constraint(thin, { pivotA: { x: 1, y: 0, z: 0 }, perpAxisA: { x: 0, y: 1, z: 0 } })));
        const anchor = anchorA(viewer);
        const yAxis = viewer._constraintLines[1]!.positions.subarray(3);
        const length = Math.hypot(...yAxis);
        for (let i = 0; i < 3; i++) {
            expect(anchor[i]).toBeCloseTo(native[i]! + native[12 + i]!, 6);
            expect(yAxis[i]! / length).toBeCloseTo(native[4 + i]!, 6);
        }
        expect(hknp.HP_Body_GetQTransform).not.toHaveBeenCalled();
    });

    it("shares the Float32 conditioning convention between the thin seed, ACTION target and viewer", async () => {
        const { viewer, world, hknp, constraint } = setup();
        const seedTransform = vi.fn<(handle: object, pose: [number[], number[]]) => void>();
        const targetTransform = vi.fn<(handle: object, pose: [number[], number[]]) => void>();
        Object.assign(hknp, {
            MotionType: { KINEMATIC: 1 },
            HP_Body_Create: () => [0, {}],
            HP_Body_SetMotionType: vi.fn(),
            HP_World_AddBody: vi.fn(),
            HP_Body_SetQTransform: seedTransform,
            HP_Body_SetTargetQTransform: targetTransform,
        });
        await enableHavokThinInstancePhysics(world);
        const matrices = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        // The inverse is valid in Float64, but the effective pose must ignore the negative sign at Float32 precision.
        const worldMatrix = new Float64Array([1, 0, 0, 0, 1, -1e-7, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        const carrier = { worldMatrix, worldMatrixVersion: 0, thinInstances: { matrices, count: 1 } } as unknown as Mesh;
        const thin = createPhysicsBody(world, carrier, PhysicsMotionType.ANIMATED);
        const q = seedTransform.mock.lastCall![1][1].slice();
        expect(q[2]).toBeLessThan(0);

        world._thin!.target(thin);
        expect(targetTransform.mock.lastCall![1][1]).toEqual(q);
        showPhysicsConstraint(viewer, getPhysicsConstraintDebug(constraint(thin, { pivotA: { x: 1, y: 0, z: 0 } })));
        const [x, y, z] = anchorA(viewer);
        expect(x).toBeCloseTo(1 - 2 * q[2]! ** 2, 6);
        expect(y).toBeCloseTo(2 * q[2]! * q[3]!, 6);
        expect(z).toBeCloseTo(0, 6);
    });

    it("hides exactly one group including arrowheads, preserves other groups, and rejects duplicate shows", () => {
        const { viewer, scene, constraint } = setup();
        const a = getPhysicsConstraintDebug(constraint());
        const b = getPhysicsConstraintDebug(constraint());
        const shown = showPhysicsConstraint(viewer, a);
        expect(shown.length).toBeGreaterThan(0);
        const groupA = [...viewer._constraintMeshes];
        const count = scene.meshes.length;
        expect(showPhysicsConstraint(viewer, a)).toEqual([]);
        expect(scene.meshes).toHaveLength(count);
        showPhysicsConstraint(viewer, b);
        const groupB = [...viewer._constraintGroups[1]!];
        const linesB = viewer._constraintLines.filter((entry) => groupB.includes(entry.mesh));
        const disksB = viewer._constraintDisks.filter((entry) => groupB.includes(entry.mesh));
        const arrowsB = viewer._constraintArrowheads.filter((entry) => groupB.includes(entry.mesh));
        expect(linesB.length).toBeGreaterThan(0);
        expect(disksB.length).toBeGreaterThan(0);
        expect(arrowsB.length).toBeGreaterThan(0);
        expect(hidePhysicsConstraint(viewer, a)).toBe(true);
        expect(hidePhysicsConstraint(viewer, a)).toBe(false);
        expect(viewer._constraintMeshes).toEqual(groupB);
        expect(scene.meshes).toEqual(groupB);
        for (const mesh of groupA) {
            expect(scene.meshes).not.toContain(mesh);
        }
        expect(viewer._constraintLines).toEqual(linesB);
        expect(viewer._constraintDisks).toEqual(disksB);
        expect(viewer._constraintArrowheads).toEqual(arrowsB);
        expect(viewer._constraintKeys).toEqual([b]);
        expect(scene._beforeRender).toContain(viewer._update);
        expect(hidePhysicsConstraint(viewer, b)).toBe(true);
        expect(scene.meshes).toEqual([]);
        expect(viewer._constraintGroups).toEqual([]);
        expect(viewer._constraintKeys).toEqual([]);
        expect(viewer._constraintLines).toEqual([]);
        expect(viewer._constraintDisks).toEqual([]);
        expect(viewer._constraintArrowheads).toEqual([]);
        expect(scene._beforeRender).not.toContain(viewer._update);
    });

    it.each(["release", "dispose"] as const)("hides safely after native %s without further native calls", (action) => {
        const { viewer, world, hknp, constraint } = setup();
        const c = constraint();
        showPhysicsConstraint(viewer, getPhysicsConstraintDebug(c));
        if (action === "release") {
            releasePhysicsConstraint(world, c);
        } else {
            disposePhysics(world);
        }
        for (const spy of Object.values(hknp)) {
            spy.mockClear();
        }
        expect(hidePhysicsConstraint(viewer, getPhysicsConstraintDebug(c))).toBe(true);
        for (const spy of Object.values(hknp)) {
            expect(spy).not.toHaveBeenCalled();
        }
    });

    it("defers scene-change listeners until a shown constraint is fully registered", () => {
        const { viewer, scene, constraint } = setup();
        const a = getPhysicsConstraintDebug(constraint());
        const b = getPhysicsConstraintDebug(constraint());
        let reentered = false;
        const off = onSceneChange(scene, () => {
            if (reentered) {
                return;
            }
            reentered = true;
            expect(showPhysicsConstraint(viewer, a)).toEqual([]);
            showPhysicsConstraint(viewer, b);
        });
        const groupA = showPhysicsConstraint(viewer, a);
        off();
        expect(viewer._constraintKeys).toEqual([a, b]);
        const groupB = viewer._constraintGroups[1]!;
        expect(viewer._constraintGroups[0]!.some((mesh) => groupB.includes(mesh))).toBe(false);
        expect(groupA.every((mesh) => viewer._constraintGroups[0]!.includes(mesh))).toBe(true);
        expect(hidePhysicsConstraint(viewer, a)).toBe(true);
        expect(scene.meshes).toEqual(groupB);
        expect(viewer._constraintMeshes).toEqual(groupB);
    });

    it("keeps bookkeeping consistent when a listener re-enters hide", () => {
        const { viewer, scene, constraint } = setup();
        const a = getPhysicsConstraintDebug(constraint());
        const b = getPhysicsConstraintDebug(constraint());
        showPhysicsConstraint(viewer, a);
        showPhysicsConstraint(viewer, b);
        const groupB = [...viewer._constraintGroups[1]!];
        const reentrantResults: boolean[] = [];
        const off = onSceneChange(scene, (event) => {
            if (event.type === "removed") {
                reentrantResults.push(hidePhysicsConstraint(viewer, a));
            }
        });
        expect(hidePhysicsConstraint(viewer, a)).toBe(true);
        off();
        expect(reentrantResults.length).toBeGreaterThan(0);
        expect(reentrantResults.every((result) => !result)).toBe(true);
        expect(viewer._constraintKeys).toEqual([b]);
        expect(viewer._constraintGroups).toEqual([groupB]);
        expect(viewer._constraintMeshes).toEqual(groupB);
        expect(scene.meshes).toEqual(groupB);
    });

    it("clears every group and update entry on viewer disposal", () => {
        const { viewer, scene, constraint } = setup();
        showPhysicsConstraint(viewer, getPhysicsConstraintDebug(constraint()));
        showPhysicsConstraint(viewer, getPhysicsConstraintDebug(constraint()));
        disposePhysicsViewer(viewer);
        expect(scene.meshes).toEqual([]);
        expect(viewer._constraintMeshes).toEqual([]);
        expect(viewer._constraintKeys).toEqual([]);
        expect(viewer._constraintGroups).toEqual([]);
        expect(viewer._constraintLines).toEqual([]);
        expect(viewer._constraintDisks).toEqual([]);
        expect(viewer._constraintArrowheads).toEqual([]);
    });

    it("removes every mesh when a listener re-enters hide during viewer disposal", () => {
        const { viewer, scene, constraint } = setup();
        const a = getPhysicsConstraintDebug(constraint());
        const b = getPhysicsConstraintDebug(constraint());
        showPhysicsConstraint(viewer, a);
        showPhysicsConstraint(viewer, b);
        const reentrantResults: boolean[] = [];
        const off = onSceneChange(scene, (event) => {
            if (event.type === "removed") {
                reentrantResults.push(hidePhysicsConstraint(viewer, a), hidePhysicsConstraint(viewer, b));
            }
        });
        disposePhysicsViewer(viewer);
        off();
        expect(reentrantResults.length).toBeGreaterThan(0);
        expect(reentrantResults.every((result) => !result)).toBe(true);
        expect(scene.meshes).toEqual([]);
        expect(viewer._constraintMeshes).toEqual([]);
        expect(viewer._constraintKeys).toEqual([]);
        expect(viewer._constraintGroups).toEqual([]);
        expect(scene._beforeRender).not.toContain(viewer._update);
    });
});
