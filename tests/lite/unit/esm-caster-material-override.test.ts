import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { createDirectionalLight } from "../../../packages/babylon-lite/src/light/directional-light";
import type { Material } from "../../../packages/babylon-lite/src/material/material";
import type { Mesh } from "../../../packages/babylon-lite/src/mesh/mesh";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import { createPbrMaterial } from "../../../packages/babylon-lite/src/material/pbr/pbr-material";
import { setPbrAlphaCutoff } from "../../../packages/babylon-lite/src/material/pbr/set-alpha-cutoff";
import { PBR_HAS_ALPHA_TEST } from "../../../packages/babylon-lite/src/material/pbr/pbr-flag-bits";
import { setShadowCasterMaterial } from "../../../packages/babylon-lite/src/material/set-shadow-caster-material";
import { createEsmDirectionalShadowGenerator } from "../../../packages/babylon-lite/src/shadow/esm-directional-shadow-generator";
import type { ShadowGenerator } from "../../../packages/babylon-lite/src/shadow/shadow-generator";

const { added } = vi.hoisted(() => ({ added: [] as { mesh: Mesh; material: Material | undefined }[] }));

vi.mock("../../../packages/babylon-lite/src/frame-graph/render-task.js", () => ({
    createRenderTask: () => ({ dispose: vi.fn() }),
    addMeshToTask: (_task: unknown, mesh: Mesh, options?: { material?: Material }) => added.push({ mesh, material: options?.material }),
}));

function makeEngine(): EngineContext {
    const device = {
        createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
        createTexture: vi.fn(() => ({ createView: vi.fn(() => ({})), destroy: vi.fn() })),
        createSampler: vi.fn(() => ({})),
        createShaderModule: vi.fn(() => ({})),
        createBindGroupLayout: vi.fn(() => ({})),
        createPipelineLayout: vi.fn(() => ({})),
        createRenderPipeline: vi.fn(() => ({})),
        createBindGroup: vi.fn(() => ({})),
        queue: { writeBuffer: vi.fn() },
    } as unknown as GPUDevice;
    return { _device: device, useFloatingOrigin: false } as unknown as EngineContext;
}

function setup(): { engine: EngineContext; scene: SceneContext; generator: ShadowGenerator } {
    const engine = makeEngine();
    return { engine, scene: {} as SceneContext, generator: createEsmDirectionalShadowGenerator(engine, createDirectionalLight([0, -1, 0])) };
}

const caster = (material: Material): Mesh => ({ material, worldMatrixVersion: 1 }) as unknown as Mesh;
const lastView = () => added.at(-1)!.material as Material & { source: Material };

describe("ESM casters with a setShadowCasterMaterial override", () => {
    beforeEach(() => {
        added.length = 0;
    });

    it("casts through the override and applies its features although no mesh ever built it", async () => {
        const { engine, scene, generator } = setup();
        const visible = createPbrMaterial({ alpha: 0.5 });
        const override = createPbrMaterial();
        setPbrAlphaCutoff(override, 0.4);
        setShadowCasterMaterial(visible, override);
        const casters = [caster(visible)];

        await generator._preloadShadowTask!(casters);
        generator._ensureShadowTaskState!(engine, scene, casters);

        expect(lastView().source).toBe(override);
        expect((lastView()._renderFeatures!.features as number) & PBR_HAS_ALPHA_TEST).toBe(PBR_HAS_ALPHA_TEST);
    });

    it("rebuilds only when the override is re-pointed, cleared or rebuilt", async () => {
        const { engine, scene, generator } = setup();
        const visible = createPbrMaterial();
        const first = createPbrMaterial();
        const second = createPbrMaterial();
        setShadowCasterMaterial(visible, first);
        const casters = [caster(visible)];
        await generator._preloadShadowTask!(casters);
        const ensure = () => (generator._shadowTaskState = generator._ensureShadowTaskState!(engine, scene, casters));
        const state = ensure();

        expect(ensure()).toBe(state);
        expect(engine._retirements ?? []).toHaveLength(0);

        setShadowCasterMaterial(visible, second);
        const repointed = ensure();
        expect(repointed).not.toBe(state);
        expect(lastView().source).toBe(second);
        expect(engine._retirements).toHaveLength(1);

        setShadowCasterMaterial(visible, null);
        expect(ensure()).not.toBe(repointed);
        expect(lastView().source).toBe(visible);

        const cleared = ensure();
        second._csmGen = (second._csmGen ?? 0) + 1;
        setShadowCasterMaterial(visible, second);
        expect(ensure()).not.toBe(cleared);
    });

    it("rebuilds when a caster's own material is replaced", async () => {
        const { engine, scene, generator } = setup();
        const mesh = caster(createPbrMaterial());
        const casters = [mesh];
        await generator._preloadShadowTask!(casters);
        const state = generator._ensureShadowTaskState!(engine, scene, casters);
        generator._shadowTaskState = state;
        const replacement = createPbrMaterial();
        (mesh as { material: Material }).material = replacement;

        expect(generator._ensureShadowTaskState!(engine, scene, casters)).not.toBe(state);
        expect(lastView().source).toBe(replacement);
    });
});
