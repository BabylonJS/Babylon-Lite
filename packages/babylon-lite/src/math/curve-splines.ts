import type { Vec3 } from "./types.js";
import { crossVec3 } from "./cross-vec3.js";
import { lengthVec3 } from "./length-vec3.js";

const MAX_ARC_SAMPLES = 65536;

function hermitePoint(p1: Vec3, t1: Vec3, p2: Vec3, t2: Vec3, amount: number): Vec3 {
    const amountSquared = amount * amount;
    const amountCubed = amountSquared * amount;
    const p1Weight = 2 * amountCubed - 3 * amountSquared + 1;
    const t1Weight = amountCubed - 2 * amountSquared + amount;
    const p2Weight = -2 * amountCubed + 3 * amountSquared;
    const t2Weight = amountCubed - amountSquared;
    return {
        x: p1Weight * p1.x + t1Weight * t1.x + p2Weight * p2.x + t2Weight * t2.x,
        y: p1Weight * p1.y + t1Weight * t1.y + p2Weight * p2.y + t2Weight * t2.y,
        z: p1Weight * p1.z + t1Weight * t1.z + p2Weight * p2.z + t2Weight * t2.z,
    };
}

function catmullRomPoint(p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, amount: number): Vec3 {
    const amountSquared = amount * amount;
    const amountCubed = amountSquared * amount;
    return {
        x: 0.5 * (2 * p1.x + (p2.x - p0.x) * amount + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * amountSquared + (3 * p1.x - p0.x - 3 * p2.x + p3.x) * amountCubed),
        y: 0.5 * (2 * p1.y + (p2.y - p0.y) * amount + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * amountSquared + (3 * p1.y - p0.y - 3 * p2.y + p3.y) * amountCubed),
        z: 0.5 * (2 * p1.z + (p2.z - p0.z) * amount + (2 * p0.z - 5 * p1.z + 4 * p2.z - p3.z) * amountSquared + (3 * p1.z - p0.z - 3 * p2.z + p3.z) * amountCubed),
    };
}

/** Samples a cubic Hermite spline into `segmentCount + 1` points. */
export function sampleHermiteSpline(p1: Vec3, t1: Vec3, p2: Vec3, t2: Vec3, segmentCount: number): Vec3[] {
    const points: Vec3[] = [];
    const step = 1 / segmentCount;
    for (let index = 0; index <= segmentCount; index++) {
        points.push(hermitePoint(p1, t1, p2, t2, index * step));
    }
    return points;
}

/** Samples a Catmull-Rom spline, optionally wrapping its control points into a closed loop. */
export function sampleCatmullRomSpline(points: readonly Vec3[], pointsPerSegment: number, closed = false): Vec3[] {
    const sampled: Vec3[] = [];
    const step = 1 / pointsPerSegment;

    if (closed) {
        for (let index = 0; index < points.length; index++) {
            for (let sample = 0; sample < pointsPerSegment; sample++) {
                sampled.push(
                    catmullRomPoint(
                        points[index % points.length]!,
                        points[(index + 1) % points.length]!,
                        points[(index + 2) % points.length]!,
                        points[(index + 3) % points.length]!,
                        sample * step
                    )
                );
            }
        }
        sampled.push({ ...sampled[0]! });
        return sampled;
    }

    const controls = [points[0]!, ...points, points[points.length - 1]!];
    let index = 0;
    for (; index < controls.length - 3; index++) {
        for (let sample = 0; sample < pointsPerSegment; sample++) {
            sampled.push(catmullRomPoint(controls[index]!, controls[index + 1]!, controls[index + 2]!, controls[index + 3]!, sample * step));
        }
    }
    index--;
    sampled.push(catmullRomPoint(controls[index]!, controls[index + 1]!, controls[index + 2]!, controls[index + 3]!, 1));
    return sampled;
}

