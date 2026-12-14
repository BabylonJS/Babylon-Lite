/**
 * The particle billboard shader. Every billboard built for a particle system draws through it, so the Babylon.js
 * particle render settings — the billboard mode, `isBillboardBased`, the translation pivot, and the texture mask — apply
 * to every system, and the exact Multiply blend output (see `particle-billboard-renderable.ts`) is a variant of the same shader.
 *
 * It reproduces Babylon.js's particle vertex and fragment math in Lite's billboard convention, where billboard-local Y
 * points down the screen. Babylon.js corner offsets map to Lite corners as `(q.x, 1 - q.y)` and its rotation as
 * `-angle`, so a pivot `P` becomes `P' = (P.x, -P.y)`: `corner = rotate((q - o - P') * size, -angle) + P'`, where `o` is
 * the frame pivot (the quad centre). With the default settings it computes what the generic billboard shader does.
 *
 * Unlike generic billboards, it does not mirror the texture in a right-handed build: Babylon.js mirrors U for
 * right-handed sprites only, and its particle shader has no right-handed branch. The basis comes from the view's right
 * and up rows (or from world space for the other modes), which the right-handed build's Z mirror leaves unchanged, so
 * quads and their textures land as Babylon.js draws them in both builds.
 *
 * The stretched modes and non-billboard particles turn each quad by its particle's direction. The billboard instance
 * layout has no room for it, so each such renderable owns a read-only storage buffer of directions, indexed by
 * instance: particle billboards upload particles in buffer order, so instance `i` is particle `i`.
 */
import type { EngineContext } from "../engine/engine.js";
import { BU, SS } from "../engine/gpu-flags.js";
import { F32 } from "../engine/typed-arrays.js";
import { createEmptyUniformBuffer } from "../resource/empty-uniform-buffer.js";
import { wgsl } from "../shader/wgsl.js";
import { makeBillboardBasisWgsl } from "../sprite/billboard-pipeline.js";
import type { BillboardCustomShader } from "../sprite/billboard-custom-shader.js";
import type { BillboardSpriteSystemOptions, FacingBillboardSpriteSystem } from "../sprite/billboard-sprite.js";
import type { BillboardFxHook } from "../sprite/sprite-fx-hook.js";
import { _registerBillboardFxHook } from "../sprite/sprite-fx-hook.js";
import { transformNormalToRef } from "../math/mat4-transform.js";
import type { Vec3 } from "../math/types.js";
import { initialRenderDirectionColumns } from "./particle-render-direction.js";
import type { ParticleSystem } from "./particle-system.js";

/** Babylon.js `PARTICLES_BILLBOARDMODE_Y`: quads turn only around the world Y axis to face the camera. */
const BILLBOARD_MODE_Y = 2;
/** Babylon.js `PARTICLES_BILLBOARDMODE_ALL`: quads face the camera. */
const BILLBOARD_MODE_ALL = 7;
/** Babylon.js `PARTICLES_BILLBOARDMODE_STRETCHED`: quads stretch along their direction, facing the camera. */
const BILLBOARD_MODE_STRETCHED = 8;
/** Babylon.js `PARTICLES_BILLBOARDMODE_STRETCHED_LOCAL`: stretched quads whose up axis is the direction itself. */
const BILLBOARD_MODE_STRETCHED_LOCAL = 9;
/** Lite's shader mode for `isBillboardBased: false`: quads lie across their direction. */
const NOT_BILLBOARD = 0;
const UNIFORM_BYTES = 32;
const EMPTY_SHADER_PARAMS: readonly number[] = [0, 0, 0, 0];

/** @internal A particle shader, paired with its counterpart for the other blend output. */
export interface ParticleShader extends BillboardCustomShader {
    /** @internal `[ordinary output, Multiply output]` for the same system and settings. */
    readonly _variants: readonly [ParticleShader, ParticleShader];
}

