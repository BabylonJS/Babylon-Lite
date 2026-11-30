import { describe, expect, it, beforeAll } from "vitest";

import {
    getNoColorView,
    preloadPcfShadowTaskState,
    shadowCasterMaterialChanged,
    snapshotShadowCasterMaterial,
} from "../../../packages/babylon-lite/src/shadow/pcf-shadow-task-hooks";
import { rebuildMaterial } from "../../../packages/babylon-lite/src/material/material-rebuild";
import { setShadowCasterMaterial } from "../../../packages/babylon-lite/src/material/set-shadow-caster-material";
import { createPbrMaterial } from "../../../packages/babylon-lite/src/material/pbr/pbr-material";
import { createPbrNoColorMaterialView } from "../../../packages/babylon-lite/src/material/pbr/no-color-view";
import { PBR_HAS_DOUBLE_SIDED } from "../../../packages/babylon-lite/src/material/pbr/pbr-flag-bits";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import type { Material, MaterialView } from "../../../packages/babylon-lite/src/material/material";
import type { Mesh } from "../../../packages/babylon-lite/src/mesh/mesh";
import { isMaterialView } from "../../../packages/babylon-lite/src/material/material-view";
import { createStandardMaterial } from "../../../packages/babylon-lite/src/material/standard/create-standard-material";
import { createStandardNoColorMaterialView } from "../../../packages/babylon-lite/src/material/standard/no-color-view";
import { createStandardEsmShadowMaterialView } from "../../../packages/babylon-lite/src/material/standard/esm-shadow-view";
import { DOUBLE_SIDED, HAS_DIFFUSE_TEXTURE } from "../../../packages/babylon-lite/src/material/standard/standard-flags";
import type { Texture2D } from "../../../packages/babylon-lite/src/texture/texture-2d";

/** Minimal device-free ShaderMaterial-shaped stub: getNoColorView only reads `_buildGroup._materialFamily`,
 *  `_shadowCasterMaterial`, and (for the shader family) hands the object to createShaderNoColorMaterialView,
 *  which is a pure createMaterialView wrap. */
function fakeShaderMaterial(name: string, shadowCaster?: Material): Material {
    return {
        name,
        _buildGroup: { _materialFamily: "shader" } as unknown as Material["_buildGroup"],
        _uboVersion: 0,
        ...(shadowCaster ? { _shadowCasterMaterial: shadowCaster } : {}),
    } as Material;
}

describe("shadow caster material override (Material._shadowCasterMaterial)", () => {
    // getNoColorView dispatches the shader family through a lazily-imported factory; preload it (the real CSM/PCF
    // task creation awaits this same step before calling getNoColorView).
    beforeAll(async () => {
        await preloadPcfShadowTaskState([{ material: fakeShaderMaterial("preload") } as unknown as Mesh]);
    });

    describe("Standard shadow views of standalone caster materials", () => {
        it.each([
            ["PCF/CSM", createStandardNoColorMaterialView],
            ["ESM", (source: ReturnType<typeof createStandardMaterial>) => createStandardEsmShadowMaterialView(source, {} as GPUBuffer)],
        ] as const)("detects texture and culling features before creating the %s view", (_pass, makeView) => {
            const caster = createStandardMaterial();
            caster.diffuseTexture = {} as Texture2D;
            caster.backFaceCulling = false;
            expect(caster._renderFeatures).toBeUndefined();

            const view = makeView(caster);
            const expected = HAS_DIFFUSE_TEXTURE | DOUBLE_SIDED;
            expect(view._renderFeatures!.features & expected).toBe(expected);
            expect(caster._renderFeatures!.features).toBe(expected);
            expect(makeView(caster)._renderFeatures).toEqual(view._renderFeatures);
            expect(caster._renderFeatures!.features).toBe(expected);
        });
    });

    describe("rebuilding a standalone caster material", () => {
        /** Builds a caster's no-colour view, rebuilds it through the public API after `change`, and checks the shadow hooks see it. */
        function expectRebuildInvalidatesViews(caster: Material & { _renderFeatures?: { features: number } }, makeView: () => MaterialView, change: () => void, bit: number): void {
            const visible = createPbrMaterial();
            setShadowCasterMaterial(visible, caster);
            const terminals = new Map<Material, Material>();
            const generations = new Map<Material, number | undefined>();
            const features = new Map<Material, unknown>();
            makeView();
            snapshotShadowCasterMaterial(visible, terminals, generations, features);
            expect(shadowCasterMaterialChanged(visible, terminals, generations, features)).toBe(false);

            change();
            rebuildMaterial({ meshes: [] } as unknown as SceneContext, caster);

            expect(caster._renderFeatures).toBeUndefined();
            expect(shadowCasterMaterialChanged(visible, terminals, generations, features)).toBe(true);
            expect(makeView()._renderFeatures!.features & bit).toBe(bit);
        }

        it("invalidates the Standard shadow views built from its dropped features", () => {
            const caster = createStandardMaterial();
            expectRebuildInvalidatesViews(
                caster,
                () => createStandardNoColorMaterialView(caster),
                () => (caster.backFaceCulling = false),
                DOUBLE_SIDED
            );
        });

        it("invalidates the PBR shadow views built from its dropped features", () => {
            const caster = createPbrMaterial();
            expectRebuildInvalidatesViews(
                caster,
                () => createPbrNoColorMaterialView(caster),
                () => (caster.doubleSided = true),
                PBR_HAS_DOUBLE_SIDED
            );
        });
    });
    it("returns a no-colour view over the SOURCE material when there is no override", () => {
        const cache = new Map<Material, MaterialView>();
        const mat = fakeShaderMaterial("receive");
        const view = getNoColorView(mat, cache);
        expect(isMaterialView(view)).toBe(true);
        expect(view.source).toBe(mat);
    });

    it("returns the OVERRIDE material's no-colour view when _shadowCasterMaterial is set", () => {
        const cache = new Map<Material, MaterialView>();
        const caster = fakeShaderMaterial("caster");
        const receive = fakeShaderMaterial("receive", caster);
        const view = getNoColorView(receive, cache);
        // The view casts through the OVERRIDE material, not the receive material that would alias the depth map.
        expect(isMaterialView(view)).toBe(true);
        expect(view.source).toBe(caster);
        expect(view.source).not.toBe(receive);
    });

    it("caches the override view under the RECEIVE material so the caster-pass lookup hits", () => {
        const cache = new Map<Material, MaterialView>();
        const caster = fakeShaderMaterial("caster");
        const receive = fakeShaderMaterial("receive", caster);
        const first = getNoColorView(receive, cache);
        // Cached under the receive material (the key the CSM/PCF caster loop looks up by).
        expect(cache.get(receive)).toBe(first);
        // A second call returns the identical cached instance (no new view allocated).
        expect(getNoColorView(receive, cache)).toBe(first);
    });

    it("shares one view instance for the override material whether looked up by receive or by the override itself", () => {
        const cache = new Map<Material, MaterialView>();
        const caster = fakeShaderMaterial("caster");
        const receive = fakeShaderMaterial("receive", caster);
        const viaReceive = getNoColorView(receive, cache);
        const viaCaster = getNoColorView(caster, cache);
        expect(viaReceive).toBe(viaCaster);
    });
});
