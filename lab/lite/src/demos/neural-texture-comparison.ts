/** Comparison math shared by the demo and its focused tests. */
export function compareNeuralImages(reference: Uint8Array, test: Uint8Array): { text: string; normalization: number } {
    if (reference.length !== test.length || reference.length === 0 || reference.length % 4 !== 0) {
        throw new Error("Neural comparison requires equally sized, nonempty RGBA images.");
    }
    const histogram = new Uint32Array(256);
    let absolute = 0;
    let squared = 0;
    let meshAbsolute = 0;
    let meshSquared = 0;
    let meshPixels = 0;
    let maximum = 0;
    const background = Math.round(0.12 * 255);
    const count = reference.length / 4;
    for (let offset = 0; offset < reference.length; offset += 4) {
        let pixelMaximum = 0;
        let pixelAbsolute = 0;
        let pixelSquared = 0;
        let mesh = false;
        for (let channel = 0; channel < 3; channel++) {
            const a = reference[offset + channel]!;
            const b = test[offset + channel]!;
            const difference = Math.abs(a - b);
            pixelMaximum = Math.max(pixelMaximum, difference);
            pixelAbsolute += difference;
            pixelSquared += difference * difference;
            mesh ||= Math.abs(a - background) > 1 || Math.abs(b - background) > 1;
        }
        histogram[pixelMaximum]!++;
        maximum = Math.max(maximum, pixelMaximum);
        absolute += pixelAbsolute;
        squared += pixelSquared;
        if (mesh) {
            meshPixels++;
            meshAbsolute += pixelAbsolute;
            meshSquared += pixelSquared;
        }
    }
    let percentile = 0;
    let accumulated = 0;
    while (percentile < 255) {
        accumulated += histogram[percentile]!;
        if (accumulated >= Math.ceil(count * 0.999)) {
            break;
        }
        percentile++;
    }
    const psnr = (sum: number, pixels: number): string => (sum === 0 ? "inf" : (10 * Math.log10((255 * 255 * pixels * 3) / sum)).toFixed(2));
    return {
        normalization: Math.max(0.01, percentile / 255),
        text: [
            `MAE  ${(absolute / (count * 3)).toFixed(2)} /255  (mesh px ${(meshPixels ? meshAbsolute / (meshPixels * 3) : 0).toFixed(2)})`,
            `PSNR ${psnr(squared, count)} dB  (mesh px ${psnr(meshSquared, meshPixels)})`,
            `max diff (p99.9) ${percentile.toFixed(1)} /255, absolute max ${maximum}`,
        ].join("\n"),
    };
}

export const NEURAL_COMPARISON_WGSL = `
struct Settings { mode: f32, normalization: f32, padding: vec2f };
@group(0) @binding(0) var refImage: texture_2d<f32>;
@group(0) @binding(1) var testImage: texture_2d<f32>;
@group(0) @binding(2) var imageSampler: sampler;
@group(0) @binding(3) var<uniform> settings: Settings;
@fragment fn effectFragment(@location(0) uv: vec2f) -> @location(0) vec4f {
let sampleUv = vec2f(uv.x, 1.0 - uv.y);
let t = textureSample(testImage, imageSampler, sampleUv).rgb;
if (settings.mode <= 0.5) { return vec4f(t, 1.0); }
let r = textureSample(refImage, imageSampler, sampleUv).rgb;
var color = t;
if (settings.mode > 0.5 && settings.mode < 1.5) {
let d = abs(r - t);
let h = clamp(max(d.x, max(d.y, d.z)) / settings.normalization, 0.0, 1.0);
let gray = dot(t, vec3f(0.299, 0.587, 0.114)) * 0.35;
color = mix(vec3f(gray), vec3f(1.0, 0.0, 0.0), smoothstep(0.25, 1.0, h));
} else if (settings.mode > 1.5) {
color = select(t, r, uv.x < 0.5);
if (abs(uv.x - 0.5) < 0.0015) { color = vec3f(1.0, 1.0, 0.0); }
}
return vec4f(color, 1.0);
}`;
