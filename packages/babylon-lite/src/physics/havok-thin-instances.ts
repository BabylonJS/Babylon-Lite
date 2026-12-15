import { composeMat4 } from "../math/compose-mat4.js";
import { composeMat4IntoBuffer } from "../math/compose-mat4-into-buffer.js";
import { tryInvertConditionedBasis, usesFloat32Basis } from "../math/conditioned-basis.js";
import { multiplyMat4IntoBuffer } from "../math/multiply-mat4-into-buffer.js";
import type { Mat4, Mat4Storage, Quat } from "../math/types.js";
import type { Mesh } from "../mesh/mesh.js";
import { flushThinInstances } from "../mesh/thin-instance.js";
import type { SceneNode } from "../scene/scene-node.js";
import { PhysicsMotionType, PhysicsPrestepType } from "./physics-motion-types.js";
import type { HavokThinInstanceContext, PhysicsBody, PhysicsWorld } from "./havok.js";
import { writeRigidRotation } from "./rigid-pose.js";

type NativeTransform = [number[], number[]];
type ThinBodyState = [
    body: PhysicsBody,
    handles: any[],
    instanceHandles: any[],
    transform: NativeTransform,
    rotation: Quat,
    scales: Float64Array,
    matrixScratch: Float64Array,
    carrierInverse: Float64Array,
    carrierVersion: number,
    carrierIdentity: boolean,
    carrierFloat32: boolean,
    warned: boolean,
    rejectedPrestep: boolean,
];

const invalidCarrierMessage = "Thin-instance physics requires a nonsingular carrier world transform and a representable pose.";

function reportRejectedSync(state: ThinBodyState): void {
    if (!state[11]) {
        state[11] = true;
        console.warn(`Physics sync for "${state[0].node.name}" was skipped. ${invalidCarrierMessage}`);
    }
}

/** Returns whether the carrier is identity, or null if its affine inverse is unsafe. */
function prepareCarrier(carrier: Mat4, inverseStorage: Float64Array, float32: boolean): boolean | null {
    let index = 0;
    while (index < 16 && carrier[index] === (index % 5 === 0 ? 1 : 0)) {
        index++;
    }
    const identity = index === 16;
    return identity || tryInvertConditionedBasis(carrier, inverseStorage, float32) ? identity : null;
}

function updateCarrier(state: ThinBodyState): Mat4 | null {
    const mesh = state[0].node as Mesh;
    const carrier = mesh.worldMatrix;
    const version = mesh.worldMatrixVersion;
    const float32 = usesFloat32Basis(carrier, mesh.thinInstances!.matrices);
    if (version !== state[8] || float32 !== state[10]) {
        const identity = prepareCarrier(carrier, state[7], float32);
        if (identity === null) {
            return null;
        }
        state[9] = identity;
        state[8] = version;
        state[10] = float32;
    }
    return carrier;
}

/** Stage and validate all effective matrices before extracting or committing any native pose. */
function prepareInstancePoses(matrices: Mat4Storage, count: number, carrier: Mat4, carrierIdentity: boolean, scratch: Float64Array): Mat4Storage | null {
    const source = carrierIdentity ? matrices : scratch;
    for (let i = 0; i < count; i++) {
        const offset = i * 16;
        if (!carrierIdentity) {
            multiplyMat4IntoBuffer(scratch, offset, carrier as unknown as Mat4Storage, 0, matrices, offset);
        }
        for (let j = offset; j < offset + 12; j++) {
            if (!Number.isFinite(source[j]!)) {
                return null;
            }
        }
        for (let j = offset + 12; j < offset + 15; j++) {
            if (!isFiniteFloat32(source[j]!)) {
                return null;
            }
        }
    }
    return source;
}

function isFiniteFloat32(value: number): boolean {
    return Number.isFinite(Math.fround(value));
}

function writeThinPose(
    source: ArrayLike<number>,
    offset: number,
    rotation: Quat,
    transform: NativeTransform,
    scales?: Float64Array,
    scaleOffset?: number,
    float32?: boolean
): NativeTransform {
    const positionOut = transform[0];
    for (let i = 0; i < 3; i++) {
        positionOut[i] = source[offset + 12 + i]!;
    }
    writeRigidRotation(source, offset, rotation, scales, scaleOffset, float32);
    const rotationOut = transform[1];
    rotationOut[0] = rotation.x;
    rotationOut[1] = rotation.y;
    rotationOut[2] = rotation.z;
    rotationOut[3] = rotation.w;
    return transform;
}

