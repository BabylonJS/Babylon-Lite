/**
 * Unit tests for the screen-space ambient-occlusion, contact-shadow, and global-illumination effects
 * (see `docs/lite/architecture/52-screen-space-effects.md`).
 *
 * Split into three groups:
 *   1. Pure math/state functions (reset matrix, accumulation ramp, phase index,
 *      reprojection rejection, resolution scaling, config clamping) — no GPU device.
 *   2. WGSL-contract assertions — the generated shader source contains the documented
 *      history layouts and dual-surface/tangent-plane/hemisphere contracts, and the two
 *      producers stay free of each other's kind-specific helpers (tree-shake separation).
 *   3. Task-lifecycle integration tests against a mock GPU device — validation errors,
 *      the disabled/enabled identity transitions, and same-size source-identity rebuilds.
 */
import { describe, expect, it, vi } from "vitest";

import { createArcRotateCamera } from "../../../packages/babylon-lite/src/camera/arc-rotate";
import { getProjectionMatrix, getViewProjectionMatrix } from "../../../packages/babylon-lite/src/camera/camera";
import { enableOrthographicCamera } from "../../../packages/babylon-lite/src/camera/orthographic";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { createRenderTarget, type RenderTarget } from "../../../packages/babylon-lite/src/engine/render-target";
import { invertMat4 } from "../../../packages/babylon-lite/src/math/invert-mat4";
import {
    clampScreenSpaceAmbientOcclusionConfig,
    createScreenSpaceAmbientOcclusionPostProcessTask,
    screenSpaceAmbientOcclusionBlurWGSL,
    screenSpaceAmbientOcclusionProducerWGSL,
    SS_AO_PRODUCER_UNIFORM_FLOATS,
} from "../../../packages/babylon-lite/src/post-process/screen-space-ambient-occlusion";
import {
    createScreenSpaceContactShadowsPostProcessTask,
    clampScreenSpaceContactShadowsConfig,
    screenSpaceContactShadowsProducerWGSL,
    SS_CONTACT_PRODUCER_UNIFORM_FLOATS,
} from "../../../packages/babylon-lite/src/post-process/screen-space-contact-shadows";
import {
    createScreenSpaceGlobalIlluminationPostProcessTask,
    clampScreenSpaceGlobalIlluminationConfig,
    screenSpaceGlobalIlluminationAccumulateWGSL,
    screenSpaceGlobalIlluminationProducerWGSL,
    SS_GI_PRODUCER_UNIFORM_FLOATS,
} from "../../../packages/babylon-lite/src/post-process/screen-space-global-illumination";
import { screenSpaceRaymarchWGSL } from "../../../packages/babylon-lite/src/post-process/screen-space-raymarch-wgsl";
import {
    advanceAccumulation,
    advancePhaseIndex,
    assertScreenSpaceTargetNotAliasingSource,
    clampScreenSpaceResolutionScale,
    computeScreenSpaceScaledSize,
    computeTemporalWeight,
    decideScreenSpaceReset,
    identityChanged,
    isHistoryAccepted,
    phaseValue,
    resolveScreenSpaceSourceSize,
    screenSpaceTemporalResolveWGSL,
    SS_TEMPORAL_UNIFORM_FLOATS,
    type ScreenSpaceResetEvent,
} from "../../../packages/babylon-lite/src/post-process/screen-space-temporal";

function transformPoint(matrix: ArrayLike<number>, point: readonly [number, number, number]): [number, number, number, number] {
    const [x, y, z] = point;
    return [
        matrix[0]! * x + matrix[4]! * y + matrix[8]! * z + matrix[12]!,
        matrix[1]! * x + matrix[5]! * y + matrix[9]! * z + matrix[13]!,
        matrix[2]! * x + matrix[6]! * y + matrix[10]! * z + matrix[14]!,
        matrix[3]! * x + matrix[7]! * y + matrix[11]! * z + matrix[15]!,
    ];
}

function projectWorld(matrix: ArrayLike<number>, point: readonly [number, number, number]): [number, number, number] {
    const clip = transformPoint(matrix, point);
    return [(clip[0] / clip[3]) * 0.5 + 0.5, 0.5 - (clip[1] / clip[3]) * 0.5, clip[2] / clip[3]];
}

function reconstructWorld(matrix: ArrayLike<number>, uvDepth: readonly [number, number, number]): [number, number, number] {
    const clip = transformPoint(matrix, [uvDepth[0] * 2 - 1, 1 - uvDepth[1] * 2, uvDepth[2]]);
    return [clip[0] / clip[3], clip[1] / clip[3], clip[2] / clip[3]];
}

