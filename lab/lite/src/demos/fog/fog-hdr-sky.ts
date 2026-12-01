import { createTexture2DFromPixels, releaseTexture } from "babylon-lite";
import type { EngineContext, MaterialPlugin, PbrMaterialProps, Texture2D } from "babylon-lite";

/** A Radiance `.hdr` panorama kept in its RGBE encoding: 4 bytes per pixel, rows in file order (top first). */
export interface RgbePanorama {
    readonly width: number;
    readonly height: number;
    readonly rgbe: Uint8Array;
}

/** Downloads a Radiance `.hdr` (flat or new-style run-length scanlines) and returns its RGBE bytes. */
export async function fetchRgbePanorama(url: string): Promise<RgbePanorama> {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`${url} could not be downloaded (HTTP ${response.status}).`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    let pos = 0;
    const readLine = (): string => {
        let line = "";
        while (pos < bytes.length) {
            const char = bytes[pos++]!;
            if (char === 10) {
                break;
            }
            if (char !== 13) {
                line += String.fromCharCode(char);
            }
        }
        return line;
    };
    if (!readLine().startsWith("#?")) {
        throw new Error(`${url} is not a Radiance HDR file.`);
    }
    while (pos < bytes.length && readLine() !== "") {
        // Header variables (FORMAT, EXPOSURE...) end at the first empty line.
    }
    const resolution = /-Y\s+(\d+)\s+\+X\s+(\d+)/.exec(readLine());
    if (!resolution) {
        throw new Error(`${url}: unsupported HDR orientation.`);
    }
    const height = Number(resolution[1]);
    const width = Number(resolution[2]);
    const rgbe = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        const row = y * width * 4;
        const runLength = width >= 8 && width <= 0x7fff && bytes[pos] === 2 && bytes[pos + 1] === 2 && (bytes[pos + 2]! & 0x80) === 0;
        if (!runLength) {
            rgbe.set(bytes.subarray(pos, pos + width * 4), row);
            pos += width * 4;
            continue;
        }
        pos += 4;
        // Each scanline stores its R, G, B and E channels one after the other, as runs and literals.
        for (let channel = 0; channel < 4; channel++) {
            let x = 0;
            while (x < width) {
                const count = bytes[pos++]!;
                if (count > 128) {
                    const value = bytes[pos++]!;
                    for (let i = 0; i < count - 128; i++, x++) {
                        rgbe[row + x * 4 + channel] = value;
                    }
                } else if (count > 0) {
                    for (let i = 0; i < count; i++, x++) {
                        rgbe[row + x * 4 + channel] = bytes[pos++]!;
                    }
                } else {
                    throw new Error(`${url}: invalid run-length scanline.`);
                }
            }
        }
    }
    if (pos > bytes.length) {
        throw new Error(`${url} is truncated.`);
    }
    return { width, height, rgbe };
}

/**
 * Replaces the radiance of a camera-centred PBR skybox (`setPbrSkybox`) with the source panorama, bilinearly filtered.
 * The environment cube built by `loadHdrEnvironment` copies the nearest panorama texel into every cube texel, so a
 * low-resolution panorama shows as blocks. The plugin reads the same panorama along the same direction, with the
 * cube conversion's mapping and orientation, and blends its four nearest texels in linear radiance: RGBE cannot be
 * filtered by the sampler, since interpolating exponents is wrong. The sky is then as smooth as the source allows.
 */
export function installSmoothHdrSky(engine: EngineContext, material: PbrMaterialProps, panorama: RgbePanorama): { dispose(): void } {
    const texture: Texture2D = createTexture2DFromPixels(engine, panorama.rgbe, panorama.width, panorama.height);
    // The cube conversion samples the panorama at d = (R.z, -R.y, R.x): u = atan2(R.x, R.z) / 2pi + 0.5,
    // v = acos(-R.y) / pi, rows read bottom-up, texel centres at integer positions (it rounds). Columns wrap; rows clamp.
    const helper = `fn smoothSkyTexel(x:i32,y:i32,size:vec2i)->vec3f{
let coord=vec2i(((x%size.x)+size.x)%size.x,size.y-1-clamp(y,0,size.y-1));
let rgbe=round(textureLoad(smoothSkyT,coord,0)*255.0);
if(rgbe.a==0.0){return vec3f(0.0);}
return rgbe.rgb*exp2(rgbe.a-136.0);
}
fn smoothSkyRadiance(r:vec3f)->vec3f{
let d=normalize(r);
let size=vec2i(textureDimensions(smoothSkyT));
let position=vec2f((atan2(d.x,d.z)*0.15915494309+0.5)*f32(size.x),acos(clamp(-d.y,-1.0,1.0))*0.31830988618*f32(size.y));
let base=floor(position);
let f=position-base;
let i=vec2i(base);
let top=mix(smoothSkyTexel(i.x,i.y,size),smoothSkyTexel(i.x+1,i.y,size),f.x);
let bottom=mix(smoothSkyTexel(i.x,i.y+1,size),smoothSkyTexel(i.x+1,i.y+1,size),f.x);
return mix(top,bottom,f.y);
}`;
    const plugin: MaterialPlugin = {
        name: "smooth-hdr-sky",
        getSamplers: () => [{ texture: "smoothSkyT", sampler: "smoothSkyS" }],
        bindTextures: (out) => {
            out.push({ texture });
        },
        getActiveTextures: (out) => {
            out.push(texture);
        },
        getCustomCode: (stage) =>
            stage === "fragment"
                ? {
                      CUSTOM_FRAGMENT_DEFINITIONS: helper,
                      // V points from the fragment to the eye: the sky direction is -V, like the skybox's cube lookup.
                      CUSTOM_FRAGMENT_BEFORE_FINALCOLORCOMPOSITION: "color=smoothSkyRadiance(-V)*material.environmentIntensity;",
                  }
                : null,
    };
    material.plugins = [...(material.plugins ?? []), plugin];
    return { dispose: () => releaseTexture(texture) };
}
