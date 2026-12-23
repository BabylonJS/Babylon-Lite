import { BU, SS } from "../engine/gpu-flags.js";
import { wgsl } from "../shader/wgsl.js";
import { enableVolumetricFogLights, LIGHT_COOKIE_FOG_BINDING, type VolumetricFogLight } from "./volumetric-fog-lights.js";
import { prepareVolumetricFogShadow, type VolumetricFogShadowObservation } from "./volumetric-fog-shadow.js";
import { fogShadowRayControlsStructWgsl, fogShadowRayIntegrationWgsl, FOG_SHADOW_RAY_CONTROL_BYTES } from "./volumetric-fog-shadow-ray.js";
import type { VolumetricFog, VolumetricFogLighting } from "./volumetric-fog.js";

/** Mutable, nonphysical controls affecting only the fog's directional shadows. */
export interface VolumetricFogShadowControls {
    /** Ambient shadowing strength in [0, 1]. Default 0 leaves ambient unshadowed. */
    shadowDarkening: number;
    /** Partial-visibility sharpening in [0, 1]. Default 0 preserves map filtering. */
    shadowHardness: number;
    /** Intensity of shadowed view rays in [0, 1]. Default 1 leaves accumulated radiance unchanged. */
    shadowedRayIntensity: number;
}

function validateUnit(value: number, name: string): void {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
        throw new RangeError(`Volumetric fog: ${name} must be finite and within [0, 1].`);
    }
}

function validateControls(controls: VolumetricFogShadowControls): void {
    validateUnit(controls.shadowDarkening, "shadowDarkening");
    validateUnit(controls.shadowHardness, "shadowHardness");
    validateUnit(controls.shadowedRayIntensity, "shadowedRayIntensity");
}

/** Install fog-only artistic shadows for the existing directional sun before registration.
 *  Requires its attached shadow map. Cannot combine with another fog-light selection
 *  or analytic surface sun attenuation; surface lights remain unchanged.
 */
