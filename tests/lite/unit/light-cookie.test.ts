import { describe, expect, it, vi } from "vitest";
import {
    _lightCookieLayerMatches,
    _lightCookieUboIndex,
    _packLightCookie,
    _sortLightCookies,
    _validateLightCookie,
    disableLightCookie,
    enableLightCookie,
    type LightCookie,
} from "../../../packages/babylon-lite/src/light/light-cookie";
import { LIGHT_COOKIE_RESOLUTION, lightCookieFogWgsl, patchLightCookiePbrWgsl } from "../../../packages/babylon-lite/src/light/light-cookie-wgsl";
import { fogShadowRayIntegrationWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-shadow-ray";
import { getMultiLightLoop } from "../../../packages/babylon-lite/src/material/pbr/fragments/multilight-wgsl";
import { getSingleLightBlock } from "../../../packages/babylon-lite/src/material/pbr/fragments/singlelight-directional-wgsl";
import { _addPbrTaskExtension, _combinePbrTaskContributors, _combinePbrTaskFragments } from "../../../packages/babylon-lite/src/material/pbr/pbr-task-extensions";
import { _resolvePbrTaskExtension } from "../../../packages/babylon-lite/src/material/pbr/pbr-renderable";
import { PBR_HAS_ALPHA_BLEND, PBR2_NO_COLOR_OUTPUT, type _PbrTaskContributor } from "../../../packages/babylon-lite/src/material/pbr/pbr-flags";
import { createDirectionalLight } from "../../../packages/babylon-lite/src/light/directional-light";
import { createHemisphericLight } from "../../../packages/babylon-lite/src/light/hemispheric";
import { createPointLight } from "../../../packages/babylon-lite/src/light/point-light";
import type { Texture2D } from "../../../packages/babylon-lite/src/texture/texture-2d";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import type { ComposedShader } from "../../../packages/babylon-lite/src/shader/fragment-types";
import { wgsl } from "../../../packages/babylon-lite/src/shader/wgsl";
import type { LightBase } from "../../../packages/babylon-lite/src/light/types";

function texture(format = "rgba8unorm", layers = 1): Texture2D {
    return { texture: { dimension: "2d", depthOrArrayLayers: layers, format }, view: {}, sampler: {}, width: 8, height: 8 } as unknown as Texture2D;
}

function cookie(overrides: Partial<LightCookie> = {}): LightCookie {
    return {
        light: createDirectionalLight([0, -1, 0]),
        texture: texture(),
        position: [0, 2, 0],
        right: [2, 0, 0],
        up: [0, 4, 0],
        uvRect: [0, 0, 1, 1],
        color: [1, 1, 1],
        parent: null,
        gammaSpace: true,
        ...overrides,
    };
}

function scene(lights: LightBase[] = []): SceneContext {
    return {
        lights,
        _built: false,
        _disposables: [],
        _beforeRender: [],
        surface: { engine: { useFloatingOrigin: false } },
    } as unknown as SceneContext;
}

describe("light cookie packing", () => {
    it("maps the rectangle to [-1, 1] axes, a unit normal and a texel density", () => {
        const out = new Float32Array(20);
        _packLightCookie(out, 0, [1, 2, 3], [2, 0, 0], [0, 4, 0], [0.5, 0.25, 1], 7);
        expect(Array.from(out.subarray(0, 4))).toEqual([1, 2, 3, 7]);
        // Half extents are (1,0,0) and (0,2,0): u = U/|U|^2, v = V/|V|^2.
        expect(Array.from(out.subarray(4, 7))).toEqual([1, 0, 0]);
        expect(Array.from(out.subarray(8, 11))).toEqual([0, 0.5, 0]);
        expect(out[7]).toBe(0.5 * LIGHT_COOKIE_RESOLUTION);
        expect(Array.from(out.subarray(12, 15))).toEqual([0, 0, 1]);
        expect(Array.from(out.subarray(16, 19))).toEqual([0.5, 0.25, 1]);
    });

    it("rejects degenerate and skewed rectangles", () => {
        const out = new Float32Array(20);
        expect(() => _packLightCookie(out, 0, [0, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 1], 0)).toThrow(RangeError);
        expect(() => _packLightCookie(out, 0, [0, 0, 0], [1, 0, 0], [1, 1, 0], [1, 1, 1], 0)).toThrow(RangeError);
    });

    it("groups cookies by light index in insertion order", () => {
        const ranges = new Uint32Array(64);
        const sorted = _sortLightCookies(
            [
                { light: 2, id: "a" },
                { light: 0, id: "b" },
                { light: 2, id: "c" },
                { light: 5, id: "d" },
            ],
            ranges
        );
        expect(sorted.map((entry) => entry.id)).toEqual(["b", "a", "c", "d"]);
        expect(ranges[0]).toBe(0 | (1 << 16));
        expect(ranges[2]).toBe(1 | (2 << 16));
        expect(ranges[5]).toBe(3 | (1 << 16));
        expect(ranges[1]).toBe(0);
    });

    it("shares layers only for identical texture, rectangle and decoding", () => {
        const shared = texture();
        const layer = { texture: shared, backing: shared.texture, rect: [0, 0, 0.5, 1] as [number, number, number, number], gamma: true, invertY: false };
        expect(_lightCookieLayerMatches(layer, cookie({ texture: shared, uvRect: [0, 0, 0.5, 1] }), true)).toBe(true);
        expect(_lightCookieLayerMatches(layer, cookie({ texture: shared, uvRect: [0.5, 0, 1, 1] }), true)).toBe(false);
        expect(_lightCookieLayerMatches(layer, cookie({ texture: shared, uvRect: [0, 0, 0.5, 1] }), false)).toBe(false);
        expect(_lightCookieLayerMatches(layer, cookie({ uvRect: [0, 0, 0.5, 1] }), true)).toBe(false);
    });

    it("follows the light-UBO index rule", () => {
        const a = createDirectionalLight([0, -1, 0]);
        const b = createPointLight([0, 1, 0]);
        const skipped = { lightType: "custom" } as unknown as LightBase;
        expect(_lightCookieUboIndex([a, skipped, b], b)).toBe(1);
        expect(_lightCookieUboIndex([a], b)).toBe(-1);
    });

    it("validates cookie data", () => {
        expect(() => _validateLightCookie(cookie())).not.toThrow();
        expect(() => _validateLightCookie(cookie({ uvRect: [0, 1, 1, 0] }))).not.toThrow();
        expect(() => _validateLightCookie(cookie({ texture: texture("rgba8unorm", 3) }))).toThrow(TypeError);
        expect(() => _validateLightCookie(cookie({ uvRect: [0.5, 0, 0.5, 1] }))).toThrow(RangeError);
        expect(() => _validateLightCookie(cookie({ uvRect: [0, 0, 1.5, 1] }))).toThrow(RangeError);
        expect(() => _validateLightCookie(cookie({ color: [-1, 1, 1] }))).toThrow(RangeError);
        expect(() => _validateLightCookie(cookie({ position: [Number.NaN, 0, 0] }))).toThrow(RangeError);
    });
});

describe("light cookie lifecycle", () => {
    it("reuses unchanged packing and copies the shared layer again when a facade changes backing", () => {
        const light = createDirectionalLight([0, -1, 0]);
        const host = scene([light]);
        const writeBuffer = vi.fn();
        const createBindGroup = vi.fn((_desc: GPUBindGroupDescriptor) => ({}));
        const beginRenderPass = vi.fn((_desc: GPURenderPassDescriptor) => ({
            setPipeline: vi.fn(),
            setBindGroup: vi.fn(),
            draw: vi.fn(),
            end: vi.fn(),
        }));
        Object.assign(host.surface.engine, {
            _device: {
                createBuffer: () => ({ destroy: vi.fn() }),
                createTexture: (desc: GPUTextureDescriptor) => ({ width: (desc.size as GPUExtent3DDict).width, mipLevelCount: 1, createView: vi.fn(), destroy: vi.fn() }),
                createSampler: vi.fn(() => ({})),
                createShaderModule: vi.fn(),
                createRenderPipeline: () => ({ getBindGroupLayout: vi.fn() }),
                createBindGroup,
                queue: { writeBuffer },
            },
            _currentEncoder: { beginRenderPass },
        });
        const facade = texture();
        const opts = cookie({ texture: facade });
        const first = enableLightCookie(host, light, opts);
        enableLightCookie(host, light, opts);
        const update = host._beforeRender[0]!;
        update(0);
        expect(beginRenderPass).toHaveBeenCalledOnce();

        writeBuffer.mockClear();
        update(0);
        expect(beginRenderPass).toHaveBeenCalledOnce();
        expect(writeBuffer).not.toHaveBeenCalled();

        first.color[0] = 0.5;
        update(0);
        expect(beginRenderPass).toHaveBeenCalledOnce();
        expect(writeBuffer).toHaveBeenCalledOnce();

        const replacement = texture();
        Object.assign(facade, { texture: replacement.texture, view: replacement.view });
        update(0);
        expect(beginRenderPass).toHaveBeenCalledTimes(2);
        expect(createBindGroup.mock.lastCall?.[0].entries).toContainEqual({ binding: 1, resource: replacement.view });
    });

    it("adds and removes cookies, and rejects invalid owners", () => {
        const sun = createDirectionalLight([0, -1, 0]);
        const target = scene([sun]);
        const first = enableLightCookie(target, sun, { texture: texture(), position: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0] });
        expect(first.uvRect).toEqual([0, 0, 1, 1]);
        expect(first.color).toEqual([1, 1, 1]);
        expect(first.gammaSpace).toBe(true);
        expect(target._lightCookies?.cookies).toEqual([first]);
        expect(target._beforeRender).toHaveLength(1);

        expect(() => enableLightCookie(target, createHemisphericLight() as never, { texture: texture(), position: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0] })).toThrow(TypeError);
        expect(() => enableLightCookie(target, createPointLight([0, 0, 0]), { texture: texture(), position: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0] })).toThrow(Error);
        expect(() => enableLightCookie(target, sun, { texture: texture(), position: [0, 0, 0], right: [1, 0, 0], up: [1, 1, 0] })).toThrow(RangeError);

        disableLightCookie(target, first);
        expect(target._lightCookies?.cookies).toEqual([]);
        expect(() => disableLightCookie(target, first)).toThrow(Error);
    });

    it("limits a scene to 64 cookies", () => {
        const sun = createDirectionalLight([0, -1, 0]);
        const target = scene([sun]);
        const options = { texture: texture(), position: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0] } as const;
        for (let index = 0; index < 64; index++) {
            enableLightCookie(target, sun, options);
        }
        expect(() => enableLightCookie(target, sun, options)).toThrow(RangeError);
    });

    it("requires the first cookie before registration", () => {
        const sun = createDirectionalLight([0, -1, 0]);
        const target = scene([sun]);
        (target as { _built: boolean })._built = true;
        expect(() => enableLightCookie(target, sun, { texture: texture(), position: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0] })).toThrow(/before registerScene/);
    });

    it("rejects floating-origin engines", () => {
        const sun = createDirectionalLight([0, -1, 0]);
        const target = scene([sun]);
        (target.surface.engine as { useFloatingOrigin: boolean }).useFloatingOrigin = true;
        expect(() => enableLightCookie(target, sun, { texture: texture(), position: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0] })).toThrow(/floating-origin/);
    });
});