// Deliberately mirrors BILLBOARD_FX_HOOK without importing billboard-custom-shader/custom-shader-core into particle
// bundles. The global hook is last-writer-wins, so this copy remains behaviorally compatible with public billboard
// custom shaders.
const PARTICLE_SHADER_HOOK: BillboardFxHook = {
    initSystem(system, opts: BillboardSpriteSystemOptions) {
        if (opts.customShader) {
            (system as { _customShader?: BillboardCustomShader })._customShader = opts.customShader;
            system.shaderParams = [0, 0, 0, 0];
        }
    },
    pipelineKeyPart(system) {
        return system._customShader?._key ?? "";
    },
    shaderModule(engine, system) {
        return system._customShader?._getShaderModule(engine, system.orientation, system._depthMode) ?? null;
    },
    layoutEntries(system, startBinding) {
        return system._customShader?._layoutEntries(startBinding) ?? null;
    },
    createLayerFx(engine, label, system) {
        return system._customShader?._createLayerFx(engine, label) ?? null;
    },
    updateFx(fx, system, deltaMs) {
        fx.update(system.shaderParams ?? EMPTY_SHADER_PARAMS, deltaMs);
    },
    bindEntries(fx, startBinding) {
        return fx.bindEntries(startBinding);
    },
    disposeFx(fx) {
        fx.destroy();
    },
};

let _modules: WeakMap<GPUDevice, Map<string, GPUShaderModule>> | null = null;

/** Whether a shader mode turns its quads by each particle's direction. */
function usesDirection(mode: number): boolean {
    return mode === NOT_BILLBOARD || mode === BILLBOARD_MODE_STRETCHED || mode === BILLBOARD_MODE_STRETCHED_LOCAL;
}

function makeBasisWgsl(mode: number): string {
    if (mode === BILLBOARD_MODE_ALL) {
        // Babylon.js BILLBOARDMODE_ALL faces the camera exactly as generic billboards do.
        return makeBillboardBasisWgsl("facing");
    }
    // Babylon.js maps a quad corner onto two axes: the camera-facing modes (stretched) onto their first two rows, and the
    // axis-aligned ones (Y, not billboard-based) onto the X and Z axes of `rotate(yaxis)`. Lite's billboard-local Y
    // points down the screen, so the second axis is negated.
    const head = wgsl`struct B {
r: vec3f,
u: vec3f,
};
`;
    if (mode === BILLBOARD_MODE_STRETCHED || mode === BILLBOARD_MODE_STRETCHED_LOCAL) {
        // Babylon.js BILLBOARDSTRETCHED: the quad's X is across the direction as seen from the eye; its Y is the
        // direction itself (stretched local) or perpendicular to X and to the eye-to-particle direction.
        const up = mode === BILLBOARD_MODE_STRETCHED_LOCAL ? "normalize(d)" : "normalize(cross(t, r))";
        return (
            head +
            wgsl`fn basis(p: vec3f, d: vec3f) -> B {
let t = normalize(p - scene.vEyePosition.xyz);
let r = normalize(cross(normalize(d), t));
return B(r, -${up});
}`
        );
    }
    // Babylon.js `rotate(yaxis)`: the quad spans the horizontal axis across `yaxis` and the axis across both.
    const axis = wgsl`fn axisBasis(ya: vec3f) -> B {
let xa = normalize(cross(vec3f(0.0, 1.0, 0.0), ya));
let za = normalize(cross(ya, xa));
return B(xa, -za);
}
`;
    if (mode === BILLBOARD_MODE_Y) {
        // Babylon.js BILLBOARDY: `yaxis` is the horizontal eye-to-particle direction.
        return (
            head +
            axis +
            wgsl`fn basis(p: vec3f) -> B {
var d = p - scene.vEyePosition.xyz;
d.y = 0.0;
return axisBasis(normalize(d));
}`
        );
    }
    // Babylon.js without BILLBOARD: `yaxis` is the particle's direction.
    return (
        head +
        axis +
        wgsl`fn basis(_p: vec3f, d: vec3f) -> B {
return axisBasis(normalize(d));
}`
    );
}

function makeOutputWgsl(multiply: boolean): string {
    if (multiply) {
        // Babylon.js Multiply interpolates towards white by the unmasked texture alpha, so a zero-alpha texel leaves
        // the framebuffer unchanged.
        return wgsl`let baseColor = masked * in.tint * billboards.opacityMul;
let sourceAlpha = sampled.a * in.tint.a * billboards.opacityMul.a;
return vec4f(baseColor.rgb * sourceAlpha + vec3f(1.0) * (1.0 - sourceAlpha), baseColor.a);`;
    }
    return wgsl`return masked * in.tint * billboards.opacityMul;`;
}

