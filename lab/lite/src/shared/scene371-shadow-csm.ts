import { createCsmDirectionalShadowGenerator, type DirectionalLight, type EngineContext, type ShadowGenerator } from "babylon-lite";

export function createScene371CsmShadow(engine: EngineContext, sun: DirectionalLight, farPlane: number): ShadowGenerator {
    return createCsmDirectionalShadowGenerator(engine, sun, {
        mapSize: 512,
        numCascades: 3,
        lambda: 0.5,
        cascadeBlendPercentage: 0.1,
        stabilizeCascades: true,
        shadowMaxZ: farPlane,
        worldSpaceBias: 0.01,
    });
}
