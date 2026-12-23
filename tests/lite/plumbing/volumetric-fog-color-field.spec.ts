import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;

// Integrated texels of two columns (left: world x < 0, right: x > 0) at the far slice, with and without a field.
for (const variant of ["axial", "radial", "shadow-controls"] as const) {
    test(`a colour field scales in-scattering per point without changing transmittance (${variant})`, async ({ page }) => {
        test.setTimeout(120_000);
        await page.goto("/");
        const result = await page.evaluate(
            async ({ entry, variant }) => {
                const lite = (await import(entry)) as typeof Lite;
                const render = async (field: boolean): Promise<{ texels: number[]; errors: string[] }> => {
                    const engine = await lite.createEngine(new OffscreenCanvas(32, 32), { msaaSamples: 1 });
                    const device = engine._device;
                    const errors: string[] = [];
                    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
                    const scene = lite.createSceneContext(engine);
                    const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
                    camera.nearPlane = 0.5;
                    camera.farPlane = 20;
                    scene.camera = camera;
                    const sun = lite.createDirectionalLight([0.3, -1, 0.4], 2);
                    lite.addToScene(scene, sun);
                    if (variant === "shadow-controls") {
                        const caster = lite.createBox(engine, 0.5);
                        caster.position.set(0, 3, 4);
                        caster.material = lite.createPbrMaterial({ baseColorFactor: [0.5, 0.5, 0.5, 1] });
                        lite.addToScene(scene, caster);
                        sun.shadowGenerator = lite.createPcfDirectionalShadowGenerator(engine, sun, { mapSize: 64, orthoMinZ: 0.1, orthoMaxZ: 30 });
                        lite.setShadowTaskCasterMeshes(sun.shadowGenerator, [caster]);
                    }
                    const fog = lite.enableVolumetricFog(scene, engine, {
                        density: 0.3,
                        maxDensity: 0.3,
                        albedo: [1, 1, 1],
                        ambientRadiance: [0.4, 0.4, 0.4],
                        sun,
                        anisotropy: 0.4,
                        tileSize: 8,
                        depthSlices: 8,
                        maxDistance: 9,
                        depthMapping: { kind: "linear" },
                        rayDistanceSampling: variant !== "axial",
                        temporalReprojection: true,
                        temporalHistoryWeight: 0.5,
                    });
                    if (variant === "shadow-controls") {
                        lite.enableVolumetricFogShadowControls(fog, { shadowDarkening: 0.5, shadowedRayIntensity: 0.5 });
                    } else {
                        lite.enableVolumetricFogLights(fog, [{ light: sun }]);
                    }
                    if (field) {
                        // The shadow-controls variant also exercises a uniform-backed field in its third bind group.
                        lite.enableVolumetricFogColorField(
                            fog,
                            variant === "shadow-controls"
                                ? {
                                      shader: "fn fogColorAt(p:vec3f)->vec3f{return select(fogColorUniforms[0].xyz,fogColorUniforms[1].xyz,p.x>0.0);}",
                                      uniformFloatCount: 8,
                                      writeUniforms(data) {
                                          data.set([1, 0.25, 0, 0, 0, 0.5, 2, 0]);
                                      },
                                  }
                                : { shader: "fn fogColorAt(p:vec3f)->vec3f{return select(vec3f(1.0,0.25,0.0),vec3f(0.0,0.5,2.0),p.x>0.0);}" }
                        );
                    }
                    let output: GPUBuffer | null = null;
                    let readback: GPUBuffer | null = null;
                    try {
                        await (variant === "shadow-controls" ? lite.registerSceneWithShadowSupport(scene) : lite.registerScene(scene));
                        for (let frame = 0; frame < 12; frame++) {
                            lite.renderFrame(engine, 16);
                        }
                        await device.queue.onSubmittedWorkDone();
                        const pipeline = await device.createComputePipelineAsync({
                            layout: "auto",
                            compute: {
                                module: device.createShaderModule({
                                    code: `@group(0)@binding(0)var volume:texture_3d<f32>;
@group(0)@binding(1)var<storage,read_write> values:array<vec4f,2>;
@compute @workgroup_size(1)fn main(){values[0]=textureLoad(volume,vec3i(0,2,7),0);values[1]=textureLoad(volume,vec3i(3,2,7),0);}`,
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
                        const texels = Array.from(new Float32Array(readback.getMappedRange()));
                        readback.unmap();
                        return { texels, errors };
                    } finally {
                        if (readback?.mapState === "mapped") {
                            readback.unmap();
                        }
                        readback?.destroy();
                        output?.destroy();
                        lite.disposeScene(scene);
                        lite.disposeEngine(engine);
                    }
                };
                return { plain: await render(false), coloured: await render(true) };
            },
            { entry: ENTRY, variant }
        );
        expect(result.plain.errors).toEqual([]);
        expect(result.coloured.errors).toEqual([]);
        const plain = result.plain.texels;
        const coloured = result.coloured.texels;
        // Left: (1, 0.25, 0). Right: (0, 0.5, 2) clamps to (0, 0.5, 1).
        const tints = [1, 0.25, 0, 0, 0.5, 1];
        for (let column = 0; column < 2; column++) {
            for (let channel = 0; channel < 3; channel++) {
                const reference = plain[column * 4 + channel]!;
                expect(reference, `column ${column} channel ${channel}`).toBeGreaterThan(0.01);
                const tint = tints[column * 3 + channel]!;
                expect(Math.abs(coloured[column * 4 + channel]! - reference * tint), `column ${column} channel ${channel}`).toBeLessThanOrEqual(reference * 0.002 + 1e-4);
            }
            // Extinction, and therefore transmittance or radial optical depth, is untouched.
            expect(coloured[column * 4 + 3]).toBe(plain[column * 4 + 3]);
        }
    });
}

test("changing a colour field re-integrates a reused volume without discarding temporal history", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        let injections = 0;
        const beginCompute = GPUCommandEncoder.prototype.beginComputePass;
        GPUCommandEncoder.prototype.beginComputePass = function (descriptor) {
            injections += descriptor?.label === "volumetric-fog-inject" ? 1 : 0;
            return beginCompute.call(this, descriptor);
        };
        const engine = await lite.createEngine(new OffscreenCanvas(32, 32), { msaaSamples: 1 });
        const scene = lite.createSceneContext(engine);
        const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.nearPlane = 1;
        camera.farPlane = 20;
        scene.camera = camera;
        const fog = lite.enableVolumetricFog(scene, engine, {
            density: 0.2,
            ambientRadiance: [0.5, 0.5, 0.5],
            tileSize: 8,
            depthSlices: 8,
            maxDistance: 9,
            temporalReprojection: true,
            temporalHistoryWeight: 0.5,
        });
        const colour = [1, 1, 1];
        lite.enableVolumetricFogColorField(fog, {
            shader: "fn fogColorAt(p:vec3f)->vec3f{return fogColorUniforms[0].xyz;}",
            uniformFloatCount: 4,
            writeUniforms(data) {
                data.set([colour[0]!, colour[1]!, colour[2]!, 0]);
            },
        });
        try {
            await lite.registerScene(scene);
            const frames = async (count: number): Promise<number> => {
                const before = injections;
                for (let frame = 0; frame < count; frame++) {
                    const encoder = engine._device.createCommandEncoder();
                    engine._currentEncoder = encoder;
                    scene._update();
                    fog._task.execute!();
                    engine._device.queue.submit([encoder.finish()]);
                    await engine._device.queue.onSubmittedWorkDone();
                }
                return injections - before;
            };
            const converging = await frames(8);
            const reused = await frames(3);
            colour[1] = 0.5;
            const recoloured = await frames(1);
            return { converging, reused, recoloured, historyValid: fog._gpu!.temporal!.state.paramsData[26], weight: fog._gpu!.temporal!.state.paramsData[25] };
        } finally {
            GPUCommandEncoder.prototype.beginComputePass = beginCompute;
            lite.disposeScene(scene);
            lite.disposeEngine(engine);
        }
    }, ENTRY);
    expect(result.converging).toBe(8);
    expect(result.reused).toBe(0);
    expect(result.recoloured).toBe(1);
    expect(result.historyValid).toBe(1);
    expect(result.weight).toBe(0.5);
});
