import type { DirectionalLight } from "../light/directional-light.js";
import type { PointLight } from "../light/point-light.js";
import type { SpotLight } from "../light/spot-light.js";
import type { HemisphericLight } from "../light/hemispheric.js";
import { MAX_LIGHTS } from "../light/types.js";
import type { ShadowGenerator } from "../shadow/shadow-generator.js";
import { BU, SS } from "../engine/gpu-flags.js";
import type { FogSamplingProfile } from "./volumetric-fog-wgsl.js";
import { fogScatteringPhaseWgsl } from "./volumetric-fog-wgsl.js";
import { volumetricFogRadianceScale } from "./volumetric-fog-radiance.js";
import type { PreparedVolumetricFogShadow, VolumetricFogShadowObservation } from "./volumetric-fog-shadow.js";
import type { _LightCookieSceneState } from "../light/light-cookie.js";
import type { VolumetricFog, VolumetricFogLighting, PreparedVolumetricFogLighting, VolumetricFogAdditionalLighting } from "./volumetric-fog.js";
import { wgsl, type WgslSource } from "../shader/wgsl.js";

export type VolumetricFogLightSource = DirectionalLight | PointLight | SpotLight | HemisphericLight;

/** @internal Fixed light-cookie binding range in fog compute groups, clear of the other opt-in fog ranges (volumes 64+,
 *  self-shadowing 72+). */
export const LIGHT_COOKIE_FOG_BINDING = 80;

/** One explicitly selected source; light/flags are fixed before registration. */
export interface VolumetricFogLight {
    readonly light: VolumetricFogLightSource;
    /** Mutable fog-only multiplier. Default 1. */
    radianceScale?: number;
    /** Reuse an attached compatible map. Defaults to whether one is attached. */
    readonly shadows?: boolean;
    /** Ordinary linear-range/exponent or PBR physical distance/cone convention. Default standard. */
    readonly falloff?: "standard" | "physical";
}

interface Source {
    readonly entry: VolumetricFogLight;
    readonly light: VolumetricFogLightSource;
    readonly shadows: boolean;
    readonly shadow: ShadowGenerator | null;
    readonly falloff: "standard" | "physical";
    readonly kind: VolumetricFogLightSource["lightType"];
}

/** @internal First angular moment of the normalized Cornette-Shanks phase. */
export function hemisphericFogPhaseMoment(g: number): number {
    return (3 * g * (4 + g * g)) / (5 * (2 + g * g));
}

function finite(value: number, name: string, positive = false): number {
    if (!Number.isFinite(value) || value < 0 || (positive && value === 0)) {
        throw new RangeError(`Volumetric fog light: ${name} must be finite and ${positive ? "positive" : "nonnegative"}.`);
    }
    return value;
}

