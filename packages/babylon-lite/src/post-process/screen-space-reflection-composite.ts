import { getEffectiveAspectRatio, getProjectionMatrix } from "../camera/camera.js";
import type { EngineContext } from "../engine/engine.js";
import { BU, SS } from "../engine/gpu-flags.js";
import { buildRenderTarget, createRenderTarget, disposeRenderTarget, type RenderTarget } from "../engine/render-target.js";
import { F32 } from "../engine/typed-arrays.js";
import type { GeometryRendererTextureDescription } from "../frame-graph/geometry-renderer-task.js";
import { GEOMETRY_TEXTURE_DESCRIPTIONS, _geometryOutputWriters, type GeometryTextureDescription, type GeometryTextureType } from "../frame-graph/geometry-types.js";
import type { Task } from "../frame-graph/task.js";
import { PBR_HAS_SKYBOX, _registerPbrExt, type _PbrFragCtx } from "../material/pbr/pbr-flags.js";
import { _activePbrGeometryAttachments } from "../material/pbr/pbr-geometry-view.js";
import { invertMat4 } from "../math/invert-mat4.js";
import { packMat4IntoF32 } from "../math/pack-mat4-into-f32.js";
import type { SceneContext } from "../scene/scene-core.js";
import type { ShaderFragment } from "../shader/fragment-types.js";
import { wgsl, type WgslSource } from "../shader/wgsl.js";
import { _rightHanded } from "#coordinate-system";
import type { ScreenSpaceReflectionTask } from "./screen-space-reflections.js";

// Feature bits owned by lazily loaded PBR extensions (see pbr-flag-bits.ts).
const PBR_HAS_CLEARCOAT = 1 << 20;
const PBR_HAS_LIGHTMAP = 1 << 24;
const PBR_HAS_SHEEN_ALBEDO_SCALING = 1 << 30;
const PBR2_HAS_UNLIT = 1 << 8;
const PBR2_GEOMETRY_OUTPUT = 1 << 21;
const PBR2_HAS_SHADOW_ONLY = 1 << 30;
// Geometry texture type reserved for this output (see GeometryTextureType).
const ENVIRONMENT_SPECULAR = 12 as GeometryTextureType;

/** Configuration of {@link createScreenSpaceReflectionCompositeTask}. */
export interface ScreenSpaceReflectionCompositeTaskConfig {
    name?: string;
    /** Reflections to composite. Their normal and reflectivity inputs must describe the surfaces of `colorTexture`. */
    reflections: ScreenSpaceReflectionTask;
    /** Environment-specular output (`createEnvironmentSpecularTextureDescription`) of the geometry pass that wrote `colorTexture`. */
    specularTexture: RenderTarget;
    /** Linear real color of that geometry pass (its `targetTexture`). Defaults to the reflections' `sourceTexture`. */
    colorTexture?: RenderTarget;
    /** Share of the environment specular the reflections replace: 0 keeps the materials' IBL, 1 (default) replaces it
     *  wherever they are confident. Finite, nonnegative. */
    strength?: number;
}

/** Replaces the environment specular of PBR surfaces by screen-space reflections, in linear HDR. */
export interface ScreenSpaceReflectionCompositeTask extends Task {
    readonly reflections: ScreenSpaceReflectionTask;
    readonly specularTexture: RenderTarget;
    readonly colorTexture: RenderTarget;
    /** Linear HDR `rgba16float` composite, the size of `colorTexture`; tone-map it (e.g. `createImageProcessingTask`). */
    readonly outputTexture: RenderTarget;
    /** Mutable share of the environment specular the reflections replace (see the config). */
    strength: number;
}

/**
 * @internal PBR geometry passes requesting the environment-specular output keep their real color linear: the color before image
 * processing (exposure, tone mapping, display encoding, fog) is captured and restored after it. The output holds the share
 * of that color which is environment specular (`finalRadianceScaled`, an 8-bit ratio, exact to half a step of the color)
 * and the term's specular occlusion. Layered materials whose own terms rescale it out of reach (clearcoat), lightmapped,
 * unlit and skybox materials write zero and keep their image-based lighting; shadow catchers write zero and keep the tint
 * they set after image processing (their color is not restored); without IBL there is no such term and the occlusion is
 * one. The capture's id sorts last, after every other slot contribution.
 */
