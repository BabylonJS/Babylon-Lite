import { test, expect } from "../parity/parity-fixtures";
import { pcfReceiverPlaneAlgorithm as corrected } from "../../../packages/babylon-lite/src/shadow/pcf-receiver-plane-algorithm";
import { shadowAlgorithm } from "../../../packages/babylon-lite/src/shader/fragments/shadow-fragment-pcf";
import { shadowProjectionCode } from "../../../packages/babylon-lite/src/shader/fragments/shadow-algorithms";

test("receiver-plane PCF removes acne without losing occluders on sloped, grazing or curved receivers", async ({ page }) => {
    await page.goto("/");
    const values = await page.evaluate(
        async (helpers) => {
            const adapter = await navigator.gpu.requestAdapter();
            if (!adapter) {
                throw new Error("PCF receiver-plane validation requires a real WebGPU adapter.");
            }
            const device = await adapter.requestDevice();
            const errors: string[] = [];
            device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
            const shadow = device.createTexture({ size: [32, 32], format: "depth32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
            const target = device.createTexture({ size: [64, 64], format: "rgba32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
            const control = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            const readback = device.createBuffer({ size: 64 * 64 * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            const vertex = `struct Out{@builtin(position)position:vec4f,@location(0)uv:vec2f,};
@vertex fn vs(@builtin(vertex_index)id:u32)->Out{
let points=array<vec2f,3>(vec2f(-1.0,-1.0),vec2f(3.0,-1.0),vec2f(-1.0,3.0));
var out:Out;out.position=vec4f(points[id],0.0,1.0);out.uv=vec2f(points[id].x*0.5+0.5,0.5-points[id].y*0.5);return out;
}`;
            const receiver = `fn receiverDepth(uv:vec2f,shape:f32)->f32{
if(shape>1.5){
let p=uv-vec2f(0.5);
return 0.5+dot(p,vec2f(16.0,8.0))+select(0.0,4000.0,shape>2.5)*p.x*p.x;
}
return 0.3+select(dot(uv,vec2f(0.2,0.12)),0.0,shape>0.5);
}`;
            try {
                const fillModule = device.createShaderModule({
                    code: `${vertex}
${receiver}
@group(0)@binding(0)var<uniform> control:vec4f;
@fragment fn fs(@builtin(position)position:vec4f)->@builtin(frag_depth)f32{
if(control.w>1.5){return 0.4;}
let uv=position.xy/32.0;let depth=receiverDepth(uv,control.w);
let blocked=control.x>0.0&&all(uv>vec2f(0.3))&&all(uv<vec2f(0.7));
return depth-select(0.0,0.1,blocked);
}`,
                });
                const fill = await device.createRenderPipelineAsync({
                    layout: "auto",
                    vertex: { module: fillModule, entryPoint: "vs" },
                    fragment: { module: fillModule, entryPoint: "fs", targets: [] },
                    depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
                });
                const fillGroup = device.createBindGroup({ layout: fill.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: control } }] });
                const runs = [];
                for (const [variant, helper] of Object.entries(helpers)) {
                    const module = device.createShaderModule({
                        code: `${vertex}
${receiver}
@group(0)@binding(0)var shadowTex_0:texture_depth_2d;
@group(0)@binding(1)var shadowComp_0:sampler_comparison;
@group(0)@binding(2)var<uniform> control:vec4f;
${helper}
@fragment fn fs(input:Out)->@location(0)vec4f{
var uv=input.uv;if(control.y>0.5){uv=uv*1.6-vec2f(0.3);}if(control.z>0.5){uv=vec2f(0.5);}
if(control.w>1.5){uv=vec2f(0.5)+(uv-vec2f(0.5))*0.002;}
let depth=receiverDepth(uv,control.w);
let position=vec4f(uv.x*2.0-1.0,1.0-uv.y*2.0,depth,1.0);
let visibility=computeShadowPCF_0(position,depth,0.0,32.0,1.0/32.0);
return vec4f(vec3f(visibility),1.0);
}`,
                    });
                    const pipeline = await device.createRenderPipelineAsync({
                        layout: "auto",
                        vertex: { module, entryPoint: "vs" },
                        fragment: { module, entryPoint: "fs", targets: [{ format: "rgba32float" }] },
                    });
                    const group = device.createBindGroup({
                        layout: pipeline.getBindGroupLayout(0),
                        entries: [
                            { binding: 0, resource: shadow.createView() },
                            { binding: 1, resource: device.createSampler({ compare: "less", minFilter: "linear", magFilter: "linear" }) },
                            { binding: 2, resource: { buffer: control } },
                        ],
                    });
                    const scenarios = [
                        [0, 0, 0, 0],
                        [1, 0, 0, 0],
                        [0, 1, 0, 0],
                        [0, 0, 1, 0],
                        [0, 0, 0, 1],
                        [1, 0, 0, 2],
                        [1, 0, 0, 3],
                    ] as const;
                    for (const [blocked, edges, singular, shape] of scenarios) {
                        device.queue.writeBuffer(control, 0, new Float32Array([blocked, edges, singular, shape]));
                        const encoder = device.createCommandEncoder();
                        const depth = encoder.beginRenderPass({
                            colorAttachments: [],
                            depthStencilAttachment: { view: shadow.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 1 },
                        });
                        depth.setPipeline(fill);
                        depth.setBindGroup(0, fillGroup);
                        depth.draw(3);
                        depth.end();
                        const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: "clear", storeOp: "store" }] });
                        pass.setPipeline(pipeline);
                        pass.setBindGroup(0, group);
                        pass.draw(3);
                        pass.end();
                        encoder.copyTextureToBuffer({ texture: target }, { buffer: readback, bytesPerRow: 64 * 16 }, [64, 64]);
                        device.queue.submit([encoder.finish()]);
                        await readback.mapAsync(GPUMapMode.READ);
                        const pixels = Array.from(new Float32Array(readback.getMappedRange()));
                        readback.unmap();
                        runs.push({ variant, blocked, edges, singular, shape, pixels });
                    }
                }
                return { runs, errors };
            } finally {
                if (readback.mapState === "mapped") {
                    readback.unmap();
                }
                shadow.destroy();
                target.destroy();
                control.destroy();
                readback.destroy();
                device.destroy();
            }
        },
        {
            ordinary: shadowAlgorithm.shadowHelper("_0", shadowProjectionCode()),
            corrected: corrected.shadowHelper("_0", shadowProjectionCode()),
        }
    );
    expect(values.errors).toEqual([]);
    for (const run of values.runs) {
        expect(run.pixels.every(Number.isFinite), JSON.stringify({ ...run, pixels: undefined })).toBe(true);
        const pixel = (x: number, y: number) => run.pixels[(y * 64 + x) * 4]!;
        if (run.shape >= 2) {
            let maximum = 0;
            for (let index = 0; index < run.pixels.length; index += 4) {
                maximum = Math.max(maximum, run.pixels[index]!);
            }
            expect(maximum, `${run.variant}, grazing/curved shape ${run.shape}`).toBeLessThan(0.001);
        } else if (run.singular) {
            continue;
        }
        if (run.edges) {
            expect(pixel(0, 0)).toBe(1);
            expect(pixel(63, 63)).toBe(1);
        } else if (run.blocked) {
            expect(pixel(32, 32)).toBeLessThan(0.001);
        } else if (run.variant === "corrected") {
            for (let y = 12; y < 52; y++) {
                for (let x = 12; x < 52; x++) {
                    expect(pixel(x, y), `${x},${y}`).toBeGreaterThan(0.999);
                }
            }
        } else {
            expect(pixel(32, 32)).toBeLessThan(0.8);
        }
    }
});
