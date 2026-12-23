import { composeMat4 } from "../math/compose-mat4.js";
import { composeMat4IntoBuffer } from "../math/compose-mat4-into-buffer.js";
import { tryInvertConditionedBasis, usesFloat32Basis } from "../math/conditioned-basis.js";
import { multiplyMat4IntoBuffer } from "../math/multiply-mat4-into-buffer.js";
import type { Mat4, Mat4Storage, Quat, Vec3 } from "../math/types.js";
import type { Mesh } from "../mesh/mesh.js";
import { flushThinInstances } from "../mesh/thin-instance.js";
import type { SceneNode } from "../scene/scene-node.js";
import { createHavokBodyState, nativeMotionType } from "./havok-body-state.js";
import { holdAnimatedBody, isFiniteFloat32, nativeSucceeded, readNativePose } from "./havok-native-pose.js";
import { throwThinCreationError } from "./havok-thin-creation-error.js";
import { throwThinTeleportDisabled } from "./havok-thin-teleport-disabled.js";
import { PhysicsMotionType, PhysicsPrestepType } from "./physics-motion-types.js";
import type { HavokThinInstanceContext, PhysicsBody, PhysicsWorld } from "./havok.js";
import { writeRigidRotation } from "./rigid-pose.js";

type NativeTransform = [number[], number[]];
type CarrierState = [inverse: Float64Array, version: number | undefined, float32: boolean, identity: boolean];
type PoseScratch = [transform: NativeTransform, rotation: Quat, scales: Float64Array, matrixScratch: Float64Array, carrier: CarrierState];
const invalidCarrierMessage = "Thin-instance physics requires a nonsingular carrier world transform and a representable pose.";
const INVALID_PREFLIGHT = 1;
const NATIVE_REJECTION = 2;
type PoseRejection = typeof INVALID_PREFLIGHT | typeof NATIVE_REJECTION;
type ThinBodyState = [body: PhysicsBody, handles: any[], instanceHandles: any[], poses: PoseScratch, warned: boolean, rejectedPrestep: PoseRejection | undefined];

/** Prepares the carrier inverse and coarser precision together. */
function prepareCarrier(mesh: Mesh, state: CarrierState): Mat4 | null {
    const carrier = mesh.worldMatrix;
    const version = mesh.worldMatrixVersion;
    const float32 = usesFloat32Basis(carrier, mesh.thinInstances!.matrices);
    if (version !== state[1] || float32 !== state[2]) {
        let index = 0;
        while (index < 16 && carrier[index] === (index % 5 === 0 ? 1 : 0)) {
            index++;
        }
        const identity = index === 16;
        if (!identity && !tryInvertConditionedBasis(carrier, state[0], float32)) {
            return null;
        }
        state[1] = version;
        state[2] = float32;
        state[3] = identity;
    }
    return carrier;
}

/** Stage and validate all effective matrices before extracting or committing any native pose. */
function prepareInstancePoses(mesh: Mesh, count: number, poses: PoseScratch, prestep?: PhysicsPrestepType): ArrayLike<number> | null {
    const cache = poses[4];
    const carrier = prepareCarrier(mesh, cache);
    if (!carrier) {
        if (prestep === undefined) {
            throw new Error("Thin-instance physics requires a nonsingular carrier world transform.");
        }
        return null;
    }
    const action = prestep === PhysicsPrestepType.ACTION;
    const matrices = mesh.thinInstances!.matrices;
    const scratch = poses[3];
    const source = action ? carrier : cache[3] ? matrices : scratch;
    const poseCount = action ? 1 : count;
    for (let i = 0; i < poseCount; i++) {
        const offset = i * 16;
        if (source === scratch) {
            multiplyMat4IntoBuffer(scratch, offset, carrier as unknown as Mat4Storage, 0, matrices, offset);
        }
        // Only translation is passed to native storage as-is; the basis produces a unit quaternion.
        for (let j = action ? 12 : 0; j < 15; j++) {
            const value = source[offset + j]!;
            if (!(j < 12 ? Number.isFinite(value) : isFiniteFloat32(value))) {
                return null;
            }
        }
    }
    return source;
}

