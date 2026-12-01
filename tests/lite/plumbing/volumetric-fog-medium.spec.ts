import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;

interface MediumCase {
    readonly variant: "axial" | "radial" | "shadow-controls" | "phase-weighted";
    readonly ambient: readonly [number, number, number];
    /** Pre-scaled irradiance harmonics (36 floats) installed after registration. */
    readonly harmonics?: readonly number[];
    readonly rotation?: number;
    readonly emission?: readonly [number, number, number];
    readonly tint?: readonly [number, number, number];
}

/** Far-slice integrated texels of two columns seen by an orthographic camera looking along +x. */
async function integrate(page: import("@playwright/test").Page, cases: readonly MediumCase[]): Promise<{ texels: number[]; errors: string[] }[]> {
    await page.goto("/");
    return page.evaluate(
        async ({ entry, cases }) => {
            const lite = (await import(entry)) as typeof Lite;
            const results: { texels: number[]; errors: string[] }[] = [];
            for (const options of cases) {
                const engine = await lite.createEngine(new OffscreenCanvas(32, 32), { msaaSamples: 1 });
                const device = engine._device;
                const errors: string[] = [];
                device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
                const scene = lite.createSceneContext(engine);
                const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
                camera.nearPlane = 0.5;
                camera.farPlane = 20;
                lite.enableOrthographicCamera(camera, { halfHeight: 1 });
                scene.camera = camera;
                const lit = options.variant !== "phase-weighted";
                const sun = lit ? lite.createDirectionalLight([0.3, -1, 0.4], 2) : null;
                if (sun) {
                    lite.addToScene(scene, sun);
                }
                if (sun && options.variant === "shadow-controls") {
                    const caster = lite.createBox(engine, 0.5);
                    caster.position.set(4, 3, 0);
                    caster.material = lite.createPbrMaterial({ baseColorFactor: [0.5, 0.5, 0.5, 1] });
                    lite.addToScene(scene, caster);
                    sun.shadowGenerator = lite.createPcfDirectionalShadowGenerator(engine, sun, { mapSize: 64, orthoMinZ: 0.1, orthoMaxZ: 30 });
                    lite.setShadowTaskCasterMeshes(sun.shadowGenerator, [caster]);
                }
                const fog = lite.enableVolumetricFog(scene, engine, {
                    density: 0.3,
                    maxDensity: 0.3,
                    albedo: [1, 1, 1],
                    ambientRadiance: [...options.ambient] as [number, number, number],
                    sun,
                    anisotropy: 0.5,
                    tileSize: 8,
                    depthSlices: 8,
                    maxDistance: 9,
                    depthMapping: { kind: "linear" },
                    rayDistanceSampling: options.variant === "radial",
                    temporalReprojection: true,
                    temporalHistoryWeight: 0.5,
                });
                if (sun && options.variant === "shadow-controls") {
                    lite.enableVolumetricFogShadowControls(fog, { shadowDarkening: 0.5, shadowedRayIntensity: 0.5 });
                } else if (sun) {
                    lite.enableVolumetricFogLights(fog, [{ light: sun }]);
                }
                if (options.tint) {
                    const tint = options.tint;
                    lite.enableVolumetricFogColorField(fog, { shader: `fn fogColorAt(p:vec3f)->vec3f{return vec3f(${tint.join(",")});}` });
                }
                if (options.harmonics) {
                    lite.enableVolumetricFogEnvironmentAmbient(fog);
                }
                if (options.emission) {
                    const emission = options.emission;
                    lite.enableVolumetricFogEmissionField(fog, {
                        shader: "fn fogEmissionAt(p:vec3f,extinction:f32)->vec3f{return fogEmissionUniforms[0].xyz*extinction;}",
                        uniformFloatCount: 4,
                        writeUniforms: (data) => data.set([...emission, 0]),
                    });
                }
                let output: GPUBuffer | null = null;
                let readback: GPUBuffer | null = null;
                try {
                    await (options.variant === "shadow-controls" ? lite.registerSceneWithShadowSupport(scene) : lite.registerScene(scene));
                    if (options.harmonics) {
                        // Only the harmonics are read by the fog; the scene has no environment-lit materials.
                        scene._envTextures = { sphericalHarmonics: new Float32Array(options.harmonics) } as never;
                        scene._environmentRotation = options.rotation ?? 0;
                    }
                    for (let frame = 0; frame < 14; frame++) {
                        lite.renderFrame(engine, 16);
                    }
                    await device.queue.onSubmittedWorkDone();
                    const pipeline = await device.createComputePipelineAsync({
                        layout: "auto",
                        compute: {
                            module: device.createShaderModule({
                                code: `@group(0)@binding(0)var volume:texture_3d<f32>;
@group(0)@binding(1)var<storage,read_write> values:array<vec4f,2>;
@compute @workgroup_size(1)fn main(){values[0]=textureLoad(volume,vec3i(0,1,7),0);values[1]=textureLoad(volume,vec3i(3,2,7),0);}`,
                            }),
                            entryPoint: "main",
                        },
                    });
                    output = device.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                    readback = device.createBuffer({ size: 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                    const encoder = device.createCommandEncoder();
                    const pass = encoder.beginComputePass();
                    pass.setPipeline(pipeline);
                    pass.setBindGroup(
                        0,
                        device.createBindGroup({
                            layout: pipeline.getBindGroupLayout(0),
                            entries: [
                                { binding: 0, resource: fog._gpu!.integrated.view },
                                { binding: 1, resource: { buffer: output } },
                            ],
                        })
                    );
                    pass.dispatchWorkgroups(1);
                    pass.end();
                    encoder.copyBufferToBuffer(output, 0, readback, 0, 32);
                    device.queue.submit([encoder.finish()]);
                    await readback.mapAsync(GPUMapMode.READ);
                    results.push({ texels: Array.from(new Float32Array(readback.getMappedRange())), errors });
                    readback.unmap();
                } finally {
                    if (readback?.mapState === "mapped") {
                        readback.unmap();
                    }
                    readback?.destroy();
                    output?.destroy();
                    lite.disposeScene(scene);
                    lite.disposeEngine(engine);
                }
            }
            return results;
        },
        { entry: ENTRY, cases }
    );
}

function expectSameTransfer(actual: { texels: number[]; errors: string[] }, reference: { texels: number[]; errors: string[] }): void {
    expect(actual.errors).toEqual([]);
    expect(reference.errors).toEqual([]);
    for (let column = 0; column < 2; column++) {
        for (let channel = 0; channel < 3; channel++) {
            const expected = reference.texels[column * 4 + channel]!;
            expect(expected, `column ${column} channel ${channel}`).toBeGreaterThan(0.01);
            expect(Math.abs(actual.texels[column * 4 + channel]! - expected), `column ${column} channel ${channel}`).toBeLessThanOrEqual(expected * 0.004 + 2e-4);
        }
        expect(actual.texels[column * 4 + 3]).toBe(reference.texels[column * 4 + 3]);
    }
}

// Environment radiance L(w) = a + b * w.axis has pre-scaled harmonics (a, 2b/3 on that axis). Convolved with the
// g = 0.5 phase it is a + k1 * b * d.axis along the view direction d, with k1 = 0.6 g (4 + g²) / (2 + g²).
const K1 = (0.6 * 0.5 * 4.25) / 2.25;
const A = [0.5, 0.3, 0.2] as const;
const B = [0.4, 0.2, 0] as const;

function harmonics(band: number): number[] {
    const values = new Array<number>(36).fill(0);
    for (let channel = 0; channel < 3; channel++) {
        values[channel] = A[channel]!;
        values[band * 4 + channel] = (2 / 3) * B[channel]!;
    }
    return values;
}

for (const variant of ["axial", "radial", "shadow-controls", "phase-weighted"] as const) {
    test(`environment ambient scatters phase-convolved scene radiance like an equal uniform ambient (${variant})`, async ({ page }) => {
        test.setTimeout(120_000);
        // The camera looks along +x. The phase-weighted case also rotates the environment by PI/2, which maps +x
        // to -z (as for PBR irradiance), so its radiance varies along z instead.
        const rotated = variant === "phase-weighted";
        const sign = rotated ? -1 : 1;
        const [environment, uniform] = await integrate(page, [
            { variant, ambient: [0, 0, 0], harmonics: harmonics(rotated ? 2 : 3), rotation: rotated ? Math.PI / 2 : 0 },
            { variant, ambient: [A[0] + sign * K1 * B[0], A[1] + sign * K1 * B[1], A[2] + sign * K1 * B[2]] },
        ]);
        expectSameTransfer(environment!, uniform!);
    });
}

test("emission adds untinted light while the colour field tints scattered environment light", async ({ page }) => {
    test.setTimeout(120_000);
    const emission = [0.6, 0.2, 0.1] as const;
    const tint = [0.25, 0.5, 1] as const;
    const environment = harmonics(3);
    const [composed, emitted, reference] = await integrate(page, [
        // Emission per unit length e * extinction matches an untinted ambient e with white albedo.
        { variant: "phase-weighted", ambient: [0, 0, 0], emission, tint, harmonics: environment },
        { variant: "phase-weighted", ambient: [0, 0, 0], emission },
        {
            variant: "phase-weighted",
            ambient: [emission[0] + tint[0] * (A[0] + K1 * B[0]), emission[1] + tint[1] * (A[1] + K1 * B[1]), emission[2] + tint[2] * (A[2] + K1 * B[2])],
        },
    ]);
    expectSameTransfer(composed!, reference!);
    expect(emitted!.errors).toEqual([]);
    for (let channel = 0; channel < 3; channel++) {
        expect(emitted!.texels[channel]! / emitted!.texels[0]!).toBeCloseTo(emission[channel]! / emission[0], 2);
    }
});
