import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { neuralFilterWgsl } from "../../../packages/babylon-lite/src/loader-gltf/neural-shader.js";
import { validateNeuralTexture, type NeuralGroup } from "../../../packages/babylon-lite/src/loader-gltf/neural-types.js";
import type * as Lite from "../../../packages/babylon-lite/src/index.js";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine.js";
import type { Texture2D } from "../../../packages/babylon-lite/src/texture/texture-2d.js";
import type { createNeuralTextures } from "../../../packages/babylon-lite/src/loader-gltf/neural-texture.js";
import type { readTexturePixelsRGBA8 } from "../../../packages/babylon-lite/src/texture/texture-pixel-readback.js";

interface NeuralApi {
    createNeuralTextures: typeof createNeuralTextures;
    validateNeuralTexture: typeof validateNeuralTexture;
    readTexturePixelsRGBA8: typeof readTexturePixelsRGBA8;
}

let script: string;
const FIXTURE_BASE = "https://raw.githubusercontent.com/BabylonJS/Assets/cb42749e9749245a334f34d911e8efb4e47bae26/meshes/lite/neural-v4";

function fixtureHashes(name: string): Record<string, string> {
    const { sha256 }: { sha256: Record<string, string> } = JSON.parse(readFileSync(resolve(__dirname, "../unit/fixtures/neural-v4", name, "meta.json"), "utf8"));
    return sha256;
}

async function fetchFixture(name: string, file: string, sha256: string | undefined): Promise<string> {
    const url = `${FIXTURE_BASE}/${name}/${file}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
        throw new Error(`Neural fixture ${url}: HTTP ${response.status} ${response.statusText}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== sha256) {
        throw new Error(`Neural fixture ${url}: expected SHA-256 ${sha256}, got ${actual}`);
    }
    return bytes.toString("base64");
}

test.beforeAll(async () => {
    const bundle = await build({
        stdin: {
            contents: `
export { createNeuralTextures } from "./packages/babylon-lite/src/loader-gltf/neural-texture.js";
export { validateNeuralTexture } from "./packages/babylon-lite/src/loader-gltf/neural-types.js";
export { readTexturePixelsRGBA8 } from "./packages/babylon-lite/src/texture/texture-pixel-readback.js";`,
            resolveDir: process.cwd(),
        },
        bundle: true,
        format: "iife",
        globalName: "neuralApi",
        write: false,
    });
    script = bundle.outputFiles[0]!.text;
});

test.beforeEach(async ({ page }) => {
    const url = `http://localhost:${process.env.LAB_TEST_PORT ?? "5179"}/__neural_texture_test__`;
    await page.route(url, (route) =>
        route.fulfill({
            contentType: "text/html",
            body: '<!doctype html><style>canvas{width:64px;height:64px;}</style><canvas width="64" height="64"></canvas>',
        })
    );
    await page.goto(url);
    await page.addScriptTag({ content: script });
});

for (const version of [1, 2]) {
    test(`neural compute decodes legacy v${version} latent data and positional encoding`, async ({ page }) => {
        const pixels = await page.evaluate(async (version) => {
            const { createNeuralTextures, validateNeuralTexture, readTexturePixelsRGBA8 } = (globalThis as typeof globalThis & { neuralApi: NeuralApi }).neuralApi;
            const outputs = version === 1 ? 9 : 4;
            const definition = validateNeuralTexture({
                version: 1,
                codec: `babylon-ntc-v${version}`,
                resolution: [4, 4],
                hiResolution: [1, 1],
                loResolution: [1, 1],
                latentChannels: 8,
                latentTextures: [0, 1, 2, 3].map((index) => ({ index })),
                weights: { bufferView: 0, componentType: 5126, count: 1856 + 33 * outputs },
                network: { inputs: 24, hidden: [32, 32], outputs, activation: "relu", positionalEncoding: { frequencies: [1, 2], scale: "hiResolution" } },
                outputs: { baseColor: version === 1 ? [0, 1, 2, 3] : [0, 4] },
                replacedSlots: ["baseColorTexture"],
            })!;
            const weights = new Float32Array(definition.weights.count!);
            weights[0] = 1;
            weights[16 * 32 + 1] = 1;
            const second = 24 * 32 + 32;
            weights[second] = weights[second + 33] = 1;
            const third = second + 32 * 32 + 32;
            weights[third] = weights[third + outputs + 1] = 1;
            weights[third + 32 * outputs + 2] = 0.75;
            weights[third + 32 * outputs + 3] = 1;
            const adapter = await navigator.gpu.requestAdapter();
            if (!adapter) {
                throw new Error("Expected WebGPU adapter");
            }
            const device = await adapter.requestDevice();
            const engine = { _device: device } as EngineContext;
            const image = new ImageData(new Uint8ClampedArray([64, 128, 192, 255]), 1, 1);
            const bitmaps = await Promise.all(definition.latentTextures.map(() => createImageBitmap(image, { premultiplyAlpha: "none", colorSpaceConversion: "none" })));
            try {
                const material = await createNeuralTextures(engine, definition, new DataView(weights.buffer), bitmaps);
                return Array.from((await readTexturePixelsRGBA8(engine, material.baseColorTexture!)).pixels);
            } finally {
                bitmaps.forEach((bitmap) => bitmap.close());
                device.destroy();
            }
        }, version);
        for (let y = 0; y < 4; y++) {
            for (let x = 0; x < 4; x++) {
                const expected = [64, Math.round(Math.max(0, Math.sin(((x + 0.5) / 4) * Math.PI * 2)) * 255), 191, 255];
                for (let channel = 0; channel < 4; channel++) {
                    expect(Math.abs(pixels[(y * 4 + x) * 4 + channel]! - expected[channel]!)).toBeLessThanOrEqual(1);
                }
            }
        }
    });
}