function stageInstanceMatrix(state: ThinBodyState, index: number, transform: NativeTransform): void {
    const position = transform[0];
    const rotation = transform[1];
    const scratch = state[6];
    const scales = state[5];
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
    if (!state[9]) {
        multiplyMat4IntoBuffer(scratch, offset, state[7], 0, scratch, offset);
    }
}

function syncInstanceMatrices(state: ThinBodyState, raw: any, transform?: NativeTransform): boolean {
    const mesh = state[0].node as Mesh;
    const matrices = mesh.thinInstances!.matrices;
    const handles = state[1];
    const scratch = state[6];
    if (!updateCarrier(state) || (transform && (!transform[0].every(isFiniteFloat32) || !transform[1].every(isFiniteFloat32)))) {
        return false;
    }
    for (let i = 0; i < handles.length; i++) {
        stageInstanceMatrix(state, i, transform ?? raw.HP_Body_GetQTransform(handles[i])[1]);
    }
    const float32 = usesFloat32Basis(matrices);
    for (let i = 0; i < scratch.length; i++) {
        if (!Number.isFinite(float32 ? Math.fround(scratch[i]!) : scratch[i]!)) {
            return false;
        }
    }
    if (transform) {
        for (const handle of handles) {
            raw.HP_Body_SetQTransform(handle, transform);
        }
    }
    matrices.set(scratch);
    flushThinInstances(mesh);
    return true;
}