function cross(a: readonly [number, number, number], b: readonly [number, number, number]): [number, number, number] {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalize(v: readonly [number, number, number]): [number, number, number] {
    const length = Math.hypot(v[0], v[1], v[2]);
    return [v[0] / length, v[1] / length, v[2] / length];
}

function dualSurfaceOccluded(rayDistance: number, discreteDistance: number, continuousDistance: number, bias: number, thickness: number): boolean {
    return (
        rayDistance > discreteDistance + bias &&
        rayDistance > continuousDistance + bias &&
        rayDistance - discreteDistance < thickness &&
        rayDistance - continuousDistance < thickness
    );
}

// ─── 1. Pure math/state ─────────────────────────────────────────────────────

describe("computeTemporalWeight", () => {
    it("uses the configured floor once enough samples have accumulated", () => {
        expect(computeTemporalWeight(1 / 32, 1)).toBe(1);
        expect(computeTemporalWeight(1 / 32, 2)).toBeCloseTo(0.5, 10);
        expect(computeTemporalWeight(1 / 32, 32)).toBeCloseTo(1 / 32, 10);
        expect(computeTemporalWeight(1 / 32, 64)).toBeCloseTo(1 / 32, 10); // floor, not 1/64
    });
});

describe("advanceAccumulation", () => {
    it("resets to 1 and otherwise increments, clamped at temporalSamples", () => {
        expect(advanceAccumulation(5, true, 32)).toBe(1);
        expect(advanceAccumulation(1, false, 32)).toBe(2);
        expect(advanceAccumulation(32, false, 32)).toBe(32);
        expect(advanceAccumulation(31, false, 32)).toBe(32);
    });
});

describe("advancePhaseIndex / phaseValue", () => {
    it("restart zeroes the phase index", () => {
        expect(advancePhaseIndex(9, true)).toBe(0);
    });

    it("keeps rotating continuously while history remains valid", () => {
        expect(advancePhaseIndex(3, false)).toBe(4);
        expect(advancePhaseIndex(64, false)).toBe(65);
    });

    it("phaseValue wraps into [0, 1) modulo temporalSamples", () => {
        expect(phaseValue(0, 8)).toBe(0);
        expect(phaseValue(4, 8)).toBe(0.5);
        expect(phaseValue(8, 8)).toBe(0);
        expect(phaseValue(9, 8)).toBe(0.125);
    });
});

describe("decideScreenSpaceReset (reset matrix)", () => {
    const base: ScreenSpaceResetEvent = {
        firstAllocation: false,
        targetReallocated: false,
        sourceIdentityChanged: false,
        resetVersionChanged: false,
        enabledTransitionedOn: false,
        singularInverse: false,
        cameraMoved: false,
    };

    it("first allocation invalidates history and restarts phase", () => {
        expect(decideScreenSpaceReset({ ...base, firstAllocation: true })).toEqual({ invalidateHistory: true, restartPhase: true });
    });
    it("owned-target reallocation invalidates history and restarts phase", () => {
        expect(decideScreenSpaceReset({ ...base, targetReallocated: true })).toEqual({ invalidateHistory: true, restartPhase: true });
    });
    it("source/depth identity change invalidates history and restarts phase", () => {
        expect(decideScreenSpaceReset({ ...base, sourceIdentityChanged: true })).toEqual({ invalidateHistory: true, restartPhase: true });
    });
    it("camera movement keeps history and advances the phase without resetting its index", () => {
        expect(decideScreenSpaceReset({ ...base, cameraMoved: true })).toEqual({ invalidateHistory: false, restartPhase: false });
        expect(advancePhaseIndex(7, false)).toBe(8);
    });
    it("resetVersion change invalidates history and restarts phase", () => {
        expect(decideScreenSpaceReset({ ...base, resetVersionChanged: true })).toEqual({ invalidateHistory: true, restartPhase: true });
    });
    it("disabled -> enabled invalidates history and restarts phase", () => {
        expect(decideScreenSpaceReset({ ...base, enabledTransitionedOn: true })).toEqual({ invalidateHistory: true, restartPhase: true });
    });
    it("singular inverse view-projection invalidates history and restarts phase", () => {
        expect(decideScreenSpaceReset({ ...base, singularInverse: true })).toEqual({ invalidateHistory: true, restartPhase: true });
    });
    it("an unrelated frame-graph rebuild with no events changes nothing", () => {
        expect(decideScreenSpaceReset(base)).toEqual({ invalidateHistory: false, restartPhase: false });
    });
});

describe("isHistoryAccepted (reprojection rejection)", () => {
    it("rejects when no valid distance was ever stored", () => {
        expect(isHistoryAccepted(10, 0)).toBe(false);
        expect(isHistoryAccepted(10, -1)).toBe(false);
    });
    it("accepts within the 4% relative threshold", () => {
        expect(isHistoryAccepted(100, 103.9)).toBe(true);
        expect(isHistoryAccepted(100, 96.1)).toBe(true);
    });
    it("rejects beyond the 4% relative threshold", () => {
        expect(isHistoryAccepted(100, 105)).toBe(false);
        expect(isHistoryAccepted(100, 95)).toBe(false);
    });
    it("uses a 0.001 floor for the denominator near zero expected distance", () => {
        // rel = 0.00005 / max(0, 0.001) = 0.05 > 0.04 threshold -> rejected.
        expect(isHistoryAccepted(0, 0.00005)).toBe(false);
        // rel = 0.00003 / 0.001 = 0.03 <= 0.04 threshold -> accepted.
        expect(isHistoryAccepted(0, 0.00003)).toBe(true);
    });
});

describe("identityChanged", () => {
    it("detects null <-> non-null and reference changes", () => {
        const a = {};
        const b = {};
        expect(identityChanged(null, null)).toBe(false);
        expect(identityChanged(null, a)).toBe(true);
        expect(identityChanged(a, null)).toBe(true);
        expect(identityChanged(a, a)).toBe(false);
        expect(identityChanged(a, b)).toBe(true);
    });
});

describe("resolution scale + sizing helpers", () => {
    it("clamps resolution scale to [0.25, 1]", () => {
        expect(clampScreenSpaceResolutionScale(2)).toBe(1);
        expect(clampScreenSpaceResolutionScale(0)).toBe(0.25);
        expect(clampScreenSpaceResolutionScale(0.6)).toBe(0.6);
    });
    it("scales and rounds dimensions, clamped to at least 1 pixel", () => {
        expect(computeScreenSpaceScaledSize(1000, 500, 0.5)).toEqual({ width: 500, height: 250 });
        expect(computeScreenSpaceScaledSize(1, 1, 0.25)).toEqual({ width: 1, height: 1 });
    });
    it("resolves size from built dimensions when available, else the descriptor", () => {
        const built = { _width: 64, _height: 32, _descriptor: { size: { width: 999, height: 999 } } } as unknown as RenderTarget;
        expect(resolveScreenSpaceSourceSize(built)).toEqual({ width: 64, height: 32 });
        const unbuilt = { _width: 0, _height: 0, _descriptor: { size: { width: 128, height: 72 } } } as unknown as RenderTarget;
        expect(resolveScreenSpaceSourceSize(unbuilt)).toEqual({ width: 128, height: 72 });
        const scaled = {
            _width: 0,
            _height: 0,
            _descriptor: { size: { surface: { canvas: { width: 65, height: 3 } }, scale: 0.5 } },
        } as unknown as RenderTarget;
        expect(resolveScreenSpaceSourceSize(scaled)).toEqual({ width: 32, height: 1 });
    });
});

describe("screen-space reconstruction math", () => {
    const camera = createArcRotateCamera(-Math.PI / 2, Math.PI / 3, 5, { x: 0, y: 0, z: 0 });
    const viewProjection = getViewProjectionMatrix(camera, 16 / 9);
    const inverse = invertMat4(viewProjection)!;

    it("round-trips world position through top-left UV and reverse-Z depth", () => {
        const world: [number, number, number] = [0.35, 0, 0.2];
        const reconstructed = reconstructWorld(inverse, projectWorld(viewProjection, world));
        expect(reconstructed[0]).toBeCloseTo(world[0], 5);
        expect(reconstructed[1]).toBeCloseTo(world[1], 5);
        expect(reconstructed[2]).toBeCloseTo(world[2], 5);
    });

    it("orders screen-right and screen-down derivatives into an outward +Y ground normal", () => {
        const center: [number, number, number] = [0, 0, 0];
        const right: [number, number, number] = [0.1, 0, 0];
        const zA: [number, number, number] = [0, 0, -0.1];
        const zB: [number, number, number] = [0, 0, 0.1];
        const centerUv = projectWorld(viewProjection, center);
        const down = projectWorld(viewProjection, zA)[1] > centerUv[1] ? zA : zB;
        const horizontal: [number, number, number] = [right[0] - center[0], right[1] - center[1], right[2] - center[2]];
        const vertical: [number, number, number] = [down[0] - center[0], down[1] - center[1], down[2] - center[2]];
        const normal = normalize(cross(horizontal, vertical));
        expect(normal[1]).toBeGreaterThan(0.99);
    });

    it("requires both depth estimates and the thickness slab for an intersection", () => {
        expect(dualSurfaceOccluded(1, 0.8, 0.82, 0.02, 0.5)).toBe(true);
        expect(dualSurfaceOccluded(1, 0.8, 1.2, 0.02, 0.5)).toBe(false);
        expect(dualSurfaceOccluded(2, 0.8, 0.82, 0.02, 0.5)).toBe(false);
    });

    it("gives separate geometry above a receiver positive tangent-plane clearance", () => {
        const receiver: [number, number, number] = [0, 0, 0];
        const candidate: [number, number, number] = [0.1, 0.2, 0.1];
        const normal: [number, number, number] = [0, 1, 0];
        const clearance = (candidate[0] - receiver[0]) * normal[0] + (candidate[1] - receiver[1]) * normal[1] + (candidate[2] - receiver[2]) * normal[2];
        expect(clearance).toBeCloseTo(0.2);
    });
});

describe("assertScreenSpaceTargetNotAliasingSource", () => {
    it("throws when target === source", () => {
        const rt = createRenderTarget({ format: "bgra8unorm", samples: 1, size: { width: 1, height: 1 } });
        expect(() => assertScreenSpaceTargetNotAliasingSource("test", rt, rt)).toThrow();
    });
    it("does not throw for null/undefined/different targets", () => {
        const source = createRenderTarget({ format: "bgra8unorm", samples: 1, size: { width: 1, height: 1 } });
        const target = createRenderTarget({ format: "bgra8unorm", samples: 1, size: { width: 1, height: 1 } });
        expect(() => assertScreenSpaceTargetNotAliasingSource("test", null, source)).not.toThrow();
        expect(() => assertScreenSpaceTargetNotAliasingSource("test", undefined, source)).not.toThrow();
        expect(() => assertScreenSpaceTargetNotAliasingSource("test", target, source)).not.toThrow();
    });
});

describe("ambient-occlusion nearest-depth reconstruction on a sloping plane", () => {
    it.each([0.25, 0.5, 1])("keeps receiver and jittered samples coplanar at resolution scale %s", (scale) => {
        const camera = createArcRotateCamera(-Math.PI / 2, Math.PI / 2, 5, { x: 0, y: 0, z: 0 });
        const dims = [64, 36] as const;
        const viewProjection = getViewProjectionMatrix(camera, dims[0] / dims[1]);
        const inverse = invertMat4(viewProjection)!;
        // World plane z = x + 0.4*y, facing the camera.
        const normal = normalize([1, 0.4, -1]);
        const dotNormal = (point: readonly [number, number, number]): number => point[0] * normal[0] + point[1] * normal[1] + point[2] * normal[2];
        const loadPlane = (uv: readonly [number, number], snap: boolean): [number, number, number] => {
            const texelUv: [number, number] = [(Math.floor(uv[0] * dims[0]) + 0.5) / dims[0], (Math.floor(uv[1] * dims[1]) + 0.5) / dims[1]];
            const near = reconstructWorld(inverse, [...texelUv, 1]);
            const far = reconstructWorld(inverse, [...texelUv, 0.01]);
            const direction: [number, number, number] = [far[0] - near[0], far[1] - near[1], far[2] - near[2]];
            const t = -dotNormal(near) / dotNormal(direction);
            const point: [number, number, number] = [near[0] + t * direction[0], near[1] + t * direction[1], near[2] + t * direction[2]];
            const depth = projectWorld(viewProjection, point)[2];
            return reconstructWorld(inverse, [...(snap ? texelUv : uv), depth] as [number, number, number]);
        };
        const effectDims = computeScreenSpaceScaledSize(...dims, scale);
        const receiverUv: [number, number] = [(Math.floor(effectDims.width / 2) + 0.5) / effectDims.width, (Math.floor(effectDims.height / 2) + 0.5) / effectDims.height];
        const receiverDepthUv: [number, number] = [(Math.floor(receiverUv[0] * dims[0]) + 0.5) / dims[0], (Math.floor(receiverUv[1] * dims[1]) + 0.5) / dims[1]];
        const receiver = loadPlane(receiverUv, true);
        const unsnappedReceiver = loadPlane(receiverUv, false);
        let unsnappedMaxCosine = 0;
        for (let angle = 0; angle < 16; angle++) {
            for (const distance of [1.1, 1.7, 2.3, 3.9]) {
                const offset: [number, number] = [(Math.cos(angle) * distance) / dims[0], (Math.sin(angle) * distance) / dims[1]];
                const sampleUv: [number, number] = [receiverDepthUv[0] + offset[0], receiverDepthUv[1] + offset[1]];
                const sample = loadPlane(sampleUv, true);
                const delta: [number, number, number] = [sample[0] - receiver[0], sample[1] - receiver[1], sample[2] - receiver[2]];
                expect(Math.abs(dotNormal(sample))).toBeLessThan(1e-5);
                expect(Math.abs(dotNormal(normalize(delta)))).toBeLessThan(1e-4);
                const unsnappedSample = loadPlane([receiverUv[0] + offset[0], receiverUv[1] + offset[1]], false);
                const unsnappedDelta = normalize([unsnappedSample[0] - unsnappedReceiver[0], unsnappedSample[1] - unsnappedReceiver[1], unsnappedSample[2] - unsnappedReceiver[2]]);
                unsnappedMaxCosine = Math.max(unsnappedMaxCosine, dotNormal(unsnappedDelta));
            }
        }
        expect(Math.abs(dotNormal(receiver))).toBeLessThan(1e-5);
        expect(unsnappedMaxCosine).toBeGreaterThan(0.05);
    });
});

describe("ambient-occlusion projection-ray normal orientation", () => {
    const dot = (a: readonly number[], b: readonly number[]): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
    const subtract = (a: readonly number[], b: readonly number[]): [number, number, number] => [a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!];

    it("keeps an off-center orthographic sloped receiver facing parallel rays and accepting foreground occlusion", () => {
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        camera.nearPlane = 0.1;
        camera.farPlane = 20;
        enableOrthographicCamera(camera, { left: 8, right: 12, bottom: -2, top: 2 });
        const projection = getProjectionMatrix(camera, 1);
        const inverse = invertMat4(projection)!;
        const receiver: [number, number, number] = [10, 0, 1];
        const uv = projectWorld(projection, receiver);
        expect(uv[0]).toBeCloseTo(0.5, 5);
        expect(uv[1]).toBeCloseTo(0.5, 5);
        const near = reconstructWorld(inverse, [uv[0], uv[1], 1]);
        const far = reconstructWorld(inverse, [uv[0], uv[1], 0.5]);
        const towardViewer = normalize(subtract(near, far));
        expect(towardViewer[0]).toBeCloseTo(0, 5);
        expect(towardViewer[1]).toBeCloseTo(0, 5);
        expect(towardViewer[2]).toBeCloseTo(-1, 5);

        // Screen-right/down derivatives on z = x - 9.
        const normal = normalize(cross([0.1, 0, 0.1], [0, -0.1, 0]));
        expect(
            dot(
                normal,
                receiver.map((value) => -value)
            )
        ).toBeLessThan(0);
        expect(dot(normal, towardViewer)).toBeGreaterThan(0);
        const foreground = projectWorld(projection, [10.1, 0, 0.9]);
        const sample = reconstructWorld(inverse, foreground);
        const delta = normalize(subtract(sample, receiver));
        for (const sign of [-1, 1]) {
            const input = normal.map((value) => value * sign);
            const oriented = input.map((value) => (dot(input, towardViewer) < 0 ? -value : value));
            expect(dot(oriented, delta)).toBeCloseTo(1, 5);
            expect(Math.abs(dot(oriented, normalize([0.1, 0, 0.1])))).toBeLessThan(1e-5);
        }
        const oldOrientation = normal.map((value) => -value);
        expect(dot(oldOrientation, delta)).toBeLessThan(-0.99);
    });

    it.each([
        [0.5, 0.5],
        [0.1, 0.8],
        [0.9, 0.2],
    ])("preserves the perspective viewing direction at UV (%s, %s)", (u, v) => {
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const inverse = invertMat4(getProjectionMatrix(camera, 16 / 9))!;
        const near = reconstructWorld(inverse, [u, v, 1]);
        const far = reconstructWorld(inverse, [u, v, 0.5]);
        const receiver = reconstructWorld(inverse, [u, v, 0.1]);
        const towardViewer = normalize(subtract(near, far));
        const towardOrigin = normalize([-receiver[0], -receiver[1], -receiver[2]]);
        expect(dot(towardViewer, towardOrigin)).toBeCloseTo(1, 5);
    });
});

describe("clampScreenSpaceContactShadowsConfig", () => {
    it("applies documented defaults", () => {
        const clamped = clampScreenSpaceContactShadowsConfig({} as never);
        expect(clamped.resolutionScale).toBe(1);
        expect(clamped.intensity).toBe(0.6);
        expect(clamped.tint).toEqual([0.35, 0.38, 0.48]);
        expect(clamped.stepCount).toBe(8);
        expect(clamped.maxDistance).toBe(0.3);
        expect(clamped.thickness).toBe(0.35);
        expect(clamped.bias).toBe(0.03);
        expect(clamped.normalBias).toBe(0.035);
        expect(clamped.temporalWeight).toBeCloseTo(1 / 32, 10);
        expect(clamped.temporalSamples).toBe(32);
        expect(clamped.spatialRadius).toBe(1.5);
    });
    it("clamps out-of-range inputs", () => {
        const clamped = clampScreenSpaceContactShadowsConfig({
            resolutionScale: 5,
            intensity: -1,
            stepCount: 0,
            temporalSamples: 10000,
            normalBias: 0,
            spatialRadius: 99,
        } as never);
        expect(clamped.resolutionScale).toBe(1);
        expect(clamped.intensity).toBe(0);
        expect(clamped.stepCount).toBe(1);
        expect(clamped.temporalSamples).toBe(256);
        expect(clamped.normalBias).toBe(0.001);
        expect(clamped.spatialRadius).toBe(4);
    });
});

describe("clampScreenSpaceGlobalIlluminationConfig", () => {
    it("applies documented defaults", () => {
        const clamped = clampScreenSpaceGlobalIlluminationConfig({} as never);
        expect(clamped.resolutionScale).toBe(0.5);
        expect(clamped.intensity).toBe(1);
        expect(clamped.stepCount).toBe(8);
        expect(clamped.rayCount).toBe(1);
        expect(clamped.rayLength).toBe(2);
        expect(clamped.thickness).toBe(0.45);
        expect(clamped.bias).toBe(0.05);
        expect(clamped.fadeStart).toBe(20);
        expect(clamped.fadeEnd).toBe(60);
        expect(clamped.edgeFade).toBeCloseTo(0.1, 10);
        expect(clamped.temporalWeight).toBeCloseTo(1 / 64, 10);
        expect(clamped.temporalSamples).toBe(64);
        expect(clamped.colorBleedGain).toBe(1);
        expect(clamped.colorBleedMax).toBe(0.45);
    });
    it("forces fadeEnd to be at least fadeStart + 0.001", () => {
        const clamped = clampScreenSpaceGlobalIlluminationConfig({ fadeStart: 50, fadeEnd: 10 } as never);
        expect(clamped.fadeStart).toBe(50);
        expect(clamped.fadeEnd).toBeCloseTo(50.001, 10);
    });
    it("clamps rayCount to the supported [1, 8] range", () => {
        expect(clampScreenSpaceGlobalIlluminationConfig({ rayCount: 0 } as never).rayCount).toBe(1);
        expect(clampScreenSpaceGlobalIlluminationConfig({ rayCount: 99 } as never).rayCount).toBe(8);
        expect(clampScreenSpaceGlobalIlluminationConfig({ rayCount: 3.6 } as never).rayCount).toBe(4);
    });
});

describe("clampScreenSpaceAmbientOcclusionConfig", () => {
    it("applies documented defaults", () => {
        const clamped = clampScreenSpaceAmbientOcclusionConfig({} as never);
        expect(clamped.resolutionScale).toBe(0.5);
        expect(clamped.intensity).toBe(1);
        expect(clamped.radius).toBe(0.5);
        expect(clamped.bias).toBe(0.05);
        expect(clamped.power).toBe(1.5);
        expect(clamped.sliceCount).toBe(3);
        expect(clamped.stepCount).toBe(4);
        expect(clamped.fadeStart).toBe(20);
        expect(clamped.fadeEnd).toBe(60);
        expect(clamped.temporalWeight).toBeCloseTo(1 / 32, 10);
        expect(clamped.temporalSamples).toBe(64);
    });

    it("clamps numeric settings and keeps fadeEnd beyond fadeStart", () => {
        const clamped = clampScreenSpaceAmbientOcclusionConfig({
            resolutionScale: 0,
            intensity: 8,
            radius: 100,
            bias: 2,
            power: 0,
            sliceCount: 99,
            stepCount: 0,
            fadeStart: 200000,
            fadeEnd: 10,
            temporalWeight: -1,
            temporalSamples: 10000,
        } as never);
        expect(clamped.resolutionScale).toBe(0.25);
        expect(clamped.intensity).toBe(4);
        expect(clamped.radius).toBe(20);
        expect(clamped.bias).toBe(0.99);
        expect(clamped.power).toBe(0.1);
        expect(clamped.sliceCount).toBe(8);
        expect(clamped.stepCount).toBe(1);
        expect(clamped.fadeStart).toBe(100000);
        expect(clamped.fadeEnd).toBeCloseTo(100000.001, 8);
        expect(clamped.temporalWeight).toBe(0);
        expect(clamped.temporalSamples).toBe(256);
    });
});

// ─── 2. WGSL contracts ───────────────────────────────────────────────────────

describe("screenSpaceRaymarchWGSL (shared library)", () => {
    const src = screenSpaceRaymarchWGSL();

    it("is a pure string factory (deterministic, no shared mutable state)", () => {
        expect(screenSpaceRaymarchWGSL()).toBe(src);
    });

    it("contains reverse-Z clear-depth rejection", () => {
        expect(src).toContain("fn ssIsClearDepth(depth:f32)->bool{return depth<=0.0;}");
    });

    it("contains the top-left UV <-> NDC reconstruction/projection pair", () => {
        expect(src).toMatch(/ndc=vec3f\(uv\.x\*2\.0-1\.0,1\.0-uv\.y\*2\.0,depth\)/);
        expect(src).toMatch(/vec3f\(ndc\.x\*0\.5\+0\.5,0\.5-ndc\.y\*0\.5,ndc\.z\)/);
    });

    it("contains manual bilinear continuous depth (no hardware depth filtering)", () => {
        expect(src).toContain("fn ssBilinearDepth(");
        expect(src).toContain("mix(dx0,dx1,frac.y)");
    });

    it("contains closest-neighbor normal reconstruction", () => {
        expect(src).toContain("fn ssNormalFromDepth(");
        expect(src).toContain("if(coord.x<=0)");
        expect(src).toContain("else if(coord.x>=dim.x-1)");
        expect(src).toContain("if(coord.y<=0)");
        expect(src).toContain("else if(coord.y>=dim.y-1)");
    });

    it("uses angular degeneracy rather than world-space pixel area for depth normals", () => {
        expect(src).toContain("let n=cross(pH,pV);");
        expect(src).toContain("let n2=dot(n,n);");
        expect(src).toContain("if(n2<=1e-12*dot(pH,pH)*dot(pV,pV)){return vec3f(0.0,1.0,0.0);}");
        expect(src).toContain("return n*inverseSqrt(n2);");
        expect(src).not.toContain("if(n2<=1e-12){");
    });

    it("contains the dual-surface intersection contract (behind both estimates + thickness slab)", () => {
        expect(src).toContain("struct SsHit{hit:bool,uv:vec2f,rayDist:f32,surfaceDist:f32}");
        expect(src).toContain("let behindDiscrete=rayDist>discreteDist+bias;");
        expect(src).toContain("let behindContinuous=rayDist>continuousDist+bias;");
        expect(src).toContain("let withinThickness=(rayDist-discreteDist)<thickness&&(rayDist-continuousDist)<thickness;");
        expect(src).toContain("let hit=behindDiscrete&&behindContinuous&&withinThickness;");
    });

    it("contains decorrelated screen-space noise and a bounded [0,1) phase rotation", () => {
        expect(src).toContain("fn ssHash(value:u32)->u32{");
        expect(src).toContain("fn ssScreenSpaceNoise(coord:vec2f)->f32{");
        expect(src).toContain("fn ssPhaseAngle(coord:vec2f,phase:f32)->f32{");
        expect(src).toContain("fract(ssScreenSpaceNoise(coord)+phase)");
    });
});

describe("screen-space-contact-shadows producer WGSL", () => {
    const src = screenSpaceContactShadowsProducerWGSL();

    it("binds depth as texture_depth_2d with no color source (depth-only producer)", () => {
        expect(src).toContain("var ssDepth:texture_depth_2d;");
        expect(src).not.toContain("texture_2d<f32>");
    });

    it("contains the contact-shadow-specific tangent-plane clearance test", () => {
        expect(src).toContain("fn ssTangentPlaneClearance(candidateWorld:vec3f,receiverWorld:vec3f,receiverNormal:vec3f)->f32{");
        expect(src).toContain("return dot(candidateWorld-receiverWorld,receiverNormal);");
        expect(src).toContain("let clearanceFoot=ssContact.normalBias*0.35;");
        expect(src).toContain("smoothstep(clearanceFoot,ssContact.normalBias,clearance)");
    });

    it("stays free of the GI-only hemisphere sampler and fused filter (tree-shake separation)", () => {
        expect(src).not.toContain("ssCosineHemisphere");
        expect(src).not.toContain("ssFusedGiFilter");
    });

    it("includes the shared raymarch library exactly once", () => {
        const occurrences = src.split("fn ssDualSurfaceHit(").length - 1;
        expect(occurrences).toBe(1);
    });

    it("has a 192-byte (16-byte aligned) producer uniform layout", () => {
        expect(SS_CONTACT_PRODUCER_UNIFORM_FLOATS).toBe(48);
        expect((SS_CONTACT_PRODUCER_UNIFORM_FLOATS * 4) % 16).toBe(0);
    });
});

describe("screen-space-global-illumination producer WGSL", () => {
    const src = screenSpaceGlobalIlluminationProducerWGSL();

    it("binds depth as texture_depth_2d AND the lit scene color as texture_2d<f32>", () => {
        expect(src).toContain("var ssGiDepth:texture_depth_2d;");
        expect(src).toContain("var ssGiColor:texture_2d<f32>;");
    });

    it("contains cosine-weighted hemisphere sampling", () => {
        expect(src).toContain("fn ssCosineHemisphere(n:vec3f,u1:f32,u2:f32)->vec3f{");
        expect(src).toContain("let rayCount=max(1u,min(8u,u32(ssGi.rayCount)));");
        expect(src).toContain("if(rayIndex>=rayCount){break;}");
        expect(src).toContain("colorSum/f32(rayCount)");
    });

    it("samples the already-lit source color at the hit UV, gated by receiver-distance and screen-edge fades", () => {
        expect(src).toContain("textureSampleLevel(ssGiColor,ssGiColorSampler,hit.uv,0.0)");
        expect(src).toMatch(/smoothstep\(ssGi\.fadeStart,ssGi\.fadeEnd,hit\.rayDist\)/);
        expect(src).toContain("ssGi.edgeFade");
    });

    it("stays free of the contact-shadow-only tangent-plane clearance test (tree-shake separation)", () => {
        expect(src).not.toContain("ssTangentPlaneClearance");
    });

    it("has a 192-byte (16-byte aligned) producer uniform layout", () => {
        expect(SS_GI_PRODUCER_UNIFORM_FLOATS).toBe(48);
        expect((SS_GI_PRODUCER_UNIFORM_FLOATS * 4) % 16).toBe(0);
    });
});

describe("screen-space-ambient-occlusion producer and blur WGSL", () => {
    const producer = screenSpaceAmbientOcclusionProducerWGSL();
    const blur = screenSpaceAmbientOcclusionBlurWGSL();

    it("uses only depth input and reconstructs view-space horizons", () => {
        expect(producer).toContain("var ssAoDepth:texture_depth_2d;");
        expect(producer).not.toContain("texture_2d<f32>");
        expect(producer).toContain("ssNormalFromDepth(");
        expect(producer).toContain("ssAo.sliceCount");
        expect(producer).toContain("ssAo.stepCount");
        expect(producer).toContain("let cosine=dot(normal,delta/distance);");
        expect(producer).toContain("ssAo.bias");
        expect(SS_AO_PRODUCER_UNIFORM_FLOATS).toBe(44);
        expect((SS_AO_PRODUCER_UNIFORM_FLOATS * 4) % 16).toBe(0);
    });

    it("keeps separate UV radius axes, spatially offset jitter hashes, and radial attenuation in the shader contract", () => {
        expect(producer).toContain("vec2f(ssAo.radius)/max(vec2f(worldPerUvX,worldPerUvY),vec2f(1e-4))");
        expect(producer).toContain("signedDirection*radiusUv*fraction");
        expect(producer).not.toContain("sqrt(max(worldPerUvX*worldPerUvY");
        expect(producer).toContain("ssPhaseAngle(vec2f(coord)+vec2f(19.0,73.0),ssAo.phase)");
        expect(producer).toContain("ssPhaseAngle(vec2f(coord),ssAo.phase)*6.28318530718");
        expect(producer).toContain("let radialWeight=1.0-(distance/ssAo.radius)*(distance/ssAo.radius);");
        expect(producer).toContain("*radialWeight");
    });

    it("reconstructs receiver and march depths at the loaded texel centers, including radius offsets", () => {
        expect(producer).toContain("let depthCoord=ssUvToCoord(uv,ssAo.depthDims);");
        expect(producer).toContain("let depth=textureLoad(ssAoDepth,depthCoord,0);");
        expect(producer).toContain("let depthUv=ssTexelUv(depthCoord,ssAo.depthDims);");
        expect(producer).toContain("let worldPos=ssWorldFromDepth(depthUv,depth,ssAo.invViewProj);");
        expect(producer).toContain("ssNormalFromDepth(depthUv,ssAo.depthDims,ssAo.invViewProj,ssAoDepth)");
        expect(producer).toContain("ssWorldFromDepth(depthUv+vec2f(1.0/ssAo.depthDims.x,0.0),depth,ssAo.invViewProj)");
        expect(producer).toContain("ssWorldFromDepth(depthUv+vec2f(0.0,1.0/ssAo.depthDims.y),depth,ssAo.invViewProj)");
        expect(producer).toContain("let sampleUv=depthUv+signedDirection*radiusUv*fraction;");
        expect(producer).toContain("let sampleCoord=ssUvToCoord(sampleUv,ssAo.depthDims);");
        expect(producer).toContain("let sampleDepth=textureLoad(ssAoDepth,sampleCoord,0);");
        expect(producer).toContain("let sampleWorld=ssWorldFromDepth(ssTexelUv(sampleCoord,ssAo.depthDims),sampleDepth,ssAo.invViewProj);");
    });

    it("orients the normal with an unprojected viewing ray for both projection kinds", () => {
        expect(producer).toContain("let rayNear=ssWorldFromDepth(depthUv,1.0,ssAo.invViewProj);");
        expect(producer).toContain("let rayFar=ssWorldFromDepth(depthUv,0.5,ssAo.invViewProj);");
        expect(producer).toContain("let towardViewer=(ssAo.view*vec4f(rayNear-rayFar,0.0)).xyz;");
        expect(producer).toContain("if(dot(normal,towardViewer)<0.0){normal=-normal;}");
        expect(producer).not.toContain("dot(normal,-viewPos)");
    });

    it("returns fully faded receivers before normal reconstruction and marching while preserving the transition fade", () => {
        const fragment = producer.slice(producer.indexOf("@fragment fn ssAoFragment"));
        const fade = fragment.indexOf("let fade=1.0-smoothstep(ssAo.fadeStart,ssAo.fadeEnd,abs(viewPos.z));");
        const earlyReturn = fragment.indexOf("if(fade<=0.0){return vec4f(0.0);}");
        expect(fade).toBeGreaterThan(fragment.indexOf("let viewPos="));
        expect(earlyReturn).toBeGreaterThan(fade);
        expect(earlyReturn).toBeLessThan(fragment.indexOf("let rayNear="));
        expect(earlyReturn).toBeLessThan(fragment.indexOf("ssNormalFromDepth("));
        expect(earlyReturn).toBeLessThan(fragment.indexOf("for(var slice"));
        expect(fragment).toContain("return vec4f(shaped*fade,0.0,0.0,0.0);");
        expect(fragment.match(/let fade=/g)).toHaveLength(1);
    });

    it("uses depth-aware separable taps and writes scalar occlusion", () => {
        expect(blur).toContain("var ssAoBlurDepth:texture_depth_2d;");
        expect(blur).toContain("var ssAoInput:texture_2d<f32>;");
        expect(blur).toContain("let relativeDepth=abs(tapDistance-centerDistance)/max(centerDistance,0.001);");
        expect(blur).toContain("let weight=spatialWeights[i]*depthWeight;");
        expect(blur).toContain("textureLoad(ssAoInput,tapCoord,0).r");
    });
});

describe("screen-space temporal resolve WGSL", () => {
    it("has a 288-byte uniform layout with separate effect and depth dimensions", () => {
        expect(SS_TEMPORAL_UNIFORM_FLOATS).toBe(72);
        expect((SS_TEMPORAL_UNIFORM_FLOATS * 4) % 16).toBe(0);
        expect(screenSpaceTemporalResolveWGSL("color")).toContain("effectDims:vec2f,depthDims:vec2f");
    });

    it("scalar (contact-shadow) resolve uses the rg16float layout: value in .r, view distance in .g", () => {
        const src = screenSpaceTemporalResolveWGSL("scalar");
        expect(src).toContain("historyValue=hist.r;");
        expect(src).toContain("let storedPrev=hist.g;");
        expect(src).toContain("fn ssContactTemporalSample(");
        expect(src).toContain("fn ssFusedContactFilter(");
        expect(src).not.toContain("let centerValue=ssFusedContactFilter(");
        expect(src).toContain("let radius=max(ssTemporal.params.y,0.0);");
        expect(src).toContain("if(relErr>0.04){return ssFusedContactFilter(coord,effectDims,depthDims);}");
        expect(src).toContain("let spatialWeights=array<f32,9>(0.5,0.75,0.5,0.75,1.0,0.75,0.5,0.75,0.5);");
        expect(src).not.toContain("ssFusedGiFilter");
    });

    it("color (GI) resolve uses the rgba16float layout: color in .rgb, view distance in .a, plus the fused five-tap filter", () => {
        const src = screenSpaceTemporalResolveWGSL("color");
        expect(src).toContain("historyValue=hist.rgb;");
        expect(src).toContain("let storedPrev=hist.a;");
        expect(src).toContain("fn ssFusedGiFilter(");
        expect(src).toContain("agreement=max(0.0,1.0-abs(nDist-centerDist)/max(centerDist,1e-4));");
        expect(src).toContain("let spatialWeights=array<f32,8>(0.75,0.75,0.75,0.75,0.5,0.5,0.5,0.5);");
    });

    it("both kinds reject reprojected history beyond the 4% relative view-distance threshold and blend via mix()", () => {
        for (const kind of ["scalar", "color"] as const) {
            const src = screenSpaceTemporalResolveWGSL(kind);
            expect(src).toContain("relErr<=0.04");
            expect(src).toMatch(/mix\(historyValue,rawValue,weight\)/);
        }
    });

    it("both kinds clamp accepted history only after reprojection moves at least one texel", () => {
        for (const kind of ["scalar", "color"] as const) {
            const src = screenSpaceTemporalResolveWGSL(kind);
            expect(src).toContain("moved=length((reproj.xy-uv)*effectDims)>=1.0;");
            expect(src).toContain("if(moved){");
            expect(src).toContain("historyValue=clamp(historyValue,mn,mx);");
        }
    });
});

// ─── 3. Task lifecycle (mock GPU device) ────────────────────────────────────

interface Capture {
    beginRenderPassCount: number;
    draws: number;
}

function makeFakeTexture(): GPUTexture {
    const texture = {
        createView: (opts?: GPUTextureViewDescriptor) => ({ texture, aspect: opts?.aspect ?? "all" }) as unknown as GPUTextureView,
        destroy: () => undefined,
    } as unknown as GPUTexture;
    return texture;
}

function makeMockEngine(capture: Capture): EngineContext {
    const pass = {
        setViewport: () => undefined,
        setScissorRect: () => undefined,
        setBindGroup: () => undefined,
        setPipeline: () => undefined,
        draw: () => {
            capture.draws++;
        },
        end: () => undefined,
    } as unknown as GPURenderPassEncoder;

    const device = {
        createBindGroupLayout: (d: GPUBindGroupLayoutDescriptor) => d as unknown as GPUBindGroupLayout,
        createBindGroup: (d: GPUBindGroupDescriptor) => d as unknown as GPUBindGroup,
        createPipelineLayout: (d: GPUPipelineLayoutDescriptor) => d as unknown as GPUPipelineLayout,
        createRenderPipeline: (d: GPURenderPipelineDescriptor) => d as unknown as GPURenderPipeline,
        createShaderModule: (d: GPUShaderModuleDescriptor) => d as unknown as GPUShaderModule,
        createSampler: (d: GPUSamplerDescriptor) => d as unknown as GPUSampler,
        createBuffer: (d: GPUBufferDescriptor) => ({ descriptor: d, destroy: () => undefined }) as unknown as GPUBuffer,
        createTexture: (d: GPUTextureDescriptor) =>
            Object.assign(makeFakeTexture(), {
                descriptor: d,
                format: d.format,
                sampleCount: d.sampleCount ?? 1,
            }),
        queue: { writeBuffer: () => undefined },
    } as unknown as GPUDevice;

    const eng = {
        canvas: { width: 128, height: 64 } as HTMLCanvasElement,
        msaaSamples: 1,
        useHighPrecisionMatrix: false,
        useFloatingOrigin: false,
        _device: device,
        _currentEncoder: {
            beginRenderPass: () => {
                capture.beginRenderPassCount++;
                return pass;
            },
        } as unknown as GPUCommandEncoder,
        scRT: {
            _colorTexture: makeFakeTexture(),
            _colorView: {},
            _depthTexture: null,
            _depthView: null,
            _descriptor: { format: "bgra8unorm", samples: 1, size: { width: 128, height: 64 } },
            _width: 128,
            _height: 64,
            _eager: true,
        } as unknown as RenderTarget,
        _currentDelta: 0,
        _cbs: [],
    } as unknown as EngineContext;
    Object.assign(eng, { engine: eng, surfaces: [eng], _surfaces: [eng] });
    return eng;
}

function makeSceneColorDepthRT(width: number, height: number): RenderTarget {
    const rt = createRenderTarget({ format: "bgra8unorm", dFormat: "depth24plus-stencil8", samples: 1, size: { width, height } });
    rt._colorTexture = makeFakeTexture();
    rt._colorView = {} as GPUTextureView;
    rt._depthTexture = makeFakeTexture();
    rt._depthView = {} as GPUTextureView;
    rt._width = width;
    rt._height = height;
    return rt;
}

describe("createScreenSpaceContactShadowsPostProcessTask validation", () => {
    it("throws when sourceTexture is multisampled", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = createRenderTarget({ format: "bgra8unorm", dFormat: "depth24plus-stencil8", samples: 4, size: { width: 64, height: 64 } });
        expect(() => createScreenSpaceContactShadowsPostProcessTask({ sourceTexture: source, camera, lightDirection: { x: 0, y: -1, z: 0 } }, engine)).toThrow(/single-sample/);
    });

    it("throws when the depth source has no depth attachment", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = createRenderTarget({ format: "bgra8unorm", samples: 1, size: { width: 64, height: 64 } });
        expect(() => createScreenSpaceContactShadowsPostProcessTask({ sourceTexture: source, camera, lightDirection: { x: 0, y: -1, z: 0 } }, engine)).toThrow(/depth attachment/);
    });

    it("throws when targetTexture aliases sourceTexture", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);
        expect(() =>
            createScreenSpaceContactShadowsPostProcessTask({ sourceTexture: source, camera, lightDirection: { x: 0, y: -1, z: 0 }, targetTexture: source }, engine)
        ).toThrow(/targetTexture must differ/);
    });
});