function writeThinPose(source: ArrayLike<number>, index: number, poses: PoseScratch, scales?: Float64Array): NativeTransform {
    const [transform, rotation] = poses;
    const [positionOut, rotationOut] = transform;
    const offset = index * 16;
    for (let i = 0; i < 3; i++) {
        positionOut[i] = source[offset + 12 + i]!;
    }
    writeRigidRotation(source, offset, rotation, scales, index * 3, poses[4][2]);
    rotationOut[0] = rotation.x;
    rotationOut[1] = rotation.y;
    rotationOut[2] = rotation.z;
    rotationOut[3] = rotation.w;
    return transform;
}

function setInstancePoses(
    raw: any,
    handles: any[],
    source: ArrayLike<number> | null,
    poses: PoseScratch,
    prestep?: PhysicsPrestepType,
    pendingActions?: Uint8Array
): PoseRejection | undefined {
    const action = prestep === PhysicsPrestepType.ACTION;
    let rejection: PoseRejection | undefined = source ? undefined : INVALID_PREFLIGHT;
    if (rejection && !pendingActions) {
        return rejection;
    }
    const target = action && source && writeThinPose(source, 0, poses);
    const submit = action ? "HP_Body_SetTargetQTransform" : "HP_Body_SetQTransform";
    for (let i = 0; i < handles.length; i++) {
        const handle = handles[i];
        const accepted = source && nativeSucceeded(raw, raw[submit](handle, target || writeThinPose(source, i, poses, poses[2])));
        if (!accepted) {
            rejection ??= NATIVE_REJECTION;
        }
        if (pendingActions) {
            if (action && accepted) {
                pendingActions[i] = 1;
            } else if (!accepted || pendingActions[i]) {
                // Hold the real pose on failure, or the newly committed pose to retire a stale ACTION velocity.
                pendingActions[i] = 0;
                holdAnimatedBody(raw, handle);
            }
        }
    }
    return rejection;
}

function stageInstanceMatrix(poses: PoseScratch, index: number, transform: NativeTransform): void {
    const position = transform[0];
    const rotation = transform[1];
    const scales = poses[2];
    const scratch = poses[3];
    const offset = index * 16;
    const scaleOffset = index * 3;
    composeMat4IntoBuffer(
        scratch,
        offset,
        position[0]!,
        position[1]!,
        position[2]!,
        rotation[0]!,
        rotation[1]!,
        rotation[2]!,
        rotation[3]!,
        scales[scaleOffset]!,
        scales[scaleOffset + 1]!,
        scales[scaleOffset + 2]!
    );
    // Measure roundoff against the composed world scale, not the inverse-scaled local basis.
    for (let column = 0; column < 3; column++) {
        const columnOffset = offset + column * 4;
        const roundoff = 8 * Number.EPSILON * Math.abs(scales[scaleOffset + column]!);
        for (let row = 0; row < 3; row++) {
            if (Math.abs(scratch[columnOffset + row]!) <= roundoff) {
                scratch[columnOffset + row] = 0;
            }
        }
    }
    const carrier = poses[4];
    if (!carrier[3]) {
        multiplyMat4IntoBuffer(scratch, offset, carrier[0], 0, scratch, offset);
    }
}

function stageInstanceMatrices(state: ThinBodyState, raw: any, transform?: NativeTransform): boolean {
    const mesh = state[0].node as Mesh;
    const matrices = mesh.thinInstances!.matrices;
    const handles = state[1];
    const poses = state[3];
    const scratch = poses[3];
    if (!prepareCarrier(mesh, poses[4])) {
        return false;
    }
    for (let i = 0; i < handles.length; i++) {
        stageInstanceMatrix(poses, i, transform ?? readNativePose(raw, handles[i]));
    }
    return scratch.every(usesFloat32Basis(matrices) ? isFiniteFloat32 : Number.isFinite);
}

function commitInstanceMatrices(state: ThinBodyState): void {
    const mesh = state[0].node as Mesh;
    mesh.thinInstances!.matrices.set(state[3][3]);
    flushThinInstances(mesh);
}

/** @internal The optional explicit transaction borrows the same staging and commit used by write-back. */
export type ThinInstanceTeleport = (
    raw: any,
    state: ThinBodyState,
    position: Vec3,
    rotation: Quat,
    warnOnly: boolean,
    stage: typeof stageInstanceMatrices,
    commit: typeof commitInstanceMatrices,
    invalidCarrierMessage: string
) => void;

