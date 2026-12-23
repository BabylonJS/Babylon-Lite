import { describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import { createDirectionalLight } from "../../../packages/babylon-lite/src/light/directional-light";
import { createPointLight } from "../../../packages/babylon-lite/src/light/point-light";
import { setLightDiffuseColor } from "../../../packages/babylon-lite/src/light/set-light-diffuse-color";
import { setLightIntensity } from "../../../packages/babylon-lite/src/light/set-light-intensity";
import { refreshSceneLightsUBO } from "../../../packages/babylon-lite/src/render/scene-lights-ubo";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";

describe("factory light versioning", () => {
    it("bumps scalar UBO state without dirtying the world matrix", () => {
        const light = createDirectionalLight([0, -1, 0]);
        const worldVersion = light.worldMatrixVersion;
        const lightVersion = light._lightVersion;

        setLightIntensity(light, 0.5);

        expect(light._lightVersion).toBe(lightVersion + 1);
        expect(light.worldMatrixVersion).toBe(worldVersion);
    });

    it("does not bump the version when the intensity is unchanged", () => {
        const light = createDirectionalLight([0, -1, 0], 0.5);
        const lightVersion = light._lightVersion;

        setLightIntensity(light, 0.5);

        expect(light._lightVersion).toBe(lightVersion);
    });

    it("updates diffuse RGB in place and bumps only when the color changes", () => {
        const light = createDirectionalLight([0, -1, 0]);
        const diffuse = light.diffuse;
        const lightVersion = light._lightVersion;

        setLightDiffuseColor(light, [0.2, 0.4, 0.6]);

        expect(light.diffuse).toBe(diffuse);
        expect(light.diffuse).toEqual([0.2, 0.4, 0.6]);
        expect(light._lightVersion).toBe(lightVersion + 1);
        setLightDiffuseColor(light, [0.2, 0.4, 0.6]);
        expect(light._lightVersion).toBe(lightVersion + 1);
        expect(() => setLightDiffuseColor(light, [Number.NaN, 0, 0])).toThrow(/finite RGB/);
    });
});

describe("scene lights UBO refresh", () => {
    it("uploads changed light data, including direct field and element writes, and skips unchanged frames", () => {
        const writeBuffer = vi.fn();
        const engine = { _device: { createBuffer: vi.fn(() => ({ destroy: vi.fn() })), queue: { writeBuffer } } } as unknown as EngineContext;
        const light = createDirectionalLight([0, -1, 0]);
        const scene = { lights: [light], _disposables: [] } as unknown as SceneContext;
        refreshSceneLightsUBO(engine, scene);
        writeBuffer.mockClear();
        refreshSceneLightsUBO(engine, scene);
        expect(writeBuffer).not.toHaveBeenCalled();

        light.intensity = 0.5;
        refreshSceneLightsUBO(engine, scene);
        expect(writeBuffer).toHaveBeenCalledTimes(1);
        expect(scene._lightGpuState!._scratch[8]).toBe(0.5);

        refreshSceneLightsUBO(engine, scene);
        expect(writeBuffer).toHaveBeenCalledTimes(1);

        light.diffuse[1] = 0.25;
        refreshSceneLightsUBO(engine, scene);
        expect(writeBuffer).toHaveBeenCalledTimes(2);
        expect(scene._lightGpuState!._scratch[9]).toBe(0.125);

        (scene as { lights: unknown[] }).lights = [createPointLight([0, 1, 0])];
        refreshSceneLightsUBO(engine, scene);
        expect(writeBuffer).toHaveBeenCalledTimes(3);
        expect(scene._lightGpuState!._scratch[7]).toBe(0);
    });
});