/** @internal Creates the stateful seam and Havok facade installed by `enableHavokThinInstancePhysics`. */
export function createHavokThinInstanceContext(world: PhysicsWorld): HavokThinInstanceContext {
    const raw = world._hknp;
    const hkWorld = world._hkWorld;
    const states = new Map<any, ThinBodyState>();
    const facade = Object.create(raw);

    function syncPrestep(body: PhysicsBody, action: boolean): boolean {
        const state = states.get(body._hkBody);
        if (!state) {
            return false;
        }
        const carrier = updateCarrier(state);
        const { matrices } = (body.node as Mesh).thinInstances!;
        const handles = state[1];
        const transform = state[3];
        const rotation = state[4];
        const source = carrier && (action ? carrier : prepareInstancePoses(matrices, handles.length, carrier, state[9], state[6]));
        if (source && action) {
            writeThinPose(source, 0, rotation, transform);
        }
        const valid = source && (!action || transform[0].every(isFiniteFloat32));
        const dynamic = body.motionType === PhysicsMotionType.DYNAMIC;
        state[12] = !valid && dynamic;
        if (!valid) {
            reportRejectedSync(state);
        } else {
            if (action) {
                for (const handle of handles) {
                    raw.HP_Body_SetTargetQTransform(handle, transform);
                }
            } else {
                for (let i = 0; i < handles.length; i++) {
                    raw.HP_Body_SetQTransform(handles[i], writeThinPose(source, i * 16, rotation, transform, state[5], i * 3, state[10]));
                }
            }
            if (!dynamic) {
                state[11] = false;
            }
        }
        return true;
    }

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
            return advanced.setShapes(raw, state[1], state[5], shape);
        }
        let result;
        for (const nativeHandle of state[1]) {
            result = raw.HP_Body_SetShape(nativeHandle, shape);
        }
        return result;
    };

    facade.HP_Body_SetQTransform = (handle: any, transform: NativeTransform): any => {
        const state = states.get(handle);
        if (!state) {
            return raw.HP_Body_SetQTransform(handle, transform);
        }
        if (!syncInstanceMatrices(state, raw, transform)) {
            throw new Error(invalidCarrierMessage);
        }
    };

    facade.HP_World_RemoveBody = (nativeWorld: any, handle: any): any => {
        const state = states.get(handle);
        if (!state) {
            return raw.HP_World_RemoveBody(nativeWorld, handle);
        }
        let result;
        for (const nativeHandle of state[1]) {
            result = raw.HP_World_RemoveBody(nativeWorld, nativeHandle);
        }
        return result;
    };

    const release = (state: ThinBodyState): void => {
        if (!states.delete(state[1][0])) {
            return;
        }
        for (const handle of state[1]) {
            raw.HP_Body_Release(handle);
        }
        world._thinAdvanced?.releaseShapes(raw, state[1]);
    };

    facade.HP_Body_Release = (handle: any): any => {
        const state = states.get(handle);
        if (!state) {
            return raw.HP_Body_Release(handle);
        }
        release(state);
    };

    world._hknp = facade;

    const validate = (node: SceneNode): void => {
        const thin = (node as Mesh).thinInstances;
        if (!thin) {
            return;
        }
        if (world._fo) {
            throw new Error("Thin-instance physics bodies do not support floating-origin worlds.");
        }
        if (!thin.count) {
            throw new Error("Thin-instance physics requires a non-empty matrix buffer before body creation.");
        }
    };

    return {
        validate,
        create(node, motionType, startsAsleep) {
            const mesh = node as Mesh;
            const thin = mesh.thinInstances;
            if (!thin) {
                return undefined;
            }
            validate(node);
            const hkMotion =
                motionType === PhysicsMotionType.STATIC ? raw.MotionType.STATIC : motionType === PhysicsMotionType.ANIMATED ? raw.MotionType.KINEMATIC : raw.MotionType.DYNAMIC;
            const handles = new Array<any>(thin.count);
            const transform: NativeTransform = [
                [0, 0, 0],
                [0, 0, 0, 1],
            ];
            const rotation: Quat = { x: 0, y: 0, z: 0, w: 1 };

            const scales = new Float64Array(thin.count * 3);
            const matrixScratch = new Float64Array(thin.count * 16);
            const carrier = mesh.worldMatrix;
            const inverseStorage = new Float64Array(16);
            const float32 = usesFloat32Basis(carrier, thin.matrices);
            const carrierIdentity = prepareCarrier(carrier, inverseStorage, float32);
            const source = carrierIdentity !== null && prepareInstancePoses(thin.matrices, thin.count, carrier, carrierIdentity, matrixScratch);
            if (carrierIdentity === null || !source) {
                throw new Error(invalidCarrierMessage);
            }
            for (let i = 0; i < handles.length; i++) {
                const handle = raw.HP_Body_Create()[1];
                handles[i] = handle;
                raw.HP_Body_SetMotionType(handle, hkMotion);
                raw.HP_World_AddBody(hkWorld, handle, startsAsleep);
                raw.HP_Body_SetQTransform(handle, writeThinPose(source, i * 16, rotation, transform, scales, i * 3, float32));
            }
            const body: PhysicsBody = {
                _hkBody: handles[0],
                _shape: null,
                _preStep: false,
                _prestepType: PhysicsPrestepType.TELEPORT,
                _world: world,
                node,
                motionType,
            };
            states.set(handles[0], [
                body,
                handles,
                new Array<any>(handles.length),
                transform,
                rotation,
                scales,
                matrixScratch,
                inverseStorage,
                mesh.worldMatrixVersion,
                carrierIdentity,
                float32,
                false,
                false,
            ]);
            return body;
        },
        from(body) {
            const state = states.get(body._hkBody);
            if (!state) {
                return false;
            }
            if (state[12]) {
                state[12] = false;
                return true;
            }
            if (syncInstanceMatrices(state, raw)) {
                state[11] = false;
            } else {
                reportRejectedSync(state);
            }
            return true;
        },
        to: (body) => syncPrestep(body, false),
        target: (body) => syncPrestep(body, true),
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
            const transform = raw.HP_Body_GetQTransform(nativeBody)[1];
            const p = transform[0];
            const q = transform[1];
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
            const transform = raw.HP_Body_GetQTransform(nativeBody)[1];
            const p = transform[0];
            const q = transform[1];
            return composeMat4(p[0], p[1], p[2], q[0], q[1], q[2], q[3], 1, 1, 1);
        },
        impulse(body, impulse) {
            const state = states.get(body._hkBody);
            if (!state) {
                return false;
            }
            const value = [impulse.x, impulse.y, impulse.z];
            for (const handle of state[1]) {
                const position = raw.HP_Body_GetQTransform(handle)[1][0];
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
