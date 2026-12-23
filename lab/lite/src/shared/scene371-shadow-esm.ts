import { createEsmDirectionalShadowGenerator, type DirectionalLight, type EngineContext, type ShadowGenerator } from "babylon-lite";

export function createScene371EsmShadow(engine: EngineContext, sun: DirectionalLight, nearPlane: number, farPlane: number): ShadowGenerator {
    return createEsmDirectionalShadowGenerator(engine, sun, {
        mapSize: 512,
        depthScale: 40,
        bias: 0.00005,
        blurKernel: 16,
        blurScale: 2,
        orthoMinZ: nearPlane,
        orthoMaxZ: farPlane,
    });
}
