import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";
import { createDirectionalLight } from "../../../packages/babylon-lite/src/light/directional-light";
import type { VolumetricFog } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog";
import { enableVolumetricFogFarField } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-far-field";
import { FOG_PARAMS_FLOAT_COUNT, fogCompositeWgsl } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-wgsl";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;

interface FarCase {
    readonly name: string;
    readonly pitch: number;
    readonly cameraY: number;
    readonly orthographic: boolean;
    /** Axial view depth of the surface; 0 means a cleared sky pixel. */
    readonly viewZ: number;
    readonly medium: readonly [number, number, number, number];
    readonly maxOpacity: number;
    readonly skyDistance: number;
}

const NEAR = 0.5;
const VOLUME_END = 10;
const CAMERA_FAR = 1000;
const ALBEDO = [0.9, 0.7, 0.5] as const;
const AMBIENT = [0.2, 0.25, 0.3] as const;
const ANISOTROPY = 0.6;

function phase(g: number, cosTheta: number): number {
    const denominator = Math.max(1 + g * g - 2 * g * cosTheta, 0.0001);
    return (0.1193662073189215 * (1 - g * g) * (1 + cosTheta * cosTheta)) / ((2 + g * g) * denominator * Math.sqrt(denominator));
}

test("the far field continues the capped height fog analytically for surfaces and sky", async ({ page }) => {
    await page.goto("/");
    const cases: FarCase[] = [
        {
            name: "surface, looking up through the cap",
            pitch: 0.4,
            cameraY: -40,
            orthographic: false,
            viewZ: 60,
            medium: [0.04, 0, 0.08, 0.2],
            maxOpacity: 1,
            skyDistance: Infinity,
        },
        {
            name: "surface, looking down through the cap",
            pitch: -0.5,
            cameraY: 5,
            orthographic: false,
            viewZ: 50,
            medium: [0.05, 0, 0.2, 0.08],
            maxOpacity: 1,
            skyDistance: Infinity,
        },
        { name: "sky distance", pitch: 0.2, cameraY: 3, orthographic: false, viewZ: 0, medium: [0.03, 0, 0.05, 1], maxOpacity: 1, skyDistance: 300 },
        { name: "unbounded sky", pitch: 0.3, cameraY: 0, orthographic: false, viewZ: 0, medium: [0.03, 0, 0.05, 1], maxOpacity: 1, skyDistance: Infinity },
        { name: "capped opacity", pitch: 0, cameraY: 0, orthographic: false, viewZ: 0, medium: [0.02, 0, 0, 1], maxOpacity: 0.3, skyDistance: Infinity },
        { name: "orthographic", pitch: -0.3, cameraY: 4, orthographic: true, viewZ: 40, medium: [0.05, 0, 0.1, 0.5], maxOpacity: 1, skyDistance: Infinity },
        { name: "inside the volume", pitch: 0.1, cameraY: 0, orthographic: false, viewZ: 6, medium: [0.05, 0, 0.1, 0.5], maxOpacity: 1, skyDistance: Infinity },
    ];
    const sun = createDirectionalLight([0.3, -0.4, 0.8], 3);
    sun.diffuse = [1, 0.8, 0.6];
    const fog = {
        _task: { _disposed: false, scene: { _built: false } },
        _disposed: false,
        rayDistanceSampling: false,
        sun,
        sunRadianceScale: 1.5,
        ambientRadiance: [...AMBIENT],
    } as unknown as VolumetricFog;
    const far = enableVolumetricFogFarField(fog);
    const shader = fogCompositeWgsl(false, { kind: "linear" }, null, null, fog._farField!.shader);
    const parameters = cases.map((entry) => {
        far.maxOpacity = entry.maxOpacity;
        far.skyDistance = entry.skyDistance;
        const data = new Float32Array(FOG_PARAMS_FLOAT_COUNT);
        const c = Math.cos(entry.pitch);
        const s = Math.sin(entry.pitch);
        // Columns: right, up, forward (pitched about x), position.
        data.set([1, 0, 0, 0, 0, c, -s, 0, 0, s, c, 0, 0, entry.cameraY, 0, 1], 0);
        data.set([1, 1, 4, 1], 16);
        data.set([NEAR, VOLUME_END, 1, 1], 20);
        data.set(entry.medium, 24);
        data.set([...ALBEDO, ANISOTROPY], 28);
        data.set([1, 1, CAMERA_FAR, entry.orthographic ? 1 : 0], 44);
        data[52] = data[53] = 1;
        fog._farField!.write(data);
        return Array.from(data);
    });
    const values = await page.evaluate(
        async ({ shader, parameters, depths }) => {
            const adapter = await navigator.gpu.requestAdapter();
            const device = await adapter!.requestDevice();
            const params = device.createBuffer({ size: parameters[0]!.length * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            // Identity volume: no in-scattering and full transmittance up to the far field.
            const integrated = device.createTexture({ size: [1, 1, 4], dimension: "3d", format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
            device.queue.writeTexture(
                { texture: integrated },
                new Uint16Array([0, 0, 0, 0x3c00, 0, 0, 0, 0x3c00, 0, 0, 0, 0x3c00, 0, 0, 0, 0x3c00]),
                { bytesPerRow: 8, rowsPerImage: 1 },
                [1, 1, 4]
            );
            const depth = device.createTexture({ size: [1, 1], format: "depth32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
            const output = device.createTexture({ size: [1, 1], format: "rgba32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
            const readback = device.createBuffer({ size: 256, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            device.pushErrorScope("validation");
            const module = device.createShaderModule({ code: shader });
            const pipeline = await device.createRenderPipelineAsync({
                layout: "auto",
                vertex: { module, entryPoint: "vs" },
                fragment: { module, entryPoint: "fs", targets: [{ format: "rgba32float" }] },
            });
            const group = device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: params } },
                    { binding: 1, resource: depth.createView() },
                    { binding: 2, resource: integrated.createView() },
                    { binding: 3, resource: device.createSampler() },
                ],
            });
            const results: number[][] = [];
            for (let index = 0; index < parameters.length; index++) {
                device.queue.writeBuffer(params, 0, new Float32Array(parameters[index]!));
                const encoder = device.createCommandEncoder();
                encoder
                    .beginRenderPass({
                        colorAttachments: [],
                        depthStencilAttachment: { view: depth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: depths[index]! },
                    })
                    .end();
                const pass = encoder.beginRenderPass({ colorAttachments: [{ view: output.createView(), loadOp: "clear", storeOp: "store" }] });
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, group);
                pass.draw(3);
                pass.end();
                encoder.copyTextureToBuffer({ texture: output }, { buffer: readback, bytesPerRow: 256 }, [1, 1]);
                device.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                results.push(Array.from(new Float32Array(readback.getMappedRange(), 0, 4)));
                readback.unmap();
            }
            const error = await device.popErrorScope();
            device.destroy();
            if (error) {
                throw new Error(error.message);
            }
            return results;
        },
        {
            shader,
            parameters,
            depths: cases.map((entry) =>
                entry.viewZ === 0
                    ? 0
                    : entry.orthographic
                      ? (CAMERA_FAR - entry.viewZ) / (CAMERA_FAR - NEAR)
                      : (NEAR * (CAMERA_FAR - entry.viewZ)) / (entry.viewZ * (CAMERA_FAR - NEAR))
            ),
        }
    );
    const direction = [0.3, -0.4, 0.8];
    const length = Math.hypot(...direction);
    for (let index = 0; index < cases.length; index++) {
        const entry = cases[index]!;
        const value = values[index]!;
        // The single pixel's view ray is the camera forward axis, so ray distance equals view depth.
        const forward = [0, Math.sin(entry.pitch), Math.cos(entry.pitch)];
        const end = entry.viewZ === 0 ? Math.min(entry.skyDistance, 1e6) : entry.viewZ;
        const [density, height, falloff, cap] = entry.medium;
        let opticalDepth = 0;
        const steps = 200000;
        for (let step = 0; step < steps && end > VOLUME_END; step++) {
            const t = VOLUME_END + ((step + 0.5) * (end - VOLUME_END)) / steps;
            const y = entry.cameraY + forward[1]! * t;
            opticalDepth += Math.min(density * Math.exp(Math.max(-80, Math.min(80, -falloff * (y - height)))), cap) * ((end - VOLUME_END) / steps);
        }
        const opacity = Math.min(1 - Math.exp(-opticalDepth), entry.maxOpacity);
        const cosTheta = -(direction[0]! * forward[0]! + direction[1]! * forward[1]! + direction[2]! * forward[2]!) / length;
        const sunRadiance = [1, 0.8, 0.6].map((colour) => colour * 3 * 1.5);
        for (let channel = 0; channel < 3; channel++) {
            const expected = ALBEDO[channel]! * (AMBIENT[channel]! + sunRadiance[channel]! * phase(ANISOTROPY, cosTheta)) * opacity;
            expect(Math.abs(value[channel]! - expected), `${entry.name} channel ${channel}`).toBeLessThanOrEqual(Math.abs(expected) * 2e-3 + 1e-5);
        }
        expect(Math.abs(value[3]! - (1 - opacity)), `${entry.name} transmittance`).toBeLessThanOrEqual(2e-4);
    }
    expect(values[6]).toEqual([0, 0, 0, 1]);
    expect(values[4]![3]).toBeCloseTo(0.7, 5);
});

test("a short volume with a far field matches a long volume for opaque and fogged transparent surfaces", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    const runs = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const results: { center: number[]; errors: string[]; ordering: string }[] = [];
        for (const withFarField of [true, false]) {
            const engine = await lite.createEngine(new OffscreenCanvas(33, 33), { msaaSamples: 1 });
            const device = engine._device;
            const errors: string[] = [];
            device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
            const scene = lite.createSceneContext(engine);
            const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            try {
                const camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
                camera.nearPlane = 0.1;
                camera.farPlane = 100;
                camera.fov = Math.PI / 3;
                scene.camera = camera;
                const surface = (depth: number, color: [number, number, number], alpha: number, blended: boolean) => {
                    const mesh = lite.createBox(engine, 20);
                    mesh.position.set(0, 0, depth + 10);
                    const material = lite.createPbrMaterial({ baseColorFactor: [0, 0, 0, 1], metallicFactor: 0, roughnessFactor: 1, alpha, alphaBlend: blended });
                    lite.setPbrEmissive(material, color);
                    mesh.material = material;
                    lite.addToScene(scene, mesh);
                };
                surface(30, [0.1, 0.4, 0.2], 1, false);
                surface(20, [0.6, 0.1, 0.05], 0.4, true);
                const sun = lite.createDirectionalLight([0.2, -0.3, -1], 2);
                lite.addToScene(scene, sun);
                const fog = lite.enableVolumetricFog(scene, engine, {
                    density: 0.04,
                    maxDensity: 0.04,
                    albedo: [0.9, 0.8, 0.6],
                    ambientRadiance: [0.15, 0.2, 0.3],
                    sun,
                    anisotropy: 0.5,
                    tileSize: 1,
                    depthSlices: 256,
                    maxDistance: withFarField ? 8 : 40,
                    depthMapping: { kind: "linear" },
                    temporalReprojection: false,
                });
                let ordering = "";
                if (withFarField) {
                    lite.enableVolumetricFogFarField(fog);
                }
                lite.enableVolumetricFogTransparency(fog);
                try {
                    lite.enableVolumetricFogFarField(fog);
                } catch (error) {
                    ordering = (error as Error).message;
                }
                await lite.registerScene(scene);
                lite.renderFrame(engine, 16);
                const pipeline = await device.createComputePipelineAsync({
                    layout: "auto",
                    compute: {
                        module: device.createShaderModule({
                            code: `@group(0)@binding(0)var image:texture_2d<f32>;
@group(0)@binding(1)var<storage,read_write> result:vec4f;
@compute @workgroup_size(1)fn main(){result=textureLoad(image,vec2i(textureDimensions(image)/2u),0);}`,
                        }),
                        entryPoint: "main",
                    },
                });
                const encoder = device.createCommandEncoder();
                const pass = encoder.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(
                    0,
                    device.createBindGroup({
                        layout: pipeline.getBindGroupLayout(0),
                        entries: [
                            { binding: 0, resource: fog._task._config.rt._colorTexture!.createView() },
                            { binding: 1, resource: { buffer: output } },
                        ],
                    })
                );
                pass.dispatchWorkgroups(1);
                pass.end();
                encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
                device.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                results.push({ center: Array.from(new Float32Array(readback.getMappedRange())), errors, ordering });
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
    const [far, long] = runs;
    expect(far!.errors).toEqual([]);
    expect(long!.errors).toEqual([]);
    expect(far!.ordering).toContain("before fog transparency");
    for (let channel = 0; channel < 3; channel++) {
        expect(long!.center[channel]!, `channel ${channel}`).toBeGreaterThan(0.05);
        expect(Math.abs(far!.center[channel]! - long!.center[channel]!), `channel ${channel}`).toBeLessThanOrEqual(long!.center[channel]! * 0.01);
    }
});