describe("createScreenSpaceGlobalIlluminationPostProcessTask validation", () => {
    it.each(["additive", "accumulate"] as const)("rejects an albedo output alias in %s mode", (composition) => {
        const engine = makeMockEngine({ beginRenderPassCount: 0, draws: 0 });
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);
        const albedo = makeSceneColorDepthRT(64, 64);
        const config = { sourceTexture: source, camera, composition, albedoTexture: albedo };
        expect(() => createScreenSpaceGlobalIlluminationPostProcessTask({ ...config, targetTexture: albedo }, engine)).toThrow(/sampled albedoTexture/);
        const sameBacking = { ...albedo, _colorView: {} as GPUTextureView };
        expect(() => createScreenSpaceGlobalIlluminationPostProcessTask({ ...config, targetTexture: sameBacking }, engine)).toThrow(/sampled albedoTexture/);
        expect(() => createScreenSpaceGlobalIlluminationPostProcessTask({ ...config, composition: "color-bleed", targetTexture: albedo }, engine)).not.toThrow();
    });

    it("throws when sourceTexture is multisampled", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = createRenderTarget({ format: "bgra8unorm", dFormat: "depth24plus-stencil8", samples: 4, size: { width: 64, height: 64 } });
        expect(() => createScreenSpaceGlobalIlluminationPostProcessTask({ sourceTexture: source, camera }, engine)).toThrow(/single-sample/);
    });

    it("throws when targetTexture aliases sourceTexture", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);
        expect(() => createScreenSpaceGlobalIlluminationPostProcessTask({ sourceTexture: source, camera, targetTexture: source }, engine)).toThrow(/targetTexture must differ/);
    });
});