for (const decodeInShader of [false, true]) {
    test(`recovers rendered neural textures after device loss (${decodeInShader ? "runtime" : "bake"})`, async ({ page }) => {
        test.setTimeout(90_000);
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const glb = await fetchFixture("synth_const", "case.glb", fixtureHashes("synth_const")["case.glb"]);
        const moduleUrl = `/@fs/${resolve("packages", "babylon-lite", "src", "index.ts").replaceAll("\\", "/")}`;
        const result = await page.evaluate(
            async ({ glb, decodeInShader, moduleUrl }) => {
                const api: typeof Lite = await import(moduleUrl);
                const engine = await api.createEngine(document.querySelector("canvas")!);
                const scene = api.createSceneContext(engine);
                const gpuErrors: string[] = [];
                const listen = (device: GPUDevice): void => {
                    device.addEventListener("uncapturederror", (event) => gpuErrors.push(event.error.message));
                };
                listen(engine._device);
                let recovery: Lite.DeviceLostRecoveryHandle | undefined;
                const recovered = new Promise<void>((resolve, reject) => {
                    recovery = api.enableDeviceLostSceneRecovery(engine, { onRecovered: resolve, onRecoveryFailed: reject });
                });
                try {
                    api.setGltfNeuralTextureOptions(engine, { decodeInShader, runtimeFilter: "trilinear", lodBias: -100 });
                    const buffer = Uint8Array.from(atob(glb), (c) => c.charCodeAt(0));
                    api.addToScene(scene, await api.loadGltf(engine, buffer.buffer));
                    scene.clearColor = { r: 0, g: 0, b: 1, a: 1 };
                    api.addToScene(scene, api.createHemisphericLight([0, 0, 1], 1));
                    const camera = api.createDefaultCamera(scene);
                    camera.alpha = Math.PI / 2;
                    camera.beta = Math.PI / 2;
                    await api.registerScene(scene);
                    await api.startEngine(engine);
                    const before = await api.captureScreenshot(engine);
                    const device = engine._device;
                    api.forceWebGpuDeviceLossForTesting(engine);
                    await recovered;
                    listen(engine._device);
                    const after = await api.captureScreenshot(engine);
                    const center = 4 * ((before.height >> 1) * before.width + (before.width >> 1));
                    const color = before.data.slice(center, center + 3);
                    return {
                        matches: color.every((value, index) => Math.abs(value - after.data[center + index]!) <= 1),
                        replacedDevice: device !== engine._device,
                        center: [...color],
                        background: [...before.data.slice(0, 3)],
                        gpuErrors,
                    };
                } finally {
                    recovery?.disable();
                    api.disposeScene(scene);
                    api.disposeEngine(engine);
                }
            },
            { glb, decodeInShader, moduleUrl }
        );
        expect(result.center).not.toEqual(result.background);
        expect(result.replacedDevice).toBe(true);
        expect(result.matches).toBe(true);
        expect(result.gpuErrors).toEqual([]);
        expect(errors).toEqual([]);
    });
}

