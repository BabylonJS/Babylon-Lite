import {
    enableVolumetricFogEmissionField,
    enableVolumetricFogEnvironmentAmbient,
    enableVolumetricFogFarField,
    enableVolumetricFogSelfShadowing,
    onBeforeRender,
    type SceneContext,
    type VolumetricFog,
} from "babylon-lite";
import { addColorSwatches, element, hexToLinearRgb, input, showValue, type Rgb } from "./fog-demo-controls.js";
import { FOG_BOUNDS_FLOATS, fogBoundsWgsl, writeFogBounds } from "./fog-bounds.js";
import type { WindGust } from "./fog-wind-gust.js";

const WISPS = 6;
const EMISSION_FLOATS = 52;

/** Demo emission field. Uniforms (vec4): 0 mode/intensity/time/wisp radius, 1 color/ground height,
 *  2..7 wisp center + flicker, 8..11 gust shape (see fog-wind-gust.ts writeShape), 12 lava haze thickness,
 *  13.. the wind gust's optional fog bounds (see fog-bounds.ts).
 *  Modes: 1 will-o'-the-wisps, 2 glowing gust, 3 lava haze near the ground. Helpers use their own names: they
 *  share the integration shader with the color field. */
const EMISSION_FIELD_WGSL = `fn fogEmitHash(c:vec3i)->f32{
let p=vec3u(c);
var h=(p.x*2654435761u)^(p.y*2246822519u)^(p.z*3266489917u);
h=(h^(h>>15u))*2246822519u;
h=(h^(h>>13u))*3266489917u;
return f32(h^(h>>16u))*(1.0/4294967296.0);
}
fn fogEmitNoise(p:vec3f)->f32{
let c=vec3i(floor(p));
let f=fract(p);
let s=f*f*(vec3f(3.0)-2.0*f);
let x00=mix(fogEmitHash(c),fogEmitHash(c+vec3i(1,0,0)),s.x);
let x10=mix(fogEmitHash(c+vec3i(0,1,0)),fogEmitHash(c+vec3i(1,1,0)),s.x);
let x01=mix(fogEmitHash(c+vec3i(0,0,1)),fogEmitHash(c+vec3i(1,0,1)),s.x);
let x11=mix(fogEmitHash(c+vec3i(0,1,1)),fogEmitHash(c+vec3i(1,1,1)),s.x);
return mix(mix(x00,x10,s.y),mix(x01,x11,s.y),s.z);
}
fn fogEmitField(p:vec3f)->vec3f{
let control=fogEmissionUniforms[0];
let mode=u32(control.x+0.5);
let colour=fogEmissionUniforms[1].xyz*control.y;
if(mode==1u){
let r2=control.w*control.w;
var glow=0.0;
for(var i=0u;i<${WISPS}u;i++){
let wisp=fogEmissionUniforms[2u+i];
let d=p-wisp.xyz;
let q=dot(d,d);
glow+=wisp.w*(exp(-q/r2)+0.06*exp(-q/(16.0*r2)));
}
return colour*glow;
}
if(mode==2u){
if(fogEmissionUniforms[8].w==0.0){return vec3f(0.0);}
let d=p-fogEmissionUniforms[8].xyz;
let along=dot(d,fogEmissionUniforms[9].xyz)*fogEmissionUniforms[9].w;
let local=vec3f(along*select(1.0,0.6,along<0.0),dot(d,fogEmissionUniforms[10].xyz)*fogEmissionUniforms[10].w,d.y*fogEmissionUniforms[11].x);
let inside=max(0.0,1.0-dot(local,local));
let n=fogEmitNoise(p*0.45+vec3f(0.0,0.0,0.6*control.z));
return colour*0.2*inside*inside*(0.4+n);
}
if(mode==3u){
let h=p.y-fogEmissionUniforms[1].w;
let q=p*vec3f(0.18,0.5,0.18)+vec3f(0.11,-0.35,0.07)*control.z;
let n=0.65*fogEmitNoise(q)+0.35*fogEmitNoise(2.1*q+vec3f(5.0,1.0,3.0));
return colour*0.08*exp(-max(h,0.0)/fogEmissionUniforms[12].x)*smoothstep(0.35,0.85,n);
}
return vec3f(0.0);
}`;

const emissionWgsl = (bounds: boolean): string => `${EMISSION_FIELD_WGSL}
${bounds ? fogBoundsWgsl("fogEmitBounds", "fogEmissionUniforms", EMISSION_FLOATS / 4) : ""}
fn fogEmissionAt(p:vec3f,extinction:f32)->vec3f{return fogEmitField(p)${bounds ? "*fogEmitBounds(p)" : ""};}`;

export interface FogExtrasOptions {
    windGust: WindGust;
    groundHeight: number;
    hazeThickness: number;
    wispRadius: number;
    wispSpread: number;
    /** World point the wisps circle. */
    anchor: Rgb;
    /** Follows the scene's own environment dimming (night). */
    environmentScale?: () => number;
    /** Also shadow PBR surfaces with the fog's self-shadowing volume. */
    shadowSurfaces?: boolean;
    shadowExtent?: number;
    /** Initial volume range (fog maxDistance); defaults to the fog's own. */
    range?: number;
}

export interface FogExtrasBinding {
    /** Re-applies environment dimming after the scene's lighting changes. */
    update(): void;
    enable(): void;
}

/**
 * Installs the opt-in environment ambient, far field, emission field and self-shadowing (after any fog-light selection
 * and color field, before registration and before fog transparency) and binds their controls:
 * #fogEnvAmbient/#fogEnvIntensity, #fogFarField/#fogFarOpacity/#fogRange,
 * #fogEmissionMode/#fogEmissionIntensity/#fogEmissionColor/#fogEmissionAnimate, #fogSelfShadow/#fogSelfShadowStrength.
 */
