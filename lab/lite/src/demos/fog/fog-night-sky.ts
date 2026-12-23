import { loadTexture2D, releaseTexture } from "babylon-lite";
import type { EngineContext, MaterialPlugin, PbrMaterialProps, Texture2D } from "babylon-lite";

/** Live controls read by the plugin's UBO writer; mark the skybox material UBO dirty after changing them. */
export interface ForestNightSky {
    /** 1 shows the night sky, 0 keeps the HDR environment sky. */
    mix: number;
    /** Multiplier applied to the sky's display colors. */
    gain: number;
    dispose(): void;
}

type Vec3 = readonly [number, number, number];

/** Optional rotation applied to the sky: the atlas direction `from` (cube-map space) is shown along world direction `to`. */
export interface ForestNightSkyOptions {
    readonly align?: { readonly from: Vec3; readonly to: Vec3 };
}

const normalize = (v: Vec3): Vec3 => {
    const length = Math.hypot(v[0], v[1], v[2]);
    return [v[0] / length, v[1] / length, v[2] / length];
};
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** World direction through a screen point (0..1, y down) of a camera looking along `forward` with world up +Y. */
export function directionAtScreenPoint(forward: Vec3, verticalFov: number, aspect: number, x: number, y: number): Vec3 {
    const f = normalize(forward);
    const right = normalize(cross([0, 1, 0], f));
    const up = cross(f, right);
    const tanY = Math.tan(verticalFov / 2);
    const sx = (x * 2 - 1) * tanY * aspect;
    const sy = (1 - y * 2) * tanY;
    return normalize([f[0] + right[0] * sx + up[0] * sy, f[1] + right[1] * sx + up[1] * sy, f[2] + right[2] * sx + up[2] * sy]);
}

/** Rows of the rotation taking `from` onto `to` (Rodrigues). As WGSL columns they build its transpose, the inverse that
 *  turns a view direction back into the atlas direction to sample. */
function alignmentRows(from: Vec3, to: Vec3): [Vec3, Vec3, Vec3] {
    const a = normalize(from);
    const b = normalize(to);
    const axis = cross(a, b);
    const s = Math.hypot(axis[0], axis[1], axis[2]);
    const c = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    if (s < 1e-9) {
        return c > 0
            ? [
                  [1, 0, 0],
                  [0, 1, 0],
                  [0, 0, 1],
              ]
            : [
                  [-1, 0, 0],
                  [0, 1, 0],
                  [0, 0, -1],
              ];
    }
    const [x, y, z] = [axis[0] / s, axis[1] / s, axis[2] / s];
    const k = 1 - c;
    return [
        [c + x * x * k, x * y * k - z * s, x * z * k + y * s],
        [y * x * k + z * s, c + y * y * k, y * z * k - x * s],
        [z * x * k - y * s, z * y * k + x * s, c + z * z * k],
    ];
}

/**
 * Night sky for the forest's camera-centred PBR skybox, from a horizontal-cross cube atlas (4x3 faces: left, front,
 * right and back across the middle row, top above and bottom below the front). The plugin picks the face and its UV
 * from the (optionally rotated) view direction, samples mip 0 only (derivatives jump between atlas faces) with a
 * half-texel inset, and turns the PNG's display colors into the linear radiance that the scene's final present maps
 * back to the same colors.
 */
export async function installForestNightSky(engine: EngineContext, material: PbrMaterialProps, url: string, options: ForestNightSkyOptions = {}): Promise<ForestNightSky> {
    const texture: Texture2D = await loadTexture2D(engine, url, {
        mipMaps: false,
        invertY: false,
        addressModeU: "clamp-to-edge",
        addressModeV: "clamp-to-edge",
    });
    const faceSize = texture.width / 4;
    if (!Number.isInteger(faceSize) || texture.height !== faceSize * 3) {
        releaseTexture(texture);
        throw new Error("The night sky must be a 4x3 horizontal-cross cube atlas.");
    }
    const inset = (0.5 / faceSize).toFixed(9);
    const rows = options.align ? alignmentRows(options.align.from, options.align.to) : alignmentRows([0, 0, 1], [0, 0, 1]);
    const helper = `const nightSkyRotation=mat3x3<f32>(${rows.map((row) => `vec3f(${row.map((value) => value.toFixed(7)).join(",")})`).join(",")});
fn nightSkyAtlasUv(d:vec3f)->vec2f{
let a=abs(d);
var cell=vec2f(1.0,1.0);
var st=vec2f(d.x,-d.y)/a.z;
if(a.x>=a.y&&a.x>=a.z){
if(d.x>0.0){cell=vec2f(2.0,1.0);st=vec2f(-d.z,-d.y)/a.x;}else{cell=vec2f(0.0,1.0);st=vec2f(d.z,-d.y)/a.x;}
}else if(a.y>=a.z){
if(d.y>0.0){cell=vec2f(1.0,0.0);st=vec2f(d.x,d.z)/a.y;}else{cell=vec2f(1.0,2.0);st=vec2f(d.x,-d.z)/a.y;}
}else if(d.z<0.0){cell=vec2f(3.0,1.0);st=vec2f(-d.x,-d.y)/a.z;}
let local=clamp(st*0.5+0.5,vec2f(${inset}),vec2f(1.0-${inset}));
return (cell+local)/vec2f(4.0,3.0);
}`;
    const composite = `if(material.nightSkyMix>0.0){
let nightDisplay=min(textureSampleLevel(nightSkyT,nightSkyS,nightSkyAtlasUv(nightSkyRotation*(-V)),0.0).rgb*material.nightSkyGain,vec3f(0.999));
var nightLinear=pow(nightDisplay,vec3f(2.2));
if(scene.vImageInfos.w<-1.5){nightLinear=-log2(max(vec3f(1.0)-nightLinear,vec3f(1e-6)))/1.5905790328979492;}
if(scene.vImageInfos.x>0.0){nightLinear/=scene.vImageInfos.x;}
color=mix(color,nightLinear,material.nightSkyMix);
}`;
    const state: ForestNightSky = {
        mix: 1,
        gain: 1,
        dispose: () => releaseTexture(texture),
    };
    const plugin: MaterialPlugin = {
        name: "pine-forest-night-sky",
        getUniforms: () => ({
            ubo: [
                { name: "nightSkyMix", type: "f32" },
                { name: "nightSkyGain", type: "f32" },
            ],
        }),
        writeUbo: (data, offsets) => {
            data[offsets.get("nightSkyMix")! / 4] = state.mix;
            data[offsets.get("nightSkyGain")! / 4] = state.gain;
        },
        getSamplers: () => [{ texture: "nightSkyT", sampler: "nightSkyS" }],
        bindTextures: (out) => {
            out.push({ texture });
        },
        getActiveTextures: (out) => {
            out.push(texture);
        },
        getCustomCode: (stage) => (stage === "fragment" ? { CUSTOM_FRAGMENT_DEFINITIONS: helper, CUSTOM_FRAGMENT_BEFORE_FINALCOLORCOMPOSITION: composite } : null),
    };
    material.plugins = [...(material.plugins ?? []), plugin];
    return state;
}