/** @internal Exported for tests. `mode` is a Babylon.js billboard mode, or `0` for `isBillboardBased: false`. */
export function makeParticleWgsl(mode: number, multiply: boolean): string {
    const direction = usesDirection(mode);
    // Only the leading scene-uniform fields this shader reads: importing the full declaration would split it into a
    // shared chunk.
    return wgsl`struct SceneUniforms {
viewProjection: mat4x4<f32>,
view: mat4x4<f32>,
vEyePosition: vec4<f32>,
};
@group(0) @binding(0) var<uniform> scene: SceneUniforms;
struct S {
opacityMul: vec4f,
axisAndCutoff: vec4f,
};
@group(1) @binding(0) var<uniform> billboards: S;
@group(1) @binding(1) var atlasTex: texture_2d<f32>;
@group(1) @binding(2) var atlasSamp: sampler;
struct R {
mask: vec4f,
pivot: vec2f,
};
@group(1) @binding(3) var<uniform> particle: R;
${direction ? "@group(1) @binding(4) var<storage, read> dirs: array<vec4f>;" : ""}
${makeBasisWgsl(mode)}
struct I {
@builtin(vertex_index) vid: u32,
${direction ? "@builtin(instance_index) iid: u32," : ""}
@location(0) p: vec3f,
@location(1) s: vec2f,
@location(2) a: vec2f,
@location(3) b: vec2f,
@location(4) r: f32,
@location(5) o: vec2f,
@location(6) c: vec4f,
};
struct O {
@builtin(position) p: vec4f,
@location(0) uv: vec2f,
@location(1) tint: vec4f,
};
@vertex
fn vs(in: I) -> O {
let q = vec2f(select(0.0, 1.0, in.vid == 1u || in.vid == 2u), select(0.0, 1.0, in.vid >= 2u));
let l = (q - in.o - particle.pivot) * in.s;
let cr = cos(in.r);
let sr = sin(in.r);
let r = vec2f(l.x * cr - l.y * sr, l.x * sr + l.y * cr) + particle.pivot;
let b = basis(in.p${direction ? ", dirs[in.iid].xyz" : ""});
let wp = in.p + b.r * r.x + b.u * r.y;
var out: O;
out.p = scene.viewProjection * vec4f(wp, 1);
out.uv = mix(in.a, in.b, q);
out.tint = in.c;
return out;
}
@fragment
fn fs(in: O) -> @location(0) vec4f {
let sampled = textureSample(atlasTex, atlasSamp, in.uv);
let masked = sampled * particle.mask + (vec4f(1.0) - particle.mask);
${makeOutputWgsl(multiply)}
}`;
}

function getModule(engine: EngineContext, key: string, mode: number, multiply: boolean): GPUShaderModule {
    _modules ??= new WeakMap();
    let modules = _modules.get(engine._device);
    if (!modules) {
        _modules.set(engine._device, (modules = new Map()));
    }
    let module = modules.get(key);
    if (!module) {
        modules.set(key, (module = engine._device.createShaderModule({ code: makeParticleWgsl(mode, multiply) })));
    }
    return module;
}

/**
 * The directions `system`'s particles are drawn along, written as `vec4f`s into `out`; returns the particle count. The
 * stretched modes use the current direction. Non-billboard particles use their birth direction when they have one,
 * through the emitter matrix for a local system, and nudge a direction with zero X and Z to `x = 0.001`, as Babylon.js
 * does (Babylon.js writes that nudge back into the particle; Lite leaves the simulation untouched).
 */
function makeDirectionWriter(system: ParticleSystem, mode: number): (out: Float32Array) => number {
    const buffer = system.buffer;
    const { dirX, dirY, dirZ } = buffer;
    if (mode !== NOT_BILLBOARD) {
        return (out) => {
            const count = buffer.alive;
            for (let i = 0; i < count; i++) {
                out[i * 4] = dirX[i]!;
                out[i * 4 + 1] = dirY[i]!;
                out[i * 4 + 2] = dirZ[i]!;
            }
            return count;
        };
    }
    const [initialX, initialY, initialZ, hasInitial] = initialRenderDirectionColumns(buffer);
    const scratch: Vec3 = { x: 0, y: 0, z: 0 };
    return (out) => {
        const count = buffer.alive;
        const matrix = system._localRenderMatrix;
        for (let i = 0; i < count; i++) {
            const initial = hasInitial[i] === 1;
            scratch.x = initial ? initialX[i]! : dirX[i]!;
            scratch.y = initial ? initialY[i]! : dirY[i]!;
            scratch.z = initial ? initialZ[i]! : dirZ[i]!;
            if (matrix) {
                transformNormalToRef(scratch.x, scratch.y, scratch.z, matrix, scratch);
            }
            out[i * 4] = scratch.x === 0 && scratch.z === 0 ? 0.001 : scratch.x;
            out[i * 4 + 1] = scratch.y;
            out[i * 4 + 2] = scratch.z;
        }
        return count;
    };
}

