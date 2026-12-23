import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;

// A 1 m layer of extinction 1.5 at y in [1.5, 2.5] over base extinction 0.01; the sun travels (0,-1,1)/sqrt(2).
// An orthographic camera at the origin looks along +z: froxel rows sit at y = +4, 0, -4.
const BASE = 0.01;
const LAYER = 1.5;
const EXTENT = 8;

/** Optical depth along the sun ray from the shadow box's upstream face to a point (box centred on the origin). */
function opticalDepth(y: number, z: number): number {
    const s = Math.SQRT1_2;
    const upstream = EXTENT + s * (z - y);
    let depth = 0;
    const steps = 4000;
    for (let i = 0; i < steps; i++) {
        const t = ((i + 0.5) * upstream) / steps;
        const py = y + s * t;
        depth += (BASE + (py > 1.5 && py < 2.5 ? LAYER : 0)) * (upstream / steps);
    }
    return depth;
}

test("self-shadowing attenuates the fog sun and the surfaces behind dense media", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(48, 48), { msaaSamples: 1 });
        const device = engine._device;
        const errors: string[] = [];
        device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        const scene = lite.createSceneContext(engine);
        const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.nearPlane = 0.5;
        camera.farPlane = 20;
        lite.enableOrthographicCamera(camera, { halfHeight: 6 });
        scene.camera = camera;
        const sun = lite.createDirectionalLight([0, -1, 1], 2);
        lite.addToScene(scene, sun);
        // A wall whose front face (z = 5) faces the camera and the sun.
        const wall = lite.createBox(engine, 20);
        wall.position.set(0, 0, 15);
        wall.material = lite.createPbrMaterial({ baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 });
        lite.addToScene(scene, wall);
        const fog = lite.enableVolumetricFog(scene, engine, {
            density: 0.01,
            maxDensity: 2,
            heightFalloff: 0,
            albedo: [1, 1, 1],
            ambientRadiance: [0, 0, 0],
            sun,
            anisotropy: 0,
            tileSize: 16,
            depthSlices: 8,
            maxDistance: 8,
            depthMapping: { kind: "linear" },
            densitySource: { shader: "fn fogDensityAt(p:vec3f)->f32{return fogBaseDensity(p)+select(0.0,1.5,p.y>1.5&&p.y<2.5);}" },
        });
        const rejected: string[] = [];
        for (const options of [{ resolution: 4 }, { extent: 0 }, { strength: 2 }]) {
            try {
                lite.enableVolumetricFogSelfShadowing(fog, options);
            } catch (error) {
                rejected.push((error as Error).message);
            }
        }
        const shadow = lite.enableVolumetricFogSelfShadowing(fog, { resolution: 64, extent: 8, surfaces: true });
        try {
            lite.enableVolumetricFogSunAttenuation(fog);
        } catch (error) {
            rejected.push((error as Error).message);
        }
        const output = device.createBuffer({ size: 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const readback = device.createBuffer({ size: 64, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        try {
            await lite.registerScene(scene);
            const probe = await device.createComputePipelineAsync({
                layout: "auto",
                compute: {
                    module: device.createShaderModule({
                        code: `@group(0)@binding(0)var volume:texture_3d<f32>;
@group(0)@binding(1)var image:texture_2d<f32>;
@group(0)@binding(2)var<storage,read_write> values:array<vec4f,4>;
@compute @workgroup_size(1)fn main(){
values[0]=textureLoad(volume,vec3i(1,0,2),0);values[1]=textureLoad(volume,vec3i(1,1,2),0);
values[2]=textureLoad(image,vec2i(24,8),0);values[3]=textureLoad(image,vec2i(24,24),0);
}`,
                    }),
                    entryPoint: "main",
                },
            });
            // Surfaces draw before the fog phase, so they see the shadow volume one frame late.
            const sample = async (frames = 2): Promise<number[]> => {
                for (let frame = 0; frame < frames; frame++) {
                    lite.renderFrame(engine, 16);
                }
                const encoder = device.createCommandEncoder();
                const pass = encoder.beginComputePass();
                pass.setPipeline(probe);
                pass.setBindGroup(
                    0,
                    device.createBindGroup({
                        layout: probe.getBindGroupLayout(0),
                        entries: [
                            { binding: 0, resource: fog._gpu!.injected.view },
                            { binding: 1, resource: fog._task._config.rt._colorTexture!.createView() },
                            { binding: 2, resource: { buffer: output } },
                        ],
                    })
                );
                pass.dispatchWorkgroups(1);
                pass.end();
                encoder.copyBufferToBuffer(output, 0, readback, 0, 64);
                device.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                const values = Array.from(new Float32Array(readback.getMappedRange()));
                readback.unmap();
                return values;
            };
            // The first frame's surfaces see the initial, fully transmissive volume instead of black.
            const first = await sample(1);
            const shadowed = await sample();
            shadow.strength = 0;
            const unshadowed = await sample();
            shadow.strength = 1;
            const restored = await sample();
            return { first, shadowed, unshadowed, restored, rejected, errors };
        } finally {
            if (readback.mapState === "mapped") {
                readback.unmap();
            }
            output.destroy();
            readback.destroy();
            lite.disposeScene(scene);
            lite.disposeEngine(engine);
        }
    }, ENTRY);
    expect(result.errors).toEqual([]);
    expect(result.rejected).toHaveLength(4);
    expect(result.rejected[3]).toContain("another light-transport feature");
    // Linear slices of 1 m over [0.5, 8.5]: slice 2 is centred at z = 3.
    for (const [index, y] of [
        [0, 4],
        [1, 0],
    ] as const) {
        const expected = Math.exp(-opticalDepth(y, 3));
        const ratio = result.shadowed[index * 4]! / result.unshadowed[index * 4]!;
        expect(ratio, `froxel row y=${y}`).toBeGreaterThan(expected * 0.9 - 0.01);
        expect(ratio, `froxel row y=${y}`).toBeLessThan(expected * 1.1 + 0.01);
        expect(result.restored[index * 4]).toBeCloseTo(result.shadowed[index * 4]!, 4);
    }
    expect(result.first[8]! / result.unshadowed[8]!).toBeGreaterThan(0.85);
    // The wall above the layer stays lit; below it the fog shadow darkens the surface.
    expect(result.shadowed[8]! / result.unshadowed[8]!).toBeGreaterThan(0.85);
    expect(result.shadowed[12]! / result.unshadowed[12]!).toBeLessThan(0.3);
});

