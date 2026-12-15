import { composeMat4 } from "../math/compose-mat4.js";
import { composeMat4IntoBuffer } from "../math/compose-mat4-into-buffer.js";
import { tryInvertConditionedBasis, usesFloat32Basis } from "../math/conditioned-basis.js";
import { multiplyMat4IntoBuffer } from "../math/multiply-mat4-into-buffer.js";
import type { Mat4, Mat4Storage, Quat } from "../math/types.js";
import type { Mesh } from "../mesh/mesh.js";
import { flushThinInstances } from "../mesh/thin-instance.js";
import type { SceneNode } from "../scene/scene-node.js";
import { createHavokBodyState, nativeMotionType } from "./havok-body-state.js";
import { isFiniteFloat32, validateNativePose } from "./havok-native-pose.js";
import { teleportThinInstances } from "./havok-thin-teleport.js";
import { PhysicsMotionType, PhysicsPrestepType } from "./physics-motion-types.js";
import type { HavokThinInstanceContext, PhysicsBody, PhysicsWorld } from "./havok.js";
import { writeRigidRotation } from "./rigid-pose.js";

type NativeTransform = [number[], number[]];
type CarrierState = [inverse: Float64Array, version: number | undefined, float32: boolean, identity: boolean];
type PoseScratch = [transform: NativeTransform, rotation: Quat, scales: Float64Array, matrixScratch: Float64Array, carrier: CarrierState];
type ThinBodyState = [body: PhysicsBody, handles: any[], instanceHandles: any[], poses: PoseScratch, warned: boolean, rejectedPrestep: boolean];

const invalidCarrierMessage = "Thin-instance physics requires a nonsingular carrier world transform and a representable pose.";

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
function prepareInstancePoses(mesh: Mesh, count: number, poses: PoseScratch, creating = false): Mat4Storage | null {
    const scratch = poses[3];
    const cache = poses[4];
    const carrier = prepareCarrier(mesh, cache);
    if (!carrier) {
        if (creating) {
            throw new Error("Thin-instance physics requires a nonsingular carrier world transform.");
        }
        return null;
    }
    const matrices = mesh.thinInstances!.matrices;
    const identity = cache[3];
    const source = identity ? matrices : scratch;
    for (let i = 0; i < count; i++) {
        const offset = i * 16;
        if (!identity) {
            multiplyMat4IntoBuffer(scratch, offset, carrier as unknown as Mat4Storage, 0, matrices, offset);
        }
        // Only translation is passed to native storage as-is; the basis produces a unit quaternion.
        for (let j = 0; j < 15; j++) {
            const value = source[offset + j]!;
            if (!Number.isFinite(j < 12 ? value : Math.fround(value))) {
                return null;
            }
        }
    }
    return source;
}

function writeThinPose(source: ArrayLike<number>, index: number, poses: PoseScratch, scales?: Float64Array): NativeTransform {
    const [transform, rotation] = poses;
    const offset = index * 16;
    const positionOut = transform[0];
    for (let i = 0; i < 3; i++) {
        positionOut[i] = source[offset + 12 + i]!;
    }
    writeRigidRotation(source, offset, rotation, scales, index * 3, poses[4][2]);
    const rotationOut = transform[1];
    rotationOut[0] = rotation.x;
    rotationOut[1] = rotation.y;
    rotationOut[2] = rotation.z;
    rotationOut[3] = rotation.w;
    return transform;
}

function setInstancePoses(raw: any, handles: any[], source: Mat4Storage, poses: PoseScratch, createHandle?: () => any): void {
    for (let i = 0; i < handles.length; i++) {
        if (createHandle) {
            handles[i] = createHandle();
        }
        raw.HP_Body_SetQTransform(handles[i], writeThinPose(source, i, poses, poses[2]));
    }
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
        stageInstanceMatrix(poses, i, transform ?? raw.HP_Body_GetQTransform(handles[i])[1]);
    }
    return scratch.every(usesFloat32Basis(matrices) ? isFiniteFloat32 : Number.isFinite);
}

function commitInstanceMatrices(state: ThinBodyState): void {
    const mesh = state[0].node as Mesh;
    mesh.thinInstances!.matrices.set(state[3][3]);
    flushThinInstances(mesh);
}