function createVariant(mode: number, uniforms: Float32Array, multiply: boolean, variants: ParticleShader[], system?: ParticleSystem): ParticleShader {
    // Systems with the same billboard mode and blend output share shader modules and pipelines; the settings are uniforms.
    const key = `particle:${mode}:${multiply ? 1 : 0}`;
    const direction = usesDirection(mode);
    return {
        _entityType: "billboard-custom-shader",
        _extraTextures: [],
        _key: key,
        _variants: variants as unknown as ParticleShader["_variants"],
        _composeWgsl: () => makeParticleWgsl(mode, multiply),
        _getShaderModule: (engine) => getModule(engine, key, mode, multiply),
        _layoutEntries: (startBinding) => {
            const entries: GPUBindGroupLayoutEntry[] = [{ binding: startBinding, visibility: SS.VERTEX | SS.FRAGMENT, buffer: { type: "uniform" } }];
            if (direction) {
                entries.push({ binding: startBinding + 1, visibility: SS.VERTEX, buffer: { type: "read-only-storage" } });
            }
            return entries;
        },
        _createLayerFx: (engine, label) => {
            const buffer = createEmptyUniformBuffer(engine, UNIFORM_BYTES, `${label}-particle`);
            engine._device.queue.writeBuffer(buffer, 0, uniforms);
            if (!direction) {
                return {
                    bindEntries: (startBinding) => [{ binding: startBinding, resource: { buffer } }],
                    update() {},
                    destroy: () => buffer.destroy(),
                };
            }
            const capacity = Math.max(1, system!.buffer.capacity);
            const directions = engine._device.createBuffer({ label: `${label}-particle-directions`, size: capacity * 16, usage: BU.STORAGE | BU.COPY_DST });
            const data = new F32(capacity * 4);
            const write = makeDirectionWriter(system!, mode);
            return {
                bindEntries: (startBinding) => [
                    { binding: startBinding, resource: { buffer } },
                    { binding: startBinding + 1, resource: { buffer: directions } },
                ],
                update() {
                    const count = write(data);
                    if (count > 0) {
                        engine._device.queue.writeBuffer(directions, 0, data, 0, count * 4);
                    }
                },
                destroy() {
                    buffer.destroy();
                    directions.destroy();
                },
            };
        },
    };
}

/**
 * @internal Draw `billboard` through the particle shader with `system`'s Babylon.js render settings, or with the
 * defaults when there is no system. The billboard mode is `2` (Y), `8` (stretched), `9` (stretched local), or any other
 * value as `7` (all axes), and is ignored when the system is not billboard-based. The translation pivot and the texture
 * mask are copied; the directions are read from the system each frame.
 */
export function attachParticleShader(billboard: FacingBillboardSpriteSystem, system?: ParticleSystem): void {
    _registerBillboardFxHook(PARTICLE_SHADER_HOOK);
    const billboardMode = system?._billboardMode;
    const mode =
        system?._isBillboardBased === false
            ? NOT_BILLBOARD
            : billboardMode === BILLBOARD_MODE_Y || billboardMode === BILLBOARD_MODE_STRETCHED || billboardMode === BILLBOARD_MODE_STRETCHED_LOCAL
              ? billboardMode
              : BILLBOARD_MODE_ALL;
    const pivot = system?._translationPivot;
    const mask = system?._textureMask;
    // The mask, then the pivot in Lite's billboard convention.
    const uniforms = new F32([mask?.r ?? 1, mask?.g ?? 1, mask?.b ?? 1, mask?.a ?? 1, pivot?.x ?? 0, -(pivot?.y ?? 0), 0, 0]);
    const variants: ParticleShader[] = [];
    variants.push(createVariant(mode, uniforms, false, variants, system), createVariant(mode, uniforms, true, variants, system));
    (billboard as { _customShader?: BillboardCustomShader })._customShader = variants[0];
}

/** @internal `billboard`'s particle shader pair, attaching the default-settings shader when it has none. */
export function getParticleShaderVariants(billboard: FacingBillboardSpriteSystem): ParticleShader["_variants"] {
    const shader = billboard as { _customShader?: Partial<ParticleShader> };
    if (!shader._customShader?._variants) {
        attachParticleShader(billboard);
    }
    return shader._customShader!._variants!;
}
