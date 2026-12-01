import { resolve } from "node:path";
import { test, expect } from "../parity/parity-fixtures";
import type * as Lite from "../../../packages/babylon-lite/src/index";
import type * as Sampling from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-ray-distance-temporal";
import type * as FogShader from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-wgsl";
import type * as GridShader from "../../../packages/babylon-lite/src/render/volume/view-volume-grid-wgsl";
import { homogeneousImportanceOffset, rayDistanceTemporalJitter } from "../../../packages/babylon-lite/src/volumetric-fog/volumetric-fog-ray-distance-temporal";

const ENTRY = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src/index.ts").replace(/\\/g, "/")}`;
const SOURCE_ROOT = `/@fs/${resolve(__dirname, "../../../packages/babylon-lite/src").replace(/\\/g, "/")}`;

test("radial temporal GPU lighting samples follow the transmittance PDF on coherent perspective and orthographic rays", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async (root) => {
        const samplingModule = (await import(`${root}/volumetric-fog/volumetric-fog-ray-distance-temporal.ts`)) as typeof Sampling;
        const fogShader = (await import(`${root}/volumetric-fog/volumetric-fog-wgsl.ts`)) as typeof FogShader;
        const gridShader = (await import(`${root}/render/volume/view-volume-grid-wgsl.ts`)) as typeof GridShader;
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
            throw new Error("Lighting-sample validation requires a real WebGPU adapter.");
        }
        const device = await adapter.requestDevice();
        const errors: string[] = [];
        device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        const params = new Float32Array(fogShader.FOG_PARAMS_FLOAT_COUNT);
        params[52] = params[53] = 1;
        params[0] = params[5] = params[10] = params[15] = 1;
        params.set([37, 12, -18], 12);
        params.set([8, 6, 16, 4], 16);
        params.set([1, 13, Math.sqrt(3) / (4 / 3), Math.sqrt(3)], 20);
        params.set([32, 24, 20, 0], 44);
        const uniform = device.createBuffer({ size: params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        try {
            const sampling = samplingModule.createRayDistanceTemporalSampling();
            const shader = device.createShaderModule({
                code: `
${fogShader.fogParamsWgsl()}
${gridShader.buildViewVolumeDepthWgsl({ kind: "linear" })}
${fogShader.fogFroxelRayWgsl(sampling.injectionSampling)}
@group(0) @binding(1) var<storage,read_write> result:vec4f;
@compute @workgroup_size(1) fn main(){
let id=vec3u(3,2,8);
let uv=fogFroxelUv(id.xy);
let viewRay=fogRayView(uv);
let worldRay=fogWorldRay(viewRay);
let density=0.2;
${sampling.lightingSetup}
result=vec4f(lightingPosition,lightingDistance);
}`,
            });
            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
            const bindings = device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: uniform } },
                    { binding: 1, resource: { buffer: output } },
                ],
            });
            const observations: number[][] = [];
            for (const orthographic of [false, true]) {
                params[47] = orthographic ? 1 : 0;
                params[22] = orthographic ? 1 : Math.sqrt(3) / (4 / 3);
                params[23] = orthographic ? 0.5 : Math.sqrt(3);
                params[48] = orthographic ? -2 : 0;
                params[49] = orthographic ? -0.5 : 0;
                for (let phase = 0; phase < 7; phase++) {
                    params[35] = phase;
                    device.queue.writeBuffer(uniform, 0, params);
                    const encoder = device.createCommandEncoder();
                    const pass = encoder.beginComputePass();
                    pass.setPipeline(pipeline);
                    pass.setBindGroup(0, bindings);
                    pass.dispatchWorkgroups(1);
                    pass.end();
                    encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
                    device.queue.submit([encoder.finish()]);
                    await readback.mapAsync(GPUMapMode.READ);
                    observations.push(Array.from(new Float32Array(readback.getMappedRange())));
                    readback.unmap();
                }
            }
            return { observations, errors };
        } finally {
            if (readback.mapState === "mapped") {
                readback.unmap();
            }
            uniform.destroy();
            output.destroy();
            readback.destroy();
            device.destroy();
        }
    }, SOURCE_ROOT);
    expect(result.errors).toEqual([]);
    const hash = (seed: number): number => {
        let value = seed >>> 0;
        value = (value + (value << 10)) >>> 0;
        value = (value ^ (value >>> 6)) >>> 0;
        value = (value + (value << 3)) >>> 0;
        value = (value ^ (value >>> 11)) >>> 0;
        return (value + (value << 15)) >>> 0;
    };
    const random = (hash(3 ^ hash(2)) & 8388607) / 8388608;
    const normalize = (v: readonly number[]): number[] => {
        const length = Math.hypot(...v);
        return v.map((value) => value / length);
    };
    const uv = [3.5 / 8, 2.5 / 6];
    const ray = normalize([(uv[0]! * 2 - 1) / (Math.sqrt(3) / (4 / 3)), (1 - uv[1]! * 2) / Math.sqrt(3), 1]);
    const left = normalize([-ray[2]!, 0, ray[0]!]);
    const up = [-left[2]! * ray[1]!, left[2]! * ray[0]! - left[0]! * ray[2]!, left[0]! * ray[1]!];
    const spacing = (2 * ray[2]! ** 2) / (Math.sqrt(3) * 6);
    for (const orthographic of [false, true]) {
        for (let phase = 0; phase < 7; phase++) {
            const jitter = rayDistanceTemporalJitter(phase);
            const fraction = Math.fround(random + jitter[2]) % 1;
            const distance = 7 + homogeneousImportanceOffset(0.2, 0.75, fraction);
            const direction = orthographic ? [0, 0, 1] : normalize(ray.map((value, axis) => value + spacing * (left[axis]! * jitter[0] + up[axis]! * jitter[1])));
            const origin = orthographic ? [37 + (uv[0]! * 2 - 1 + 2) - (2 * jitter[0]) / 8, 12 + (1 - uv[1]! * 2 + 0.5) / 0.5 + (2 * jitter[1]) / (0.5 * 6), -18] : [37, 12, -18];
            const expected = [...origin.map((value, axis) => value + direction[axis]! * distance), distance];
            const actual = result.observations[(orthographic ? 7 : 0) + phase]!;
            actual.forEach((value, axis) => expect(value).toBeCloseTo(expected[axis]!, 4));
        }
    }
});

