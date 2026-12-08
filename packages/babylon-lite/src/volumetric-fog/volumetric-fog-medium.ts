import { BU, SS } from "../engine/gpu-flags.js";
import { buildViewVolumeDepthWgsl } from "../render/volume/view-volume-grid-wgsl.js";
import { wgsl } from "../shader/wgsl.js";
import { _enableVolumetricFogLightSet } from "./volumetric-fog-lights.js";
import { fogIntegrateWgsl, fogParamsWgsl } from "./volumetric-fog-wgsl.js";
import type { VolumetricFog, VolumetricFogIntegrationMedium, VolumetricFogLighting } from "./volumetric-fog.js";

/** @internal One opt-in integration-time medium term. Expressions may read `cell` (filtered in-scattering and
 *  extinction), `mediumPosition` (the froxel's unjittered world-space centre) and, for ambient, `mediumRay`
 *  (the column's normalized world view ray). Radiance is physical; the medium converts it to storage units. */
export interface VolumetricFogMediumTerm {
    /** Unique key, also the GPU label. */
    readonly key: string;
    /** Human-readable name used in diagnostics. */
    readonly label: string;
    readonly uniformName: string;
    readonly uniformFloatCount: number;
    readonly shader: string;
    /** RGB albedo scale of non-empty cells, clamped to [0, 1]. */
    readonly tint?: string;
    /** Incident radiance along `mediumRay`, scattered like the uniform ambient. */
    readonly ambient?: string;
    /** Radiance emitted per world unit along the view ray. */
    readonly emission?: string;
    validate(): void;
    writeUniforms?(data: Float32Array): void;
    /** Add the per-channel upper bound of ambient radiance supplied only at integration. */
    addAmbientBound?(bound: [number, number, number]): void;
    /** Direction-averaged ambient radiance, used by the analytic far field. */
    ambientMean?(): readonly [number, number, number];
}

/** A user-defined per-point WGSL field with optional uniforms. */
export interface VolumetricFogField {
    readonly shader: string;
    /** Number of floats in the field's uniform array; a multiple of four. Default 0. */
    readonly uniformFloatCount?: number;
    /** Validate mutable inputs before each enabled frame. */
    validate?(): void;
    /** Fill every uniform float before each enabled frame. */
    writeUniforms?(data: Float32Array): void;
}

/** @internal Validate a user field and wrap it as a medium term with a fixed shader and uniform size. */
export function _volumetricFogFieldTerm(
    field: VolumetricFogField,
    term: Pick<VolumetricFogMediumTerm, "key" | "label" | "uniformName" | "tint" | "emission">,
    functionName: string
): VolumetricFogMediumTerm {
    const count = field?.uniformFloatCount ?? 0;
    if (
        !field ||
        typeof field.shader !== "string" ||
        !field.shader.trim() ||
        !Number.isSafeInteger(count) ||
        count < 0 ||
        count % 4 ||
        (count > 0 && typeof field.writeUniforms !== "function") ||
        (field.validate !== undefined && typeof field.validate !== "function")
    ) {
        throw new TypeError(`Volumetric fog ${term.label}s require WGSL defining ${functionName} and a complete vec4-aligned uniform writer.`);
    }
    const shader = field.shader;
    return {
        ...term,
        uniformFloatCount: count,
        shader,
        validate() {
            if (field.shader !== shader || (field.uniformFloatCount ?? 0) !== count) {
                throw new Error(`Volumetric fog ${term.label} shader and uniform size cannot change after installation.`);
            }
            field.validate?.();
        },
        writeUniforms: count ? (data) => field.writeUniforms!(data) : undefined,
    };
}

/** Reconstructs a froxel's unjittered world-space centre. Radial slices store distances. */
function mediumPositionWgsl(radial: boolean): string {
    return `fn fogMediumPosition(uv:vec2f,slice:u32)->vec3f{
let viewRay=fogRayView(uv);
let viewZ=viewVolumeSliceToDepth(f32(slice)+0.5,fogParams.depth.x,fogParams.depth.y,fogParams.grid.z)${radial ? "*viewRay.z" : ""};
if(fogParams.screen.w>0.0){
let ndc=vec2f(uv.x*2.0-1.0,1.0-uv.y*2.0);
return (fogParams.cameraWorld*vec4f((ndc-fogParams.projection.xy)/fogParams.depth.zw,viewZ,1.0)).xyz;
}
return fogParams.cameraWorld[3].xyz+normalize((fogParams.cameraWorld*vec4f(viewRay,0.0)).xyz)*(viewZ/viewRay.z);
}`;
}

