import { afterEach, describe, expect, it } from "vitest";
import { createScene378NpeJson, SCENE378_ALIGNMENT, SCENE378_CAMERA } from "../../../lab/lite/src/shared/scene378-npe-camera";
import { createArcRotateCamera } from "../../../packages/babylon-lite/src/camera/arc-rotate";
import { _resetMatrixAllocatorForTests } from "../../../packages/babylon-lite/src/math/_matrix-allocator";
import type { Vec3 } from "../../../packages/babylon-lite/src/math/types";
import { npeBlock as alignAngleBlock } from "../../../packages/babylon-lite/src/particle/node/blocks/align-angle-block";
import { npeBlock as particleInputBlock } from "../../../packages/babylon-lite/src/particle/node/blocks/particle-input-block";
import { buildNodeParticleSet, type NpeBuildContext } from "../../../packages/babylon-lite/src/particle/node/npe-build";
import { parseNodeParticleSource } from "../../../packages/babylon-lite/src/particle/node/npe-parser";
import type { ParsedParticleBlock } from "../../../packages/babylon-lite/src/particle/node/npe-types";
import type { NpeGetter } from "../../../packages/babylon-lite/src/particle/node/npe-value";
import { animateParticleSystem, createParticleSystem, startParticleSystem } from "../../../packages/babylon-lite/src/particle/particle-system";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene";

type ArcRotateCamera = ReturnType<typeof createArcRotateCamera>;

afterEach(() => {
    _resetMatrixAllocatorForTests();
});

function createCameraScene(camera: ArcRotateCamera | null): SceneContext {
    return { camera, surface: { canvas: { width: 100, height: 100 } }, _beforeRender: [], _deferredBuilders: [], _disposables: [] } as unknown as SceneContext;
}

/** Mirror scene disposal's early release, then fail the test on any later camera read. */
function disposeCameraScene(scene: SceneContext): void {
    scene._z = true;
    scene._earlyDispose?.();
    Object.defineProperty(scene, "camera", {
        get: () => {
            throw new Error("read the camera of a disposed scene");
        },
    });
}

function block(className: string, serialized: Record<string, unknown> = {}): ParsedParticleBlock {
    return { id: 1, className, name: className, inputs: [], serialized } as unknown as ParsedParticleBlock;
}

function attachAlignAngle(system: ReturnType<typeof createParticleSystem>, scene: SceneContext, serialized: Record<string, unknown> = {}): void {
    const ctx = { state: { system, buffer: system.buffer, scene } } as unknown as NpeBuildContext;
    void alignAngleBlock.build(block("AlignAngleBlock", serialized), ctx);
}

async function buildCameraPosition(scene: SceneContext): Promise<NpeGetter> {
    let getter: NpeGetter | undefined;
    const ctx = {
        state: { system: createParticleSystem(1), scene },
        setOutput: (_id: number, _name: string, output: NpeGetter) => {
            getter = output;
        },
    } as unknown as NpeBuildContext;
    await particleInputBlock.build(block("ParticleInputBlock", { type: 8, systemSource: 4 }), ctx);
    return getter!;
}

/** Babylon.js's left-handed ArcRotate eye and view basis, built independently of Lite's camera matrices. */
function arcRotateView(alpha: number, beta: number, radius: number): { eye: Vec3; right: Vec3; up: Vec3 } {
    const eye = { x: radius * Math.cos(alpha) * Math.sin(beta), y: radius * Math.cos(beta), z: radius * Math.sin(alpha) * Math.sin(beta) };
    const zLength = Math.hypot(eye.x, eye.y, eye.z);
    const z = { x: -eye.x / zLength, y: -eye.y / zLength, z: -eye.z / zLength };
    const xLength = Math.hypot(z.z, z.x);
    const right = { x: z.z / xLength, y: 0, z: -z.x / xLength };
    const up = { x: z.y * right.z - z.z * right.y, y: z.z * right.x - z.x * right.z, z: z.x * right.y - z.y * right.x };
    return { eye, right, up };
}

function dot(a: Vec3, x: number, y: number, z: number): number {
    return a.x * x + a.y * y + a.z * z;
}

