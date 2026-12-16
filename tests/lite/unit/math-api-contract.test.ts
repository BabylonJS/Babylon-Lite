import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import * as Lite from "../../../packages/babylon-lite/src/index";
import type { Mat4, Vec3, Vec3Tuple } from "../../../packages/babylon-lite/src/math/types";
import { normalizeVec3 } from "../../../packages/babylon-lite/src/math/normalize-vec3";
import { normalizeVec3TupleOrUp } from "../../../packages/babylon-lite/src/math/normalize-vec3-tuple-or-up";
import { normalizeVec3InPlace, normalizeVec3ToRef } from "../../../packages/babylon-lite/src/math/vec3-ref";
import { createIdentityMat4 } from "../../../packages/babylon-lite/src/math/create-identity-mat4";
import { composeMat4 } from "../../../packages/babylon-lite/src/math/compose-mat4";
import { createLookAtMat4LH } from "../../../packages/babylon-lite/src/math/create-look-at-mat4-lh";
import { invertMat4 } from "../../../packages/babylon-lite/src/math/invert-mat4";
import { multiplyMat4 } from "../../../packages/babylon-lite/src/math/multiply-mat4";
import { createMat4FromQuat, writeMat4FromQuatIntoBuffer } from "../../../packages/babylon-lite/src/math/create-mat4-from-quat";
import { eulerXYZToQuatTuple, quatToEulerXYZTuple } from "../../../packages/babylon-lite/src/math/quat-euler";
import { quatToBabylonAlphaBetaGammaToRef, quatToBabylonEulerToRef } from "../../../packages/babylon-lite/src/math/quat-babylon-euler";
import { maximizeMat4InPlace } from "../../../packages/babylon-lite/src/math/maximize-mat4-in-place";
import { scaleBoundsFromCenterToRef } from "../../../packages/babylon-lite/src/math/scale-bounds-from-center-to-ref";
import { allocateF64Mat4 } from "../../../packages/babylon-lite/src/math/_mat4-storage-f64";
import { _resetMatrixAllocatorForTests, _setHpmAllocator } from "../../../packages/babylon-lite/src/math/_matrix-allocator";

afterEach(() => _resetMatrixAllocatorForTests());

function babylonEulerToQuat(pitch: number, yaw: number, roll: number): [number, number, number, number] {
    const halfRoll = roll * 0.5;
    const halfPitch = pitch * 0.5;
    const halfYaw = yaw * 0.5;
    const sinRoll = Math.sin(halfRoll);
    const cosRoll = Math.cos(halfRoll);
    const sinPitch = Math.sin(halfPitch);
    const cosPitch = Math.cos(halfPitch);
    const sinYaw = Math.sin(halfYaw);
    const cosYaw = Math.cos(halfYaw);
    return [
        cosYaw * sinPitch * cosRoll + sinYaw * cosPitch * sinRoll,
        sinYaw * cosPitch * cosRoll - cosYaw * sinPitch * sinRoll,
        cosYaw * cosPitch * sinRoll - sinYaw * sinPitch * cosRoll,
        cosYaw * cosPitch * cosRoll + sinYaw * sinPitch * sinRoll,
    ];
}