describe("screen-space contact shadows task lifecycle", () => {
    it("records and executes without throwing, producing draw calls while enabled", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);

        const task = createScreenSpaceContactShadowsPostProcessTask({ sourceTexture: source, camera, lightDirection: { x: 0.2, y: -1, z: 0.1 }, composition: "none" }, engine);
        task.record();
        const draws1 = task.execute!();
        expect(draws1).toBeGreaterThan(0);
        expect(task.outputTexture).toBe(task.shadowTexture);
    });

    it("clears identity exactly once on the enabled -> disabled transition, then stays quiet", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);

        const task = createScreenSpaceContactShadowsPostProcessTask({ sourceTexture: source, camera, lightDirection: { x: 0, y: -1, z: 0 }, composition: "none" }, engine);
        task.record();
        task.execute!(); // enabled, establishes baseline

        task.enabled = false;
        const passesBeforeDisable = capture.beginRenderPassCount;
        task.execute!(); // enabled -> disabled: clearIdentity runs (2 passes: stable + history)
        const afterFirstDisable = capture.beginRenderPassCount;
        expect(afterFirstDisable).toBeGreaterThan(passesBeforeDisable);

        task.execute!(); // still disabled: no further clear passes
        expect(capture.beginRenderPassCount).toBe(afterFirstDisable);
    });

    it("rebuilds bind groups without throwing when the depth GPUTexture identity changes at the same size", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);

        const task = createScreenSpaceContactShadowsPostProcessTask({ sourceTexture: source, camera, lightDirection: { x: 0, y: -1, z: 0 }, composition: "none" }, engine);
        task.record();
        task.execute!();

        // Simulate a same-sized device-recovery reallocation: new GPUTexture identity, same dimensions.
        source._depthTexture = makeFakeTexture();
        expect(() => task.execute!()).not.toThrow();
    });
});