function environmentSpecularFragment(ctx: _PbrFragCtx): ShaderFragment | null {
    if ((ctx._features2 & PBR2_GEOMETRY_OUTPUT) === 0 || !_activePbrGeometryAttachments?.includes(ENVIRONMENT_SPECULAR)) {
        return null;
    }
    // A shadow catcher replaces its color by its tint after image processing: no linear color to restore over it.
    if (ctx._features2 & PBR2_HAS_SHADOW_ONLY) {
        return { _id: "~ssr-environment-specular", _fragmentSlots: { BC: wgsl`let ssrEnvironmentSpecular=vec4f(0);` } };
    }
    let share = "vec4f(0,0,0,1)";
    if ((ctx._features & (PBR_HAS_CLEARCOAT | PBR_HAS_LIGHTMAP | PBR_HAS_SKYBOX)) !== 0 || (ctx._features2 & PBR2_HAS_UNLIT) !== 0) {
        share = "vec4f(0)";
    } else if (ctx._hasIbl) {
        // Sheen's albedo scaling multiplies the base layer's terms, environment specular included.
        const scale = ctx._features & PBR_HAS_SHEEN_ALBEDO_SCALING ? "*sheenAlbedoScaling" : "";
        share = `vec4f(select(vec3f(0),saturate(finalRadianceScaled${scale}/color),color>vec3f(0)),seo*eho${scale})`;
    }
    return {
        _id: "~ssr-environment-specular",
        _fragmentSlots: {
            MF: wgsl`var ssrLinearColor=vec3f(0);`,
            NI: wgsl`ssrLinearColor=color;`,
            BC: wgsl`color=ssrLinearColor;
let ssrEnvironmentSpecular=${share};`,
        },
    };
}

/**
 * Create the attachment description of the PBR environment-specular geometry output, to list in a geometry renderer's
 * `textureDescriptions` (its texture is then `geometryEnvironmentSpecularTexture`). The first call installs the output's
 * support (descriptor, writer and PBR extension), so call it before creating that renderer. Unorm8 RGBA: the share of
 * the real color that is environment specular (rgb) and that term's specular occlusion (a). Requesting it makes the
 * pass's real PBR color linear (before exposure, tone mapping and fog); it supports PBR materials only. Feed it to
 * {@link createScreenSpaceReflectionCompositeTask}.
 */
export function createEnvironmentSpecularTextureDescription(): GeometryRendererTextureDescription {
    if (!_geometryOutputWriters[ENVIRONMENT_SPECULAR]) {
        const unsupported = (): never => {
            throw new Error("GeometryRendererTask: the environment-specular output supports PBR materials only.");
        };
        _geometryOutputWriters[ENVIRONMENT_SPECULAR] = {
            type: ENVIRONMENT_SPECULAR,
            field: (index) => wgsl`@location(${index}) f${index}: vec4<f32>,`,
            standardWrite: unsupported,
            pbrWrite: (index) => wgsl`out.f${index}=ssrEnvironmentSpecular;`,
            nodeWrite: unsupported,
        };
        const zero = { r: 0, g: 0, b: 0, a: 0 };
        (GEOMETRY_TEXTURE_DESCRIPTIONS as GeometryTextureDescription[])[ENVIRONMENT_SPECULAR] = { name: "EnvironmentSpecular", defaultFormat: "rgba8unorm", clearValue: zero };
        _registerPbrExt({ id: "ssr-environment-specular", phase: "fragment", frag: environmentSpecularFragment });
    }
    return { type: ENVIRONMENT_SPECULAR };
}

/**
 * @internal Composite of screen-space reflections into a linear PBR color. `E = share.rgb · color` is the environment
 * specular the material added; reflections replace it where they are confident (`a`), or wherever they carry their own
 * environment fallback, weighted by the specular response the material applied to its environment: the split-sum FGD
 * of F0, N·V and roughness (Karis' fit) with the PBR energy compensation `1 + F0·(1/(A + B) − 1)`, times the stored
 * specular occlusion `share.a`. `strength` scales the replacement. Pixels whose share is zero, and receivers the tracer
 * skips (invalid geometry, zero-length normal, zero F0), keep their color; a valid receiver's fallback replaces its environment specular even
 * when the environment is black there.
 */
