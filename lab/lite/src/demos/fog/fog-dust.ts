import {
    addTaskAfter,
    createVolumetricFogDustTask,
    onBeforeRender,
    type LinearSceneTasks,
    type SceneContext,
    type VolumetricFog,
    type VolumetricFogDensitySource,
} from "babylon-lite";
import { input, showValue } from "./fog-demo-controls.js";
import { FOG_DEMO_DUST_TASK } from "./fog-demo-gpu-timings.js";

/** Dust in the shafts: drifting wisps through the public fog `densitySource` hook (demo-only; the fog implementation is
 *  unchanged), and individual motes through `createVolumetricFogDustTask` (`installDustMotes`).
 *  Wisps: two octaves of value noise, warped by a coarser one, slowly drift and clump the dust log-normally. The clumps
 *  only show where light scatters, so the shafts "breathe" while the unlit nave stays as it was. */

// dust[i].xyz = world drift of the fine octave (0), coarse octave (1) and warp field (2), in metres;
// dust[0].w = amount, dust[1].w = 1 / feature size, dust[2].w unused.
const DUST_WGSL = `@group(0) @binding(2) var<uniform> dust:array<vec4f,3>;
fn fogDustHash(c:vec3i)->f32{
let p=vec3u(c);
var h=(p.x*1597334677u)^(p.y*3812015801u)^(p.z*2798796415u);
h=(h^(h>>16u))*2246822519u;
h=(h^(h>>13u))*3266489917u;
return f32(h^(h>>16u))*(1.0/4294967296.0);
}
fn fogDustNoise(p:vec3f)->f32{
let c=vec3i(floor(p));
let f=fract(p);
let s=f*f*(vec3f(3.0)-2.0*f);
let x00=mix(fogDustHash(c),fogDustHash(c+vec3i(1,0,0)),s.x);
let x10=mix(fogDustHash(c+vec3i(0,1,0)),fogDustHash(c+vec3i(1,1,0)),s.x);
let x01=mix(fogDustHash(c+vec3i(0,0,1)),fogDustHash(c+vec3i(1,0,1)),s.x);
let x11=mix(fogDustHash(c+vec3i(0,1,1)),fogDustHash(c+vec3i(1,1,1)),s.x);
return mix(mix(x00,x10,s.y),mix(x01,x11,s.y),s.z);
}
fn fogDensityAt(worldPosition:vec3f)->f32{
let base=fogBaseDensity(worldPosition);
let amount=dust[0].w;
if(amount==0.0){return base;}
let scale=dust[1].w;
// A coarse field displaces the finer wisps, so the pattern swirls instead of translating rigidly.
let w=(worldPosition-dust[2].xyz)*(0.35*scale);
let warp=vec3f(fogDustNoise(w),fogDustNoise(w+vec3f(17.3,5.1,9.7)),fogDustNoise(w+vec3f(3.7,23.9,13.1)))-vec3f(0.5);
let p=(worldPosition-dust[0].xyz)*scale+1.6*warp;
let n=0.65*fogDustNoise(p)+0.35*fogDustNoise((worldPosition-dust[1].xyz)*(2.7*scale)+vec3f(7.1,1.3,4.9));
// The noise has mean 0.5 and standard deviation 0.137: normalize it, then clump the dust log-normally, keeping
// the mean density. A linear modulation stays too faint once integrated across a shaft.
let z=clamp((n-0.5)*7.3,-3.0,3.0);
let sigma=1.6*amount;
return base*exp(sigma*z-0.5*sigma*sigma);
}`;

/** Drift directions (unit-ish, rising slightly as in a convection current), scaled by the speed slider. */
const DRIFTS: readonly (readonly [number, number, number])[] = [
    [0.55, 0.7, 0.45],
    [-0.75, 0.45, 0.5],
    [0.35, -0.25, 0.9],
];

export interface FogDust {
    readonly densitySource: VolumetricFogDensitySource;
    /** Binds `#dustEnabled`, `#dustAmount`, `#dustSize` and `#dustSpeed`; returns the controls to enable once running. */
    bind(scene: SceneContext, canvas: HTMLCanvasElement): HTMLInputElement[];
}