describe("screen-space global illumination task lifecycle", () => {
    it.each(["additive", "accumulate"] as const)("rejects a target reallocated onto albedo backing in %s mode", (composition) => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);
        const albedo = makeSceneColorDepthRT(64, 64);
        const target = makeSceneColorDepthRT(64, 64);
        target._engine = engine;
        const task = createScreenSpaceGlobalIlluminationPostProcessTask({ sourceTexture: source, camera, composition, albedoTexture: albedo, targetTexture: target }, engine);
        task.record();
        task.execute!();

        target._colorTexture = albedo._colorTexture;
        target._colorView = {} as GPUTextureView;
        expect(() => task.execute!()).toThrow(/sampled albedoTexture/);
    });

    it("records and executes without throwing, producing draw calls while enabled", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);

        const task = createScreenSpaceGlobalIlluminationPostProcessTask({ sourceTexture: source, camera, composition: "none" }, engine);
        task.record();
        const draws1 = task.execute!();
        expect(draws1).toBeGreaterThan(0);
        expect(task.outputTexture).toBe(task.illuminationTexture);
    });

    it("supports the color-bleed composite mode", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);

        const task = createScreenSpaceGlobalIlluminationPostProcessTask({ sourceTexture: source, camera, composition: "color-bleed" }, engine);
        task.record();
        expect(() => task.execute!()).not.toThrow();
        expect(task.outputTexture).not.toBe(task.illuminationTexture);
    });

    it("multiplies the additive composite by the receiver albedo", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);
        const albedo = createRenderTarget({ format: "rgba8unorm", samples: 1, size: { width: 64, height: 64 } });
        albedo._colorView = { albedo: true } as unknown as GPUTextureView;
        const shaders: string[] = [];
        const bindGroups: GPUBindGroupDescriptor[] = [];
        const device = engine._device as unknown as { createShaderModule(d: GPUShaderModuleDescriptor): unknown; createBindGroup(d: GPUBindGroupDescriptor): unknown };
        const createShaderModule = device.createShaderModule;
        const createBindGroup = device.createBindGroup;
        device.createShaderModule = (d) => (shaders.push(d.code), createShaderModule(d));
        device.createBindGroup = (d) => (bindGroups.push(d), createBindGroup(d));

        const task = createScreenSpaceGlobalIlluminationPostProcessTask({ name: "gi", sourceTexture: source, camera, albedoTexture: albedo }, engine);
        task.record();
        expect(task.albedoTexture).toBe(albedo);
        const composite = bindGroups.find((d) => d.label === "gi-composite-bind-group")!;
        const entries = composite.entries as GPUBindGroupEntry[];
        expect(entries.find((entry) => entry.binding === 3)?.resource).toBe(albedo._colorView);
        expect(entries.some((entry) => entry.binding === 4)).toBe(true);
        expect(shaders.find((code) => code.includes("ssGiAlbedo"))).toContain("illum*=textureSample(ssGiAlbedo,sourceSampler,uv).rgb;");
        const multisampled = createRenderTarget({ format: "rgba8unorm", samples: 4, size: { width: 64, height: 64 } });
        expect(() => createScreenSpaceGlobalIlluminationPostProcessTask({ sourceTexture: source, camera, albedoTexture: multisampled }, engine)).toThrow(/single-sample/);
    });

    it("accumulates albedo × bounce onto a multisampled target without rewriting its alpha", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);
        const albedo = createRenderTarget({ format: "rgba8unorm", samples: 1, size: { width: 64, height: 64 } });
        albedo._colorView = {} as GPUTextureView;
        expect(() => createScreenSpaceGlobalIlluminationPostProcessTask({ sourceTexture: source, camera, composition: "accumulate" }, engine)).toThrow(
            /requires a color targetTexture/
        );

        const sceneTarget = createRenderTarget({ format: "rgba16float", dFormat: "depth24plus-stencil8", samples: 4, size: { width: 64, height: 64 } });
        sceneTarget._colorView = { scene: true } as unknown as GPUTextureView;
        const passes: GPURenderPassDescriptor[] = [];
        const pipelines: GPURenderPipelineDescriptor[] = [];
        const encoder = engine._currentEncoder as unknown as { beginRenderPass(d: GPURenderPassDescriptor): unknown };
        const device = engine._device as unknown as { createRenderPipeline(d: GPURenderPipelineDescriptor): unknown };
        const beginRenderPass = encoder.beginRenderPass;
        const createRenderPipeline = device.createRenderPipeline;
        encoder.beginRenderPass = (d) => (passes.push(d), beginRenderPass(d));
        device.createRenderPipeline = (d) => (pipelines.push(d), createRenderPipeline(d));

        const task = createScreenSpaceGlobalIlluminationPostProcessTask(
            { name: "gi", sourceTexture: source, camera, composition: "accumulate", targetTexture: sceneTarget, albedoTexture: albedo },
            engine
        );
        task.record();
        expect(task.outputTexture).toBe(sceneTarget);
        const pipeline = pipelines.find((d) => d.label === "gi-accumulate")!;
        expect(pipeline.multisample?.count).toBe(4);
        const output = (pipeline.fragment!.targets as GPUColorTargetState[])[0]!;
        expect(output).toMatchObject({ format: "rgba16float", writeMask: 0x1 | 0x2 | 0x4, blend: { color: { srcFactor: "one", dstFactor: "one" } } });
        task.execute!();
        const accumulate = passes.find((d) => d.label === "gi-accumulate")!;
        expect((accumulate.colorAttachments as GPURenderPassColorAttachment[])[0]).toMatchObject({ view: sceneTarget._colorView, loadOp: "load" });
        expect(screenSpaceGlobalIlluminationAccumulateWGSL(true)).toContain("c*=textureSampleLevel(ssGiAlbedo,ssGiSampler,v.uv,0.0).rgb;");
        expect(screenSpaceGlobalIlluminationAccumulateWGSL(false)).not.toContain("ssGiAlbedo");

        task.enabled = false;
        const count = passes.length;
        task.execute!();
        expect(passes.some((d, i) => i >= count && d.label === "gi-accumulate")).toBe(false);
    });
});