/** @internal Creates the stateful seam and Havok facade installed by `enableHavokThinInstancePhysics`. */
export function createHavokThinInstanceContext(world: PhysicsWorld): HavokThinInstanceContext {
    const raw = world._hknp;
    const hkWorld = world._hkWorld;
    const states = new Map<any, ThinBodyState>();
    const facade = Object.create(raw);

    function syncToNative(state: ThinBodyState, action: boolean): boolean {
        const mesh = state[0].node as Mesh;
        const handles = state[1];
        const poses = state[3];
        if (action) {
            const carrier = prepareCarrier(mesh, poses[4]);
            if (!carrier) {
                return false;
            }
            const transform = writeThinPose(carrier, 0, poses);
            if (!transform[0].every(isFiniteFloat32)) {
                return false;
            }
            for (const handle of handles) {
                raw.HP_Body_SetTargetQTransform(handle, transform);
            }
        } else {
            const source = prepareInstancePoses(mesh, handles.length, poses);
            if (!source) {
                return false;
            }
            setInstancePoses(raw, handles, source, poses);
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
            return advanced.setShapes(raw, state[1], state[3][2], shape);
        }
        let result;
        for (const nativeHandle of state[1]) {
            result = raw.HP_Body_SetShape(nativeHandle, shape);
        }
        return result;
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
            const hkMotion = nativeMotionType(raw, motionType);
            const handles = new Array<any>(thin.count);
            const poses: PoseScratch = [
                [
                    [0, 0, 0],
                    [0, 0, 0, 1],
                ],
                { x: 0, y: 0, z: 0, w: 1 },
                new Float64Array(thin.count * 3),
                new Float64Array(thin.count * 16),
                [new Float64Array(16), undefined, false, false],
            ];
            const source = prepareInstancePoses(mesh, thin.count, poses, true);
            if (!source) {
                throw new Error(invalidCarrierMessage);
            }
            setInstancePoses(raw, handles, source, poses, () => {
                const handle = raw.HP_Body_Create()[1];
                raw.HP_Body_SetMotionType(handle, hkMotion);
                raw.HP_World_AddBody(hkWorld, handle, startsAsleep);
                return handle;
            });
            const body = createHavokBodyState(world, node, motionType, handles[0]);
            states.set(handles[0], [body, handles, new Array<any>(handles.length), poses, false, false]);
            return body;
        },
        sync(body, prestep) {
            const state = states.get(body._hkBody);
            if (!state) {
                return false;
            }
            if (prestep === undefined && state[5]) {
                state[5] = false;
                return true;
            }
            const valid = prestep === undefined ? stageInstanceMatrices(state, raw) : syncToNative(state, prestep === PhysicsPrestepType.ACTION);
            const dynamicPrestep = prestep !== undefined && body.motionType === PhysicsMotionType.DYNAMIC;
            state[5] = !valid && dynamicPrestep;
            if (!valid) {
                if (prestep === PhysicsPrestepType.ACTION && body.motionType === PhysicsMotionType.ANIMATED) {
                    for (const handle of state[1]) {
                        raw.HP_Body_SetTargetQTransform(handle, raw.HP_Body_GetQTransform(handle)[1]);
                    }
                }
                if (!state[4]) {
                    state[4] = true;
                    console.warn(`Physics sync for "${body.node.name}" was skipped. ${invalidCarrierMessage}`);
                }
            } else {
                if (prestep === undefined) {
                    commitInstanceMatrices(state);
                }
                if (!dynamicPrestep) {
                    state[4] = false;
                }
            }
            return true;
        },
        teleport(body, position, rotation) {
            const state = states.get(body._hkBody);
            if (!state) {
                return false;
            }
            const pose: NativeTransform = [
                [position.x, position.y, position.z],
                [rotation.x, rotation.y, rotation.z, rotation.w],
            ];
            let staged: boolean;
            try {
                validateNativePose(body, pose);
                staged = stageInstanceMatrices(state, raw, pose);
                if (staged) {
                    teleportThinInstances(raw, body, state[1], pose);
                }
            } catch (error) {
                if (world._parent) {
                    throw error;
                }
                console.warn(error);
                return true;
            }
            if (!staged) {
                throw new Error(invalidCarrierMessage);
            }
            commitInstanceMatrices(state);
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