/** Samples the circular arc passing through three points with Babylon.js `Curve3.ArcThru3Points` semantics. */
export function sampleArcThroughThreePoints(first: Vec3, second: Vec3, third: Vec3, steps = 32, closed = false, fullCircle = false): Vec3[] {
    const arc: Vec3[] = [];
    if (!Number.isFinite(steps) || steps < 0 || (!fullCircle && steps === 0)) {
        throw new RangeError("Arc steps must be finite and positive, except zero is allowed for full circles");
    }

    const firstToSecond = subtract(second, first);
    const firstToThird = subtract(third, first);
    if (areCollinear(firstToSecond, firstToThird)) {
        return arc;
    }
    const firstToSecondLengthSquared = dot(firstToSecond, firstToSecond);
    const firstToThirdLengthSquared = dot(firstToThird, firstToThird);
    const zAxis = crossVec3(firstToSecond, firstToThird);
    const crossLengthSquared = dot(zAxis, zAxis);
    if (![firstToSecondLengthSquared, firstToThirdLengthSquared, crossLengthSquared].every(Number.isFinite)) {
        throw new RangeError("Arc points must define finite circular geometry");
    }

    const centerOffsetA = crossVec3(firstToThird, zAxis);
    const centerOffsetB = crossVec3(zAxis, firstToSecond);
    const centerScale = 0.5 / crossLengthSquared;
    const centerOffset = {
        x: (firstToSecondLengthSquared * centerOffsetA.x + firstToThirdLengthSquared * centerOffsetB.x) * centerScale,
        y: (firstToSecondLengthSquared * centerOffsetA.y + firstToThirdLengthSquared * centerOffsetB.y) * centerScale,
        z: (firstToSecondLengthSquared * centerOffsetA.z + firstToThirdLengthSquared * centerOffsetB.z) * centerScale,
    };
    const firstRadius = scale(centerOffset, -1);
    const radius = lengthVec3(firstRadius);
    const normalLength = Math.sqrt(crossLengthSquared);
    if (![centerOffset.x, centerOffset.y, centerOffset.z, radius, normalLength].every(Number.isFinite) || radius <= 0 || normalLength <= 0) {
        throw new RangeError("Arc points must define finite circular geometry");
    }
    const xAxis = scale(firstRadius, 1 / radius);
    const yAxis = crossVec3(scale(zAxis, 1 / normalLength), xAxis);
    const yAxisLengthSquared = dot(yAxis, yAxis);
    if (![xAxis.x, xAxis.y, xAxis.z, yAxis.x, yAxis.y, yAxis.z, yAxisLengthSquared].every(Number.isFinite) || yAxisLengthSquared <= Number.EPSILON) {
        throw new RangeError("Arc points must define a finite orthonormal basis");
    }

    if (fullCircle) {
        const sampleCount = steps > 0 ? Math.ceil(steps) + 1 : 1;
        assertArcSampleCount(sampleCount);
        arc.push(copyVec3(first));
        if (steps > 0) {
            const step = (2 * Math.PI) / steps;
            for (let index = 1; index < steps; index++) {
                arc.push(pointOnCircle(first, centerOffset, xAxis, yAxis, radius, index * step));
            }
            arc.push(copyVec3(first));
        }
        return arc;
    }

    const thirdRadius = subtract(firstToThird, centerOffset);
    const targetAngle = positiveAngle(Math.atan2(dot(thirdRadius, yAxis), dot(thirdRadius, xAxis)));
    const step = 1 / steps;
    const generatedSampleCount = Math.ceil(targetAngle / step);
    assertArcSampleCount(Math.max(1, generatedSampleCount) + 1 + Number(closed));
    arc.push(copyVec3(first));
    for (let index = 1; index < generatedSampleCount; index++) {
        arc.push(pointOnCircle(first, centerOffset, xAxis, yAxis, radius, index * step));
    }
    arc.push(third);
    if (closed) {
        arc.push(first);
    }
    return arc;
}

function subtract(a: Vec3, b: Vec3): Vec3 {
    return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function dot(a: Vec3, b: Vec3): number {
    return a.x * b.x + a.y * b.y + a.z * b.z;
}

function scale(value: Vec3, factor: number): Vec3 {
    return { x: value.x * factor, y: value.y * factor, z: value.z * factor };
}

function areCollinear(a: Vec3, b: Vec3): boolean {
    const aScale = Math.max(Math.abs(a.x), Math.abs(a.y), Math.abs(a.z));
    const bScale = Math.max(Math.abs(b.x), Math.abs(b.y), Math.abs(b.z));
    if (![aScale, bScale].every(Number.isFinite)) {
        throw new RangeError("Arc points must define finite circular geometry");
    }
    if (aScale === 0 || bScale === 0) {
        return true;
    }

    const scaledA = { x: a.x / aScale, y: a.y / aScale, z: a.z / aScale };
    const scaledB = { x: b.x / bScale, y: b.y / bScale, z: b.z / bScale };
    const scaledCross = crossVec3(scaledA, scaledB);
    return dot(scaledCross, scaledCross) <= Number.EPSILON * dot(scaledA, scaledA) * dot(scaledB, scaledB);
}

function pointOnCircle(origin: Vec3, centerOffset: Vec3, xAxis: Vec3, yAxis: Vec3, radius: number, theta: number): Vec3 {
    const xScale = radius * Math.cos(theta);
    const yScale = radius * Math.sin(theta);
    return {
        x: origin.x + (centerOffset.x + xAxis.x * xScale + yAxis.x * yScale),
        y: origin.y + (centerOffset.y + xAxis.y * xScale + yAxis.y * yScale),
        z: origin.z + (centerOffset.z + xAxis.z * xScale + yAxis.z * yScale),
    };
}

function positiveAngle(angle: number): number {
    return angle > 0 ? angle : angle + 2 * Math.PI;
}

function copyVec3(value: Vec3): Vec3 {
    return { x: value.x, y: value.y, z: value.z };
}

function assertArcSampleCount(sampleCount: number): void {
    if (!Number.isSafeInteger(sampleCount) || sampleCount > MAX_ARC_SAMPLES) {
        throw new RangeError(`Arc sampling is limited to ${MAX_ARC_SAMPLES} points`);
    }
}