describe("createScreenSpaceAmbientOcclusionPostProcessTask validation", () => {
    it.each([
        { x: 0.5, y: 0, width: 0.5, height: 1 },
        { x: 0, y: 0.5, width: 1, height: 0.5 },
        { x: 0, y: 0, width: 0.5, height: 1 },
        { x: 0, y: 0, width: 1, height: 0.5 },
        { x: Number.NaN, y: 0, width: 1, height: 1 },
    ])("rejects a non-fullscreen viewport at creation: %o", (viewport) => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        camera.viewport = viewport;
        const source = makeSceneColorDepthRT(64, 64);
        const createBuffer = vi.spyOn(engine._device, "createBuffer");
        expect(() => createScreenSpaceAmbientOcclusionPostProcessTask({ name: "test-ao", sourceTexture: source, camera }, engine)).toThrow(
            'ScreenSpaceAmbientOcclusionPostProcessTask "test-ao": camera.viewport must be fullscreen'
        );
        expect(createBuffer).not.toHaveBeenCalled();
    });

    it("requires single-sample color/depth inputs and a depth attachment", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const multisampled = createRenderTarget({ format: "bgra8unorm", dFormat: "depth24plus-stencil8", samples: 4, size: { width: 64, height: 64 } });
        expect(() => createScreenSpaceAmbientOcclusionPostProcessTask({ sourceTexture: multisampled, camera }, engine)).toThrow(/single-sample/);

        const noDepth = createRenderTarget({ format: "bgra8unorm", samples: 1, size: { width: 64, height: 64 } });
        expect(() => createScreenSpaceAmbientOcclusionPostProcessTask({ sourceTexture: noDepth, camera }, engine)).toThrow(/depth attachment/);
    });

    it("accepts a separate depth target and rejects a composite target that aliases its source", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const color = createRenderTarget({ format: "bgra8unorm", samples: 1, size: { width: 64, height: 64 } });
        const depth = makeSceneColorDepthRT(64, 64);
        expect(() => createScreenSpaceAmbientOcclusionPostProcessTask({ sourceTexture: color, depthTexture: depth, camera, composition: "none" }, engine)).not.toThrow();
        expect(() => createScreenSpaceAmbientOcclusionPostProcessTask({ sourceTexture: depth, camera, targetTexture: depth }, engine)).toThrow(/targetTexture must differ/);
    });
});