describe("public math contracts", () => {
    it("exposes explicit representations without legacy aliases", () => {
        type LegacyNames =
            | "normalizeVec3Object"
            | "subVec3"
            | "subVec3ToRef"
            | "subVec3InPlace"
            | "mat4Identity"
            | "mat4Translation"
            | "mat4Scale"
            | "mat4LookAtLH"
            | "mat4PerspectiveLH"
            | "mat4Compose"
            | "mat4Decompose"
            | "mat4Multiply"
            | "mat4Invert"
            | "mat4FromQuat"
            | "mat4FromQuatInto"
            | "quatFromRotationMatrix"
            | "quatFromLookDirectionRH"
            | "eulerToQuat"
            | "quatToEulerXYZ";
        expectTypeOf<Extract<keyof typeof Lite, LegacyNames>>().toEqualTypeOf<never>();
        expectTypeOf<ReturnType<typeof Lite.normalizeVec3>>().toEqualTypeOf<Vec3>();
        expectTypeOf<ReturnType<typeof Lite.normalizeVec3TupleOrUp>>().toEqualTypeOf<Vec3Tuple>();
        expectTypeOf<Parameters<typeof Lite.normalizeVec3>>().toEqualTypeOf<[v: Vec3]>();
        expectTypeOf<ReturnType<typeof Lite.createMat4FromQuat>>().toEqualTypeOf<Mat4>();
        expectTypeOf<Parameters<typeof Lite.createMat4FromQuat>>().toEqualTypeOf<[qx: number, qy: number, qz: number, qw: number]>();
        expectTypeOf<ReturnType<typeof Lite.eulerXYZToQuatTuple>>().toEqualTypeOf<[number, number, number, number]>();
        expectTypeOf<ReturnType<typeof Lite.quatToEulerXYZTuple>>().toEqualTypeOf<[number, number, number]>();
        expectTypeOf<ReturnType<typeof Lite.quatToBabylonEulerToRef<Vec3>>>().toEqualTypeOf<Vec3>();
        expectTypeOf<ReturnType<typeof Lite.quatToBabylonAlphaBetaGammaToRef<Vec3>>>().toEqualTypeOf<Vec3>();
        expectTypeOf<ReturnType<typeof Lite.scaleBoundsFromCenterToRef>>().toEqualTypeOf<void>();
    });

    it("keeps object normalization fallbacks consistent at the threshold", () => {
        const epsilon = 1e-10;
        for (const length of [0, epsilon / 2, epsilon, epsilon * 2, 5]) {
            const source = { x: length, y: 0, z: 0 };
            const result = { x: -1, y: -1, z: -1 };
            const target = { ...source };
            const expected = { x: length <= epsilon ? 0 : 1, y: 0, z: 0 };
            expect(normalizeVec3(source)).toEqual(expected);
            expect(normalizeVec3ToRef(source, result, epsilon)).toBe(result);
            expect(normalizeVec3InPlace(target, epsilon)).toBe(target);
            expect(result).toEqual(expected);
            expect(target).toEqual(expected);
            expect(source.x).toBe(length);
        }
        expect(normalizeVec3({ x: 1e-10, y: 0, z: 0 })).toEqual({ x: 0, y: 0, z: 0 });
        expect(normalizeVec3TupleOrUp(0, 0, 0)).toEqual([0, 1, 0]);
    });

    it("keeps tuple conversion and raw-buffer kernels independent of object wrappers", () => {
        const quat = eulerXYZToQuatTuple(0.2, 0.3, 0.4);
        const angles = quatToEulerXYZTuple(...quat);
        angles.forEach((angle, index) => expect(angle).toBeCloseTo([0.2, 0.3, 0.4][index]!));
        const matrix = createMat4FromQuat(...quat);
        const storage = new Float32Array(16);
        expect(writeMat4FromQuatIntoBuffer(storage, ...quat)).toBe(storage);
        expect([...storage]).toEqual(Array.from(matrix));
    });

    it("matches Babylon.js quaternion Euler semantics close to gimbal lock", () => {
        for (const pitch of [1.5, 1.57, 1.5707, -1.5707]) {
            const source = babylonEulerToQuat(pitch, -0.4, 0.5);
            const angles = quatToBabylonEulerToRef(...source, { x: 0, y: 0, z: 0 });
            const roundTrip = babylonEulerToQuat(angles.x, angles.y, angles.z);
            const dot = Math.abs(source.reduce((sum, component, index) => sum + component * roundTrip[index]!, 0));
            expect(dot).toBeCloseTo(1, 10);
        }

        const positivePole = babylonEulerToQuat(Math.PI / 2, 0.4, -0.7);
        const positivePoleAngles = quatToBabylonEulerToRef(...positivePole, { x: 0, y: 0, z: 0 });
        expect(positivePoleAngles.x).toBe(Math.PI / 2);
        expect(positivePoleAngles.y).toBeCloseTo(1.1, 14);
        expect(positivePoleAngles.z).toBe(0);
        const negativePole = babylonEulerToQuat(-Math.PI / 2, 0.4, -0.7).map((component) => component * 3) as [number, number, number, number];
        const negativePoleAngles = quatToBabylonEulerToRef(...negativePole, { x: 0, y: 0, z: 0 });
        expect(negativePoleAngles.x).toBe(-Math.PI / 2);
        expect(negativePoleAngles.y).toBeCloseTo(-0.3, 14);
        expect(negativePoleAngles.z).toBe(0);
        expect(quatToBabylonEulerToRef(0, 0, 0, 0, { x: 0, y: 0, z: 0 })).toEqual({ x: -0, y: 0, z: 0 });
        expect(quatToBabylonAlphaBetaGammaToRef(0, 0, 0, 1, { x: 0, y: 0, z: 0 })).toEqual({ x: 0, y: 0, z: 0 });
        const alphaBetaGamma = quatToBabylonAlphaBetaGammaToRef(-0.1477122548121324, 0.31319142525134736, 0.5394409818317512, 0.7675256660514629, {
            x: 0,
            y: 0,
            z: 0,
        });
        expect(alphaBetaGamma.x).toBeCloseTo(-1.3988725439669016, 12);
        expect(alphaBetaGamma.y).toBeCloseTo(0.7071993743850375, 12);
        expect(alphaBetaGamma.z).toBeCloseTo(2.624119683291794, 12);
    });

    it("maximizes allocator-owned matrices without losing F64 precision or allocating a result", () => {
        _setHpmAllocator(allocateF64Mat4);
        const target = createIdentityMat4();
        const other = new Float64Array(16).fill(1 + 2 ** -40);
        const result = maximizeMat4InPlace(target, other);
        expectTypeOf(result).toEqualTypeOf<Mat4>();
        expect(result).toBe(target);
        expect(result).toBeInstanceOf(Float64Array);
        expect(result[0]).toBe(1 + 2 ** -40);
        const raw = new Float32Array(16);
        expect(maximizeMat4InPlace(raw, other)).toBe(raw);
    });

    it("scales bounds directly into both output vectors without a return wrapper", () => {
        const minimum = { x: -1, y: -2, z: -3 };
        const maximum = { x: 1, y: 2, z: 3 };
        const center = { x: 0, y: 0, z: 0 };
        scaleBoundsFromCenterToRef(minimum, maximum, center, 2, minimum, maximum);
        expect(minimum.x).toBeCloseTo(-2);
        expect(minimum.y).toBeCloseTo(-4);
        expect(minimum.z).toBeCloseTo(-6);
        expect(maximum.x).toBeCloseTo(2);
        expect(maximum.y).toBeCloseTo(4);
        expect(maximum.z).toBeCloseTo(6);
    });

    it("exposes allocation-free matrix kernels from the root for caller-owned F32 and F64 storage", () => {
        type Storage = Float32Array | Float64Array;
        type Readable = Mat4 | Float32Array | Float64Array;
        expectTypeOf<Parameters<typeof Lite.multiplyMat4IntoBuffer>>().toEqualTypeOf<[dst: Storage, d: number, a: Readable, i: number, b: Readable, j: number]>();
        expectTypeOf<Parameters<typeof Lite.composeMat4IntoBuffer>[0]>().toEqualTypeOf<Storage>();
        expectTypeOf<Parameters<typeof Lite.tryInvertMat4ToRef>>().toEqualTypeOf<[input: Readable, result: Storage]>();
        expectTypeOf<ReturnType<typeof Lite.tryInvertMat4ToRef>>().toEqualTypeOf<boolean>();
        expectTypeOf<Parameters<typeof Lite.writeLookAtMat4LHIntoBuffer>>().toEqualTypeOf<[out: Storage, eye: Vec3, target: Vec3, up: Vec3]>();
        expectTypeOf<Parameters<typeof Lite.transformCoordinatesToRef>[3]>().toEqualTypeOf<Readable>();
        expectTypeOf<Parameters<typeof Lite.transformNormalToRef>[3]>().toEqualTypeOf<Readable>();

        // Two packed matrices plus a destination in one caller-owned buffer.
        const packed = new Float32Array(48).fill(Number.NaN);
        Lite.composeMat4IntoBuffer(packed, 0, 1, 2, 3, 0, Math.SQRT1_2, 0, Math.SQRT1_2, 2, 2, 2);
        Lite.composeMat4IntoBuffer(packed, 16, -4, 5, 6, 0, 0, 0, 1, 1, 3, 1);
        const a = composeMat4(1, 2, 3, 0, Math.SQRT1_2, 0, Math.SQRT1_2, 2, 2, 2);
        const b = composeMat4(-4, 5, 6, 0, 0, 0, 1, 1, 3, 1);
        expect([...packed.subarray(0, 16)]).toEqual(Array.from(a));
        expect([...packed.subarray(16, 32)]).toEqual(Array.from(b));
        Lite.multiplyMat4IntoBuffer(packed, 32, packed, 0, packed, 16);
        expect([...packed.subarray(32, 48)]).toEqual(Array.from(multiplyMat4(a, b)));
        // Exact aliasing with a source updates it in place.
        Lite.multiplyMat4IntoBuffer(packed, 0, packed, 0, b, 0);
        expect([...packed.subarray(0, 16)]).toEqual([...packed.subarray(32, 48)]);

        // In-place inverse of a library-allocated matrix through caller-owned F64 storage.
        const inverse = new Float64Array(a as unknown as Float32Array);
        expect(Lite.tryInvertMat4ToRef(inverse, inverse)).toBe(true);
        Array.from(invertMat4(a)!).forEach((value, index) => expect(inverse[index]).toBeCloseTo(value, 6));
        // Relative singularity: a uniformly tiny but well-conditioned matrix still inverts; a zero matrix does not.
        const tiny = new Float64Array([1e-4, 0, 0, 0, 0, 1e-4, 0, 0, 0, 0, 1e-4, 0, 0, 0, 0, 1e-4]);
        expect(Lite.tryInvertMat4ToRef(tiny, tiny)).toBe(true);
        expect(tiny[0]).toBeCloseTo(1e4, 6);
        expect(Lite.tryInvertMat4ToRef(new Float32Array(16), new Float32Array(16))).toBe(false);

        const eye = { x: 1, y: 2, z: -5 };
        const target = { x: 0, y: 0.5, z: 0 };
        const view = new Float32Array(16).fill(Number.NaN);
        Lite.writeLookAtMat4LHIntoBuffer(view, eye, target, { x: 0, y: 1, z: 0 });
        expect([...view]).toEqual(Array.from(createLookAtMat4LH(eye, target, { x: 0, y: 1, z: 0 })));
        // Hand-checked basis: looking down -X from +X gives x = +Z, y = +Y, z = -X, translation (0, 0, 5).
        const side = new Float64Array(16).fill(Number.NaN);
        Lite.writeLookAtMat4LHIntoBuffer(side, { x: 5, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 });
        [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 5, 1].forEach((value, index) => expect(side[index]).toBeCloseTo(value, 12));
        // Degenerate look-ats (view parallel to up, eye on target) still overwrite every element with identity.
        view.fill(Number.NaN);
        Lite.writeLookAtMat4LHIntoBuffer(view, { x: 0, y: 0, z: 0 }, { x: 0, y: 2, z: 0 }, { x: 0, y: 1, z: 0 });
        expect([...view]).toEqual(Array.from(createIdentityMat4()));
        view.fill(Number.NaN);
        Lite.writeLookAtMat4LHIntoBuffer(view, eye, eye, { x: 0, y: 1, z: 0 });
        expect([...view]).toEqual(Array.from(createIdentityMat4()));

        // Raw matrices go straight into the Vec3 transforms; coordinates divide by w, normals ignore translation.
        const projective = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0]);
        const out = { x: 0, y: 0, z: 0 };
        Lite.transformCoordinatesToRef(2, 4, 2, projective, out);
        expect(out).toEqual({ x: 1, y: 2, z: 1 });
        Lite.transformNormalToRef(1, 1, 1, new Float64Array([2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 7, 8, 9, 1]), out);
        expect(out).toEqual({ x: 2, y: 3, z: 4 });
    });
});
