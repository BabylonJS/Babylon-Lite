import { describe, expect, it } from "vitest";
import type { Texture2D } from "../../../packages/babylon-lite/src/texture/texture-2d";
import type { PbrMaterialProps } from "../../../packages/babylon-lite/src/material/pbr/pbr-material";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { _registerPbrExt, type _PbrBindCtx } from "../../../packages/babylon-lite/src/material/pbr/pbr-flags";
import { _computePbrMaterialFeatures } from "../../../packages/babylon-lite/src/material/pbr/pbr-material";
import { setPbrAlphaCutoff } from "../../../packages/babylon-lite/src/material/pbr/set-alpha-cutoff";
import { setPbrTransmission } from "../../../packages/babylon-lite/src/material/pbr/set-transmission";
import { createPbrComposer } from "../../../packages/babylon-lite/src/material/pbr/pbr-compose";
import { pbrExt as iblExt } from "../../../packages/babylon-lite/src/material/pbr/fragments/ibl-fragment";
import { DISPERSION_SAMPLE_WGSL } from "../../../packages/babylon-lite/src/material/pbr/fragments/refraction-dispersion-wgsl";
import { PBR_HAS_ALPHA_BLEND, PBR_HAS_ALPHA_TEST, PBR_HAS_ENV, PBR2_HAS_REFRACTION } from "../../../packages/babylon-lite/src/material/pbr/pbr-flag-bits";
import { makeRefractionRttExt, PBR2_HAS_REFRACTION_MAP, PBR2_HAS_VOLUME } from "../../../packages/babylon-lite/src/material/pbr/fragments/refraction-rtt-fragment";

const refractionRttExt = makeRefractionRttExt();
const dummyTexture = {} as Texture2D;
const refractionMapTexture = { view: { id: "map-view" } as unknown as GPUTextureView, sampler: { id: "map-sampler" } as unknown as GPUSampler } as Texture2D;

