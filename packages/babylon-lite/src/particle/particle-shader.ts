/**
 * The particle billboard shader. Every billboard built for a particle system draws through it, so the Babylon.js
 * particle render settings — the billboard mode, the translation pivot, and the texture mask — apply to every system,
 * and the exact Multiply blend output (see `particle-billboard-renderable.ts`) is a variant of the same shader.
 *
 * It reproduces Babylon.js's particle vertex and fragment math in Lite's billboard convention, where billboard-local Y
 * points down the screen. Babylon.js corner offsets map to Lite corners as `(q.x, 1 - q.y)` and its rotation as
 * `-angle`, so a pivot `P` becomes `P' = (P.x, -P.y)`: `corner = rotate((q - o - P') * size, -angle) + P'`, where `o` is
 * the frame pivot (the quad centre). With the default settings it computes what the generic billboard shader does.
 *
 * Unlike generic billboards, it does not mirror the texture in a right-handed build: Babylon.js mirrors U for
 * right-handed sprites only, and its particle shader has no right-handed branch. The basis comes from the view's right
 * and up rows (or from world space for mode Y), which the right-handed build's Z mirror leaves unchanged, so quads and
 * their textures land as Babylon.js draws them in both builds.
 */
import type { EngineContext } from "../engine/engine.js";
import { SS } from "../engine/gpu-flags.js";
import { F32 } from "../engine/typed-arrays.js";
import { createEmptyUniformBuffer } from "../resource/empty-uniform-buffer.js";
import { wgsl } from "../shader/wgsl.js";
import { makeBillboardBasisWgsl } from "../sprite/billboard-pipeline.js";
import type { BillboardCustomShader } from "../sprite/billboard-custom-shader.js";
import type { BillboardSpriteSystemOptions, FacingBillboardSpriteSystem } from "../sprite/billboard-sprite.js";
import type { BillboardFxHook } from "../sprite/sprite-fx-hook.js";
import { _registerBillboardFxHook } from "../sprite/sprite-fx-hook.js";
import type { ParticleSystem } from "./particle-system.js";

/** Babylon.js `PARTICLES_BILLBOARDMODE_Y`: quads turn only around the world Y axis to face the camera. */
const BILLBOARD_MODE_Y = 2;
/** Babylon.js `PARTICLES_BILLBOARDMODE_ALL`: quads face the camera. */
const BILLBOARD_MODE_ALL = 7;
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

function makeBasisWgsl(billboardMode: number): string {
    if (billboardMode === BILLBOARD_MODE_Y) {
        // Babylon.js BILLBOARDY: the quad spans the horizontal axis across the eye-to-particle direction and world up.
        return wgsl`struct B {
r: vec3f,
u: vec3f,
};
fn basis(p: vec3f) -> B {
var d = p - scene.vEyePosition.xyz;
d.y = 0.0;
let ya = normalize(d);
let xa = normalize(cross(vec3f(0.0, 1.0, 0.0), ya));
let za = normalize(cross(ya, xa));
return B(xa, -za);
}`;
    }
    // Babylon.js BILLBOARDMODE_ALL faces the camera exactly as generic billboards do.
    return makeBillboardBasisWgsl("facing");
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

/** @internal Exported for tests. */
export function makeParticleWgsl(billboardMode: number, multiply: boolean): string {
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
${makeBasisWgsl(billboardMode)}
struct I {
@builtin(vertex_index) vid: u32,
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
let b = basis(in.p);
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

function getModule(engine: EngineContext, key: string, billboardMode: number, multiply: boolean): GPUShaderModule {
    _modules ??= new WeakMap();
    let modules = _modules.get(engine._device);
    if (!modules) {
        _modules.set(engine._device, (modules = new Map()));
    }
    let module = modules.get(key);
    if (!module) {
        modules.set(key, (module = engine._device.createShaderModule({ code: makeParticleWgsl(billboardMode, multiply) })));
    }
    return module;
}

function createVariant(billboardMode: number, uniforms: Float32Array, multiply: boolean, variants: ParticleShader[]): ParticleShader {
    // Systems with the same billboard mode and blend output share shader modules and pipelines; the settings are uniforms.
    const key = `particle:${billboardMode}:${multiply ? 1 : 0}`;
    return {
        _entityType: "billboard-custom-shader",
        _extraTextures: [],
        _key: key,
        _variants: variants as unknown as ParticleShader["_variants"],
        _composeWgsl: () => makeParticleWgsl(billboardMode, multiply),
        _getShaderModule: (engine) => getModule(engine, key, billboardMode, multiply),
        _layoutEntries: (startBinding) => [{ binding: startBinding, visibility: SS.VERTEX | SS.FRAGMENT, buffer: { type: "uniform" } }],
        _createLayerFx: (engine, label) => {
            const buffer = createEmptyUniformBuffer(engine, UNIFORM_BYTES, `${label}-particle`);
            engine._device.queue.writeBuffer(buffer, 0, uniforms);
            return {
                bindEntries: (startBinding) => [{ binding: startBinding, resource: { buffer } }],
                update() {},
                destroy: () => buffer.destroy(),
            };
        },
    };
}

/**
 * @internal Draw `billboard` through the particle shader with `system`'s Babylon.js render settings, or with the
 * defaults when there is no system. The settings are copied: billboard mode `2` (Y) or any other value as `7` (all
 * axes), the translation pivot, and the texture mask.
 */
export function attachParticleShader(billboard: FacingBillboardSpriteSystem, system?: ParticleSystem): void {
    _registerBillboardFxHook(PARTICLE_SHADER_HOOK);
    const billboardMode = system?._billboardMode === BILLBOARD_MODE_Y ? BILLBOARD_MODE_Y : BILLBOARD_MODE_ALL;
    const pivot = system?._translationPivot;
    const mask = system?._textureMask;
    // The mask, then the pivot in Lite's billboard convention.
    const uniforms = new F32([mask?.r ?? 1, mask?.g ?? 1, mask?.b ?? 1, mask?.a ?? 1, pivot?.x ?? 0, -(pivot?.y ?? 0), 0, 0]);
    const variants: ParticleShader[] = [];
    variants.push(createVariant(billboardMode, uniforms, false, variants), createVariant(billboardMode, uniforms, true, variants));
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
