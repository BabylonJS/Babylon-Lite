import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "esbuild";
import { resolve } from "node:path";
import type * as SsrFixture from "./fixtures/screen-space-reflections-webgpu.js";
import { ENVIRONMENT, PREFILTER_FACES, STRIPE_A, STRIPE_B, type SsrCompositeGpuCase, type SsrGpuCase } from "./fixtures/screen-space-reflections-webgpu.js";
import { BUILD_LIB_DIR, ensureLibBuilt } from "./bundler-harness.js";

declare global {
    interface Window {
        ssrNumericFixture: typeof SsrFixture;
    }
}

const ORIGIN = "http://127.0.0.1:37777";
let browser: Browser | undefined;
let page: Page;

beforeAll(async () => {
    ensureLibBuilt();
    const bundled = await build({
        entryPoints: [resolve(__dirname, "fixtures", "screen-space-reflections-webgpu.ts")],
        bundle: true,
        write: false,
        format: "iife",
        globalName: "ssrNumericFixture",
        platform: "browser",
        target: "esnext",
        plugins: [
            {
                name: "use-shipped-lite-modules",
                setup(builder) {
                    builder.onResolve({ filter: /packages\/babylon-lite\/src\// }, (args) => ({
                        path: resolve(BUILD_LIB_DIR, ...args.path.split("/src/")[1]!.split("/")),
                    }));
                },
            },
        ],
    });
    const code = bundled.outputFiles[0]!.text;
    browser = await chromium.launch({
        channel: process.env.CI ? undefined : "chrome",
        headless: true,
        args: [
            "--enable-unsafe-webgpu",
            ...(process.env.CI
                ? ["--enable-features=Vulkan", "--use-vulkan=swiftshader", "--use-angle=swiftshader", "--disable-vulkan-fallback-to-gl-for-testing", "--ignore-gpu-blocklist"]
                : []),
        ],
    });
    page = await browser.newPage();
    await page.route(`${ORIGIN}/**`, async (route) => {
        await route.fulfill(
            route.request().url().endsWith(".js")
                ? { contentType: "application/javascript", body: code }
                : { contentType: "text/html", body: "<!doctype html><title>SSR numeric GPU fixture</title>" }
        );
    });
    await page.goto(ORIGIN);
    await page.addScriptTag({ url: `${ORIGIN}/fixture.js` });
}, 120_000);

afterAll(async () => {
    await browser?.close();
});

async function run(options: SsrGpuCase) {
    return page.evaluate((config) => window.ssrNumericFixture.runSsrGpuCase(config), options);
}