/** @internal Creates the stateful seam and Havok facade installed by `enableHavokThinInstancePhysics`. */
export function createHavokThinInstanceContext(world: PhysicsWorld, teleportInstances?: ThinInstanceTeleport): HavokThinInstanceContext {
    const raw = world._hknp;
    const hkWorld = world._hkWorld;
    const states = new Map<any, ThinBodyState>();
    const facade = Object.create(raw);

    for (const name of [
        "HP_Body_SetMassProperties",
        "HP_Body_ApplyImpulse",
        "HP_Body_SetLinearVelocity",
        "HP_Body_SetAngularVelocity",
        "HP_Body_SetMotionType",
        "HP_Body_SetTargetQTransform",
        "HP_Body_SetEventMask",
    ]) {
        facade[name] = (handle: any, ...args: any[]): any => {
            const state = states.get(handle);
            if (!state) {
                return raw[name](handle, ...args);
            }
            let result;
            for (const nativeHandle of state[1]) {
                result = raw[name](nativeHandle, ...args);
            }
            return result;
        };
    }

    facade.HP_Body_SetShape = (handle: any, shape: any): any => {
        const state = states.get(handle);
        if (!state) {
            return raw.HP_Body_SetShape(handle, shape);
        }
        const advanced = world._thinAdvanced;
        if (advanced) {
            return advanced.setShapes(raw, state[1], state[3][2], shape);
        }
        let result;
        for (const nativeHandle of state[1]) {
            result = raw.HP_Body_SetShape(nativeHandle, shape);
        }
        return result;
    };

    function removeBodies(nativeWorld: any, handles: any[]): any {
        let result;
        for (const nativeHandle of handles) {
            result = raw.HP_World_RemoveBody(nativeWorld, nativeHandle);
        }
        return result;
    }

    facade.HP_World_RemoveBody = (nativeWorld: any, handle: any): any => {
        const state = states.get(handle);
        return state ? removeBodies(nativeWorld, state[1]) : raw.HP_World_RemoveBody(nativeWorld, handle);
    };

    function releaseBodies(handles: any[]): void {
        for (const handle of handles) {
            raw.HP_Body_Release(handle);
        }
    }

    function release([body, handles]: ThinBodyState): void {
        states.delete(handles[0]);
        body._thinPendingActions = undefined;
        releaseBodies(handles);
        world._thinAdvanced?.releaseShapes(raw, handles);
    }

    facade.HP_Body_Release = (handle: any): any => {
        const state = states.get(handle);
        return state ? release(state) : raw.HP_Body_Release(handle);
    };

    world._hknp = facade;

    function validate(node: SceneNode) {
        const thin = (node as Mesh).thinInstances;
        if (thin) {
            if (world._fo) {
                throw new Error("Thin-instance physics bodies do not support floating-origin worlds.");
            }
            if (!thin.count) {
                throw new Error("Thin-instance physics requires a non-empty matrix buffer before body creation.");
            }
        }
        return thin;
    }

    return {
        validate,
        create(node, motionType, startsAsleep) {
            const thin = validate(node);
            if (!thin) {
                return undefined;
            }
            const hkMotion = nativeMotionType(raw, motionType);
            const count = thin.count;
            const handles = new Array<any>(count);
            const poses: PoseScratch = [
                [
                    [0, 0, 0],
                    [0, 0, 0, 1],
                ],
                { x: 0, y: 0, z: 0, w: 1 },
                new Float64Array(count * 3),
                new Float64Array(count * 16),
                [new Float64Array(16), undefined, false, false],
            ];
            const source = prepareInstancePoses(node as Mesh, count, poses);
            if (!source) {
                throw new Error(invalidCarrierMessage);
            }
            for (let i = 0; i < count; i++) {
                const handle = (handles[i] = raw.HP_Body_Create()[1]);
                raw.HP_Body_SetMotionType(handle, hkMotion);
                raw.HP_World_AddBody(hkWorld, handle, startsAsleep);
            }
            if (setInstancePoses(raw, handles, source, poses)) {
                removeBodies(hkWorld, handles);
                releaseBodies(handles);
                throwThinCreationError(node.name);
            }
            const body = createHavokBodyState(world, node, motionType, handles[0]);
            body._thinPendingActions = new Uint8Array(count);
            states.set(handles[0], [body, handles, [], poses, false, undefined]);
            return body;
        },
        sync(body, prestep) {
            const state = states.get(body._hkBody);
            if (!state) {
                return false;
            }
            let rejection: PoseRejection | undefined;
            if (prestep === undefined) {
                rejection = state[5];
                state[5] = undefined;
                if (rejection === INVALID_PREFLIGHT) {
                    return true;
                }
                if (stageInstanceMatrices(state, raw)) {
                    commitInstanceMatrices(state);
                } else {
                    rejection ??= INVALID_PREFLIGHT;
                }
            } else {
                const mesh = body.node as Mesh;
                const handles = state[1];
                const poses = state[3];
                const source = prepareInstancePoses(mesh, handles.length, poses, prestep);
                rejection = setInstancePoses(raw, handles, source, poses, prestep, body.motionType === PhysicsMotionType.ANIMATED ? body._thinPendingActions : undefined);
                if (body.motionType === PhysicsMotionType.DYNAMIC) {
                    state[5] = rejection;
                    if (!rejection) {
                        // Only re-arm a dynamic body's warning after its write-back succeeds too.
                        return true;
                    }
                }
            }
            if (rejection && !state[4]) {
                const reason = rejection === INVALID_PREFLIGHT ? invalidCarrierMessage : "Havok rejected an instance pose.";
                console.warn(`Physics sync for "${body.node.name}" failed. ${reason}`);
            }
            state[4] = !!rejection;
            return true;
        },
        teleport(body, position, rotation) {
            const state = states.get(body._hkBody);
            if (!state) {
                return false;
            }
            if (!teleportInstances) {
                throwThinTeleportDisabled();
            }
            teleportInstances(raw, state, position, rotation, !world._parent, stageInstanceMatrices, commitInstanceMatrices, invalidCarrierMessage);
            return true;
        },
        count(body) {
            return states.get(body._hkBody)?.[1].length;
        },
        instance(body, index) {
            const state = states.get(body._hkBody);
            if (!state || index < 0 || index >= state[1].length) {
                return undefined;
            }
            const handle = state[1][index]!;
            return (state[2][index] ??= [handle[0]]);
        },
        resolve(nativeId) {
            const id = Number(nativeId);
            for (const state of states.values()) {
                for (let i = 0; i < state[1].length; i++) {
                    const handle = state[1][i]!;
                    if (Number(handle[0]) === id) {
                        return [state[0], (state[2][i] ??= [handle[0]]), i];
                    }
                }
            }
            return null;
        },
        com(body, nativeBody, localCenter) {
            if (!states.has(body._hkBody)) {
                return undefined;
            }
            const [p, q] = readNativePose(raw, nativeBody);
            const tx = 2 * (q[1] * localCenter[2] - q[2] * localCenter[1]);
            const ty = 2 * (q[2] * localCenter[0] - q[0] * localCenter[2]);
            const tz = 2 * (q[0] * localCenter[1] - q[1] * localCenter[0]);
            return {
                x: p[0] + localCenter[0] + q[3] * tx + q[1] * tz - q[2] * ty,
                y: p[1] + localCenter[1] + q[3] * ty + q[2] * tx - q[0] * tz,
                z: p[2] + localCenter[2] + q[3] * tz + q[0] * ty - q[1] * tx,
            };
        },
        matrix(body, nativeBody) {
            if (!states.has(body._hkBody)) {
                return undefined;
            }
            const [p, q] = readNativePose(raw, nativeBody);
            return composeMat4(p[0], p[1], p[2], q[0], q[1], q[2], q[3], 1, 1, 1);
        },
        impulse(body, impulse) {
            const state = states.get(body._hkBody);
            if (!state) {
                return false;
            }
            const value = [impulse.x, impulse.y, impulse.z];
            for (const handle of state[1]) {
                const [position] = readNativePose(raw, handle);
                raw.HP_Body_ApplyImpulse(handle, position, value);
            }
            return true;
        },
        mass(body, properties, fallbackInertia) {
            const state = states.get(body._hkBody);
            if (!state) {
                return false;
            }
            const advanced = world._thinAdvanced;
            if (!advanced) {
                return false;
            }
            advanced.mass(raw, body, state[1], properties, fallbackInertia);
            return true;
        },
        dispose() {
            for (const state of states.values()) {
                release(state);
            }
        },
    };
}