export function screenSpaceReflectionCompositeWGSL(): WgslSource {
    // VIEW_NORMAL is Babylon.js-handed; the engine's internal projection/view space is always left-handed.
    const normal = _rightHanded ? "normal.xyz*vec3f(1,1,-1)" : "normal.xyz";
    return wgsl`struct SsrComposite{invProjection:mat4x4f,options:vec4f}
@group(0)@binding(0)var<uniform> composite:SsrComposite;
@group(0)@binding(1)var compositeColor:texture_2d<f32>;
@group(0)@binding(2)var compositeSpecular:texture_2d<f32>;
@group(0)@binding(3)var compositeNormals:texture_2d<f32>;
@group(0)@binding(4)var compositeReflectivity:texture_2d<f32>;
@group(0)@binding(5)var compositeReflections:texture_2d<f32>;
@vertex fn compositeVertex(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{
let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i];
return vec4f(p,0,1);
}
fn compositeFgd(f0:vec3f,nDotV:f32,roughness:f32)->vec3f{
let r=roughness*vec4f(-1,-0.0275,-0.572,0.022)+vec4f(1,0.0425,1.04,-0.04);
let a=min(r.x*r.x,exp2(-9.28*nDotV))*r.x+r.y;
let ab=vec2f(-1.04,1.04)*a+r.zw;
return (f0*ab.x+ab.y)*(1+f0*(1/max(ab.x+ab.y,1e-3)-1));
}
@fragment fn compositeFragment(@builtin(position)position:vec4f)->@location(0)vec4f{
let c=vec2i(position.xy);
let color=textureLoad(compositeColor,c,0);
let share=textureLoad(compositeSpecular,c,0);
let reflection=textureLoad(compositeReflections,c,0);
let environment=composite.options.y>0.5;
// Nothing to replace: no environment specular, zero strength, or a miss without an environment fallback.
if(share.a<=0||composite.options.z<=0||(!environment&&reflection.a<=0)){return color;}
let normal=textureLoad(compositeNormals,c,0);
let reflectivity=textureLoad(compositeReflectivity,c,0);
// Receivers the tracer skips (no valid geometry or normal, zero F0) carry no reflection, not even the environment: keep their IBL.
if(normal.a<=0.5||dot(normal.xyz,normal.xyz)<1e-12||max(max(reflectivity.r,reflectivity.g),reflectivity.b)<=0){return color;}
var incident=vec3f(0,0,1);
if(composite.options.x<0.5){
let ndc=position.xy/vec2f(textureDimensions(compositeColor))*2-1;
let h=composite.invProjection*vec4f(ndc.x,-ndc.y,1,1);
incident=normalize(h.xyz/h.w);
}
let n=normalize(${normal});
let weight=compositeFgd(reflectivity.rgb,saturate(dot(n,-incident)),saturate(1-reflectivity.a))*share.a;
let replaced=select(reflection.a,1.0,environment)*composite.options.z;
return vec4f(max(color.rgb*(1-share.rgb*replaced)+weight*reflection.rgb*composite.options.z,vec3f(0)),color.a);
}`;
}

function validateTarget(name: string, label: string, target: RenderTarget, formats: readonly string[]): void {
    const descriptor = target._descriptor;
    if (descriptor.samples !== 1 || !formats.includes(descriptor.format ?? "")) {
        throw new Error(`"${name}": ${label} must be a single-sample ${formats.join(" or ")} target.`);
    }
}

/**
 * Create the composite of screen-space reflections into PBR materials. The geometry pass that feeds the reflections must
 * list `createEnvironmentSpecularTextureDescription()` (PBR materials only), which also makes its real color linear (before
 * exposure, tone mapping and fog): this task replaces each material's environment specular by the reflections where
 * they hit, weighted by the material's specular response, and keeps it elsewhere. Leave the reflections' `environment`
 * unset when the materials have image-based lighting; with one, its fallback replaces their environment specular
 * everywhere it reflects. Add the task after the reflections and before image processing.
 */