describe("SSR actual WebGPU numerical output (non-visual)", () => {
    it.each([false, true])("finds a known planar hit and preserves HDR incident radiance (perspective=%s)", async (perspective) => {
        const result = await run({ perspective });
        expect(result.pixel.slice(0, 3)).toEqual([4, 2, 1]);
        expect(result.pixel[3]).toBeGreaterThan(0.95);
        expect(result.draws).toBeGreaterThan(1);
    });

    it.each([
        { empty: true },
        { backface: true },
        { roughness: 0.8 },
        { zeroNormal: true },
        { zeroF0: true },
        { maxSteps: 1 },
        { maxDistance: 0.5 },
        { disabled: true },
        { width: 1, height: 1 },
    ])("returns an explicit zero-confidence miss/rejection: %j", async (options) => {
        const result = await run(options);
        expect(result.pixel).toEqual([0, 0, 0, 0]);
    });

    it.each([
        { width: 33, height: 17, edgeHit: true },
        { width: 31, height: 15, edgeHit: true },
        { width: 5, height: 3, edgeHit: true, horizontal: true },
        { horizontal: true },
        { wallDepth: 2 },
        { vertical: true },
        { vertical: true, edgeHit: true },
        { reverse: true },
        { reverse: true, perspective: true },
        { reverse: true, edgeHit: true },
        { vertical: true, reverse: true },
        { stencilDepth: true },
        { halfInputs: true },
        { halfInputs: true, stencilDepth: true },
    ])("handles odd mip boundaries, constant-depth rays, and rays towards the camera: %j", async (options) => {
        const result = await run(options);
        expect(result.pixel.slice(0, 3)).toEqual([4, 2, 1]);
        expect(result.pixel[3]).toBeGreaterThan(0.9);
    });

    it.each([false, true])("traces at half resolution and upsamples a receiver's hit to the full input grid (reverse=%s)", async (reverse) => {
        const result = await run({ half: true, reverse });
        expect(result.size).toEqual([33, 17]);
        expect(result.pixel.slice(0, 3)).toEqual([4, 2, 1]);
        expect(result.pixel[3]).toBeGreaterThan(0.9);
    });

    it("does not trace pixels whose reflectance stays below minReflectance, and fades it in up to twice it", async () => {
        // The receiver's F0 is 0.04: well above a 0.01 threshold the hit is kept, below 0.5 it is not traced.
        expect((await run({ minReflectance: 0.01 })).pixel.slice(0, 3)).toEqual([4, 2, 1]);
        expect((await run({ minReflectance: 0.5 })).pixel).toEqual([0, 0, 0, 0]);
    });

    it("traces at a quarter resolution and upsamples a receiver's hit to the full input grid", async () => {
        const result = await run({ quarter: true });
        expect(result.size).toEqual([33, 17]);
        expect(result.pixel.slice(0, 3)).toEqual([4, 2, 1]);
        expect(result.pixel[3]).toBeGreaterThan(0.9);
    });

    it("keeps a half-resolution hit and the environment fallback through the upsample", async () => {
        expect((await run({ half: true, environment: true })).pixel).toEqual([4, 2, 1, 1]);
        // The normalized blend of equal texels may round by one half-float ulp.
        for (const options of [
            { half: true, empty: true },
            { half: true, roughness: 0.8 },
        ]) {
            const pixel = (await run({ environment: true, ...options })).pixel;
            [...ENVIRONMENT, 0].forEach((value, i) => expect(pixel[i]).toBeCloseTo(value, 3));
        }
        expect((await run({ half: true, environment: true, zeroF0: true })).pixel).toEqual([0, 0, 0, 0]);
    });

    it.each([{}, { environment: true }])("gives a pixel the tracer skips only the environment at half resolution, whatever its mirror neighbours hit: %j", async (options) => {
        // The measured receiver alone is rougher than maxRoughness; at full resolution it is not traced either.
        const expected = options.environment ? [...ENVIRONMENT, 0] : [0, 0, 0, 0];
        for (const half of [false, true]) {
            const pixel = (await run({ targetRoughness: 0.8, half, ...options })).pixel;
            expected.forEach((value, i) => expect(pixel[i]).toBeCloseTo(value, 3));
        }
    });

    it.each([{}, { environment: true }])("fades a pixel by its own roughness at half resolution as at full resolution, among mirror neighbours: %j", async (options) => {
        // Roughness 0.5 sits halfway through the default fade (0.4 to 0.6): the mirror hit keeps half its confidence, with or
        // without the roughness blur, whose filter blends the neighbours' unfaded hits before this pixel's fade.
        const environment = options.environment ? ENVIRONMENT : [0, 0, 0];
        const expected = [...[4, 2, 1].map((hit, i) => 0.5 * hit + 0.5 * environment[i]!), 0.5];
        for (const roughnessBlur of [0, 1]) {
            for (const half of [false, true]) {
                const pixel = (await run({ targetRoughness: 0.5, roughnessBlur, half, ...options })).pixel;
                expected.forEach((value, i) => expect(pixel[i]).toBeCloseTo(value, 1));
            }
        }
    });

    it("keeps a mirror pixel's full confidence among faded neighbours when the roughness blur blends them", async () => {
        // The neighbours sit halfway through the roughness fade; their unfaded hits are blended, so this mirror keeps confidence 1.
        for (const half of [false, true]) {
            const pixel = (await run({ roughness: 0.5, targetRoughness: 0, half })).pixel;
            [4, 2, 1, 1].forEach((value, i) => expect(pixel[i]).toBeCloseTo(value, 1));
        }
    });

    it("hits a steep plane entered behind its texel center with full confidence", async () => {
        const result = await run({ steepWall: true });
        expect(result.pixel).toEqual([4, 2, 1, 1]);
    });

    it.each([{ roughness: 0.35, roughnessBlur: 0, mipmapped: true }, { roughness: 0.05, mipmapped: true }, { roughness: 0.35 }])(
        "reads the exact hit texel when the roughness cone is narrower than a pixel, disabled, or the source has no mips: %j",
        async (options) => {
            const result = await run({ stripes: true, width: 65, ...options });
            expect([[...STRIPE_A], [...STRIPE_B]]).toContainEqual(result.pixel.slice(0, 3));
            expect(result.pixel[3]).toBeGreaterThan(0.9);
        }
    );

    it("pre-filters a rough hit through the source mips at its GGX cone, averaging one-pixel stripes", async () => {
        // Power-of-two columns: the standard mip chain takes one bilinear tap per texel, which aliases one-pixel stripes on NPOT levels.
        const result = await run({ stripes: true, width: 64, roughness: 0.35, mipmapped: true });
        const [r, g, b, confidence] = result.pixel as [number, number, number, number];
        // Mirror would return 4 or 1 in R and B; the cone footprint (σ ≈ 4 px) mixes neighbouring stripes.
        expect(r).toBeGreaterThan(1.75);
        expect(r).toBeLessThan(3.25);
        expect(b).toBeGreaterThan(1.75);
        expect(b).toBeLessThan(3.25);
        expect(g).toBeCloseTo(2, 1);
        expect(confidence).toBeGreaterThan(0.9);
        // Trace, 6 mip blits that downsample its radiance and spread together (64×17 → 7 levels), then the receiver filter.
        expect(result.draws).toBe(8);
    });

    it.each([{}, { roughnessBlur: 0 }])("falls back to the environment where confidence is missing, in both resolve paths: %j", async (options) => {
        for (const miss of [{ empty: true }, { roughness: 0.8 }, { maxDistance: 0.5 }]) {
            const result = await run({ environment: true, ...miss, ...options });
            expect(result.pixel).toEqual([...ENVIRONMENT, 0]);
        }
        expect((await run({ environment: true, ...options })).pixel).toEqual([4, 2, 1, 1]);
        // Pixels without a reflective surface get no environment either.
        expect((await run({ environment: true, zeroF0: true, ...options })).pixel).toEqual([0, 0, 0, 0]);
    });

    it("skips a long occluded span hierarchically instead of walking it texel by texel", async () => {
        // 56 occluder texels lie between the receiver and the wall; a texel-by-texel walk exhausts 32 steps.
        const result = await run({ occluder: true, width: 129, maxSteps: 32 });
        expect(result.pixel).toEqual([4, 2, 1, 1]);
    });
});