test("rejects oversized bake and runtime layouts before GPU texture allocation", async ({ page }) => {
    const result = await page.evaluate(async () => {
        const { createNeuralTextures, validateNeuralTexture } = (globalThis as typeof globalThis & { neuralApi: NeuralApi }).neuralApi;
        const layers = [
            { in: 333, inStride: 336, out: 64 },
            { in: 64, inStride: 64, out: 64 },
            { in: 64, inStride: 64, out: 4 },
        ];
        const byteLength = 2 * layers.reduce((bytes, layer) => bytes + (layer.inStride + 1) * layer.out, 0);
        const definition = validateNeuralTexture({
            version: 1,
            codec: "babylon-ntc-v4",
            resolution: [32, 32],
            mipCount: 6,
            levels: 2,
            grids: [
                { bits: 4, channels: 64, resolution: [8, 8], sampling: "concat2x2", textures: Array.from({ length: 8 }, (_, i) => i) },
                { bits: 4, channels: 64, resolution: [4, 4], sampling: "bilinear", textures: Array.from({ length: 8 }, (_, i) => i + 8) },
            ],
            latentTextures: Array.from({ length: 16 }, (_, index) => ({ index })),
            network: {
                inputs: 333,
                hidden: [64, 64],
                outputs: 4,
                activation: "hardgelu",
                inputLayout: ["grid0", "grid1", "posenc", "lod"],
                positionalEncoding: { type: "triangle", periods: [8, 4, 2] },
                weightFormat: "float16",
                layers,
            },
            channels: [0, 1, 2, 3].map((net) => ({ net, activation: "none" })),
            outputs: { baseColor: [0, 4] },
            replacedSlots: ["baseColorTexture"],
            weights: { bufferView: 0, byteLength },
        })!;
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
            throw new Error("Expected WebGPU adapter");
        }
        const maxSampledTexturesPerShaderStage = 16;
        const device = await adapter.requestDevice({ requiredLimits: { maxSampledTexturesPerShaderStage } });
        const engine = { _device: device } as EngineContext;
        const original = device.createTexture.bind(device);
        let allocations = 0;
        device.createTexture = (descriptor) => {
            allocations++;
            return original(descriptor);
        };
        const bitmaps = await Promise.all(definition.latentTextures.map((_, i) => createImageBitmap(new ImageData(i < 8 ? 10 : 5, i < 8 ? 8 : 4))));
        const errors: string[] = [];
        try {
            for (const decodeInShader of [false, true]) {
                try {
                    await createNeuralTextures(engine, definition, new DataView(new ArrayBuffer(byteLength)), bitmaps, { decodeInShader });
                } catch (error) {
                    errors.push(String(error));
                }
            }
            return { allocations, errors };
        } finally {
            bitmaps.forEach((bitmap) => bitmap.close());
            device.destroy();
        }
    });
    expect(result.allocations).toBe(0);
    expect(result.errors).toEqual([expect.stringContaining("bake: needs at least 17 sampled textures"), expect.stringContaining("runtime: needs at least 19 sampled textures")]);
});

test("integral trilinear LOD matches the original two-mip blend at both clamp endpoints", async ({ page }) => {
    const glb = Buffer.from(await fetchFixture("synth_const", "case.glb", fixtureHashes("synth_const")["case.glb"]), "base64");
    const jsonSize = glb.readUInt32LE(12);
    const json = JSON.parse(glb.toString("utf8", 20, 20 + jsonSize));
    const def = validateNeuralTexture(json.materials[0].extensions.BABYLON_materials_neural_texture)!;
    const shader = `
const ntSize=vec2i(${def.resolution.join(",")});
alias NtResult=array<f32,${def.channels.length}>;
fn ntMipSize(m:i32)->vec2i{return max(vec2i(1),ntSize>>vec2u(u32(m)));}
fn ntDecode(p:vec2i,m:i32)->NtResult {
var result:NtResult;
result[0]=f32(m*7+p.x-p.y)*0.01;
return result;
}
${neuralFilterWgsl(def, { runtimeFilter: "trilinear" })}
@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
return vec4f(f32(i&1u)*4.0-1.0,f32(i>>1u)*4.0-1.0,0.0,1.0);
}
@fragment fn fs(@builtin(position) p:vec4f)->@location(0) f32 {
let uv=vec2f(select(0.25, p.x*4.0, p.x>=2.0),0.25);
let lod=clamp(log2(max(length(dpdx(uv)*vec2f(ntSize)),0.000001)),0.0,${def.mipCount - 1}.0);
let mip=i32(floor(lod));
let expected=ntMix(ntBilinear(uv,mip),ntBilinear(uv,min(mip+1,${def.mipCount - 1})),fract(lod));
return 1.0+abs(ntSample(uv,p.xy)[0]-expected[0]);
}`;
    const pixels = await page.evaluate(async (code) => {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
            throw new Error("Expected WebGPU adapter");
        }
        const device = await adapter.requestDevice();
        try {
            const module = device.createShaderModule({ code });
            const pipeline = await device.createRenderPipelineAsync({
                layout: "auto",
                vertex: { module, entryPoint: "vs" },
                fragment: { module, entryPoint: "fs", targets: [{ format: "r32float" }] },
            });
            const target = device.createTexture({ size: [4, 2], format: "r32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
            const buffer = device.createBuffer({ size: 512, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: "clear", storeOp: "store" }] });
            pass.setPipeline(pipeline);
            pass.draw(3);
            pass.end();
            encoder.copyTextureToBuffer({ texture: target }, { buffer, bytesPerRow: 256 }, [4, 2]);
            device.queue.submit([encoder.finish()]);
            await buffer.mapAsync(GPUMapMode.READ);
            return Array.from(new Float32Array(buffer.getMappedRange(), 0, 4));
        } finally {
            device.destroy();
        }
    }, shader);
    expect(pixels).toEqual([1, 1, 1, 1]);
});

