import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine.js";
import type { Texture2D } from "../../../packages/babylon-lite/src/texture/texture-2d.js";
import type { createNeuralTextures } from "../../../packages/babylon-lite/src/loader-gltf/neural-texture.js";
import type { NeuralGroup, validateNeuralTexture } from "../../../packages/babylon-lite/src/loader-gltf/neural-types.js";
import type { readTexturePixelsRGBA8 } from "../../../packages/babylon-lite/src/texture/texture-pixel-readback.js";

interface NeuralApi {
    createNeuralTextures: typeof createNeuralTextures;
    validateNeuralTexture: typeof validateNeuralTexture;
    readTexturePixelsRGBA8: typeof readTexturePixelsRGBA8;
}

let script: string;
const FIXTURE_BASE = "https://raw.githubusercontent.com/BabylonJS/Assets/cb42749e9749245a334f34d911e8efb4e47bae26/meshes/lite/neural-v4";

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

for (const version of [1, 2]) {
    test(`neural compute decodes legacy v${version} latent data and positional encoding`, async ({ page }) => {
        const url = "http://localhost/__neural_texture_test__";
        await page.route(url, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Legacy neural compute</title>" }));
        await page.goto(url);
        await page.addScriptTag({ content: script });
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

for (const name of ["synth_const", "synth_xs2b"]) {
    test(`neural compute decodes ${name} against the CLI reference at two pyramid levels`, async ({ page }) => {
        const { sha256 }: { sha256: Record<string, string> } = JSON.parse(readFileSync(resolve(__dirname, "../unit/fixtures/neural-v4", name, "meta.json"), "utf8"));
        const [glb, reference] = await Promise.all([
            fetchFixture(name, "case.glb", sha256["case.glb"]),
            Promise.all([2, 4].map(async (mip): Promise<[number, string]> => [mip, await fetchFixture(name, `ref_m${mip}.f32`, sha256[`ref_m${mip}.f32`])])),
        ]);
        const url = "http://localhost/__neural_texture_test__";
        await page.route(url, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Neural compute golden</title>" }));
        await page.goto(url);
        await page.addScriptTag({ content: script });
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
