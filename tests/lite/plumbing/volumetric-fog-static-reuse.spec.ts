import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;

test("temporal fog reuses its converged volume until an input changes", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const counts = { inject: 0, composite: 0 };
        const beginCompute = GPUCommandEncoder.prototype.beginComputePass;
        const beginRender = GPUCommandEncoder.prototype.beginRenderPass;
        GPUCommandEncoder.prototype.beginComputePass = function (descriptor) {
            counts.inject += descriptor?.label === "volumetric-fog-inject" ? 1 : 0;
            return beginCompute.call(this, descriptor);
        };
        GPUCommandEncoder.prototype.beginRenderPass = function (descriptor) {
            counts.composite += descriptor.label === "volumetric-fog-composite" ? 1 : 0;
            return beginRender.call(this, descriptor);
        };
        const engine = await lite.createEngine(new OffscreenCanvas(32, 32), { msaaSamples: 1 });
        const scene = lite.createSceneContext(engine);
        const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.nearPlane = 1;
        camera.farPlane = 20;
        scene.camera = camera;
        let offset = 0;
        // Weight 0.5 decays superseded history below 1/256 in 8 frames, one full jitter cycle.
        const fog = lite.enableVolumetricFog(scene, engine, {
            density: 0.2,
            tileSize: 8,
            depthSlices: 8,
            maxDistance: 9,
            temporalReprojection: true,
            temporalHistoryWeight: 0.5,
            densitySource: {
                uniformFloatCount: 4,
                shader: `@group(0) @binding(2) var<uniform> value:vec4f;
fn fogDensityAt(p:vec3f)->f32{return 0.2+value.w;}`,
                writeUniforms(data) {
                    data.set([0, 0, 0, offset]);
                },
            },
        });
        try {
            await lite.registerScene(scene);
            const frames = async (count: number): Promise<{ inject: number; composite: number }> => {
                const before = { ...counts };
                for (let frame = 0; frame < count; frame++) {
                    const encoder = engine._device.createCommandEncoder();
                    engine._currentEncoder = encoder;
                    scene._update();
                    fog._task.execute!();
                    engine._device.queue.submit([encoder.finish()]);
                    await engine._device.queue.onSubmittedWorkDone();
                }
                return { inject: counts.inject - before.inject, composite: counts.composite - before.composite };
            };
            const converging = await frames(8);
            const converged = await frames(4);
            offset = 0.05;
            const densityChange = await frames(1);
            const reconverging = await frames(7);
            const reconverged = await frames(2);
            camera.position.x += 0.1;
            camera.target.x += 0.1;
            const cameraMove = await frames(1);
            await frames(8);
            fog.temporalHistoryWeight = 0;
            const unweighted = await frames(10);
            return { converging, converged, densityChange, reconverging, reconverged, cameraMove, unweighted };
        } finally {
            GPUCommandEncoder.prototype.beginComputePass = beginCompute;
            GPUCommandEncoder.prototype.beginRenderPass = beginRender;
            lite.disposeScene(scene);
            lite.disposeEngine(engine);
        }
    }, ENTRY);
    expect(result.converging).toEqual({ inject: 8, composite: 8 });
    expect(result.converged).toEqual({ inject: 0, composite: 4 });
    expect(result.densityChange).toEqual({ inject: 1, composite: 1 });
    expect(result.reconverging).toEqual({ inject: 7, composite: 7 });
    expect(result.reconverged).toEqual({ inject: 0, composite: 2 });
    expect(result.cameraMove).toEqual({ inject: 1, composite: 1 });
    expect(result.unweighted).toEqual({ inject: 10, composite: 10 });
});

test("reused fog volume follows a shadow map re-rendered for a moved caster", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        let injections = 0;
        const beginCompute = GPUCommandEncoder.prototype.beginComputePass;
        GPUCommandEncoder.prototype.beginComputePass = function (descriptor) {
            injections += descriptor?.label === "volumetric-fog-inject" ? 1 : 0;
            return beginCompute.call(this, descriptor);
        };
        const engine = await lite.createEngine(new OffscreenCanvas(33, 33), { msaaSamples: 1 });
        const device = engine._device;
        const errors: string[] = [];
        device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        const scene = lite.createSceneContext(engine);
        const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        camera.nearPlane = 0.1;
        camera.farPlane = 20;
        scene.camera = camera;
        const caster = lite.createBox(engine, 1.5);
        caster.position.set(1, 0, 4);
        caster.material = lite.createPbrMaterial({ baseColorFactor: [0.2, 0.2, 0.2, 1], metallicFactor: 0, roughnessFactor: 1 });
        lite.addToScene(scene, caster);
        // A spotlight map re-renders for a moved caster without a matrix (version) change.
        const spot = lite.createSpotLight([2, 0, 0], [-2, 0, 8], 1.2, 0, 20);
        spot.range = 20;
        spot.shadowGenerator = lite.createPcfSpotlightShadowGenerator(engine, spot, { mapSize: 64, near: 0.1, far: 20 });
        lite.setShadowTaskCasterMeshes(spot.shadowGenerator, [caster]);
        lite.addToScene(scene, spot);
        const fog = lite.enableVolumetricFog(scene, engine, {
            density: 0.15,
            maxDensity: 0.15,
            ambientRadiance: [0, 0, 0],
            tileSize: 33,
            depthSlices: 64,
            maxDistance: 10.1,
            depthMapping: { kind: "linear" },
        });
        lite.enableVolumetricFogLights(fog, [{ light: spot, shadows: true }]);
        const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        try {
            await lite.registerSceneWithShadowSupport(scene);
            const pipeline = await device.createComputePipelineAsync({
                layout: "auto",
                compute: {
                    module: device.createShaderModule({
                        code: `@group(0)@binding(0)var volume:texture_3d<f32>;
@group(0)@binding(1)var<storage,read_write> result:vec4f;
@compute @workgroup_size(1)fn main(){result=textureLoad(volume,vec3i(0,0,63),0);}`,
                    }),
                    entryPoint: "main",
                },
            });
            const capture = async (): Promise<{ injections: number; radiance: number }> => {
                const before = injections;
                lite.renderFrame(engine, 16);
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
                encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
                device.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                const radiance = new Float32Array(readback.getMappedRange())[0]!;
                readback.unmap();
                return { injections: injections - before, radiance };
            };
            for (let frame = 0; frame < 3; frame++) {
                await capture();
            }
            const reused = [await capture(), await capture()];
            caster.position.y = 5;
            const moved = await capture();
            const reusedAfterMove = await capture();
            return { reused, moved, reusedAfterMove, errors };
        } finally {
            GPUCommandEncoder.prototype.beginComputePass = beginCompute;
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
    expect(result.reused.map((frame) => frame.injections)).toEqual([0, 0]);
    expect(result.reused[1]!.radiance).toBe(result.reused[0]!.radiance);
    expect(result.moved.injections).toBe(1);
    expect(result.moved.radiance).toBeGreaterThan(result.reused[0]!.radiance * 1.05);
    expect(result.reusedAfterMove).toEqual({ injections: 0, radiance: result.moved.radiance });
});