export function createFogDust(): FogDust {
    const uniforms = new Float32Array(12);
    const densitySource: VolumetricFogDensitySource = {
        shader: DUST_WGSL,
        uniformFloatCount: uniforms.length,
        writeUniforms(data) {
            data.set(uniforms);
        },
    };
    const bind = (scene: SceneContext, canvas: HTMLCanvasElement): HTMLInputElement[] => {
        const toggle = input("dustEnabled");
        const amount = input("dustAmount");
        const size = input("dustSize");
        const speed = input("dustSpeed");
        const apply = (): void => {
            uniforms[3] = toggle.checked ? amount.valueAsNumber : 0;
            uniforms[7] = 1 / size.valueAsNumber;
            showValue(amount.id, amount.valueAsNumber.toFixed(2));
            showValue(size.id, `${size.valueAsNumber.toFixed(2)} m`);
            showValue(speed.id, `${speed.valueAsNumber.toFixed(0)} cm/s`);
            canvas.dataset.dust = JSON.stringify({ enabled: toggle.checked, amount: uniforms[3], size: size.valueAsNumber, speed: speed.valueAsNumber });
        };
        apply();
        onBeforeRender(scene, (deltaMs) => {
            // Drift only while the dust is on: a disabled or still dust keeps the fog inputs static, so the volume is reused.
            if (!toggle.checked || speed.valueAsNumber === 0) {
                return;
            }
            const step = Math.min(deltaMs, 100) * 0.001 * speed.valueAsNumber * 0.01;
            for (let octave = 0; octave < 3; octave++) {
                for (let axis = 0; axis < 3; axis++) {
                    uniforms[octave * 4 + axis]! += DRIFTS[octave]![axis]! * step;
                }
            }
        });
        for (const control of [toggle, amount, size, speed]) {
            control.addEventListener(control.type === "checkbox" ? "change" : "input", apply);
        }
        return [toggle, amount, size, speed];
    };
    return { densitySource, bind };
}

/** Dust motes lit by the fog (`createVolumetricFogDustTask`), drawn after the fog and before the transparent surfaces.
 *  They drift with the fine wisps, at the `#dustSpeed` speed. Returns the controls to enable once running. */
export function installDustMotes(scene: SceneContext, fog: VolumetricFog, stages: LinearSceneTasks, canvas: HTMLCanvasElement): HTMLInputElement[] {
    const toggle = input("moteEnabled");
    const count = input("moteCount");
    const size = input("moteSize");
    const intensity = input("moteIntensity");
    const twinkle = input("moteTwinkle");
    const radius = input("moteRadius");
    const speed = input("dustSpeed");
    const motes = createVolumetricFogDustTask(fog, { name: FOG_DEMO_DUST_TASK });
    addTaskAfter(scene, motes, stages.afterOpaqueTask);
    const apply = (): void => {
        motes.executionEnabled = toggle.checked;
        // Logarithmic slider: 2^value motes.
        motes.count = Math.round(2 ** count.valueAsNumber);
        motes.size = size.valueAsNumber * 0.001;
        motes.intensity = intensity.valueAsNumber;
        motes.twinkle = twinkle.valueAsNumber;
        motes.radius = radius.valueAsNumber;
        const drift = speed.valueAsNumber * 0.01;
        motes.drift = [DRIFTS[0]![0] * drift, DRIFTS[0]![1] * drift, DRIFTS[0]![2] * drift];
        showValue(count.id, motes.count.toLocaleString("en-US"));
        showValue(size.id, `${size.valueAsNumber.toFixed(1)} mm`);
        showValue(intensity.id, intensity.valueAsNumber.toFixed(1));
        showValue(twinkle.id, twinkle.valueAsNumber.toFixed(2));
        showValue(radius.id, `${radius.valueAsNumber.toFixed(0)} m`);
        canvas.dataset.motes = JSON.stringify({
            enabled: toggle.checked,
            count: motes.count,
            size: motes.size,
            intensity: motes.intensity,
            twinkle: motes.twinkle,
            radius: motes.radius,
        });
    };
    apply();
    for (const control of [toggle, count, size, intensity, twinkle, radius, speed]) {
        control.addEventListener(control.type === "checkbox" ? "change" : "input", apply);
    }
    return [toggle, count, size, intensity, twinkle, radius];
}