describe("screen-space ambient-occlusion task lifecycle", () => {
    it("rejects a viewport replaced before record without allocating GPU resources", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const task = createScreenSpaceAmbientOcclusionPostProcessTask({ sourceTexture: makeSceneColorDepthRT(64, 64), camera, composition: "none" }, engine);
        const createTexture = vi.spyOn(engine._device, "createTexture");
        const createPipeline = vi.spyOn(engine._device, "createRenderPipeline");
        camera.viewport = { x: 0.5, y: 0, width: 0.5, height: 1 };
        expect(() => task.record()).toThrow(/camera.viewport must be fullscreen/);
        expect(createTexture).not.toHaveBeenCalled();
        expect(createPipeline).not.toHaveBeenCalled();
        task.dispose();
    });

    it.each([true, false])("rejects in-place viewport mutations at record and execute while enabled=%s", (enabled) => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        camera.viewport = { x: 0, y: 0, width: 1, height: 1 };
        const task = createScreenSpaceAmbientOcclusionPostProcessTask({ sourceTexture: makeSceneColorDepthRT(64, 64), camera }, engine);
        task.record();
        expect(task.execute!()).toBe(6);
        task.enabled = enabled;
        camera.viewport.width = 0.5;
        const passes = capture.beginRenderPassCount;
        expect(() => task.record()).toThrow(/camera.viewport must be fullscreen/);
        expect(() => task.execute!()).toThrow(/camera.viewport must be fullscreen/);
        expect(capture.beginRenderPassCount).toBe(passes);
        camera.viewport.width = 1;
        expect(task.execute!()).toBe(enabled ? 6 : 1);
        task.dispose();
    });

    it("records producer, bilateral blur, and temporal resolve passes", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);

        const task = createScreenSpaceAmbientOcclusionPostProcessTask({ sourceTexture: source, camera, composition: "none" }, engine);
        task.record();
        expect(task.execute!()).toBe(5);
        expect(task.outputTexture).toBe(task.occlusionTexture);
        task.dispose();
    });

    it("rebuilds depth bindings when the depth GPUTexture identity changes at the same size", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);
        const bindGroups = vi.spyOn(engine._device, "createBindGroup");

        const task = createScreenSpaceAmbientOcclusionPostProcessTask({ sourceTexture: source, camera, composition: "none" }, engine);
        task.record();
        task.execute!();
        bindGroups.mockClear();
        source._depthTexture = makeFakeTexture();
        task.execute!();
        const depthGroups = bindGroups.mock.calls
            .map(([descriptor]) => descriptor)
            .filter((descriptor) => /-(producer|blur-horizontal|blur-vertical|resolve)-bind-group$/.test(descriptor.label ?? ""));
        expect(depthGroups).toHaveLength(4);
        for (const descriptor of depthGroups) {
            const binding = descriptor.label?.endsWith("-resolve-bind-group") ? 1 : 0;
            expect(Array.from(descriptor.entries).find((entry) => entry.binding === binding)?.resource).toHaveProperty("texture", source._depthTexture);
        }
        task.dispose();
    });

    it("clears scalar identity once when disabled and resumes all passes when re-enabled", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);
        const passes = vi.spyOn(engine._currentEncoder, "beginRenderPass");
        const task = createScreenSpaceAmbientOcclusionPostProcessTask({ sourceTexture: source, camera, composition: "none" }, engine);
        task.record();
        expect(task.execute!()).toBe(5);

        task.enabled = false;
        passes.mockClear();
        expect(task.execute!()).toBe(0);
        expect(passes.mock.calls.map(([descriptor]) => descriptor.label)).toEqual(["screen-space-ambient-occlusion-clear-stable", "screen-space-ambient-occlusion-clear-history"]);
        for (const [descriptor] of passes.mock.calls) {
            expect(Array.from(descriptor.colorAttachments)[0]).toMatchObject({
                loadOp: "clear",
                clearValue: { r: 0, g: 0, b: 0, a: 0 },
            });
        }
        passes.mockClear();
        expect(task.execute!()).toBe(0);
        expect(passes).not.toHaveBeenCalled();

        task.enabled = true;
        expect(task.execute!()).toBe(5);
        task.dispose();
    });

    it("reallocates AO targets and rebinds both blur inputs after a resize", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);
        const textures = vi.spyOn(engine._device, "createTexture");
        const bindGroups = vi.spyOn(engine._device, "createBindGroup");
        const task = createScreenSpaceAmbientOcclusionPostProcessTask({ sourceTexture: source, camera, composition: "none" }, engine);
        task.record();
        task.execute!();
        const oldTargets = textures.mock.results.slice(0, 3).map((result) => result.value as GPUTexture);
        const destroySpies = oldTargets.map((texture) => vi.spyOn(texture, "destroy"));
        const oldStable = task.occlusionTexture._colorTexture;
        textures.mockClear();
        bindGroups.mockClear();

        source._width = 128;
        source._height = 96;
        task.record();
        expect(task.execute!()).toBe(5);
        const resizedTargets = textures.mock.calls.slice(0, 3);
        expect(resizedTargets).toHaveLength(3);
        for (const [descriptor] of resizedTargets) {
            expect(descriptor.format).toBe("r8unorm");
            expect(descriptor.size).toEqual({ width: 64, height: 48 });
        }
        for (const destroy of destroySpies) {
            expect(destroy).toHaveBeenCalledOnce();
        }
        const blurGroups = bindGroups.mock.calls.map(([descriptor]) => descriptor).filter((descriptor) => /-blur-(horizontal|vertical)-bind-group$/.test(descriptor.label ?? ""));
        expect(blurGroups).toHaveLength(2);
        for (const [index, descriptor] of blurGroups.entries()) {
            const texture = textures.mock.results[index]?.value as GPUTexture | undefined;
            expect(texture).toBeDefined();
            expect(oldTargets).not.toContain(texture);
            expect(Array.from(descriptor.entries).find((entry) => entry.binding === 1)?.resource).toHaveProperty("texture", texture);
        }
        expect(task.occlusionTexture._colorTexture).not.toBe(oldStable);
        expect(task.occlusionTexture._width).toBe(64);
        expect(task.occlusionTexture._height).toBe(48);
        task.dispose();
    });

    it("composites with multiply by default and keeps the color pass active while disabled", () => {
        const capture: Capture = { beginRenderPassCount: 0, draws: 0 };
        const engine = makeMockEngine(capture);
        const camera = createArcRotateCamera(0, 1, 10, { x: 0, y: 0, z: 0 });
        const source = makeSceneColorDepthRT(64, 64);
        const modules = vi.spyOn(engine._device, "createShaderModule");
        const writes = vi.spyOn(engine._device.queue, "writeBuffer");
        const task = createScreenSpaceAmbientOcclusionPostProcessTask({ sourceTexture: source, camera, base: 0.25 }, engine);
        task.record();
        expect(task.outputTexture).not.toBe(task.occlusionTexture);
        expect(task.outputTexture).not.toBe(source);
        expect(task.execute!()).toBe(6);
        expect(modules.mock.calls.some(([descriptor]) => descriptor.code.includes("color.rgb*(1.0-amount)"))).toBe(true);
        expect(modules.mock.calls.some(([descriptor]) => descriptor.code.includes("occlusion*ssAoComposite.intensity-ssAoComposite.p0"))).toBe(true);

        task.enabled = false;
        expect(task.execute!()).toBe(1);
        const uniformData = writes.mock.lastCall?.[2];
        expect(uniformData).toBeInstanceOf(Float32Array);
        expect(Array.from(uniformData as Float32Array).slice(0, 3)).toEqual([1, 0, 0.25]);
        const passesBefore = capture.beginRenderPassCount;
        expect(task.execute!()).toBe(1);
        expect(capture.beginRenderPassCount).toBe(passesBefore + 1);
        task.dispose();
    });
});