function join(
    terms: readonly VolumetricFogMediumTerm[],
    pick: (term: VolumetricFogMediumTerm) => string | undefined,
    wrap: (expression: string) => string,
    operator: string
): string {
    return terms
        .map(pick)
        .filter((expression): expression is string => !!expression)
        .map(wrap)
        .join(operator);
}

interface TermState {
    readonly term: VolumetricFogMediumTerm;
    readonly data: Float32Array;
    readonly uploaded: Float32Array;
    buffer: GPUBuffer | null;
}

/** @internal Add an integration-time medium term before scene registration. The first term decorates the
 *  installed fog lighting (selecting the fog sun when none was chosen); install terms after any fog-light
 *  selection. Terms run after temporal history, so changing them never discards history. */
export function _addVolumetricFogMediumTerm(fog: VolumetricFog, term: VolumetricFogMediumTerm): void {
    const task = fog._task;
    if (fog._disposed || task._disposed || task.scene._built || fog._injectionStarted || fog._preparedInjection || fog._mediumTerms?.some((other) => other.key === term.key)) {
        throw new Error(`Volumetric fog ${term.label}s require live, unregistered fog without another ${term.label}.`);
    }
    if (fog._mediumTerms) {
        fog._mediumTerms.push(term);
        return;
    }
    if (!fog._lighting) {
        const sun = fog.sun;
        _enableVolumetricFogLightSet(
            fog,
            sun
                ? [
                      {
                          light: sun,
                          get radianceScale() {
                              return fog.sunRadianceScale;
                          },
                      },
                  ]
                : []
        );
    }
    const inner = fog._lighting!;
    const terms = [term];
    const states: TermState[] = [];
    let device: GPUDevice | null = null;
    let disposed = false;
    const release = (): void => {
        for (const state of states) {
            state.buffer?.destroy();
            state.buffer = null;
            state.uploaded.fill(NaN);
        }
    };
    const validate = (): void => {
        if (disposed) {
            throw new Error("Volumetric fog medium resources are disposed.");
        }
        inner.validate();
        for (const entry of terms) {
            entry.validate();
        }
    };
    const uploadUniforms = (emissionOnly: boolean): boolean => {
        let changed = false;
        for (const state of states) {
            const data = state.data;
            if (!data.length || (emissionOnly && !state.term.emission)) {
                continue;
            }
            data.fill(NaN);
            state.term.writeUniforms!(data);
            let dirty = false;
            for (let i = 0; i < data.length; i++) {
                if (!Number.isFinite(data[i])) {
                    throw new RangeError(`Volumetric fog ${state.term.label} uniform[${i}] must be finite.`);
                }
                dirty ||= data[i] !== state.uploaded[i];
            }
            if (dirty) {
                if (!device || !state.buffer) {
                    throw new Error(`Volumetric fog ${state.term.label} was not prepared for this device.`);
                }
                device.queue.writeBuffer(state.buffer, 0, data);
                state.uploaded.set(data);
                changed = true;
            }
        }
        return changed;
    };
    const lighting: VolumetricFogLighting = {
        get phaseFree() {
            return inner.phaseFree;
        },
        validate,
        validateRange: inner.validateRange,
        async prepare(gpu) {
            validate();
            if (device !== gpu) {
                release();
                device = gpu;
            }
            for (let index = states.length; index < terms.length; index++) {
                const count = terms[index]!.uniformFloatCount;
                states.push({ term: terms[index]!, data: new Float32Array(count), uploaded: new Float32Array(count).fill(NaN), buffer: null });
            }
            const prepared = await inner.prepare(gpu);
            const radial = fog.rayDistanceSampling;
            const radialIntegration = radial ? (await import("./volumetric-fog-ray-distance.js")).rayDistanceIntegrationWgsl : null;
            // Custom integrations (shadow controls) own group 1; the medium takes the next one.
            const group = prepared.createIntegrationPipeline ? 2 : 1;
            const bound = states.filter((state) => state.term.uniformFloatCount);
            const declaration = (state: TermState): string =>
                `@group(${group})@binding(${bound.indexOf(state)})var<uniform> ${state.term.uniformName}:array<vec4f,${state.term.uniformFloatCount / 4}>;`;
            for (const state of states) {
                const entry = state.term;
                if (entry.uniformFloatCount * 4 > gpu.limits.maxUniformBufferBindingSize) {
                    throw new RangeError(`Volumetric fog ${entry.label} uniforms exceed maxUniformBufferBindingSize.`);
                }
                const probe = gpu.createShaderModule({
                    label: entry.key,
                    code: wgsl`${fogParamsWgsl()}
${buildViewVolumeDepthWgsl(fog.depthMapping)}
${entry.uniformFloatCount ? declaration(state) : ""}
${entry.shader}
@compute @workgroup_size(1) fn main(){let cell=vec4f(1.0);let mediumPosition=vec3f(0.0);let mediumRay=vec3f(0.0,0.0,1.0);
${[entry.tint, entry.ambient, entry.emission].map((expression) => (expression ? `_=${expression};` : "")).join("")}}`,
                });
                const issue = (await probe.getCompilationInfo()).messages.find((message) => message.type === "error");
                if (issue) {
                    throw new Error(`Volumetric fog ${entry.label} WGSL at ${issue.lineNum}:${issue.linePos}: ${issue.message}`);
                }
                if (entry.uniformFloatCount) {
                    state.buffer ??= gpu.createBuffer({ label: entry.key, size: entry.uniformFloatCount * 4, usage: BU.UNIFORM | BU.COPY_DST });
                }
            }
            const ambient = join(
                terms,
                (entry) => entry.ambient,
                (expression) => `(${expression})`,
                "+"
            );
            const tint = join(
                terms,
                (entry) => entry.tint,
                (expression) => `clamp(${expression},vec3f(0.0),vec3f(1.0))`,
                "*"
            );
            const emission = join(
                terms,
                (entry) => entry.emission,
                (expression) => `max(${expression},vec3f(0.0))`,
                "+"
            );
            const shader = wgsl`${bound.map(declaration).join("\n")}
${tint || emission ? mediumPositionWgsl(radial) : ""}
${terms.map((entry) => entry.shader).join("\n")}`;
            const column = ambient
                ? `\nlet mediumRay=normalize((fogParams.cameraWorld*vec4f(fogRayView(uv),0.0)).xyz);\nlet mediumAmbient=fogParams.scatter.xyz*max(${ambient},vec3f(0.0))/fogParams.radiance.x;`
                : "";
            const cell = (ambientScale: string): string => {
                let code = ambient ? `coefficient+=cell.a*mediumAmbient${ambientScale};\n` : "";
                if (!emission) {
                    return tint ? `${code}if(cell.a>0.0){let mediumPosition=fogMediumPosition(uv,z);coefficient*=${tint};}` : code;
                }
                code += "let mediumPosition=fogMediumPosition(uv,z);\n";
                if (tint) {
                    code += `if(cell.a>0.0){coefficient*=${tint};}\n`;
                }
                return `${code}coefficient+=(${emission})/fogParams.radiance.x;`;
            };
            let bindings: GPUBindGroup | null = null;
            return {
                ...prepared,
                createIntegrationPipeline(gpuDevice, layout) {
                    const mediumLayout = bound.length
                        ? gpuDevice.createBindGroupLayout({
                              entries: bound.map((state, binding) => ({
                                  binding,
                                  visibility: SS.COMPUTE,
                                  buffer: { type: "uniform", minBindingSize: state.term.uniformFloatCount * 4 },
                              })),
                          })
                        : null;
                    bindings = mediumLayout
                        ? gpuDevice.createBindGroup({ layout: mediumLayout, entries: bound.map((state, binding) => ({ binding, resource: { buffer: state.buffer! } })) })
                        : null;
                    const medium: VolumetricFogIntegrationMedium = { shader, layout: mediumLayout, column, cell, hasEmission: !!emission };
                    if (prepared.createIntegrationPipeline) {
                        return prepared.createIntegrationPipeline(gpuDevice, layout, medium);
                    }
                    const phaseFree = inner.phaseFree;
                    return gpuDevice.createComputePipeline({
                        layout: gpuDevice.createPipelineLayout({ bindGroupLayouts: mediumLayout ? [layout, mediumLayout] : [layout] }),
                        compute: {
                            module: gpuDevice.createShaderModule({
                                label: "fog-medium-integrate",
                                code: radialIntegration ? radialIntegration(fog.depthMapping, phaseFree, medium) : fogIntegrateWgsl(fog.depthMapping, phaseFree, medium),
                            }),
                            entryPoint: "main",
                        },
                    });
                },
                bindIntegration(pass) {
                    prepared.bindIntegration?.(pass);
                    if (bindings) {
                        pass.setBindGroup(group, bindings);
                    }
                },
            };
        },
        beginFrame(x, y, z) {
            const changed = inner.beginFrame(x, y, z);
            return uploadUniforms(false) || changed;
        },
        beginEmissionFrame() {
            return uploadUniforms(true);
        },
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            release();
            inner.dispose();
        },
    };
    if (inner.append) {
        lighting.append = (extension) => inner.append!(extension);
    }
    if (inner.requirePhaseWeighted) {
        lighting.requirePhaseWeighted = () => inner.requirePhaseWeighted!();
    }
    fog._mediumTerms = terms;
    fog._lighting = lighting;
}