describe("NPE AlignAngleBlock", () => {
    it("aligns the angle with the direction projected into an off-axis camera view", () => {
        const { alpha, beta, radius } = SCENE378_CAMERA;
        const scene = createCameraScene(createArcRotateCamera(alpha, beta, radius, { x: 0, y: 0, z: 0 }));
        const system = createParticleSystem(1);
        system.buffer.dirX[0] = 0.3;
        system.buffer.dirY[0] = -0.8;
        system.buffer.dirZ[0] = 0.5;
        attachAlignAngle(system, scene, { alignment: 0.25 });

        system.updateSteps[0]!(0);

        const { right, up } = arcRotateView(alpha, beta, radius);
        const expected = Math.atan2(dot(up, 0.3, -0.8, 0.5), dot(right, 0.3, -0.8, 0.5)) + 0.25;
        expect(system.buffer.angle[0]).toBeCloseTo(expected, 5);
    });

    it("defaults the alignment to 90 degrees", () => {
        const scene = createCameraScene(createArcRotateCamera(-Math.PI / 2, Math.PI / 2, 10, { x: 0, y: 0, z: 0 }));
        const system = createParticleSystem(1);
        system.buffer.dirX[0] = 1;
        attachAlignAngle(system, scene);

        system.updateSteps[0]!(0);

        expect(system.buffer.angle[0]).toBeCloseTo(Math.PI / 2, 6);
    });

    it("leaves the angle untouched without an active camera and follows a camera assigned later", () => {
        const scene = createCameraScene(null);
        const system = createParticleSystem(1);
        system.buffer.angle[0] = 0.75;
        system.buffer.dirY[0] = 1;
        attachAlignAngle(system, scene, { alignment: 0 });

        system.updateSteps[0]!(0);
        expect(system.buffer.angle[0]).toBe(0.75);

        scene.camera = createArcRotateCamera(-Math.PI / 2, Math.PI / 2, 10, { x: 0, y: 0, z: 0 });
        system.updateSteps[0]!(0);
        expect(system.buffer.angle[0]).toBeCloseTo(Math.PI / 2, 6);
    });

    it("stops reading a disposed scene and leaves the angle untouched", () => {
        const scene = createCameraScene(createArcRotateCamera(-Math.PI / 2, Math.PI / 2, 10, { x: 0, y: 0, z: 0 }));
        const system = createParticleSystem(1);
        system.buffer.dirX[0] = 1;
        attachAlignAngle(system, scene, { alignment: 0 });
        system.updateSteps[0]!(0);
        expect(system.buffer.angle[0]).toBeCloseTo(0, 6);

        disposeCameraScene(scene);
        system.buffer.angle[0] = 0.5;
        system.updateSteps[0]!(0);

        expect(system.buffer.angle[0]).toBe(0.5);
    });
});

describe("NPE CameraPosition system source", () => {
    it("reads the active camera world position on every call", async () => {
        const { alpha, beta, radius } = SCENE378_CAMERA;
        const camera = createArcRotateCamera(alpha, beta, radius, { x: 0, y: 0, z: 0 });
        const getter = await buildCameraPosition(createCameraScene(camera));

        const { eye } = arcRotateView(alpha, beta, radius);
        const position = getter(0) as Vec3;
        expect(position.x).toBeCloseTo(eye.x, 5);
        expect(position.y).toBeCloseTo(eye.y, 5);
        expect(position.z).toBeCloseTo(eye.z, 5);

        camera.radius = 2 * radius;
        const moved = getter(0) as Vec3;
        expect(moved.x).toBeCloseTo(2 * eye.x, 5);
        expect(moved.y).toBeCloseTo(2 * eye.y, 5);
        expect(moved.z).toBeCloseTo(2 * eye.z, 5);
    });

    it("returns zero without an active camera and after scene disposal", async () => {
        const scene = createCameraScene(null);
        const getter = await buildCameraPosition(scene);
        expect(getter(0)).toEqual({ x: 0, y: 0, z: 0 });

        scene.camera = createArcRotateCamera(0, Math.PI / 2, 4, { x: 0, y: 0, z: 0 });
        expect((getter(0) as Vec3).x).toBeCloseTo(4, 5);

        disposeCameraScene(scene);
        expect(getter(0)).toEqual({ x: 0, y: 0, z: 0 });
    });
});

describe("NPE camera graph (scene 378)", () => {
    it("builds AlignAngleBlock last in the update chain with its serialized alignment", async () => {
        const { alpha, beta, radius } = SCENE378_CAMERA;
        const scene = createCameraScene(createArcRotateCamera(alpha, beta, radius, { x: 0, y: 0, z: 0 }));
        const set = await buildNodeParticleSet({ _device: {} } as never, scene, parseNodeParticleSource(createScene378NpeJson()), {
            emitter: { x: 0, y: 0, z: 0 },
        });
        const system = set.systems[0]!;
        let seed = 1;
        const random = Math.random;
        Math.random = () => {
            const value = Math.sin(seed++) * 10000;
            return value - Math.floor(value);
        };
        try {
            startParticleSystem(system);
            for (let step = 0; step < 40; step++) {
                animateParticleSystem(system, 1);
            }
        } finally {
            Math.random = random;
        }

        const buffer = system.buffer;
        const { right, up } = arcRotateView(alpha, beta, radius);
        expect(buffer.alive).toBeGreaterThan(10);
        for (let i = 0; i < buffer.alive; i++) {
            system.updateSteps.at(-1)!(i);
            const x = dot(right, buffer.dirX[i]!, buffer.dirY[i]!, buffer.dirZ[i]!);
            const y = dot(up, buffer.dirX[i]!, buffer.dirY[i]!, buffer.dirZ[i]!);
            expect(buffer.angle[i]).toBeCloseTo(Math.atan2(y, x) + SCENE378_ALIGNMENT, 4);
        }
    });
});