function sourceShader(
    sources: readonly Source[],
    shadows: readonly (PreparedVolumetricFogShadow | null)[],
    transport: WgslSource | null,
    sun: DirectionalLight | null,
    radial: boolean,
    phaseFree: boolean,
    addition?: { readonly shader: WgslSource; readonly functionName: string },
    cookies?: WgslSource
): WgslSource {
    const bodies = sources.map((source, index) => {
        const kind = source.light.lightType;
        const s = `fogLights.lights[${index}]`;
        if (kind === "hemispheric") {
            return wgsl`{
let light=${s};
let moment=3.0*fogParams.scatter.w*(4.0+fogParams.scatter.w*fogParams.scatter.w)/(5.0*(2.0+fogParams.scatter.w*fogParams.scatter.w));
let skyWeight=0.5+0.5*moment*clamp(dot(light.directionCone.xyz,worldRay),-1.0,1.0);
result+=mix(light.groundExponent.rgb,light.colorRange.rgb,skyWeight);
}`;
        }
        const direction =
            kind === "directional"
                ? wgsl`let L=-light.directionCone.xyz;
let attenuation=1.0;
${phaseFree ? "" : "let phase=fogScatteringPhase(fogParams.scatter.w,clamp(dot(L,worldRay),-1.0,1.0));"}`
                : wgsl`let toLight=light.position.xyz-worldPosition;
let distanceSquared=dot(toLight,toLight);
let distance=sqrt(distanceSquared);
let L=toLight/max(distance,0.0001);
var attenuation=${source.falloff === "physical" ? "1.0/max(distanceSquared,0.0000001)" : "max(0.0,1.0-distance*light.colorRange.w)"};
${
    kind === "spot"
        ? source.falloff === "physical"
            ? "let coneCosine=clamp(dot(-light.directionCone.xyz,L),-1.0,1.0);\nattenuation*=exp2(light.groundExponent.w*(coneCosine-1.0));"
            : "let coneCosine=clamp(dot(-light.directionCone.xyz,L),-1.0,1.0);\nvar coneFalloff=1.0;\nif(light.groundExponent.w>0.0){coneFalloff=pow(max(coneCosine,0.0),light.groundExponent.w);}\nattenuation*=select(0.0,coneFalloff,coneCosine>=light.directionCone.w);"
        : ""
}
let phaseToLight=light.position.xyz-phasePosition;
let phaseDistanceSquared=dot(phaseToLight,phaseToLight);
let phaseL=phaseToLight/max(sqrt(phaseDistanceSquared),0.0001);
let phase=select(0.07957747154594767,fogScatteringPhase(fogParams.scatter.w,clamp(dot(phaseL,worldRay),-1.0,1.0)),phaseDistanceSquared>0.00000001);`;
        const shadow = shadows[index] ? wgsl`if(fogLights.control.x>0.0){visibility=fogLightVisibility${index}(worldPosition,viewZ);}` : "";
        const transmission = transport && source.light === sun ? "*fogLightTransmittance(worldPosition)" : "";
        const radiance = `light.colorRange.rgb*attenuation*${phaseFree ? "" : "phase*"}visibility${transmission}`;
        // Cookies filter the segment towards the light: the unit direction for a sun, the full vector for local lights.
        const add = cookies
            ? `if(visibility>0.0){result+=${radiance}*lightCookieFog(u32(light.position.w),worldPosition,${kind === "directional" ? "L,3.0e38" : "toLight,1.0"},cookieFootprint);}`
            : `result+=${radiance};`;
        return wgsl`{
let light=${s};
if(any(light.colorRange.rgb>vec3f(0.0))){
${direction}
if(attenuation>0.0){
var visibility=1.0;
${shadow}
${add}
}
}
}`;
    });
    return wgsl`    ${phaseFree ? "" : fogScatteringPhaseWgsl()}
${transport ?? ""}
struct FogSelectedLight{position:vec4f,colorRange:vec4f,directionCone:vec4f,groundExponent:vec4f,};
struct FogSelectedLights{control:vec4f,lights:array<FogSelectedLight,${Math.max(1, sources.length)}>,};
@group(0)@binding(3)var<uniform> fogLights:FogSelectedLights;
${shadows.map((shadow) => shadow?.shader ?? "").join("\n")}
${addition?.shader ?? ""}
${cookies ?? ""}
fn fogIncidentLighting(worldPosition:vec3f,viewZ:f32,lightingRay:vec3f,id:vec3u)->vec3f{
${cookies ? "let cookieFootprint=2.0*fogParams.grid.w*select(viewZ,1.0,fogParams.screen.w>0.0)/(fogParams.depth.z*fogParams.screen.x);" : ""}
${
    phaseFree
        ? ""
        : wgsl`let phaseUv=clamp((vec2f(id.xy)+vec2f(0.5))*fogParams.grid.w/fogParams.screen.xy,vec2f(0.0),vec2f(1.0));
let phaseViewRay=fogRayView(phaseUv);
let worldRay=fogWorldRay(phaseViewRay);
let phaseZ=viewVolumeSliceToDepth(f32(id.z)+0.5,fogParams.depth.x,fogParams.depth.y,fogParams.grid.z)${radial ? "*phaseViewRay.z" : ""};
var phasePosition=fogParams.cameraWorld[3].xyz+worldRay*(phaseZ/phaseViewRay.z);
if(fogParams.screen.w>0.0){
let ndc=vec2f(phaseUv.x*2.0-1.0,1.0-phaseUv.y*2.0);
let origin=(ndc-fogParams.projection.xy)/fogParams.depth.zw;
phasePosition=(fogParams.cameraWorld*vec4f(origin,phaseZ,1.0)).xyz;
}`
}
var result=${phaseFree ? "vec3f(0.0)" : "fogParams.ambient.xyz"};
${bodies.join("\n")}
${addition ? `result+=${addition.functionName}(worldPosition,phasePosition,worldRay);` : ""}
return result;
}`;
}