test("ray styling treats fog self-shadowing as medium attenuation, not as a geometry shadow", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    const runs = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const results: { texel: number[]; errors: string[] }[] = [];
        for (const [rayIntensity, strength] of [
            [0.1, 1],
            [1, 1],
            [1, 0],
        ] as const) {
            const engine = await lite.createEngine(new OffscreenCanvas(48, 48), { msaaSamples: 1 });
            const device = engine._device;
            const errors: string[] = [];
            device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
            const scene = lite.createSceneContext(engine);
            const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
            camera.nearPlane = 0.5;
            camera.farPlane = 20;
            lite.enableOrthographicCamera(camera, { halfHeight: 6 });
            scene.camera = camera;
            const sun = lite.createDirectionalLight([0, -1, 1], 2);
            lite.addToScene(scene, sun);
            // A distant caster gives the fog a real shadow map without shadowing the sampled column.
            const caster = lite.createBox(engine, 0.5);
            caster.position.set(30, 30, -30);
            caster.material = lite.createPbrMaterial({});
            lite.addToScene(scene, caster);
            sun.shadowGenerator = lite.createPcfDirectionalShadowGenerator(engine, sun, { mapSize: 64, orthoMinZ: 0.1, orthoMaxZ: 80 });
            lite.setShadowTaskCasterMeshes(sun.shadowGenerator, [caster]);
            const fog = lite.enableVolumetricFog(scene, engine, {
                density: 0.01,
                maxDensity: 2,
                albedo: [1, 1, 1],
                ambientRadiance: [0, 0, 0],
                sun,
                anisotropy: 0,
                tileSize: 16,
                depthSlices: 8,
                maxDistance: 8,
                depthMapping: { kind: "linear" },
                temporalReprojection: true,
                temporalHistoryWeight: 0.5,
                densitySource: { shader: "fn fogDensityAt(p:vec3f)->f32{return fogBaseDensity(p)+select(0.0,1.5,p.y>1.5&&p.y<2.5);}" },
            });
            lite.enableVolumetricFogShadowControls(fog, { shadowDarkening: 0, shadowHardness: 0.75, shadowedRayIntensity: rayIntensity });
            lite.enableVolumetricFogSelfShadowing(fog, { resolution: 64, extent: 8, strength });
            const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            try {
                await lite.registerSceneWithShadowSupport(scene);
                for (let frame = 0; frame < 14; frame++) {
                    lite.renderFrame(engine, 16);
                }
                const probe = await device.createComputePipelineAsync({
                    layout: "auto",
                    compute: {
                        module: device.createShaderModule({
                            code: `@group(0)@binding(0)var volume:texture_3d<f32>;
@group(0)@binding(1)var<storage,read_write> value:vec4f;
@compute @workgroup_size(1)fn main(){value=textureLoad(volume,vec3i(1,1,7),0);}`,
                        }),
                        entryPoint: "main",
                    },
                });
                const encoder = device.createCommandEncoder();
                const pass = encoder.beginComputePass();
                pass.setPipeline(probe);
                pass.setBindGroup(
                    0,
                    device.createBindGroup({
                        layout: probe.getBindGroupLayout(0),
                        entries: [
                            { binding: 0, resource: fog._gpu!.integrated.view },
                            { binding: 1, resource: { buffer: output } },
                        ],
                    })
                );
                pass.dispatchWorkgroups(1);
                pass.end();
                encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
                device.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                results.push({ texel: Array.from(new Float32Array(readback.getMappedRange())), errors });
                readback.unmap();
            } finally {
                if (readback.mapState === "mapped") {
                    readback.unmap();
                }
                output.destroy();
                readback.destroy();
                lite.disposeScene(scene);
                lite.disposeEngine(engine);
            }
        }
        return results;
    }, ENTRY);
    const [marked, neutral, unshadowed] = runs;
    for (const run of runs) expect(run!.errors).toEqual([]);
    // Self-shadowing below the layer is strong, yet the marked style leaves it unchanged.
    expect(neutral!.texel[0]!).toBeLessThan(unshadowed!.texel[0]! * 0.5);
    expect(Math.abs(marked!.texel[0]! - neutral!.texel[0]!)).toBeLessThanOrEqual(neutral!.texel[0]! * 0.02 + 1e-5);
});