describe("light cookie PBR patch", () => {
    const tint = /lightCookieTint\(/g;

    it("tints every light of the multi-light loop once", () => {
        const patched = patchLightCookiePbrWgsl(getMultiLightLoop());
        expect(patched.match(tint)).toHaveLength(2);
        expect(patched).toContain("let lightColor=pl0.specColor*lightCookie0;");
        expect(patched).toContain("let sf=shadowFactors[lightIndex]*lightCookie;");
        expect(patched).toContain("if(li!=0u)");
    });

    it("tints the single-light colour", () => {
        const patched = patchLightCookiePbrWgsl(getSingleLightBlock());
        expect(patched.match(tint)).toHaveLength(1);
        expect(patched).toContain("let lightColor=entry.vLightDiffuse.rgb*lightCookieTint(mli(0u),entry.vLightData,");
    });

    it("leaves light-free shaders unchanged and rejects drifted light blocks", () => {
        expect(patchLightCookiePbrWgsl("fn main(){}")).toBe("fn main(){}");
        expect(() => patchLightCookiePbrWgsl("let e=lights.lights[0u];")).toThrow(/could not patch/);
    });
});

describe("light cookies in fog shaft styling", () => {
    it("divides the cookie transmittance out of the phase-free shadow reference", () => {
        const mapping = { kind: "power", exponent: 2 } as const;
        const plain = fogShadowRayIntegrationWgsl(mapping, true, null, true);
        const filtered = fogShadowRayIntegrationWgsl(mapping, true, null, true, null, null, lightCookieFogWgsl(80, 1));
        expect(plain).not.toContain("lightCookieFog(");
        expect(filtered).toContain("@group(1)@binding(80)var<uniform> lightCookies");
        expect(filtered).toContain("fogRay.reference.rgb*lightCookieFog(u32(fogRay.reference.w),referencePosition,-fogParams.sunDirection.xyz,3.0e38,");
        expect(filtered).toContain("fn fogShadowRayPosition(");
    });
});

describe("PBR task-extension multiplexer", () => {
    function contributor(id: string, generation: { current: object } = { current: {} }): _PbrTaskContributor {
        return {
            id,
            phase: "fragment",
            frag: () => ({
                _id: id,
                _bindings: [{ _name: `${id}Buffer`, _type: { _kind: "uniform-buffer" }, _visibility: 2 }],
                _helperFunctions: wgsl`fn ${id}(){}`,
                _fragmentSlots: { AD: wgsl`// ${id}` },
                _pc: (composed: ComposedShader) => ({ ...composed, _fragmentWGSL: wgsl`${composed._fragmentWGSL}|${id}` }),
            }),
            _prepareBindGroup: () => generation.current,
            bind: (_context, entries, binding) => {
                entries.push({ binding, resource: {} as GPUBufferBinding });
                return binding + 1;
            },
        };
    }

    it("applies alpha-only contributors to alpha-blended variants and memoizes compositions", () => {
        const target = scene();
        _addPbrTaskExtension(target, contributor("transfer"), true);
        _addPbrTaskExtension(target, contributor("cookie"), false);
        const opaque = _resolvePbrTaskExtension(target, 0, 0)!;
        expect(opaque.id).toBe("cookie");
        expect(_resolvePbrTaskExtension(target, 0, 0)).toBe(opaque);
        expect(_resolvePbrTaskExtension(target, 0, PBR2_NO_COLOR_OUTPUT)).toBeUndefined();
        const combined = _resolvePbrTaskExtension(target, PBR_HAS_ALPHA_BLEND, 0)!;
        expect(combined.id).toBe("transfer+cookie");
        const entries: GPUBindGroupEntry[] = [];
        expect(combined.bind!({} as never, entries, 4)).toBe(6);
        expect(entries.map((entry) => entry.binding)).toEqual([4, 5]);
    });

    it("rebuilds a draw's bind group only when a part's generation changes", () => {
        const generation = { current: {} };
        const extension = _combinePbrTaskContributors([contributor("a"), contributor("b", generation)]);
        let created = 0;
        const draw = extension._createDraw(
            {} as never,
            () => {
                created++;
                return {} as GPUBindGroup;
            },
            () => 1
        );
        draw({} as never);
        draw({} as never);
        expect(created).toBe(1);
        generation.current = {};
        draw({} as never);
        expect(created).toBe(2);
    });

    it("concatenates slots, bindings, helpers and post-compose patches in order", () => {
        const fragment = _combinePbrTaskFragments([contributor("a").frag!({} as never)!, contributor("b").frag!({} as never)!]);
        expect(fragment._id).toBe("a+b");
        expect(fragment._bindings!.map((binding) => binding._name)).toEqual(["aBuffer", "bBuffer"]);
        expect(fragment._fragmentSlots!.AD).toBe("// a\n// b");
        expect(fragment._helperFunctions).toBe("fn a(){}\nfn b(){}");
        expect(fragment._pc!({ _fragmentWGSL: "x" } as ComposedShader)._fragmentWGSL).toBe("x|a|b");
    });
});
