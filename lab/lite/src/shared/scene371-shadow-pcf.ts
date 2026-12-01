import { createPcfDirectionalShadowGenerator, type DirectionalLight, type EngineContext, type ShadowGenerator } from "babylon-lite";

export function createScene371PcfShadow(engine: EngineContext, sun: DirectionalLight, nearPlane: number, farPlane: number): ShadowGenerator {
    // The caster-fitted shadow depth range starts at the light position: keep it upstream of the cubes and cloud.
    sun.position.set(-12 * sun.direction.x, -12 * sun.direction.y, -12 * sun.direction.z);
    return createPcfDirectionalShadowGenerator(engine, sun, {
        mapSize: 512,
        bias: 0,
        orthoMinZ: nearPlane,
        orthoMaxZ: farPlane,
    });
}
