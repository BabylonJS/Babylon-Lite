import { getCameraPosition, onBeforeRender, type Camera, type SceneContext, type VolumetricFogDensitySource } from "babylon-lite";
import { input, showValue } from "./fog-demo-controls.js";
import { checkFogBounds, FOG_BOUNDS_FLOATS, fogBoundsWgsl, writeFogBounds, type FogBounds } from "./fog-bounds.js";

/** Demo-only wind gust built on the public fog `densitySource` hook; the fog implementation is unchanged.
 *  A wispy puff of denser (or thinner) fog periodically crosses the view from left to right. */
export const WIND_GUST_MAX_MULTIPLIER = 30;

// gust[0]=center.xyz, gain (multiplier-1, 0 when idle); gust[1]=travel.xyz, time;
// gust[2]=1/semi-axes (along, side, up), base max density; gust[3]=side.xyz, noise frequency; gust[4..] optional bounds.
const gustWgsl = (bounds: boolean): string => `@group(0) @binding(2) var<uniform> gust:array<vec4f,${bounds ? 4 + FOG_BOUNDS_FLOATS / 4 : 4}>;
${bounds ? fogBoundsWgsl("fogGustBounds", "gust", 4) : ""}
fn gustHash(cell:vec3i)->f32{
let p=vec3u(cell);
var h=(p.x*1597334677u)^(p.y*3812015801u)^(p.z*2798796415u);
h=(h^(h>>16u))*2246822519u;
h=(h^(h>>13u))*3266489917u;
return f32(h^(h>>16u))*(1.0/4294967296.0);
}
fn gustNoise(pos:vec3f)->f32{
let c=vec3i(floor(pos));
let f=fract(pos);
let s=f*f*(vec3f(3.0)-2.0*f);
let x00=mix(gustHash(c),gustHash(c+vec3i(1,0,0)),s.x);
let x10=mix(gustHash(c+vec3i(0,1,0)),gustHash(c+vec3i(1,1,0)),s.x);
let x01=mix(gustHash(c+vec3i(0,0,1)),gustHash(c+vec3i(1,0,1)),s.x);
let x11=mix(gustHash(c+vec3i(0,1,1)),gustHash(c+vec3i(1,1,1)),s.x);
return mix(mix(x00,x10,s.y),mix(x01,x11,s.y),s.z);
}
fn fogDensityAt(worldPosition:vec3f)->f32{
let base=min(fogBaseDensity(worldPosition),gust[2].w)${bounds ? "*fogGustBounds(worldPosition)" : ""};
let gain=gust[0].w;
if(gain==0.0){return base;}
let d=worldPosition-gust[0].xyz;
let local=vec3f(dot(d,gust[1].xyz),dot(d,gust[3].xyz),d.y);
let q=local*gust[2].xyz*vec3f(select(1.0,0.6,local.x<0.0),1.0,1.0);
let r2=dot(q,q);
if(r2>=1.0){return base;}
let t=gust[1].w;
let p=local*gust[3].w;
let n=0.65*gustNoise(vec3f(0.35*p.x,p.y,p.z)+vec3f(0.0,0.0,0.5*t))+0.35*gustNoise(2.3*p+vec3f(0.9*t,3.1,7.7));
let falloff=(1.0-r2)*(1.0-r2);
return base*max(0.0,1.0+gain*falloff*smoothstep(0.3,0.7,n));
}`;

const smoothstep = (edge0: number, edge1: number, x: number): number => {
    const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
};

export interface WindGustOptions {
    /** Ordinary fog clamp outside the gust. */
    baseMaxDensity: number;
    /** Semi-axes in metres: [along travel, across, vertical]. */
    halfSize: readonly [number, number, number];
    /** Distance of the gust ahead of the camera, in metres. */
    distance: (camera: Camera) => number;
    noiseFrequency: number;
    /** Optional horizontal footprint: the fog (gust included) fades out at its outline. */
    bounds?: FogBounds;
}

export interface WindGust {
    readonly densitySource: VolumetricFogDensitySource;
    /** Pass to enableVolumetricFog so the gust can exceed the base clamp. */
    readonly maxDensity: number;
    /** The footprint applied to the density, for other fog terms (emission) to follow. */
    readonly bounds: FogBounds | null;
    /** Binds `#{prefix}` plus `#{prefix}Density`, `#{prefix}Speed` and `#{prefix}Pause` with their `...Value` outputs. */
    bind(scene: SceneContext, camera: Camera, canvas: HTMLCanvasElement, prefix?: string): void;
    /** Copies the crossing gust into `out` (std140 vec4 layout): center+active, travel+1/along, side+1/side, 1/up. */
    writeShape(out: Float32Array, offset: number): void;
}

interface Crossing {
    anchor: [number, number, number];
    travel: [number, number, number];
    span: number;
    s: number;
}

