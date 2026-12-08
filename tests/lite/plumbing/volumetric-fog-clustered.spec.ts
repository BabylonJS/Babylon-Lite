import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;

for (const mode of ["standard", "gltf", "orthographic", "empty"] as const) {
    test(`clustered fog ${mode} matches brute-force point/spot scattering across tiles and batches`, async ({ page }) => {
        test.setTimeout(120_000);
        await page.goto("/");
        const result = await page.evaluate(
            async ({ entry, mode }) => {
                const lite = (await import(entry)) as typeof Lite;
                const engine = await lite.createEngine(new OffscreenCanvas(51, 33), { msaaSamples: 1 });
                const device = engine._device;
                const errors: string[] = [];
                device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
                const scene = lite.createSceneContext(engine);
                const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
                camera.nearPlane = 0.1;
                camera.farPlane = 8;
                if (mode === "orthographic") {
                    lite.enableOrthographicCamera(camera, { left: -1.5, right: 2, bottom: -1, top: 1.5 });
                }
                scene.camera = camera;
                const sun = lite.createDirectionalLight([0, -1, 0], 0.4);
                sun.diffuse = [0.3, 0.5, 0.1];
                if (mode !== "empty") {
                    lite.addToScene(scene, sun);
                }
                const container = lite.createClusteredLightContainer({ horizontalTiles: 7, verticalTiles: 5, zSlices: 11 });
                for (let i = 0; i < (mode === "empty" ? 0 : 46); i++) {
                    lite.createClusteredPointLight(container, {
                        position: [((i % 7) - 3) * 0.65, ((i % 3) - 1) * 0.45, 0.2 + Math.floor(i / 7) * 0.45],
                        diffuse: [i % 2 ? 0.1 : 1, 0.2, 0.5],
                        intensity: 0.02,
                        range: 0.8 + (i % 4) * 0.7,
                    });
                }
                for (let i = 0; i < (mode === "empty" ? 0 : 6); i++) {
                    lite.createClusteredSpotLight(container, {
                        position: [(i - 3) * 0.3, 0, 2.4],
                        direction: [0, 0, -1],
                        angle: Math.PI / 2,
                        diffuse: [0.2, 1, 0.4],
                        intensity: 0.03,
                        range: 3,
                    });
                }
                if (mode !== "empty") {
                    lite.createClusteredPointLight(container, { position: [100, 0, 100], diffuse: [1, 1, 1], intensity: 10000, range: 0 });
                }
                lite.addClusteredLightContainer(scene, container);
                const shared = scene._clusteredLightGpuState!;
                const fog = lite.enableVolumetricFog(scene, engine, {
                    density: 0.2,
                    maxDensity: 0.2,
                    maxDistance: 2.1,
                    tileSize: 17,
                    depthSlices: 4,
                    depthMapping: { kind: "linear" },
                    sun: mode === "empty" ? null : sun,
                    anisotropy: 0.4,
                    ambientRadiance: [0, 0, 0],
                });
                const options = { falloff: mode === "gltf" ? ("gltf" as const) : ("standard" as const), radianceScale: 1 };
                lite.enableVolumetricFogClusteredLights(fog, container, options);
                const output = device.createBuffer({ size: 24 * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
                const readback = device.createBuffer({ size: 24 * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                try {
                    await lite.registerScene(scene);
                    const shader = device.createShaderModule({
                        code: `@group(0)@binding(0)var image:texture_3d<f32>;
@group(0)@binding(1)var<storage,read_write> output:array<vec4f>;
@compute @workgroup_size(1)fn main(@builtin(global_invocation_id)id:vec3u){output[(id.z*2u+id.y)*3u+id.x]=textureLoad(image,vec3i(id),0);}`,
                    });
                    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
                    const capture = async () => {
                        lite.renderFrame(engine, 16);
                        const group = device.createBindGroup({
                            layout: pipeline.getBindGroupLayout(0),
                            entries: [
                                { binding: 0, resource: fog._gpu!.injected.view },
                                { binding: 1, resource: { buffer: output } },
                            ],
                        });
                        const encoder = device.createCommandEncoder();
                        const pass = encoder.beginComputePass();
                        pass.setPipeline(pipeline);
                        pass.setBindGroup(0, group);
                        pass.dispatchWorkgroups(3, 2, 4);
                        pass.end();
                        encoder.copyBufferToBuffer(output, 0, readback, 0, 24 * 16);
                        device.queue.submit([encoder.finish()]);
                        await readback.mapAsync(GPUMapMode.READ);
                        const values = Array.from(new Float32Array(readback.getMappedRange()));
                        readback.unmap();
                        return {
                            values,
                            storageScale: fog._radianceScale,
                            world: Array.from(camera.worldMatrix),
                            projection: Array.from(lite.getProjectionMatrix(camera, 51 / 33)),
                            gain: options.radianceScale,
                        };
                    };
                    const initial = await capture();
                    camera.position.x = 0.5;
                    if (container.pointLights[0]) {
                        container.pointLights[0].intensity = 0.04;
                    }
                    lite.markClusteredLightContainerDirty(container);
                    options.radianceScale = 0.5;
                    const moved = await capture();
                    const entries = fog._preparedInjection!.lighting!.bindGroupEntries();
                    return {
                        initial,
                        moved,
                        points: container.pointLights,
                        spots: container.spotLights,
                        errors,
                        shared: scene._clusteredLightGpuState === shared && entries.some((e) => "buffer" in e.resource! && e.resource.buffer === shared.paramsBuffer),
                    };
                } finally {
                    if (readback.mapState === "mapped") readback.unmap();
                    output.destroy();
                    readback.destroy();
                    lite.disposeScene(scene);
                    lite.disposeEngine(engine);
                }
            },
            { entry: ENTRY, mode }
        );
        expect(result.errors).toEqual([]);
        expect(result.shared).toBe(true);
        const phase = (cosine: number) => {
            const g = 0.4;
            return (0.1193662073189215 * (1 - g * g) * (1 + cosine * cosine)) / ((2 + g * g) * (1 + g * g - 2 * g * cosine) ** 1.5);
        };
        for (const [frameIndex, frame] of [result.initial, result.moved].entries()) {
            const world = frame.world,
                projection = frame.projection;
            for (let z = 0; z < 4; z++)
                for (let y = 0; y < 2; y++)
                    for (let x = 0; x < 3; x++) {
                        const uv = [((x + 0.5) * 17) / 51, ((y + 0.5) * 17) / 33];
                        const vx = (uv[0]! * 2 - 1 - (mode === "orthographic" ? projection[12]! : 0)) / projection[0]!;
                        const vy = (1 - uv[1]! * 2 - (mode === "orthographic" ? projection[13]! : 0)) / projection[5]!;
                        const vz = 0.1 + (z + 0.5) * 0.5;
                        const local = mode === "orthographic" ? [vx, vy, vz] : [vx * vz, vy * vz, vz];
                        const position = [0, 1, 2].map((c) => world[12 + c]! + world[c]! * local[0]! + world[4 + c]! * local[1]! + world[8 + c]! * local[2]!);
                        const ray = mode === "orthographic" ? [world[8]!, world[9]!, world[10]!] : position.map((value, c) => value - world[12 + c]!);
                        const length = Math.hypot(...ray);
                        for (let c = 0; c < 3; c++) ray[c] = ray[c]! / length;
                        const expected = [0.3, 0.5, 0.1].map((colour) => (mode === "empty" ? 0 : colour * 0.4 * phase(ray[1]!)));
                        const lights = [
                            ...result.points.map((light, i) => ({
                                ...light,
                                intensity: i === 0 && frameIndex === 0 ? 0.02 : light.intensity,
                                direction: null as number[] | null,
                                angle: 0,
                            })),
                            ...result.spots,
                        ];
                        for (const light of lights) {
                            const delta = light.position.map((value, c) => value - position[c]!);
                            const d2 = delta.reduce((sum, value) => sum + value * value, 0);
                            const distance = Math.sqrt(d2);
                            if (light.range <= 0 || distance >= light.range || light.intensity <= 0) continue;
                            let attenuation = mode === "gltf" ? (1 - (d2 / (light.range * light.range)) ** 2) ** 2 / Math.max(d2, 1e-7) : 1 - distance / light.range;
                            if (light.direction) {
                                const cd = -delta.reduce((sum, value, c) => sum + value * light.direction![c]!, 0) / Math.max(distance, 0.0001);
                                const cosHalf = Math.cos(light.angle / 2);
                                attenuation *= Math.min(1, Math.max(0, (cd - cosHalf) / Math.max(1 - cosHalf, 0.001))) ** 2;
                            }
                            const cosine = delta.reduce((sum, value, c) => sum + value * ray[c]!, 0) / Math.max(distance, 0.0001);
                            for (let c = 0; c < 3; c++) expected[c] = expected[c]! + light.diffuse[c]! * light.intensity * frame.gain * attenuation * phase(cosine);
                        }
                        const offset = ((z * 2 + y) * 3 + x) * 4;
                        for (let c = 0; c < 3; c++) {
                            const value = frame.values[offset + c]! / frame.storageScale;
                            expect(Number.isFinite(value)).toBe(true);
                            expect(Math.abs(value - expected[c]! * 0.2)).toBeLessThan(Math.max(expected[c]! * 0.2, 1e-4) * 0.015);
                        }
                        expect(frame.values[offset + 3]).toBeCloseTo(0.2, 3);
                    }
        }
    });
}
