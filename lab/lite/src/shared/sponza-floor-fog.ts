import { createFogVolume, enableVolumetricFogVolumes, type FogVolumeDensitySource, type VolumetricFog } from "babylon-lite";
import { SPONZA_ARCADE_INPUTS } from "./sponza-arcade-preset.js";
import { fogNoiseWgsl } from "./fog-noise-wgsl.js";

export const SPONZA_FLOOR_FOG_DENSITY = 0.8;
const MORPH_SECONDS = 4;
const MORPH_FRAME_COUNT = 1048576;
const MIN_DENSITY_WEIGHT = 0.5 / SPONZA_FLOOR_FOG_DENSITY;

export interface SponzaFloorFogState {
    time: number;
}

const floorFogMaskWgsl = `fn floorFogEvolvingNoise(position:vec3f,floorFog:vec4f)->f32{
let frame=i32(floorFog.x);
let next=(frame+1)%${MORPH_FRAME_COUNT};
return mix(fogNoise3(position,frame),fogNoise3(position,next),floorFog.y);
}
fn sponzaFloorMask(worldPosition:vec3f,floorFog:vec4f)->f32{
if(abs(worldPosition.x)>=9.5||abs(worldPosition.z)>=15.5||worldPosition.y<=-0.6||worldPosition.y>=2.4){return 0.0;}
let coarse=floorFogEvolvingNoise(vec3f(worldPosition.x,0.0,worldPosition.z)*0.45,floorFog);
let fine=floorFogEvolvingNoise(worldPosition*1.1+vec3f(5.12,9.73,3.84),floorFog);
let top=1.5+0.7*smoothstep(0.2,0.8,coarse);
let horizontal=(1.0-smoothstep(8.0,9.5,abs(worldPosition.x)))*(1.0-smoothstep(14.0,15.5,abs(worldPosition.z)));
let vertical=smoothstep(-0.6,-0.3,worldPosition.y)*(1.0-smoothstep(top-0.7,top+0.2,worldPosition.y));
let variation=${MIN_DENSITY_WEIGHT}+${1 - MIN_DENSITY_WEIGHT}*(0.65*coarse+0.35*fine);
return horizontal*vertical*variation;
}`;

export function createSponzaFloorFogDensitySource(state: SponzaFloorFogState): FogVolumeDensitySource {
    return {
        shader: `${floorFogMaskWgsl}
fn sponzaFloorDensity(p:vec3f,offset:u32)->f32{return sponzaFloorMask(p,fogVolumeUniform(offset));}`,
        functionName: "sponzaFloorDensity",
        includes: [fogNoiseWgsl],
        uniformFloatCount: 4,
        validate() {
            if (state.time < 0 || !Number.isFinite(Math.fround(state.time))) {
                throw new RangeError("Sponza floor fog requires finite nonnegative float32-safe time.");
            }
        },
        writeUniforms(data) {
            const phase = state.time / MORPH_SECONDS;
            const frame = Math.floor(phase);
            const blend = phase - frame;
            data[0] = frame % MORPH_FRAME_COUNT;
            data[1] = blend * blend * (3 - 2 * blend);
            data[2] = 0;
            data[3] = 0;
        },
    };
}

/** Keep the animated bank independent of the global height medium. */
export function installSponzaFogVolumes(fog: VolumetricFog, state: SponzaFloorFogState): void {
    const medium = SPONZA_ARCADE_INPUTS.fog;
    const global = createFogVolume({
        name: "sponza-global-height-fog",
        shape: "global",
        density: medium.density,
        maxDensity: medium.density,
        albedo: medium.albedo,
        height: medium.baseHeight,
        heightFalloff: medium.heightFalloff,
    });
    const bank = createFogVolume({
        name: "sponza-floor-bank",
        shape: "custom",
        bounds: { min: [-9.5, -0.6, -15.5], max: [9.5, 2.4, 15.5] },
        density: SPONZA_FLOOR_FOG_DENSITY,
        albedo: medium.albedo,
        densitySource: createSponzaFloorFogDensitySource(state),
    });
    enableVolumetricFogVolumes(fog, [global, bank]);
}