export function createWindGust({ baseMaxDensity, halfSize, distance, noiseFrequency, bounds }: WindGustOptions): WindGust {
    const footprint = bounds ? checkFogBounds(bounds) : null;
    const uniforms = new Float32Array(16 + (footprint ? FOG_BOUNDS_FLOATS : 0));
    uniforms[8] = 1 / halfSize[0];
    uniforms[9] = 1 / halfSize[1];
    uniforms[10] = 1 / halfSize[2];
    uniforms[11] = baseMaxDensity;
    uniforms[15] = noiseFrequency;
    if (footprint) {
        writeFogBounds(uniforms, 16, footprint);
    }
    const densitySource: VolumetricFogDensitySource = {
        shader: gustWgsl(!!footprint),
        uniformFloatCount: uniforms.length,
        writeUniforms(data) {
            data.set(uniforms);
        },
    };

    const bind = (scene: SceneContext, camera: Camera, canvas: HTMLCanvasElement, prefix = "windGust"): void => {
        const checkbox = input(prefix);
        const sliders = { density: input(`${prefix}Density`), speed: input(`${prefix}Speed`), pause: input(`${prefix}Pause`) };
        let enabled = checkbox.checked;
        let gain = 0,
            speed = 0,
            pause = 0;
        const showValues = (): void => {
            gain = sliders.density.valueAsNumber - 1;
            speed = sliders.speed.valueAsNumber;
            pause = sliders.pause.valueAsNumber;
            for (const slider of Object.values(sliders)) {
                showValue(slider.id, slider.valueAsNumber.toFixed(slider.step.includes(".") ? 1 : 0));
            }
        };
        let seed = 0x2545f491;
        let gust: Crossing | null = null;
        let wait = 0;
        let time = 0;
        const random = (): number => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed / 4294967296;
        };
        const spawn = (): void => {
            const w = camera.worldMatrix;
            const position = getCameraPosition(camera);
            const forward = [w[8]!, w[9]!, w[10]!];
            const forwardLength = Math.hypot(forward[0]!, forward[1]!, forward[2]!);
            const rightLength = Math.hypot(w[0]!, w[2]!);
            if (!(forwardLength > 0) || !(rightLength > 0)) {
                return;
            }
            const travel: [number, number, number] = [w[0]! / rightLength, 0, w[2]! / rightLength];
            const depth = distance(camera) * (0.75 + 0.5 * random());
            const height = (random() - 0.5) * halfSize[2];
            const anchor: [number, number, number] = [
                position.x + (forward[0]! / forwardLength) * depth,
                position.y + (forward[1]! / forwardLength) * depth + height,
                position.z + (forward[2]! / forwardLength) * depth,
            ];
            const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
            // Starts and ends fully outside the horizontal field of view, trailing tail included.
            const span = 1.1 * depth * Math.tan(camera.fov / 2) * aspect + 1.7 * halfSize[0];
            gust = { anchor, travel, span, s: -span };
        };
        onBeforeRender(scene, (deltaMs) => {
            if (!enabled) {
                return;
            }
            const dt = Math.min(deltaMs, 100) * 0.001;
            if (gust) {
                time += dt;
            } else {
                wait -= dt;
                if (wait <= 0) {
                    spawn();
                }
            }
            if (!gust) {
                return;
            }
            gust.s += speed * dt;
            if (gust.s > gust.span) {
                gust = null;
                wait = pause;
                uniforms[3] = 0;
                return;
            }
            if (gain === 0) {
                uniforms[3] = 0;
                return;
            }
            const progress = (gust.s + gust.span) / (2 * gust.span);
            uniforms[3] = gain * smoothstep(0, 0.12, progress) * smoothstep(1, 0.88, progress);
            if (uniforms[3] !== 0) {
                for (let i = 0; i < 3; i++) {
                    uniforms[i] = gust.anchor[i]! + gust.travel[i]! * gust.s;
                }
                uniforms.set(gust.travel, 4);
                uniforms[7] = time;
                uniforms[12] = -gust.travel[2];
                uniforms[14] = gust.travel[0];
            }
        });
        checkbox.addEventListener("change", () => {
            enabled = checkbox.checked;
            if (!enabled) {
                gust = null;
                wait = 0;
                uniforms[3] = 0;
            }
        });
        for (const slider of Object.values(sliders)) {
            slider.addEventListener("input", showValues);
        }
        showValues();
        for (const control of [checkbox, ...Object.values(sliders)]) {
            control.disabled = false;
        }
    };

    return {
        densitySource,
        maxDensity: baseMaxDensity * WIND_GUST_MAX_MULTIPLIER,
        bounds: footprint,
        bind,
        writeShape(out, offset) {
            if (uniforms[3]! <= 0) {
                out.fill(0, offset, offset + 16);
                return;
            }
            out[offset] = uniforms[0]!;
            out[offset + 1] = uniforms[1]!;
            out[offset + 2] = uniforms[2]!;
            out[offset + 3] = 1;
            out[offset + 4] = uniforms[4]!;
            out[offset + 5] = uniforms[5]!;
            out[offset + 6] = uniforms[6]!;
            out[offset + 7] = uniforms[8]!;
            out[offset + 8] = uniforms[12]!;
            out[offset + 9] = uniforms[13]!;
            out[offset + 10] = uniforms[14]!;
            out[offset + 11] = uniforms[9]!;
            out[offset + 12] = uniforms[10]!;
            out[offset + 13] = out[offset + 14] = out[offset + 15] = 0;
        },
    };
}