export function createScreenSpaceReflectionCompositeTask(
    config: ScreenSpaceReflectionCompositeTaskConfig,
    engine: EngineContext,
    scene?: SceneContext
): ScreenSpaceReflectionCompositeTask {
    const name = config.name ?? "screen-space-reflection-composite";
    const reflections = config.reflections;
    const colorTexture = config.colorTexture ?? reflections.sourceTexture;
    const specularTexture = config.specularTexture;
    validateTarget(name, "colorTexture", colorTexture, ["rgba16float", "rgba32float"]);
    validateTarget(name, "specularTexture", specularTexture, ["rgba8unorm", "rgba16float", "rgba32float"]);
    const output = createRenderTarget({ lbl: name, format: "rgba16float", samples: 1, size: { width: 1, height: 1 } });
    const inputs = [colorTexture, specularTexture, reflections.normalTexture, reflections.reflectivityTexture, reflections.outputTexture];
    const bound: (GPUTexture | null)[] = [];
    const projectionData = new F32(16);
    const data = new F32(20);
    const attachment: GPURenderPassColorAttachment = { view: undefined!, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } };
    const pass: GPURenderPassDescriptor = { label: name, colorAttachments: [attachment] };
    let device: GPUDevice | null = null;
    let uniform: GPUBuffer | null = null;
    let layout: GPUBindGroupLayout | null = null;
    let pipeline: GPURenderPipeline | null = null;
    let group: GPUBindGroup | null = null;
    let projectionReady = false;

    function release(): void {
        uniform?.destroy();
        uniform = layout = pipeline = group = null;
        bound.length = 0;
        projectionReady = false;
        output._eager = false;
        disposeRenderTarget(output);
        device = null;
    }

    function prepare(): void {
        const width = colorTexture._width;
        const height = colorTexture._height;
        let rebind = !group;
        for (let i = 0; i < inputs.length; i++) {
            const input = inputs[i]!;
            if (!input._colorTexture || input._width !== width || input._height !== height) {
                throw new Error(`"${name}": record the color, geometry and reflection producers first; all inputs must share one size.`);
            }
            rebind ||= input._colorTexture !== bound[i];
        }
        if (device !== engine._device) {
            release();
            device = engine._device;
        }
        if (!output._colorTexture || output._width !== width || output._height !== height) {
            output._eager = false;
            output._descriptor.size = { width, height };
            buildRenderTarget(output, engine);
            output._eager = true;
        }
        attachment.view = output._colorView!;
        if (!pipeline) {
            uniform = device.createBuffer({ label: `${name}-params`, size: data.byteLength, usage: BU.UNIFORM | BU.COPY_DST });
            const texture = { sampleType: "unfilterable-float" } as const;
            layout = device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: SS.FRAGMENT, buffer: { type: "uniform" } },
                    ...[1, 2, 3, 4, 5].map((binding) => ({ binding, visibility: SS.FRAGMENT, texture })),
                ],
            });
            const module = device.createShaderModule({ label: name, code: screenSpaceReflectionCompositeWGSL() });
            pipeline = device.createRenderPipeline({
                label: name,
                layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
                vertex: { module, entryPoint: "compositeVertex" },
                fragment: { module, entryPoint: "compositeFragment", targets: [{ format: "rgba16float" }] },
                primitive: { topology: "triangle-list" },
            });
        }
        if (rebind || !group) {
            group = device.createBindGroup({
                label: name,
                layout: layout!,
                entries: [
                    { binding: 0, resource: { buffer: uniform! } },
                    ...inputs.map((input, i) => ({ binding: i + 1, resource: input._colorTexture!.createView({ mipLevelCount: 1 }) })),
                ],
            });
            inputs.forEach((input, i) => (bound[i] = input._colorTexture));
        }
    }

    function upload(): void {
        const camera = reflections.camera;
        const projection = getProjectionMatrix(camera, getEffectiveAspectRatio(camera, colorTexture._width, colorTexture._height));
        let changed = !projectionReady;
        for (let i = 0; i < 16; i++) {
            const value = Math.fround(projection[i]!);
            changed ||= projectionData[i] !== value;
            projectionData[i] = value;
        }
        if (changed) {
            const inverse = invertMat4(projection);
            if (!inverse) {
                throw new Error(`"${name}": camera projection is singular.`);
            }
            packMat4IntoF32(data, inverse, 0);
            projectionReady = true;
        }
        data[16] = camera.ortho ? 1 : 0;
        data[17] = reflections.enabled && reflections.environment && reflections.environmentIntensity > 0 ? 1 : 0;
        data[18] = task.strength;
        device!.queue.writeBuffer(uniform!, 0, data as Float32Array<ArrayBuffer>);
    }

    const task: ScreenSpaceReflectionCompositeTask = {
        name,
        engine,
        scene,
        _passes: [],
        reflections,
        specularTexture,
        colorTexture,
        outputTexture: output,
        strength: config.strength ?? 1,
        record(): void {
            prepare();
        },
        execute(): number {
            if (!device) {
                throw new Error(`"${name}": the composite task has been disposed or was not recorded.`);
            }
            if (!(task.strength >= 0) || !Number.isFinite(Math.fround(task.strength))) {
                throw new Error(`"${name}": strength must be finite and nonnegative.`);
            }
            prepare();
            upload();
            const encoder = engine._currentEncoder.beginRenderPass(pass);
            encoder.setPipeline(pipeline!);
            encoder.setBindGroup(0, group);
            encoder.draw(3);
            encoder.end();
            return 1;
        },
        dispose(): void {
            release();
        },
    };
    return task;
}
