import type { Mat4 } from "../math/types.js";
import { column, type ParticleBuffer } from "./particle-buffer.js";
import type { ParticleSystem } from "./particle-system.js";

/** @internal The birth direction of each non-billboard particle, and whether it has one: `[x, y, z, set]`. */
export function initialRenderDirectionColumns(buffer: ParticleBuffer): readonly [Float32Array, Float32Array, Float32Array, Uint8Array] {
    return [
        column(buffer, "render.initialDir.x", Float32Array),
        column(buffer, "render.initialDir.y", Float32Array),
        column(buffer, "render.initialDir.z", Float32Array),
        column(buffer, "render.initialDir.set", Uint8Array),
    ];
}

/**
 * @internal Record the direction a non-billboard particle is drawn along. Babylon.js keeps a particle's direction from
 * before its emit power as its `initialDirection` only when that power is 0 (the power then zeroes the direction), and
 * draws a non-billboard particle along it; with any other power it draws along the current direction. A local system's
 * directions are drawn through `emitterWorldMatrix`, read when drawn, so a moving emitter turns them.
 */
export function captureInitialRenderDirection(system: ParticleSystem, emitterWorldMatrix: Mat4 | null): void {
    const buffer = system.buffer;
    const [x, y, z, set] = initialRenderDirectionColumns(buffer);
    system._localRenderMatrix = emitterWorldMatrix ?? undefined;
    const previous = system.createEmitPower;
    system.createEmitPower = (i) => {
        const keep = system._emitPower === 0;
        set[i] = keep ? 1 : 0;
        if (keep) {
            x[i] = buffer.dirX[i]!;
            y[i] = buffer.dirY[i]!;
            z[i] = buffer.dirZ[i]!;
        }
        previous?.(i);
    };
}