test("radial lighting jitter never moves the density lattice or changes homogeneous lighting", async ({ page }) => {
    await page.goto("/");
    const result = await page.evaluate(async (entry) => {
        const lite = (await import(entry)) as typeof Lite;
        const engine = await lite.createEngine(new OffscreenCanvas(48, 48), { msaaSamples: 1 });
        const scene = lite.createSceneContext(engine);
        scene.camera = lite.createFreeCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
        scene.camera.nearPlane = 1;
        scene.camera.farPlane = 20;
        const fog = lite.enableVolumetricFog(scene, engine, {
            density: 0.2,
            albedo: [1, 1, 1],
            ambientRadiance: [0.5, 0.5, 0.5],
            tileSize: 8,
            depthSlices: 16,
            maxDistance: 13,
            depthMapping: { kind: "linear" },
            rayDistanceSampling: true,
            temporalReprojection: true,
            temporalHistoryWeight: 0,
            densitySource: { shader: "fn fogDensityAt(p:vec3f)->f32{return select(0.0,0.2,p.x>0.1&&p.z>4.0&&p.z<10.0);}" },
        });
        const device = engine._device;
        const errors: string[] = [];
        device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
        let output: GPUBuffer | null = null,
            readback: GPUBuffer | null = null;
        try {
            await lite.registerScene(scene);
            const state = fog._gpu!;
            const count = state.grid.width * state.grid.height * state.grid.depth;
            const bytes = count * 16;
            output = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            readback = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            const shader = device.createShaderModule({
                code: `
@group(0) @binding(0) var volume:texture_3d<f32>;
@group(0) @binding(1) var<storage,read_write> values:array<vec4f>;
@compute @workgroup_size(4,4,4) fn main(@builtin(global_invocation_id) id:vec3u){
let size=textureDimensions(volume);
if(any(id>=size)){return;}
values[(id.z*size.y+id.y)*size.x+id.x]=textureLoad(volume,vec3i(id),0);
}`,
            });
            const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
            const bindings = device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: state.injected.view },
                    { binding: 1, resource: { buffer: output } },
                ],
            });
            const frames: number[][] = [];
            const phases: number[] = [];
            for (let frame = 0; frame < 14; frame++) {
                const encoder = device.createCommandEncoder();
                engine._currentEncoder = encoder;
                scene._update();
                fog._task.execute!();
                const pass = encoder.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, bindings);
                pass.dispatchWorkgroups(Math.ceil(state.grid.width / 4), Math.ceil(state.grid.height / 4), Math.ceil(state.grid.depth / 4));
                pass.end();
                encoder.copyBufferToBuffer(output, 0, readback, 0, bytes);
                device.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                frames.push(Array.from(new Float32Array(readback.getMappedRange())));
                readback.unmap();
                phases.push(state.paramsData[35]!);
            }
            return { frames, phases, errors };
        } finally {
            if (readback?.mapState === "mapped") {
                readback.unmap();
            }
            readback?.destroy();
            output?.destroy();
            lite.disposeScene(scene);
            lite.disposeEngine(engine);
        }
    }, ENTRY);
    expect(result.errors).toEqual([]);
    expect(result.phases).toEqual([0, 1, 2, 3, 4, 5, 6, 0, 1, 2, 3, 4, 5, 6]);
    for (const frame of result.frames) {
        expect(frame).toEqual(result.frames[0]);
        expect(frame.some((value) => value > 0)).toBe(true);
    }
});