describe("PBR transmission and alpha feature detection", () => {
    it("marks glTF alpha MASK materials for alpha test without enabling blending", () => {
        const material = { alpha: 0.75 } as PbrMaterialProps;
        setPbrAlphaCutoff(material, 0.5);

        const features = _computePbrMaterialFeatures(material);

        expect(features.features & PBR_HAS_ALPHA_TEST).toBe(PBR_HAS_ALPHA_TEST);
        expect(features.features & PBR_HAS_ALPHA_BLEND).toBe(0);
    });

    it("marks transmission refraction maps when a transmission texture is present", () => {
        const detected = refractionRttExt.detect?.({
            _transmissive: true,
            _subsurface: {
                refraction: {
                    intensity: 1,
                    texture: dummyTexture,
                },
            },
        } as unknown as PbrMaterialProps);

        expect(detected!.f2 & PBR2_HAS_REFRACTION).toBe(PBR2_HAS_REFRACTION);
        expect(detected!.f2 & PBR2_HAS_REFRACTION_MAP).toBe(PBR2_HAS_REFRACTION_MAP);
    });

    it("keeps BJS albedo tint and scales volume thickness by world scale", () => {
        const fragment = refractionRttExt.frag?.({
            _features: 0,
            _features2: PBR2_HAS_REFRACTION | PBR2_HAS_VOLUME,
            _meshFeatures: 0,
            _hasIbl: true,
            _hasAnyNormal: false,
            _hasSpecularAA: false,
        });

        const code = fragment?._fragmentSlots?.AI ?? "";
        expect(code).toContain("let ts=max(length(mesh.world[0].xyz)");
        expect(code).toContain("let th=material.refractionParams.z*ts");
        expect(code).toContain("let fr=er*surfaceAlbedo*(ri*ab)");
    });

    it("binds refraction maps with wrap/wrap/wrap anisotropic sampling", () => {
        const samplers: GPUSamplerDescriptor[] = [];
        const engine = {
            _device: {
                createSampler: (descriptor: GPUSamplerDescriptor) => {
                    samplers.push(descriptor);
                    return descriptor as unknown as GPUSampler;
                },
            },
        } as EngineContext;
        const entries: GPUBindGroupEntry[] = [];

        refractionRttExt.bind!(
            {
                _engine: engine,
                _features: 0,
                _features2: PBR2_HAS_REFRACTION | PBR2_HAS_REFRACTION_MAP,
                _meshFeatures: 0,
                _material: {
                    _subsurface: {
                        refraction: {
                            texture: refractionMapTexture,
                        },
                    },
                },
                _refractionTexture: dummyTexture,
            } as _PbrBindCtx,
            entries,
            0
        );

        expect(entries[3]!.resource).toEqual({
            magFilter: "linear",
            minFilter: "linear",
            mipmapFilter: "linear",
            addressModeU: "repeat",
            addressModeV: "repeat",
            addressModeW: "repeat",
            maxAnisotropy: 4,
        });
        expect(samplers).toHaveLength(1);
    });

    describe("scene environment", () => {
        const compose = (subsurface: PbrMaterialProps["_subsurface"], sceneFeatures: number) => {
            const material = { _subsurface: { ...subsurface } } as PbrMaterialProps;
            setPbrTransmission(material, { intensity: 1, ...subsurface?.refraction });
            _registerPbrExt(iblExt);
            _registerPbrExt(makeRefractionRttExt(DISPERSION_SAMPLE_WGSL));
            const { features, features2 } = _computePbrMaterialFeatures(material);
            const composePbr = createPbrComposer({
                _singleLightWGSL: "",
                _getSingleLightBlock: null,
                _multiLightWGSL: "",
                _multiLightLoop: "",
                _tm: undefined,
                _fogHelper: "",
                _fogBlock: "",
                _createPbrTemplateExt: null,
                _flatNormalWgsl: "",
                _createPbrShadowFragment: null,
                _shadowLights: [],
                _createThinInstanceFragment: null,
            });
            return composePbr(features, features2, 0, sceneFeatures, 0, "", "", undefined, "", 0);
        };
        const variants: [string, PbrMaterialProps["_subsurface"]][] = [
            ["plain", {}],
            ["map and thickness map", { refraction: { intensity: 1, texture: dummyTexture }, thickness: { texture: dummyTexture } }],
            ["volume with dispersion", { refraction: { intensity: 1, dispersion: 1 }, tint: { color: [1, 0, 0], atDistance: 1 } }],
        ];

        it.each(variants)("composes transmission without an environment (%s)", (_name, subsurface) => {
            const shader = compose(subsurface, 0);
            const code = shader._fragmentWGSL;

            expect(shader._fragmentKey).toBe("refraction");
            expect(code).toContain("color=directSpecular+directDiffuse*ro+fr+emissive;");

            // Everything the IBL fragment declares is missing here, so the refraction code must not read it.
            const ibl = iblExt.frag!({ _features: 0, _features2: 0, _meshFeatures: 0, _hasIbl: true, _hasAnyNormal: false, _hasSpecularAA: false })!;
            const iblNames = [...ibl._fragmentSlots!.AI!.matchAll(/\b(?:let|var)\s+(\w+)/g)].map((match) => match[1]!).concat(ibl._bindings!.map((binding) => binding._name));
            expect(iblNames).toContain("finalIrradiance");
            const undeclared = iblNames.filter((name) => new RegExp(`\\b${name}\\b`).test(code) && !new RegExp(`\\b(?:let|var)\\s+${name}\\b`).test(code));
            expect(undeclared).toEqual([]);
        });

        it.each(variants)("recomposes from the IBL terms with an environment (%s)", (_name, subsurface) => {
            const shader = compose(subsurface, PBR_HAS_ENV);

            expect(shader._fragmentKey).toBe("ibl|refraction");
            expect(shader._fragmentWGSL).toContain("color=finalIrradiance*ro+finalRadianceScaled+finalSpecularScaled+directDiffuse*ro+fr+emissive;");
            expect(shader._fragmentWGSL.match(/let colorSpecularEnvReflectance/g)).toHaveLength(1);
        });
    });
});