/** Install an explicit list of ordinary fog lights before scene registration.
 *  Replaces the legacy sun selection, not the scene's surface lighting.
 */
export function enableVolumetricFogLights(fog: VolumetricFog, lights: readonly VolumetricFogLight[]): void {
    if (!Array.isArray(lights) || !lights.length) {
        throw new RangeError(`Select between 1 and ${MAX_LIGHTS} ordinary fog lights.`);
    }
    _enableVolumetricFogLightSet(fog, lights);
}

/** @internal The clustered enabler may start with an empty ordinary-light set. */
export function _enableVolumetricFogLightSet(fog: VolumetricFog, lights: readonly VolumetricFogLight[], initialAddition: VolumetricFogAdditionalLighting | null = null): void {
    const scene = fog._task.scene;
    if (fog._disposed || scene._built || fog._injectionStarted || fog._preparedInjection || fog._lighting) {
        throw new Error("Volumetric fog lights require live, unregistered fog without another lighting extension.");
    }
    if (!Array.isArray(lights) || lights.length > MAX_LIGHTS) {
        throw new RangeError(`Select between 1 and ${MAX_LIGHTS} ordinary fog lights.`);
    }
    const sources: Source[] = lights.map((entry) => {
        if (!entry?.light || !["directional", "point", "spot", "hemispheric"].includes(entry.light.lightType)) {
            throw new TypeError("Volumetric fog lights support ordinary directional, point, spot and hemispheric lights; clustered sources require a separate extension.");
        }
        if (entry.shadows !== undefined && typeof entry.shadows !== "boolean") {
            throw new TypeError("Volumetric fog light shadows must be boolean.");
        }
        const falloff = entry.falloff ?? "standard";
        if (falloff !== "standard" && falloff !== "physical") {
            throw new TypeError("Volumetric fog light falloff must be standard or physical.");
        }
        const shadow = entry.light.shadowGenerator ?? null;
        const enabled = entry.shadows ?? shadow !== null;
        if (
            enabled &&
            (!shadow ||
                !["esm", "pcf", "csm"].includes(shadow._shadowType) ||
                !["directional", "spot"].includes(entry.light.lightType) ||
                shadow._light !== entry.light ||
                (entry.light.lightType === "spot" && shadow._shadowType === "csm"))
        ) {
            throw new Error("Selected fog shadows require an attached compatible directional ESM/PCF/CSM or spot ESM/PCF generator.");
        }
        return { entry, light: entry.light, shadows: enabled, shadow: enabled ? shadow : null, falloff, kind: entry.light.lightType };
    });
    if (new Set(sources.map((source) => source.light)).size !== sources.length) {
        throw new Error("A light may contribute to volumetric fog only once.");
    }
    const sole = sources.length === 1 ? sources[0]!.light : null;
    let phaseFree = !initialAddition && sole?.lightType === "directional";
    let addition = initialAddition;
    const raw = new Float64Array(sources.length * 16);
    const previousRaw = new Float64Array(raw.length).fill(NaN);
    const data = new Float32Array(4 + Math.max(16, raw.length));
    const uploaded = new Float32Array(data.length).fill(NaN);
    const medium = new Float64Array(10);
    const previousMedium = new Float64Array(10).fill(NaN);
    const shadowVersions = new Float64Array(sources.length).fill(NaN);
    const shadowObservers: (VolumetricFogShadowObservation | undefined)[] = new Array(sources.length);
    const directBound: [number, number, number] = [0, 0, 0];
    const ambientBound: [number, number, number] = [0, 0, 0];
    const integratedAmbient: [number, number, number] = [0, 0, 0];
    let device: GPUDevice | null = null;
    let buffer: GPUBuffer | null = null;
    let disposed = false;
    // Light-cookie seam captured when the inject shader is prepared; null when the scene has no cookies.
    let cookies: _LightCookieSceneState | null = null;
    let cookieSourceIndices: Map<VolumetricFogLightSource, number> | null = null;
    let cookieGain: Float64Array | null = null;
    let cookieBoundData = NaN;
    let cookieBoundStructure = NaN;
    let cookieData = NaN;
    let cookieStructure = NaN;
    let cameraX = NaN,
        cameraY = NaN,
        cameraZ = NaN;
    let forwardX = NaN,
        forwardY = NaN,
        forwardZ = NaN;

    const validate = (): void => {
        if (disposed) {
            throw new Error("Volumetric fog light resources are disposed.");
        }
        if (sole?.lightType === "directional" && fog._lighting && fog.sun !== sole) {
            throw new Error("The sole selected directional light owns the fog sun alias; change the selection before registration.");
        }
        if (fog._lightTransport?._analytic && (sources.length !== 1 || sources[0]!.light !== fog.sun)) {
            throw new Error("Atmospheric surface sun attenuation still requires the sole scene sun; it cannot attenuate a multi-light scene.");
        }
        raw.fill(0);
        directBound.fill(0);
        for (let channel = 0; channel < 3; channel++) {
            ambientBound[channel] = fog.ambientRadiance[channel]!;
        }
        if (cookies && cookieGain && (cookies._data !== cookieBoundData || cookies._structure !== cookieBoundStructure)) {
            cookieGain.fill(1);
            for (const cookie of cookies.cookies) {
                const index = cookieSourceIndices!.get(cookie.light);
                if (index === undefined) {
                    continue;
                }
                for (let channel = 0; channel < 3; channel++) {
                    // The normalized atlas never exceeds one, and any rectangle can be missed.
                    const offset = index * 3 + channel;
                    const gain = cookieGain[offset]! * Math.max(1, Math.fround(cookie.color[channel]!));
                    if (!Number.isFinite(Math.fround(gain))) {
                        throw new RangeError("Volumetric fog light cookie gain exceeds float32 storage.");
                    }
                    cookieGain[offset] = gain;
                }
            }
            cookieBoundData = cookies._data;
            cookieBoundStructure = cookies._structure;
        }
        for (let index = 0; index < sources.length; index++) {
            const source = sources[index]!;
            const light = source.light;
            if (
                source.entry.light !== light ||
                light.lightType !== source.kind ||
                (source.entry.falloff ?? "standard") !== source.falloff ||
                (source.entry.shadows ?? light.shadowGenerator !== undefined) !== source.shadows
            ) {
                throw new Error("Volumetric fog light types, sources and shadow/falloff topology cannot change after installation.");
            }
            if (!scene.lights.includes(light) || (source.shadow && light.shadowGenerator !== source.shadow)) {
                throw new Error("Selected fog lights must remain in their owning scene with the same shadow generator.");
            }
            const scale = finite(source.entry.radianceScale ?? 1, "radianceScale");
            const intensity = finite(light.intensity, "intensity") * scale;
            if (!Number.isFinite(intensity)) {
                throw new RangeError("Volumetric fog light radiance multiplier overflow.");
            }
            const o = index * 16;
            const world = light.worldMatrix;
            // Unused position.w carries the light-UBO index that keys the light's cookie range.
            raw[o + 3] = cookies?._lightIndex(light) ?? 0;
            if (light.lightType === "point" || light.lightType === "spot") {
                raw[o] = world[12]!;
                raw[o + 1] = world[13]!;
                raw[o + 2] = world[14]!;
                const range = finite(light.range, "range", true);
                raw[o + 7] = source.falloff === "standard" ? 1 / range : 0;
            }
            const colour = light.lightType === "hemispheric" ? light.diffuseColor : light.diffuse;
            const attenuationBound = source.falloff === "physical" && light.lightType !== "directional" ? 1e7 : 1;
            for (let channel = 0; channel < 3; channel++) {
                raw[o + 4 + channel] = finite(colour[channel]!, "diffuse colour") * intensity;
                if (light.lightType === "hemispheric") {
                    raw[o + 12 + channel] = finite(light.groundColor[channel]!, "ground colour") * intensity;
                    ambientBound[channel] = ambientBound[channel]! + Math.max(raw[o + 4 + channel]!, raw[o + 12 + channel]!);
                } else {
                    directBound[channel] = directBound[channel]! + raw[o + 4 + channel]! * attenuationBound * (cookieGain?.[index * 3 + channel] ?? 1);
                }
            }
            if (light.lightType !== "point") {
                const direction = light.direction;
                const x = world[0]! * direction.x + world[4]! * direction.y + world[8]! * direction.z;
                const y = world[1]! * direction.x + world[5]! * direction.y + world[9]! * direction.z;
                const z = world[2]! * direction.x + world[6]! * direction.y + world[10]! * direction.z;
                const length = Math.hypot(x, y, z);
                if (!Number.isFinite(length) || length <= 1e-8) {
                    throw new RangeError("Volumetric fog light world direction must be finite and nonzero.");
                }
                raw[o + 8] = x / length;
                raw[o + 9] = y / length;
                raw[o + 10] = z / length;
                if (light.lightType === "spot") {
                    if (!Number.isFinite(light.angle) || light.angle <= 0 || light.angle > Math.PI) {
                        throw new RangeError("Volumetric fog spotlight angle must be in (0, PI].");
                    }
                    raw[o + 11] = Math.cos(light.angle * 0.5);
                    raw[o + 15] = source.falloff === "physical" ? 6.64385618977 / Math.max(1 - raw[o + 11]!, 0.0001) : finite(light.exponent, "spot exponent");
                }
            }
            for (let field = 0; field < 16; field++) {
                if (!Number.isFinite(raw[o + field])) {
                    throw new RangeError("Volumetric fog light parameters overflowed.");
                }
            }
            if (raw[o + 4] === 0 && raw[o + 5] === 0 && raw[o + 6] === 0 && raw[o + 12] === 0 && raw[o + 13] === 0 && raw[o + 14] === 0) {
                raw.fill(0, o, o + 16);
            }
        }
        addition?.validate(ambientBound, directBound);
    };

    const release = (): void => {
        buffer?.destroy();
        buffer = null;
        uploaded.fill(NaN);
        for (let i = 0; i < shadowObservers.length; i++) {
            shadowObservers[i]?.release();
            shadowObservers[i] = undefined;
        }
        shadowVersions.fill(NaN);
    };
    const extension: VolumetricFogLighting = {
        get phaseFree() {
            return phaseFree;
        },
        validate,
        validateRange(range: number, profile: FogSamplingProfile | null): void {
            let integrationAmbientBound = ambientBound;
            if (fog._mediumTerms) {
                integratedAmbient[0] = ambientBound[0];
                integratedAmbient[1] = ambientBound[1];
                integratedAmbient[2] = ambientBound[2];
                for (const term of fog._mediumTerms) {
                    term.addAmbientBound?.(integratedAmbient);
                }
                integrationAmbientBound = integratedAmbient;
            }
            fog._radianceScale = volumetricFogRadianceScale(
                fog.maxDensity,
                range,
                fog.albedo,
                ambientBound,
                directBound,
                1,
                fog.anisotropy,
                extension.phaseFree,
                fog.rayDistanceSampling,
                integrationAmbientBound
            );
            profile?.validate(fog.maxDensity, range, fog.albedo, integrationAmbientBound, directBound, 1, fog.anisotropy, fog._radianceScale);
        },
        async prepare(gpu: GPUDevice): Promise<PreparedVolumetricFogLighting> {
            validate();
            if (device !== gpu) {
                release();
                device = gpu;
            }
            const count = sources.filter((source) => source.shadow !== null).length;
            if (
                data.byteLength > gpu.limits.maxUniformBufferBindingSize ||
                count + 2 + (fog._densityUniformFloatCount ? 1 : 0) > gpu.limits.maxUniformBuffersPerShaderStage ||
                count > gpu.limits.maxSampledTexturesPerShaderStage ||
                count > gpu.limits.maxSamplersPerShaderStage
            ) {
                throw new RangeError("Selected fog lighting exceeds this device's uniform/texture/sampler limits.");
            }
            if (count && !scene._frameGraph._tasks.some((task) => task.name === "shadow")) {
                throw new Error("Selected fog shadows require registerSceneWithShadowSupport().");
            }
            const receivers: (PreparedVolumetricFogShadow | null)[] = [];
            let binding = 4;
            for (let index = 0; index < sources.length; index++) {
                const shadow = sources[index]!.shadow;
                if (!shadow) {
                    receivers.push(null);
                    continue;
                }
                const { prepareVolumetricFogShadow } = await import("./volumetric-fog-shadow.js");
                receivers.push(await prepareVolumetricFogShadow(shadow, { suffix: `_fogLight${index}`, functionName: `fogLightVisibility${index}`, binding, allowSpot: true }));
                binding += 3;
            }
            const extra = await addition?.prepare(gpu, binding);
            cookies = scene._lightCookies ?? null;
            if (cookies && sources.length && !cookieGain) {
                cookieSourceIndices = new Map(sources.map((source, index) => [source.light, index]));
                cookieGain = new Float64Array(sources.length * 3);
            } else if (!cookies) {
                cookieSourceIndices = cookieGain = null;
            }
            cookieBoundData = cookieBoundStructure = NaN;
            const cookieBindings = cookies?._fog(LIGHT_COOKIE_FOG_BINDING);
            validate();
            const layoutEntries: GPUBindGroupLayoutEntry[] = [
                { binding: 3, visibility: SS.COMPUTE, buffer: { type: "uniform", minBindingSize: data.byteLength } },
                ...receivers.flatMap((receiver) => receiver?.layoutEntries ?? []),
                ...(extra?.layoutEntries ?? []),
                ...(cookieBindings?.layoutEntries ?? []),
            ];
            if (
                layoutEntries.filter((entry) => entry.buffer?.type === "uniform").length + 1 + (fog._densityUniformFloatCount ? 1 : 0) >
                    gpu.limits.maxUniformBuffersPerShaderStage ||
                layoutEntries.filter((entry) => entry.texture).length > gpu.limits.maxSampledTexturesPerShaderStage ||
                layoutEntries.length + 2 + (fog._densityUniformFloatCount ? 1 : 0) > gpu.limits.maxBindingsPerBindGroup
            ) {
                throw new RangeError("Combined fog lighting exceeds this device's binding limits.");
            }
            buffer ??= gpu.createBuffer({ label: "fog-selected-lights", size: data.byteLength, usage: BU.UNIFORM | BU.COPY_DST });
            for (let i = 0; i < receivers.length; i++) {
                const receiver = receivers[i];
                if (receiver) {
                    shadowObservers[i] ??= receiver.observe();
                }
            }
            return {
                shader: sourceShader(sources, receivers, fog._lightTransport?.shader ?? null, fog.sun, fog.rayDistanceSampling, extension.phaseFree, extra, cookieBindings?.shader),
                layoutEntries,
                bindGroupEntries: () => [
                    { binding: 3, resource: { buffer: buffer! } },
                    ...receivers.flatMap((receiver) => receiver?.bindGroupEntries() ?? []),
                    ...(extra?.bindGroupEntries() ?? []),
                    ...(cookieBindings?.bindGroupEntries() ?? []),
                ],
                ...(cookies ? { generation: () => cookies!._generation } : {}),
            };
        },
        beginFrame(x, y, z): boolean {
            let changed = addition?.beginFrame() ?? false;
            let cookieChanged = false;
            if (cookies) {
                // Moving or recoloured cookies re-inject but keep history; added/removed/re-copied ones restart it.
                cookieChanged = cookies._data !== cookieData;
                changed ||= cookies._structure !== cookieStructure;
                cookieData = cookies._data;
                cookieStructure = cookies._structure;
            }
            for (let i = 0; i < raw.length; i++) {
                const field = i % 16;
                if (raw[i] !== previousRaw[i]) {
                    // Phase-free history stores direction-independent coefficients (phase is applied at
                    // integration), so an animated sole sun blends like the legacy sun path.
                    changed ||= !(extension.phaseFree && field >= 8 && field <= 10);
                    previousRaw[i] = raw[i]!;
                }
                data[i + 4] = raw[i]! * ((field >= 4 && field <= 6) || (field >= 12 && field <= 14) ? fog._radianceScale : 1);
                if (!Number.isFinite(data[i + 4])) {
                    throw new RangeError("Selected fog light parameters exceed float32 storage.");
                }
            }
            medium[0] = fog.anisotropy;
            medium[1] = fog.density;
            medium[2] = fog.height;
            medium[3] = fog.heightFalloff;
            for (let channel = 0; channel < 3; channel++) {
                medium[channel + 4] = fog.albedo[channel]!;
                medium[channel + 7] = fog.ambientRadiance[channel]!;
            }
            for (let i = 0; i < medium.length; i++) {
                if (medium[i] !== previousMedium[i]) {
                    changed = true;
                    previousMedium[i] = medium[i]!;
                }
            }
            for (let i = 0; i < sources.length; i++) {
                const offset = i * 16;
                const active = raw[offset + 4]! > 0 || raw[offset + 5]! > 0 || raw[offset + 6]! > 0;
                const version = fog.shadowsEnabled && active ? (shadowObservers[i]?.revision ?? 0) : 0;
                if (shadowVersions[i] !== version) {
                    changed = true;
                    shadowVersions[i] = version;
                }
            }
            if (!extension.phaseFree && fog.anisotropy !== 0) {
                const camera = fog._task._config.cam ?? scene.camera;
                if (camera?.ortho) {
                    const world = camera.worldMatrix;
                    changed ||= forwardX !== world[8] || forwardY !== world[9] || forwardZ !== world[10];
                    forwardX = world[8]!;
                    forwardY = world[9]!;
                    forwardZ = world[10]!;
                } else if (!Number.isNaN(forwardX)) {
                    changed = true;
                    forwardX = NaN;
                }
                changed ||= x !== cameraX || y !== cameraY || z !== cameraZ;
            }
            if (changed) {
                fog._temporalReset = true;
            }
            cameraX = x;
            cameraY = y;
            cameraZ = z;
            data[0] = fog.shadowsEnabled ? 1 : 0;
            let dirty = false;
            for (let i = 0; i < data.length; i++) {
                if (data[i] !== uploaded[i]) {
                    dirty = true;
                    uploaded[i] = data[i]!;
                }
            }
            if (dirty) {
                if (!device || !buffer) {
                    throw new Error("Selected fog lighting was not prepared for this device.");
                }
                device.queue.writeBuffer(buffer, 0, data);
            }
            return changed || dirty || cookieChanged;
        },
        dispose(): void {
            disposed = true;
            release();
            addition?.dispose();
        },
        requirePhaseWeighted(): void {
            if (disposed || scene._built || fog._injectionStarted) {
                throw new Error("Phase-weighted fog lighting must be selected before registration.");
            }
            phaseFree = false;
        },
        append(extra): void {
            if (disposed || fog._disposed || scene._built || fog._injectionStarted || addition) {
                throw new Error("Additional fog lighting must be installed once before registration or preparation.");
            }
            const previousPhaseFree = phaseFree;
            addition = extra;
            phaseFree = false;
            try {
                validate();
            } catch (error) {
                addition = null;
                phaseFree = previousPhaseFree;
                throw error;
            }
        },
    };
    validate();
    if (sole?.lightType === "directional") {
        fog.sun = sole;
    }
    fog._lighting = extension;
}
