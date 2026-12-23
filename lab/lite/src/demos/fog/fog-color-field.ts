import { enableVolumetricFogColorField, onBeforeRender, type SceneContext, type VolumetricFog } from "babylon-lite";
import { addColorSwatches, element, hexToLinearRgb, input, type Rgb } from "./fog-demo-controls.js";
import type { WindGust } from "./fog-wind-gust.js";

/** Demo color fields for the opt-in per-point fog color. Base patterns: 0 uniform, 1 rainbow, 2 height gradient; the
 *  colored gust is an independent layer blended over the base color.
 *  Uniforms (vec4): 0 pattern/saturation/1 over patch size/time, 1 gust tint/enabled, 2 height range, 3..6 gust shape. */
const COLOR_FIELD_WGSL = `fn fogColorHash(c:vec3i)->f32{
let p=vec3u(c);
var h=(p.x*1597334677u)^(p.y*3812015801u)^(p.z*2798796415u);
h=(h^(h>>16u))*2246822519u;
h=(h^(h>>13u))*3266489917u;
return f32(h^(h>>16u))*(1.0/4294967296.0);
}
fn fogColorNoise(p:vec3f)->f32{
let c=vec3i(floor(p));
let f=fract(p);
let s=f*f*(vec3f(3.0)-2.0*f);
let x00=mix(fogColorHash(c),fogColorHash(c+vec3i(1,0,0)),s.x);
let x10=mix(fogColorHash(c+vec3i(0,1,0)),fogColorHash(c+vec3i(1,1,0)),s.x);
let x01=mix(fogColorHash(c+vec3i(0,0,1)),fogColorHash(c+vec3i(1,0,1)),s.x);
let x11=mix(fogColorHash(c+vec3i(0,1,1)),fogColorHash(c+vec3i(1,1,1)),s.x);
return mix(mix(x00,x10,s.y),mix(x01,x11,s.y),s.z);
}
fn fogColorHue(h:f32,saturation:f32)->vec3f{
let k=abs(fract(vec3f(h)+vec3f(1.0,2.0/3.0,1.0/3.0))*6.0-vec3f(3.0));
return mix(vec3f(1.0),clamp(k-vec3f(1.0),vec3f(0.0),vec3f(1.0)),saturation);
}
fn fogColorBase(p:vec3f)->vec3f{
let control=fogColorUniforms[0];
if(control.y==0.0){return vec3f(1.0);}
let mode=u32(control.x+0.5);
if(mode==1u){
let q=p*control.z+vec3f(0.31,0.17,0.23)*control.w;
let n=0.7*fogColorNoise(q)+0.3*fogColorNoise(2.03*q+vec3f(17.0,3.0,9.0));
return fogColorHue(fract(1.7*n+0.02*control.w),control.y);
}
if(mode==2u){
let range=fogColorUniforms[2];
let t=smoothstep(range.x,range.y,p.y);
return mix(vec3f(1.0),mix(vec3f(1.0,0.42,0.12),vec3f(0.22,0.52,1.0),t),control.y);
}
return vec3f(1.0);
}
fn fogColorAt(p:vec3f)->vec3f{
let base=fogColorBase(p);
let tint=fogColorUniforms[1];
if(tint.w==0.0||fogColorUniforms[3].w==0.0){return base;}
let d=p-fogColorUniforms[3].xyz;
let travel=fogColorUniforms[4];
let side=fogColorUniforms[5];
let along=dot(d,travel.xyz)*travel.w;
let local=vec3f(along*select(1.0,0.6,along<0.0),dot(d,side.xyz)*side.w,d.y*fogColorUniforms[6].x);
let inside=max(0.0,1.0-dot(local,local));
return mix(base,tint.rgb,smoothstep(0.0,0.6,inside));
}`;

/** Installs the field (after any fog-light selection, before registration) and binds its controls:
 *  #fogColorMode, #fogColorSaturation, #fogColorPatch (rainbow patch size in metres), #fogColorGust, #fogColorTint,
 *  #fogColorAnimate. Controls that do not affect the selected pattern are disabled. `initialTime` sets the rainbow's
 *  starting phase (seconds of drift), which chooses the colors of a frozen rainbow. */
export function bindFogColorField(
    fog: VolumetricFog,
    scene: SceneContext,
    canvas: HTMLCanvasElement,
    heightRange: readonly [number, number],
    windGust: WindGust,
    initialTime = 0
): void {
    const mode = element<HTMLSelectElement>("fogColorMode");
    const saturation = input("fogColorSaturation");
    const patch = input("fogColorPatch");
    const gustColored = input("fogColorGust");
    const tint = input("fogColorTint");
    const animate = input("fogColorAnimate");
    let time = initialTime;
    let pattern = 0;
    let amount = 0;
    let inversePeriod = 0;
    let rainbowAnimated = false;
    let colorGust = false;
    let tintRgb: Rgb = hexToLinearRgb(tint.value);
    const outputs = (): void => {
        pattern = Number(mode.value);
        amount = saturation.valueAsNumber;
        const period = patch.valueAsNumber;
        inversePeriod = 1 / period;
        rainbowAnimated = pattern === 1 && animate.checked;
        colorGust = gustColored.checked;
        element<HTMLOutputElement>("fogColorSaturationValue").value = amount.toFixed(2);
        element<HTMLOutputElement>("fogColorPatchValue").value = `${period.toFixed(0)} m`;
        canvas.dataset.fogColorField = JSON.stringify({
            mode: pattern,
            saturation: amount,
            period,
            gust: colorGust,
            tint: tint.value,
            animated: animate.checked,
        });
    };
    enableVolumetricFogColorField(fog, {
        shader: COLOR_FIELD_WGSL,
        uniformFloatCount: 28,
        writeUniforms(data) {
            data.fill(0);
            if (pattern !== 0 && amount > 0) {
                data[0] = pattern;
                data[1] = amount;
                if (pattern === 1) {
                    data[2] = inversePeriod;
                    data[3] = time;
                } else {
                    data[8] = heightRange[0];
                    data[9] = heightRange[1];
                }
            }
            if (colorGust) {
                windGust.writeShape(data, 12);
                if (data[15] !== 0) {
                    data[4] = tintRgb[0];
                    data[5] = tintRgb[1];
                    data[6] = tintRgb[2];
                    data[7] = 1;
                }
            }
        },
    });
    onBeforeRender(scene, (deltaMs) => {
        // The rainbow clock can advance while neutral without changing the uploaded medium.
        if (rainbowAnimated) {
            time += Math.min(deltaMs, 100) * 0.001;
        }
    });
    tint.addEventListener("input", () => {
        tintRgb = hexToLinearRgb(tint.value);
        outputs();
    });
    const swatches = addColorSwatches(tint, ["#ff3fb4", "#ff3a2a", "#ff9a2a", "#ffe23a", "#5aff6a", "#3affe8", "#3a8aff", "#a85aff"]);
    const syncEnabled = (): void => {
        const rainbow = mode.value === "1";
        saturation.disabled = mode.value === "0";
        patch.disabled = !rainbow;
        animate.disabled = !rainbow;
        tint.disabled = !gustColored.checked;
        for (const swatch of swatches.querySelectorAll("button")) {
            swatch.disabled = tint.disabled;
        }
    };
    for (const control of [mode, saturation, patch, gustColored, animate]) {
        control.addEventListener(control instanceof HTMLInputElement && control.type === "range" ? "input" : "change", outputs);
    }
    for (const control of [mode, gustColored]) {
        control.addEventListener("change", syncEnabled);
    }
    outputs();
    mode.disabled = false;
    gustColored.disabled = false;
    syncEnabled();
}