/** Karis' split-sum fit with the PBR energy compensation, the specular response the composite weights reflections by. */
function specularResponse(f0: number, nDotV: number, roughness: number): number {
    const r = [roughness * -1 + 1, roughness * -0.0275 + 0.0425, roughness * -0.572 + 1.04, roughness * 0.022 - 0.04];
    const a = Math.min(r[0]! * r[0]!, 2 ** (-9.28 * nDotV)) * r[0]! + r[1]!;
    const scale = -1.04 * a + r[2]!;
    const bias = 1.04 * a + r[3]!;
    return (f0 * scale + bias) * (1 + f0 * (1 / Math.max(scale + bias, 1e-3) - 1));
}

describe("SSR PBR composite actual WebGPU output (non-visual)", () => {
    const base = { color: [0.5, 0.4, 0.3], share: [0.2, 0.25, 0.5, 0.75], f0: 0.04, roughness: 0.3, angle: 0.6 } as const;
    const composite = (options: Partial<SsrCompositeGpuCase> & Pick<SsrCompositeGpuCase, "reflection">) =>
        page.evaluate((config) => window.ssrNumericFixture.runSsrCompositeGpuCase(config), { ...base, ...options });
    const weight = 0.75 * specularResponse(0.04, Math.cos(0.6), 0.3);

    it("replaces the confident share of the environment specular by the reflection, weighted by the specular response", async () => {
        const reflection = [1.5, 0.75, 0.25, 0.5] as const;
        const pixel = await composite({ reflection });
        base.color.forEach((color, i) => expect(pixel[i]).toBeCloseTo(color * (1 - base.share[i]! * 0.5) + weight * reflection[i]!, 2));
        expect(pixel[3]).toBe(1);
    });

    it("scales the replacement by its strength", async () => {
        const reflection = [1.5, 0.75, 0.25, 0.5] as const;
        const pixel = await composite({ reflection, strength: 0.4 });
        base.color.forEach((color, i) => expect(pixel[i]).toBeCloseTo(color * (1 - base.share[i]! * 0.5 * 0.4) + 0.4 * weight * reflection[i]!, 2));
    });

    it("replaces the whole environment specular when the reflections carry their own environment", async () => {
        const reflection = [1.5, 0.75, 0.25, 0.5] as const;
        const pixel = await composite({ reflection, environment: true });
        base.color.forEach((color, i) => expect(pixel[i]).toBeCloseTo(color * (1 - base.share[i]!) + weight * reflection[i]!, 2));
    });

    it("replaces a valid receiver's environment specular by a black environment fallback", async () => {
        const pixel = await composite({ reflection: [0, 0, 0, 0], environment: true });
        base.color.forEach((color, i) => expect(pixel[i]).toBeCloseTo(color * (1 - base.share[i]!), 3));
    });

    it.each([
        { reflection: [0, 0, 0, 0] },
        { reflection: [0, 0, 0, 0], environment: true, invalidReceiver: true },
        { reflection: [0, 0, 0, 0], environment: true, zeroNormal: true },
        { reflection: [0, 0, 0, 0], environment: true, f0: 0 },
        { reflection: [0, 0, 0, 0], environment: true, disabled: true },
        { reflection: [1.5, 0.75, 0.25, 1], share: [0.2, 0.25, 0.5, 0] },
        { reflection: [1.5, 0.75, 0.25, 1], environment: true, strength: 0 },
    ] as (Partial<SsrCompositeGpuCase> & Pick<SsrCompositeGpuCase, "reflection">)[])("keeps the color where nothing replaces its environment specular: %j", async (options) => {
        const pixel = await composite(options);
        base.color.forEach((color, i) => expect(pixel[i]).toBeCloseTo(color, 3));
    });
});

describe("prefilterCubeTexture actual WebGPU output (non-visual)", () => {
    it("copies a linear rgba16float source's mip 0 exactly and keeps every filtered mip oriented like it", async () => {
        const result = await page.evaluate(() => window.ssrNumericFixture.runPrefilterCubeCase(32, 2));
        expect(result.mips).toBe(6);
        expect(result.mip0Mismatches).toBe(0);
        // α ≈ 0.07 at mip 2: each face centre stays dominated by its own face's primary colour.
        result.centres.forEach((centre, face) => {
            PREFILTER_FACES[face]!.forEach((channel, i) => {
                if (channel) {
                    expect(centre[i]).toBeGreaterThan(1);
                } else {
                    expect(centre[i]).toBeLessThan(0.2);
                }
            });
        });
    });
});
