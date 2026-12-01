import type { VolumetricFogDensitySource } from "babylon-lite";
import { fogNoiseWgsl } from "./fog-noise-wgsl.js";

export interface Scene371CloudState {
    time: number;
}

const cloudDensityWgsl = `@group(0) @binding(2) var<uniform> cloudTime:vec4f;
${fogNoiseWgsl}
fn fogTimeNoise3(pos:vec3f,time:f32)->f32{
let phase=time*0.5;
let frame=i32(floor(phase));
let t=fract(phase);
let weight=t*t*(3.0-2.0*t);
return mix(fogNoise3(pos,frame),fogNoise3(pos,frame+1),weight);
}
fn fogDensityAt(worldPosition:vec3f)->f32{
if(fogBaseExtinction()==0.0||worldPosition.y<0.05-0.2*1.45||worldPosition.y>1.65+1.45){
return 0.0;
}
let ellipse=length((worldPosition.xz-vec2f(0.0,13.0))/vec2f(70.0,12.0));
if(ellipse>=1.0){return 0.0;}
let topPos=vec3f(worldPosition.x,1.65,worldPosition.z)*0.65;
let coarse=fogTimeNoise3(topPos,cloudTime.x);
let fine=fogTimeNoise3(worldPosition*0.65*2.19+vec3f(5.12,9.73,3.84),cloudTime.x);
let top=1.65+1.45*(2.0*coarse-1.0);
let bottom=0.05+0.2*1.45*(2.0*fine-1.0);
let upper=1.0-smoothstep(top-0.75,top,worldPosition.y);
let mask=smoothstep(bottom,bottom+0.75,worldPosition.y)*upper*upper*(1.0-smoothstep(1.0-0.35,1.0,ellipse));
let variation=mix(1.0,2.0*smoothstep(0.35,0.72,0.65*coarse+0.35*fine),1.0);
return fogBaseDensity(worldPosition)*mask*variation;
}`;

export function createScene371CloudDensitySource(state: Scene371CloudState): VolumetricFogDensitySource {
    return {
        shader: cloudDensityWgsl,
        uniformFloatCount: 4,
        validate() {
            if (!Number.isFinite(state.time)) {
                throw new RangeError("Scene 371: cloud time must be finite.");
            }
        },
        writeUniforms(data) {
            data[0] = state.time;
            data[1] = data[2] = data[3] = 0;
        },
    };
}
