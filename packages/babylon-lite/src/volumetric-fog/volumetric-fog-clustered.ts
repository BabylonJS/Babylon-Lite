import { BU, SS } from "../engine/gpu-flags.js";
import { getViewMatrix } from "../camera/camera.js";
import { packMat4IntoF32 } from "../math/pack-mat4-into-f32.js";
import type { ClusteredLightContainer, ClusteredPointLight, ClusteredSpotLight } from "../light/clustered.js";
import { _enableVolumetricFogLightSet } from "./volumetric-fog-lights.js";
import type { VolumetricFog, VolumetricFogAdditionalLighting } from "./volumetric-fog.js";
import { wgsl, type WgslSource } from "../shader/wgsl.js";

/** Fog-only controls for a scene's existing unshadowed clustered lights. */
export interface VolumetricFogClusteredLightOptions {
    /** Mutable incident-radiance multiplier; does not change surface lighting. Default 1. */
    radianceScale?: number;
    /** Fixed distance attenuation: surface-matching glTF or bounded linear range. Default gltf. */
    readonly falloff?: "gltf" | "standard";
}

function clusteredFogShader(binding: number, spots: boolean, standard: boolean): WgslSource {
    return wgsl`struct FogClusterParams{
tileCountX:u32,tileCountY:u32,zSlices:u32,lightCount:u32,
sliceScale:f32,sliceBias:f32,dataTextureWidth:u32,batchCount:u32,
};
struct FogClusterControl{view:mat4x4f,radiance:vec4f,};
@group(0)@binding(${binding})var<uniform> fogClusterParams:FogClusterParams;
@group(0)@binding(${binding + 1})var fogClusterLights:texture_2d<f32>;
@group(0)@binding(${binding + 2})var fogClusterCells:texture_2d<u32>;
@group(0)@binding(${binding + 3})var fogClusterIndices:texture_2d<u32>;
@group(0)@binding(${binding + 4})var<uniform> fogClusterControl:FogClusterControl;
fn fogClusterTexel(index:u32)->vec2u{return vec2u(index%fogClusterParams.dataTextureWidth,index/fogClusterParams.dataTextureWidth);}
fn fogClusteredLighting(position:vec3f,phasePosition:vec3f,worldRay:vec3f)->vec3f{
var result=vec3f(0.0);
if(fogClusterParams.lightCount==0u||fogClusterControl.radiance.x==0.0){return result;}
let viewPosition=(fogClusterControl.view*vec4f(position,1.0)).xyz;
var ndc=viewPosition.xy*fogParams.depth.zw;
if(fogParams.screen.w==0.0){ndc/=max(viewPosition.z,0.0001);}
else{ndc+=fogParams.projection.xy;}
let tile=vec2u(clamp(vec2f(ndc.x*0.5+0.5,0.5-ndc.y*0.5)*vec2f(f32(fogClusterParams.tileCountX),f32(fogClusterParams.tileCountY)),vec2f(0.0),vec2f(f32(fogClusterParams.tileCountX-1u),f32(fogClusterParams.tileCountY-1u))));
let z=u32(clamp(i32(log(max(viewPosition.z,0.0001))*fogClusterParams.sliceScale+fogClusterParams.sliceBias),0,i32(fogClusterParams.zSlices)-1));
let slice=textureLoad(fogClusterCells,fogClusterTexel(z),0);
if(slice.x>slice.y){return result;}
let first=slice.x;
let last=min(slice.y,fogClusterParams.lightCount-1u);
for(var batch=first/32u;batch<=last/32u;batch++){
let offset=batch*32u;
let maskIndex=(tile.x*fogClusterParams.tileCountY+tile.y)*fogClusterParams.batchCount+batch;
var mask=textureLoad(fogClusterIndices,fogClusterTexel(maskIndex),0).x;
let start=max(first,offset)-offset;
mask=extractBits(mask,start,min(last-offset+1u,32u)-start);
while(mask!=0u){
let bit=firstTrailingBit(mask);
mask&=mask-1u;
let index=(offset+start+bit)*${spots ? "3u" : "2u"};
let positionRange=textureLoad(fogClusterLights,fogClusterTexel(index),0);
let colorIntensity=textureLoad(fogClusterLights,fogClusterTexel(index+1u),0);
let delta=positionRange.xyz-position;
let d2=dot(delta,delta);
let distance=sqrt(d2);
let range=max(positionRange.w,0.0001);
if(distance<range){
let L=delta/max(distance,0.0001);
${
    standard
        ? "var attenuation=max(0.0,1.0-distance/range);"
        : "let fraction=d2/max(range*range,0.0000001);\nvar smoothRange=clamp(1.0-fraction*fraction,0.0,1.0);\nsmoothRange*=smoothRange;\nvar attenuation=smoothRange/max(d2,0.0000001);"
}
${
    spots
        ? `let cone=textureLoad(fogClusterLights,fogClusterTexel(index+2u),0);
if(cone.w>=0.0){
let weight=clamp((dot(-cone.xyz,L)-cone.w)/max(1.0-cone.w,0.001),0.0,1.0);
attenuation*=weight*weight;
}`
        : ""
}
let phaseDelta=positionRange.xyz-phasePosition;
let phaseD2=dot(phaseDelta,phaseDelta);
let phaseL=phaseDelta/max(sqrt(phaseD2),0.0001);
let phase=select(0.07957747154594767,fogScatteringPhase(fogParams.scatter.w,clamp(dot(phaseL,worldRay),-1.0,1.0)),phaseD2>0.00000001);
result+=(colorIntensity.rgb*colorIntensity.a)*fogClusterControl.radiance.x*attenuation*phase;
}
}
}
return result;
}`;
}