export function enableVolumetricFogShadowControls(fog: VolumetricFog, options: Partial<VolumetricFogShadowControls> = {}): VolumetricFogShadowControls {
    const scene = fog._task.scene;
    const sun = fog.sun;
    const shadow = sun?.shadowGenerator;
    if (fog._disposed || fog._task._disposed || scene._built || fog._injectionStarted || fog._preparedInjection || fog._lighting || fog._lightTransport) {
        throw new Error("Volumetric fog shadow controls require live, unregistered fog without another fog-light selection or surface sun attenuation.");
    }
    if (!sun || sun.lightType !== "directional" || !shadow || shadow._light !== sun || !["esm", "pcf", "csm"].includes(shadow._shadowType)) {
        throw new Error("Volumetric fog shadow controls require a sun with its attached directional ESM/PCF/CSM shadow generator.");
    }
    const controls: VolumetricFogShadowControls = {
        shadowDarkening: options.shadowDarkening ?? 0,
        shadowHardness: options.shadowHardness ?? 0,
        shadowedRayIntensity: options.shadowedRayIntensity ?? 1,
    };
    validateControls(controls);
    // The decorator owns the sole receiver; the base provider supplies unshadowed lighting.
    const source: VolumetricFogLight = { light: sun, shadows: false, radianceScale: fog.sunRadianceScale };
    enableVolumetricFogLights(fog, [source]);
    const base = fog._lighting!;
    // A sole directional source keeps phase-free history across camera translation.
    let phaseFree = base.phaseFree;
    // controls (darkening, hardness, shadowsActive, rayIntensity) + unshadowed sun radiance in storage units.
    const data = new Float32Array(FOG_SHADOW_RAY_CONTROL_BYTES / 4);
    const uploaded = new Float32Array(data.length).fill(NaN);
    let device: GPUDevice | null = null;
    let buffer: GPUBuffer | null = null;
    let shadowVersion = NaN;
    let shadowObservation: VolumetricFogShadowObservation | null = null;
    let disposed = false;
    const release = (): void => {
        shadowObservation?.release();
        shadowObservation = null;
        buffer?.destroy();
        buffer = null;
        uploaded.fill(NaN);
        shadowVersion = NaN;
    };
    const validate = (): void => {
        validateControls(controls);
        if (sun.shadowGenerator !== shadow || fog.sun !== sun) {
            throw new Error("Volumetric fog shadow controls cannot change their sun or shadow generator after installation.");
        }
        source.radianceScale = fog.sunRadianceScale;
        base.validate();
    };
    const lighting: VolumetricFogLighting = {
        get phaseFree() {
            return phaseFree;
        },
        validate,
        validateRange: (range, profile) => base.validateRange(range, profile),
        async prepare(gpu) {
            validate();
            if (!scene._frameGraph._tasks.some((task) => task.name === "shadow")) {
                throw new Error("Volumetric fog shadow controls require registerSceneWithShadowSupport().");
            }
            if (device !== gpu) {
                release();
                device = gpu;
            }
            const prepared = await base.prepare(gpu);
            const receiver = await prepareVolumetricFogShadow(shadow, { suffix: "_fogStyle", functionName: "fogStyledVisibility", binding: 5, allowSpot: false });
            // Phase-free integration reads visibility back from accumulated injection; only phase-weighted
            // history (fog volumes) needs its own footprint lookups during integration.
            const rayReceiver = phaseFree
                ? null
                : await prepareVolumetricFogShadow(shadow, { suffix: "_fogRay", functionName: "fogRayVisibility", binding: 1, allowSpot: false, group: 1 });
            let rayBindings: GPUBindGroup | null = null;
            const layoutEntries: GPUBindGroupLayoutEntry[] = [
                ...prepared.layoutEntries,
                { binding: 4, visibility: SS.COMPUTE, buffer: { type: "uniform", minBindingSize: data.byteLength } },
                ...receiver.layoutEntries,
            ];
            if (
                layoutEntries.filter((entry) => entry.buffer?.type === "uniform").length + 1 + (fog._densityUniformFloatCount ? 1 : 0) >
                    gpu.limits.maxUniformBuffersPerShaderStage ||
                layoutEntries.filter((entry) => entry.texture).length > gpu.limits.maxSampledTexturesPerShaderStage ||
                layoutEntries.filter((entry) => entry.sampler).length > gpu.limits.maxSamplersPerShaderStage ||
                layoutEntries.length + 2 + (fog._densityUniformFloatCount ? 1 : 0) > gpu.limits.maxBindingsPerBindGroup
            ) {
                throw new RangeError("Volumetric fog shadow controls exceed this device's binding limits.");
            }
            buffer ??= gpu.createBuffer({ label: "fog-shadow-controls", size: data.byteLength, usage: BU.UNIFORM | BU.COPY_DST });
            shadowObservation ??= receiver.observe();
            return {
                layoutEntries,
                functionName: "fogStyledIncidentLighting",
                createIntegrationPipeline(gpuDevice, layout, medium) {
                    // Phase-free styling derives shadows from history: a medium transport and light cookies must be divided out.
                    const transport = phaseFree ? (fog._lightTransport?._integration ?? null) : null;
                    const cookies = phaseFree ? (scene._lightCookies?._fog(LIGHT_COOKIE_FOG_BINDING, 1) ?? null) : null;
                    const rayLayout = gpuDevice.createBindGroupLayout({
                        entries: [
                            { binding: 0, visibility: SS.COMPUTE, buffer: { type: "uniform", minBindingSize: data.byteLength } },
                            ...(rayReceiver?.layoutEntries ?? []),
                            ...(transport?.layoutEntries ?? []),
                            ...(cookies?.layoutEntries ?? []),
                        ],
                    });
                    rayBindings = gpuDevice.createBindGroup({
                        layout: rayLayout,
                        entries: [
                            { binding: 0, resource: { buffer: buffer! } },
                            ...(rayReceiver?.bindGroupEntries() ?? []),
                            ...(transport?.bindGroupEntries(gpuDevice) ?? []),
                            ...(cookies?.bindGroupEntries() ?? []),
                        ],
                    });
                    return gpuDevice.createComputePipeline({
                        layout: gpuDevice.createPipelineLayout({ bindGroupLayouts: medium?.layout ? [layout, rayLayout, medium.layout] : [layout, rayLayout] }),
                        compute: {
                            module: gpuDevice.createShaderModule({
                                label: "fog-shadow-ray-integrate",
                                code: fogShadowRayIntegrationWgsl(
                                    fog.depthMapping,
                                    fog.rayDistanceSampling,
                                    rayReceiver?.shader ?? null,
                                    phaseFree,
                                    medium ?? null,
                                    transport?.shader ?? null,
                                    cookies?.shader ?? null
                                ),
                            }),
                            entryPoint: "main",
                        },
                    });
                },
                bindIntegration(pass) {
                    if (!rayBindings) {
                        throw new Error("Volumetric fog shadow-ray integration was not recorded.");
                    }
                    pass.setBindGroup(1, rayBindings);
                },
                shader: wgsl`${prepared.shader}
${receiver.shader}
${fogShadowRayControlsStructWgsl()}
@group(0)@binding(4)var<uniform> fogShadowStyle:FogShadowRayControls;
fn fogStyledIncidentLighting(worldPosition:vec3f,viewZ:f32,lightingRay:vec3f,id:vec3u)->vec3f{
let incident=${prepared.functionName ?? "fogIncidentLighting"}(worldPosition,viewZ,lightingRay,id);
let fogShadowControls=fogShadowStyle.controls;
if(fogShadowControls.z==0.0){return incident;}
let visibility=fogStyledVisibility(worldPosition,viewZ);
let sharpened=mix(visibility,smoothstep(0.35,0.65,visibility),fogShadowControls.y);
${
    phaseFree
        ? "return incident*sharpened;"
        : `let ambient=fogParams.ambient.xyz;
let direct=max(incident-ambient,vec3f(0.0));
return direct*sharpened+ambient*mix(1.0,sharpened,fogShadowControls.x);`
}
}`,
                bindGroupEntries: () => [...prepared.bindGroupEntries(), { binding: 4, resource: { buffer: buffer! } }, ...receiver.bindGroupEntries()],
                ...(prepared.generation ? { generation: prepared.generation } : {}),
            };
        },
        beginFrame(x, y, z) {
            const baseChanged = base.beginFrame(x, y, z);
            const active = fog.shadowsEnabled && sun.intensity > 0 && fog.sunRadianceScale > 0 && (sun.diffuse[0] > 0 || sun.diffuse[1] > 0 || sun.diffuse[2] > 0);
            data[0] = controls.shadowDarkening;
            data[1] = controls.shadowHardness;
            data[2] = active ? 1 : 0;
            data[3] = controls.shadowedRayIntensity;
            // Same unshadowed incident radiance the selected-light provider injects (storage units).
            const sunScale = sun.intensity * fog.sunRadianceScale * fog._radianceScale;
            data[4] = sun.diffuse[0] * sunScale;
            data[5] = sun.diffuse[1] * sunScale;
            data[6] = sun.diffuse[2] * sunScale;
            // Light-UBO index keying the sun's light cookies, which phase-free styling divides out of its reference.
            data[7] = scene._lightCookies?._lightIndex(sun) ?? 0;
            // Phase-free history follows the legacy sun path: CSM refreshes during camera motion blend through
            // reprojection instead of discarding history every frame.
            const version = active ? (shadowObservation?.revision ?? 0) : 0;
            const shadowChanged = version !== shadowVersion;
            if (shadowChanged) {
                if (!phaseFree) {
                    fog._temporalReset = true;
                }
                shadowVersion = version;
            }
            let dirty = false;
            let historyChanged = false;
            for (let index = 0; index < data.length; index++) {
                if (data[index] !== uploaded[index]) {
                    dirty = true;
                    // Ray intensity, and phase-free ambient darkening, are applied after history.
                    historyChanged ||= index === 1 || index === 2 || (index === 0 && !phaseFree);
                }
            }
            if (dirty) {
                if (!device || !buffer) {
                    throw new Error("Volumetric fog shadow controls were not prepared for this device.");
                }
                device.queue.writeBuffer(buffer, 0, data);
                uploaded.set(data);
                if (historyChanged) {
                    fog._temporalReset = true;
                }
            }
            return baseChanged || dirty || shadowChanged;
        },
        requirePhaseWeighted() {
            if (disposed || scene._built || fog._injectionStarted) {
                throw new Error("Phase-weighted fog lighting must be selected before registration.");
            }
            base.requirePhaseWeighted!();
            phaseFree = false;
        },
        append() {
            throw new Error("Volumetric fog shadow controls currently support only the directional fog sun, not additional fog-light selections.");
        },
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            release();
            base.dispose();
        },
    };
    fog._lighting = lighting;
    return controls;
}