for (const name of ["synth_const", "synth_xs2b"]) {
    test(`neural compute decodes ${name} against the CLI reference at two pyramid levels`, async ({ page }) => {
        const sha256 = fixtureHashes(name);
        const [glb, reference] = await Promise.all([
            fetchFixture(name, "case.glb", sha256["case.glb"]),
            Promise.all([2, 4].map(async (mip): Promise<[number, string]> => [mip, await fetchFixture(name, `ref_m${mip}.f32`, sha256[`ref_m${mip}.f32`])])),
        ]);
        const result = await page.evaluate(
            async ({ glb, reference }) => {
                const { createNeuralTextures, validateNeuralTexture, readTexturePixelsRGBA8 } = (globalThis as typeof globalThis & { neuralApi: NeuralApi }).neuralApi;
                const buffer = Uint8Array.from(atob(glb), (c) => c.charCodeAt(0));
                const jsonSize = new DataView(buffer.buffer).getUint32(12, true);
                const json = JSON.parse(new TextDecoder().decode(buffer.subarray(20, 20 + jsonSize)));
                const def = validateNeuralTexture(json.materials[0].extensions.BABYLON_materials_neural_texture)!;
                function view(index: number): DataView<ArrayBuffer> {
                    const { byteOffset, byteLength } = json.bufferViews[index];
                    return new DataView(buffer.buffer, 28 + jsonSize + (byteOffset ?? 0), byteLength);
                }
                const adapter = await navigator.gpu.requestAdapter();
                if (!adapter) {
                    throw new Error("Expected WebGPU adapter");
                }
                const device = await adapter.requestDevice();
                const engine = { _device: device } as EngineContext;
                const bitmaps = await Promise.all(
                    def.latentTextures.map(async ({ index }) => {
                        const image = json.images[json.textures[index].source];
                        const blob = new Blob([view(image.bufferView)], { type: image.mimeType });
                        return createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
                    })
                );
                try {
                    const material = await createNeuralTextures(engine, def, view(def.weights.bufferView), bitmaps, { bakeMips: "neural" });
                    const targets: [Texture2D | undefined, (nt: Float32Array, offset: number) => number[]][] = [
                        [material.baseColorTexture, (nt, offset) => def.outputs.baseColor!.map((i) => nt[offset + i]!)],
                        [
                            material.normalTexture,
                            (nt, offset) => {
                                const [x, y] = def.outputs.normal!.map((i) => nt[offset + i]!);
                                return [x!, y!, 0.5 + 0.5 * Math.sqrt(Math.max(0, 1 - (2 * x! - 1) ** 2 - (2 * y! - 1) ** 2)), 1];
                            },
                        ],
                        [material.ormTexture, (nt, offset) => (["occlusion", "roughness", "metallic"] as NeuralGroup[]).map((g) => nt[offset + def.outputs[g]![0]!]!).concat(1)],
                    ];
                    let maxError = 0;
                    let channelCount = 0;
                    for (const [mip, data] of reference) {
                        const raw = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
                        const expected = new Float32Array(raw.buffer);
                        for (const [texture, encode] of targets) {
                            if (!texture) {
                                continue;
                            }
                            const pixels = await readTexturePixelsRGBA8(engine, texture, { mipLevel: mip });
                            for (let i = 0; i < expected.length / def.channels.length; i++) {
                                const encoded = encode(expected, i * def.channels.length);
                                for (let c = 0; c < encoded.length; c++) {
                                    maxError = Math.max(maxError, Math.abs(pixels.pixels[i * 4 + c]! - Math.round(encoded[c]! * 255)));
                                    channelCount++;
                                }
                            }
                        }
                    }
                    return { maxError, channelCount };
                } finally {
                    for (const bitmap of bitmaps) {
                        bitmap.close();
                    }
                    device.destroy();
                }
            },
            { glb, reference }
        );
        expect(result.channelCount).toBeGreaterThan(0);
        expect(result.maxError).toBeLessThanOrEqual(1);
    });
}