/** Add a registered container's point/spot lights to volumetric scattering.
 *  Install after any ordinary fog-light selection, before registering the scene.
 *  Reuses the surface cluster textures; clustered lights do not cast fog shadows.
 */
export function enableVolumetricFogClusteredLights(fog: VolumetricFog, container: ClusteredLightContainer, options: VolumetricFogClusteredLightOptions = {}): void {
    const scene = fog._task.scene;
    const shared = scene._clusteredLightGpuState;
    if (fog._disposed || scene._built || fog._injectionStarted || fog._preparedInjection || fog._lightTransport) {
        throw new Error("Clustered fog lighting requires live unregistered fog without sole-sun atmospheric surface attenuation.");
    }
    if (scene._clusteredLightContainer !== container || !shared) {
        throw new Error("Register the selected clustered light container on the fog's scene first.");
    }
    const falloff = options.falloff ?? "gltf";
    if (falloff !== "gltf" && falloff !== "standard") {
        throw new RangeError("Clustered fog falloff must be gltf or standard.");
    }
    const pointCount = container.pointLights.length;
    const spotCount = container.spotLights.length;
    const tilesX = container.horizontalTiles,
        tilesY = container.verticalTiles,
        slices = container.zSlices;
    const snapshot = new Float64Array((pointCount + spotCount) * 12).fill(NaN);
    const bound: [number, number, number] = [0, 0, 0];
    const data = new Float32Array(20);
    const uploaded = new Float32Array(20).fill(NaN);
    let version = NaN;
    let multiplier = NaN;
    let pendingChange = false;
    let buffer: GPUBuffer | null = null;
    let device: GPUDevice | null = null;
    let disposed = false;
    const extension: VolumetricFogAdditionalLighting = {
        validate(_ambient, direct): void {
            if (
                disposed ||
                fog._lightTransport ||
                scene._clusteredLightContainer !== container ||
                scene._clusteredLightGpuState !== shared ||
                container.pointLights.length !== pointCount ||
                container.spotLights.length !== spotCount ||
                container.horizontalTiles !== tilesX ||
                container.verticalTiles !== tilesY ||
                container.zSlices !== slices ||
                (options.falloff ?? "gltf") !== falloff
            ) {
                throw new Error("Clustered fog ownership, layout and attenuation must remain fixed; sole-sun surface attenuation is incompatible.");
            }
            const scale = options.radianceScale ?? 1;
            if (!Number.isFinite(scale) || scale < 0) {
                throw new RangeError("Clustered fog radianceScale must be finite and nonnegative.");
            }
            if (version !== container._version) {
                bound.fill(0);
                for (let index = 0; index < pointCount + spotCount; index++) {
                    const spot: ClusteredSpotLight | undefined = index >= pointCount ? container.spotLights[index - pointCount] : undefined;
                    const light: ClusteredPointLight = spot ?? container.pointLights[index]!;
                    const active = light.range > 0 && light.intensity > 0;
                    for (let field = 0; field < 12; field++) {
                        const value =
                            field < 3
                                ? light.position[field]!
                                : field === 3
                                  ? light.range
                                  : field < 7
                                    ? light.diffuse[field - 4]!
                                    : field === 7
                                      ? light.intensity
                                      : field < 11
                                        ? (spot?.direction[field - 8] ?? 0)
                                        : (spot?.angle ?? 0);
                        if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value)) || (field >= 3 && field <= 7 && value < 0)) {
                            throw new RangeError("Clustered fog lights require finite float32 inputs, nonnegative colour/intensity/range, and a valid direction.");
                        }
                        const packed = active ? value : 0;
                        if (snapshot[index * 12 + field] !== packed) {
                            snapshot[index * 12 + field] = packed;
                            pendingChange ||= scale > 0;
                        }
                    }
                    if (spot && Math.hypot(spot.direction[0], spot.direction[1], spot.direction[2]) <= 1e-8) {
                        throw new RangeError("Clustered fog spot direction must be nonzero.");
                    }
                    if (active) {
                        for (let channel = 0; channel < 3; channel++) {
                            const radiance = light.diffuse[channel]! * light.intensity;
                            if (!Number.isFinite(Math.fround(radiance))) {
                                throw new RangeError("Clustered light radiance exceeds float32 storage.");
                            }
                            bound[channel] = bound[channel]! + radiance * (falloff === "gltf" ? 1e7 : 1);
                        }
                    }
                }
                version = container._version;
            }
            pendingChange ||= multiplier !== scale;
            multiplier = scale;
            for (let channel = 0; channel < 3; channel++) {
                direct[channel] = direct[channel]! + bound[channel]! * scale;
            }
        },
        async prepare(gpu, firstBinding) {
            if (gpu !== shared._device) {
                throw new Error("Clustered fog requires current-device scene cluster resources; rebuild the scene after device replacement.");
            }
            if (gpu !== device) {
                buffer?.destroy();
                buffer = null;
                uploaded.fill(NaN);
                pendingChange = true;
                device = gpu;
            }
            buffer ??= gpu.createBuffer({ label: "fog-cluster-control", size: data.byteLength, usage: BU.UNIFORM | BU.COPY_DST });
            return {
                functionName: "fogClusteredLighting",
                shader: clusteredFogShader(firstBinding, !!shared._hasSpots, falloff === "standard"),
                layoutEntries: [
                    { binding: firstBinding, visibility: SS.COMPUTE, buffer: { type: "uniform", minBindingSize: 32 } },
                    { binding: firstBinding + 1, visibility: SS.COMPUTE, texture: { sampleType: "unfilterable-float" } },
                    { binding: firstBinding + 2, visibility: SS.COMPUTE, texture: { sampleType: "uint" } },
                    { binding: firstBinding + 3, visibility: SS.COMPUTE, texture: { sampleType: "uint" } },
                    { binding: firstBinding + 4, visibility: SS.COMPUTE, buffer: { type: "uniform", minBindingSize: data.byteLength } },
                ],
                bindGroupEntries: () => [
                    { binding: firstBinding, resource: { buffer: shared.paramsBuffer } },
                    { binding: firstBinding + 1, resource: shared.lightsView },
                    { binding: firstBinding + 2, resource: shared.cellsView },
                    { binding: firstBinding + 3, resource: shared.indicesView },
                    { binding: firstBinding + 4, resource: { buffer: buffer! } },
                ],
            };
        },
        beginFrame(): boolean {
            if (!device || !buffer) {
                throw new Error("Clustered fog lighting was not prepared.");
            }
            const task = fog._task;
            const camera = task._config.cam ?? scene.camera;
            if (!camera) {
                throw new Error("Clustered fog requires the active render camera.");
            }
            shared.refresh(camera, task._config.rt._width, task._config.rt._height);
            packMat4IntoF32(data, getViewMatrix(camera));
            data[16] = (options.radianceScale ?? 1) * fog._radianceScale;
            let dirty = false;
            for (let i = 0; i < data.length; i++) {
                if (!Number.isFinite(data[i])) {
                    throw new RangeError("Clustered fog uniforms exceed float32 storage.");
                }
                if (data[i] !== uploaded[i]) {
                    uploaded[i] = data[i]!;
                    dirty = true;
                }
            }
            if (dirty) {
                device.queue.writeBuffer(buffer, 0, data);
            }
            const changed = pendingChange;
            pendingChange = false;
            return changed;
        },
        dispose(): void {
            disposed = true;
            buffer?.destroy();
            buffer = null;
        },
    };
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
                : [],
            extension
        );
    } else if (fog._lighting.append) {
        fog._lighting.append(extension);
    } else {
        throw new Error("The current fog lighting implementation cannot accept additive clustered lighting.");
    }
}