export function bindFogExtras(fog: VolumetricFog, scene: SceneContext, canvas: HTMLCanvasElement, options: FogExtrasOptions): FogExtrasBinding {
    const { windGust, groundHeight, hazeThickness, wispRadius, wispSpread, anchor, environmentScale = () => 1, shadowSurfaces = false, shadowExtent = 40 } = options;
    const env = input("fogEnvAmbient");
    const envIntensity = input("fogEnvIntensity");
    const far = input("fogFarField");
    const farOpacity = input("fogFarOpacity");
    const range = input("fogRange");
    const mode = element<HTMLSelectElement>("fogEmissionMode");
    const intensity = input("fogEmissionIntensity");
    const colour = input("fogEmissionColor");
    const animate = input("fogEmissionAnimate");
    const selfShadow = input("fogSelfShadow");
    const selfShadowStrength = input("fogSelfShadowStrength");
    // Sun-aligned transmittance volume around the camera; strength 0 skips its pass.
    const shadowing = enableVolumetricFogSelfShadowing(fog, { resolution: 64, extent: shadowExtent, surfaces: shadowSurfaces, strength: 0 });
    const environment = enableVolumetricFogEnvironmentAmbient(fog, { intensity: 0 });
    const farField = enableVolumetricFogFarField(fog, { maxOpacity: 0 });
    range.max = String(fog.maxDistance);
    range.value = String(options.range ?? fog.maxDistance);

    let time = 0;
    let colourRgb = hexToLinearRgb(colour.value);
    const wisps = new Float32Array(WISPS * 4);
    const placeWisps = (): void => {
        const [x, y, z] = anchor;
        for (let i = 0; i < WISPS; i++) {
            const phase = (i * 2 * Math.PI) / WISPS;
            const orbit = wispSpread * (0.55 + 0.45 * Math.sin(1.7 * i + 0.3));
            const a = phase + 0.23 * time * (i % 2 ? 1 : -1);
            wisps[i * 4] = x + orbit * Math.cos(a) + 0.25 * wispSpread * Math.sin(0.7 * time + i);
            wisps[i * 4 + 1] = y + 0.25 * wispSpread * Math.sin(0.9 * time + 2.1 * i);
            wisps[i * 4 + 2] = z + orbit * Math.sin(a);
            wisps[i * 4 + 3] = 0.75 + 0.25 * Math.sin(5.3 * time + 1.9 * i) * Math.sin(3.1 * time + i);
        }
    };
    const bounds = windGust.bounds;
    enableVolumetricFogEmissionField(fog, {
        shader: emissionWgsl(!!bounds),
        uniformFloatCount: EMISSION_FLOATS + (bounds ? FOG_BOUNDS_FLOATS : 0),
        writeUniforms(data) {
            data.fill(0);
            data.set([Number(mode.value), intensity.valueAsNumber, time, wispRadius], 0);
            data.set([colourRgb[0], colourRgb[1], colourRgb[2], groundHeight], 4);
            data.set(wisps, 8);
            windGust.writeShape(data, 32);
            data[48] = hazeThickness;
            if (bounds) {
                writeFogBounds(data, EMISSION_FLOATS, bounds);
            }
        },
    });

    const apply = (): void => {
        environment.intensity = env.checked ? envIntensity.valueAsNumber * environmentScale() : 0;
        farField.maxOpacity = far.checked ? farOpacity.valueAsNumber : 0;
        fog.maxDistance = range.valueAsNumber;
        shadowing.strength = selfShadow.checked ? selfShadowStrength.valueAsNumber : 0;
        showValue(selfShadowStrength.id, selfShadowStrength.valueAsNumber.toFixed(2));
        showValue(envIntensity.id, envIntensity.valueAsNumber.toFixed(2));
        showValue(farOpacity.id, farOpacity.valueAsNumber.toFixed(2));
        showValue(range.id, range.valueAsNumber.toFixed(0));
        showValue(intensity.id, intensity.valueAsNumber.toFixed(2));
        canvas.dataset.fogExtras = JSON.stringify({
            environment: env.checked,
            environmentIntensity: environment.intensity,
            farField: far.checked,
            farOpacity: farField.maxOpacity,
            maxDistance: fog.maxDistance,
            emission: Number(mode.value),
            emissionIntensity: intensity.valueAsNumber,
            emissionColor: colour.value,
            emissionAnimated: animate.checked,
            selfShadow: shadowing.strength,
        });
    };
    const gustShape = new Float32Array(16);
    onBeforeRender(scene, (deltaMs) => {
        // Only animated emission advances (wisps, lava, a crossing glowing gust); otherwise a converged fog volume is reused.
        const value = mode.value;
        if (!animate.checked) {
            return;
        }
        windGust.writeShape(gustShape, 0);
        if (value === "1" || value === "3" || (value === "2" && gustShape[3]! > 0)) {
            time += Math.min(deltaMs, 100) * 0.001;
        }
        if (value === "1") {
            placeWisps();
        }
    });
    colour.addEventListener("input", () => {
        colourRgb = hexToLinearRgb(colour.value);
        apply();
    });
    addColorSwatches(colour, ["#7fffd4", "#9ad7ff", "#ffd36a", "#ff7a2a", "#ff3a2a", "#ff4ad8", "#b58aff", "#7aff6a"]);
    const controls = [env, envIntensity, far, farOpacity, range, mode, intensity, animate, selfShadow, selfShadowStrength];
    for (const control of controls) {
        control.addEventListener(control instanceof HTMLInputElement && control.type === "range" ? "input" : "change", apply);
    }
    placeWisps();
    apply();
    return {
        update: apply,
        enable() {
            for (const control of [...controls, colour]) {
                control.disabled = false;
            }
        },
    };
}
