import type { VolumetricFogDensitySource } from "babylon-lite";

export function createScene371CubeDensitySource(): VolumetricFogDensitySource {
    return {
        shader: `fn fogDensityAt(worldPosition:vec3f)->f32{
if(any(abs(worldPosition-vec3f(0.0,6.0,4.0))>vec3f(7.0))){return 0.0;}
return fogBaseExtinction();
}`,
    };
}
