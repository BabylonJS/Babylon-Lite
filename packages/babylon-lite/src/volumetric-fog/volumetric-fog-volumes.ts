import { getEffectiveAspectRatio, getProjectionMatrix } from "../camera/camera.js";
import { SS } from "../engine/gpu-flags.js";
import { createViewVolumeGrid, type ViewVolumeGrid } from "../render/volume/view-volume-grid.js";
import { createFogVolumeSpatial, projectFogVolume, updateFogVolumeSpatial } from "./fog-volume-spatial.js";
import { FOG_VOLUME_SAMPLE_EXPRESSION, validateFogVolume, type FogVolume, type FogVolumeDensityMask, type FogVolumeDensitySource } from "./fog-volume.js";
import type { VolumetricFog, VolumetricFogDensitySource } from "./volumetric-fog.js";
import { _enableVolumetricFogLightSet } from "./volumetric-fog-lights.js";
import { wgsl } from "../shader/wgsl.js";
import type { Texture3D } from "../texture/pixels-texture.js";

const VECTORS_PER_VOLUME = 12;
/** Distinct density-mask textures per selection; binding 64 is their sampler. */
const MAX_DENSITY_MASKS = 4;
const MASK_BINDING = 64;
const BLEND_MODES = ["additive", "multiply", "overwrite", "min", "max"] as const;

/** Select independent media for the existing shared fog integration before registration.
 *  Set legacy density to zero and albedo to white; select lights before this enabler.
 *  Use an explicit global volume for any height fog.
 *  The sum of enabled volume maxima must fit fog.maxDensity.
 *  Volumes combine in selection order through their blend modes; at most four distinct density-mask textures.
 *  Incompatible with environment ambient. Masked volumes do not support device-loss recovery.
 */
export function enableVolumetricFogVolumes(fog: VolumetricFog, volumes: readonly FogVolume[]): void {
    if (fog._disposed || fog._task.scene._built || fog._injectionStarted || fog._densitySource || fog._lightTransport?._analytic) {
        throw new Error("Fog volumes require live, unregistered fog without another density source or analytic sun transport.");
    }
    if (fog._mediumTerms?.some((term) => term.ambient)) {
        throw new Error("Volumetric fog environment ambient cannot be combined with independent fog volumes.");
    }
    if (!Array.isArray(volumes) || new Set(volumes).size !== volumes.length) {
        throw new TypeError("Select each fog volume at most once.");
    }
    const sources: FogVolumeDensitySource[] = [];
    const masks: Texture3D[] = [];
    const modules = new Set<string>();
    const functions = new Map<string, string>();
    let vectors = 1 + volumes.length * VECTORS_PER_VOLUME;
    const records = volumes.map((volume: FogVolume) => {
        validateFogVolume(volume);
        const source = volume.densitySource;
        const count = source?.uniformFloatCount ?? 0;
        if (source) {
            if (
                typeof source.shader !== "string" ||
                !source.shader.trim() ||
                !/^[A-Za-z][A-Za-z0-9_]*$/.test(source.functionName) ||
                !Number.isSafeInteger(count) ||
                count < 0 ||
                count % 4 ||
                (count > 0 && typeof source.writeUniforms !== "function")
            ) {
                throw new TypeError("Fog volume density sources require WGSL, a function name and a complete vec4-aligned uniform writer.");
            }
            const previous = functions.get(source.functionName);
            if (previous !== undefined && previous !== source.shader) {
                throw new Error("Fog volume sampling functions with the same name must use identical WGSL.");
            }
            functions.set(source.functionName, source.shader);
            for (const include of source.includes ?? []) {
                modules.add(include);
            }
            modules.add(source.shader);
        }
        let sourceId = source ? sources.findIndex((entry) => entry.functionName === source.functionName) + 1 : 0;
        if (source && sourceId === 0) {
            sources.push(source);
            sourceId = sources.length;
        }
        const mask = volume.densityMask;
        let maskSlot = mask ? masks.indexOf(mask.texture) + 1 : 0;
        if (mask && maskSlot === 0) {
            maskSlot = masks.push(mask.texture);
            if (masks.length > MAX_DENSITY_MASKS) {
                throw new RangeError(`Fog volumes support at most ${MAX_DENSITY_MASKS} distinct density-mask textures.`);
            }
        }
        const offset = vectors;
        vectors += count / 4;
        if (vectors * 16 > fog._task.engine._device.limits.maxUniformBufferBindingSize) {
            throw new RangeError("Fog volume records and custom uniforms exceed this device's uniform-buffer limit.");
        }
        return {
            volume,
            source,
            sourceId,
            offset,
            count,
            shader: source?.shader,
            functionName: source?.functionName,
            includes: source?.includes?.slice() ?? [],
            spatial: createFogVolumeSpatial(),
            mask: mask as FogVolumeDensityMask | null,
            maskTexture: mask?.texture ?? null,
            maskSlot,
            maskData: new Float64Array(6).fill(NaN),
            physical: new Float64Array(11).fill(NaN),
            uniforms: new Float32Array(count),
            previousUniforms: new Float32Array(count).fill(NaN),
            active: false,
        };
    });
    const packed = new Float32Array(vectors * 4);
    let grid: ViewVolumeGrid | null = null;
    let encoder: GPUCommandEncoder | null | undefined;
    let gpuState: VolumetricFog["_gpu"];
    let previousCameraVersion = -1;
    let previousCamera: typeof fog._task.scene.camera = null;
    let relevant = 0;
    const refresh = (): void => {
        const currentEncoder = fog._task.engine._currentEncoder;
        if (currentEncoder && encoder === currentEncoder && gpuState === fog._gpu) {
            return;
        }
        if (fog.density !== 0 || fog.albedo[0] !== 1 || fog.albedo[1] !== 1 || fog.albedo[2] !== 1) {
            throw new Error("Fog volume mode requires legacy density zero and neutral albedo; set optical properties on FogVolume.");
        }
        if (!Number.isFinite(fog.maxDensity) || fog.maxDensity <= 0) {
            throw new RangeError("Fog volume integration requires a positive finite maxDensity.");
        }
        const task = fog._task;
        const camera = task._config.cam ?? task.scene.camera;
        if (!camera) {
            throw new Error("Fog volumes require the integration camera.");
        }
        const width = task._config.rt._width || task.scene.surface.canvas.width;
        const height = task._config.rt._height || task.scene.surface.canvas.height;
        const projection = getProjectionMatrix(camera, getEffectiveAspectRatio(camera, width, height));
        const far = Math.min(fog.maxDistance, fog.rayDistanceSampling && !camera.ortho ? camera.farPlane * Math.hypot(1, 1 / projection[0]!, 1 / projection[5]!) : camera.farPlane);
        const tileSize = fog._gpu?.grid.tileSize ?? fog.tileSize;
        const depthSlices = fog._gpu?.grid.depth ?? fog.depthSlices;
        if (
            !grid ||
            grid.targetWidth !== width ||
            grid.targetHeight !== height ||
            grid.nearDepth !== camera.nearPlane ||
            grid.farDepth !== far ||
            grid.tileSize !== tileSize ||
            grid.depth !== depthSlices
        ) {
            grid = createViewVolumeGrid({
                targetWidth: width,
                targetHeight: height,
                tileSize,
                depthSlices,
                nearDepth: camera.nearPlane,
                farDepth: far,
                depthMapping: fog.depthMapping,
            });
        }
        packed.fill(0);
        relevant = 0;
        let totalMaximum = 0;
        let red = -1,
            green = -1,
            blue = -1,
            differentAlbedos = false,
            uniformsChanged = false;
        const cameraMoved = previousCamera !== camera || previousCameraVersion !== camera.worldMatrixVersion;
        for (const record of records) {
            const { volume, source, spatial } = record;
            validateFogVolume(volume);
            let includesChanged = (source?.includes?.length ?? 0) !== record.includes.length;
            for (let index = 0; index < record.includes.length; index++) {
                if (record.includes[index] !== source?.includes?.[index]) {
                    includesChanged = true;
                }
            }
            if (
                volume.densitySource !== source ||
                source?.shader !== record.shader ||
                source?.functionName !== record.functionName ||
                (source?.uniformFloatCount ?? 0) !== record.count ||
                includesChanged ||
                volume.densityMask !== record.mask ||
                (record.mask?.texture ?? null) !== record.maskTexture
            ) {
                throw new Error("Fog volume density shader, uniform layout, helper modules and density mask cannot change after installation.");
            }
            source?.validate?.();
            updateFogVolumeSpatial(volume, camera, spatial);
            let physicalChanged = spatial.changed;
            const fade = volume.distanceFade;
            for (let i = 0; i < 11; i++) {
                const value =
                    i === 0
                        ? volume.density
                        : i === 1
                          ? volume.maxDensity
                          : i === 2
                            ? volume.edgeFade
                            : i === 3
                              ? volume.height
                              : i === 4
                                ? volume.heightFalloff
                                : i < 8
                                  ? volume.albedo[i - 5]!
                                  : i === 8
                                    ? BLEND_MODES.indexOf(volume.blendMode)
                                    : (fade?.[i - 9] ?? -1);
                if (record.physical[i] !== value) {
                    physicalChanged = true;
                }
                record.physical[i] = value;
            }
            // Additive media without density add nothing; other blend modes still act at zero (multiply by 0 clears fog).
            const enabled = volume.enabled && volume.visible !== false && (volume.blendMode !== "additive" || (volume.density > 0 && volume.maxDensity > 0));
            if (enabled) {
                totalMaximum += volume.maxDensity;
                if (red < 0) {
                    red = volume.albedo[0];
                    green = volume.albedo[1];
                    blue = volume.albedo[2];
                } else if (red !== volume.albedo[0] || green !== volume.albedo[1] || blue !== volume.albedo[2]) {
                    differentAlbedos = true;
                }
            }
            const active = enabled && (volume.shape === "global" || projectFogVolume(spatial, camera, grid, fog.rayDistanceSampling, fog.maxDistance));
            if (physicalChanged || active !== record.active || (active && cameraMoved && (volume.space === "camera" || fog.anisotropy !== 0))) {
                fog._temporalReset = true;
            }
            record.active = active;
            if (!active) {
                continue;
            }
            const start = (1 + relevant++ * VECTORS_PER_VOLUME) * 4;
            for (let row = 0; row < 3; row++) {
                for (let col = 0; col < 4; col++) {
                    packed[start + row * 4 + col] = spatial.inverseData[col * 4 + row]!;
                }
            }
            packed[start + 12] = volume.density;
            packed[start + 13] = volume.maxDensity;
            packed[start + 14] = volume.edgeFade;
            packed[start + 15] = volume.shape === "box" ? 0 : volume.shape === "ellipsoid" ? 1 : volume.shape === "custom" ? 2 : 3;
            for (let i = 0; i < 3; i++) {
                packed[start + 16 + i] = volume.albedo[i]!;
                packed[start + 20 + i] = (spatial.local[i]! + spatial.local[i + 3]!) / 2;
                packed[start + 24 + i] = (spatial.local[i + 3]! - spatial.local[i]!) / 2;
            }
            packed[start + 19] = volume.height;
            packed[start + 23] = volume.heightFalloff;
            packed[start + 27] = record.sourceId;
            const global = volume.shape === "global";
            packed[start + 28] = global ? 0 : spatial.minX;
            packed[start + 29] = global ? 0 : spatial.minY;
            packed[start + 30] = global ? grid.width : spatial.maxX;
            packed[start + 31] = global ? grid.height : spatial.maxY;
            packed[start + 32] = record.offset;
            packed[start + 33] = global ? 0 : spatial.minZ;
            packed[start + 34] = global ? grid.depth : spatial.maxZ;
            if (record.mask) {
                // Mask tiling and offset scroll like density-source uniforms: history blends instead of resetting.
                for (let i = 0; i < 3; i++) {
                    const tiling = record.mask.tiling[i]!;
                    const shift = record.mask.offset[i]!;
                    uniformsChanged ||= record.maskData[i] !== tiling || record.maskData[i + 3] !== shift;
                    record.maskData[i] = tiling;
                    record.maskData[i + 3] = shift;
                    packed[start + 36 + i] = tiling;
                    packed[start + 40 + i] = shift;
                }
                packed[start + 39] = record.maskSlot;
            }
            packed[start + 44] = fade?.[0] ?? 0;
            packed[start + 45] = fade?.[1] ?? 0;
            packed[start + 46] = fade ? 1 : 0;
            packed[start + 47] = BLEND_MODES.indexOf(volume.blendMode);
            if (source && record.count) {
                record.uniforms.fill(NaN);
                source.writeUniforms!(record.uniforms);
                for (let i = 0; i < record.count; i++) {
                    const value = record.uniforms[i]!;
                    if (!Number.isFinite(value)) {
                        throw new RangeError("Fog volume density uniforms must be completely filled with finite values.");
                    }
                    if (value !== record.previousUniforms[i]) {
                        uniformsChanged = true;
                    }
                    record.previousUniforms[i] = value;
                }
                packed.set(record.uniforms, record.offset * 4);
            }
        }
        if (!Number.isFinite(totalMaximum) || totalMaximum > fog.maxDensity * (1 + 1e-12)) {
            throw new RangeError("Enabled fog volume maxima exceed fog.maxDensity; increase the integration's explicit safety ceiling.");
        }
        if (uniformsChanged && differentAlbedos) {
            fog._temporalReset = true;
        }
        packed[0] = relevant;
        // Distance fades measure from the integration camera.
        packed[1] = camera.worldMatrix[12]!;
        packed[2] = camera.worldMatrix[13]!;
        packed[3] = camera.worldMatrix[14]!;
        previousCameraVersion = camera.worldMatrixVersion;
        previousCamera = camera;
        encoder = currentEncoder;
        gpuState = fog._gpu;
    };
    // The density sample fills invocation-private tint before the lighting hook consumes it.
    // An all-ones froxel id samples without froxel culling (light-space passes such as self-shadowing).
    // Additive volumes fade their density; other blend modes fade toward the media selected before them.
    const shader = `struct FogVolumeParams{data:array<vec4f,${vectors}>,};
@group(0)@binding(2)var<uniform> fogVolumes:FogVolumeParams;
var<private> fogVolumeTint:vec3f;
fn fogVolumeUniform(offset:u32)->vec4f{return fogVolumes.data[offset];}
${[...modules].join("\n")}
${
    masks.length
        ? `@group(0)@binding(${MASK_BINDING})var fogVolumeMaskSampler:sampler;
${masks.map((_, index) => `@group(0)@binding(${MASK_BINDING + 1 + index})var fogVolumeMask${index}:texture_3d<f32>;`).join("\n")}
fn fogVolumeMask(slot:u32,uvw:vec3f)->f32{
${masks.map((_, index) => `if(slot==${index + 1}u){return textureSampleLevel(fogVolumeMask${index},fogVolumeMaskSampler,uvw,0.0).r;}`).join("\n")}
return 1.0;
}`
        : ""
}
fn fogVolumeDensityAt(worldPosition:vec3f,id:vec3u)->f32{
var result=vec4f(0.0);
for(var i=0u;i<u32(fogVolumes.data[0].x);i++){
let o=1u+i*${VECTORS_PER_VOLUME}u;
let tile=fogVolumes.data[o+7u];let region=fogVolumes.data[o+8u];
if(id.x!=4294967295u&&(id.x<u32(tile.x)||id.y<u32(tile.y)||id.x>=u32(tile.z)||id.y>=u32(tile.w)||id.z<u32(region.y)||id.z>=u32(region.z))){continue;}
let point=vec4f(worldPosition,1.0);
let p=vec3f(dot(fogVolumes.data[o],point),dot(fogVolumes.data[o+1u],point),dot(fogVolumes.data[o+2u],point));
let medium=fogVolumes.data[o+3u];let colour=fogVolumes.data[o+4u];
let center=fogVolumes.data[o+5u];let extent=fogVolumes.data[o+6u];
let blend=fogVolumes.data[o+11u];
var fade=1.0;
if(medium.w!=3.0){
let q=abs((p-center.xyz)/extent.xyz);
var distance=max(q.x,max(q.y,q.z));
if(medium.w==1.0){distance=length(q);}
if(distance>=1.0){continue;}
if(medium.z>0.0){fade=1.0-smoothstep(1.0-medium.z,1.0,distance);}
}
if(blend.z>0.0){fade*=1.0-smoothstep(blend.x,blend.y,distance(worldPosition,fogVolumes.data[0].yzw));}
if(fade<=0.0){continue;}
var mask=1.0;
${sources.map((source, index) => `if(extent.w==${index + 1}.0){mask*=max(0.0,${source.functionName}(p,u32(region.x)));}`).join("\n")}
${
    masks.length
        ? `let maskInfo=fogVolumes.data[o+9u];
if(maskInfo.w>0.0){
var uvw=p*maskInfo.xyz;
if(medium.w!=3.0){uvw=((p-center.xyz)/(2.0*extent.xyz)+vec3f(0.5))*maskInfo.xyz;}
mask*=max(0.0,fogVolumeMask(u32(maskInfo.w),uvw+fogVolumes.data[o+10u].xyz));
}`
        : ""
}
let mode=u32(blend.w);
if(mode==0u){mask*=fade;if(mask<=0.0){continue;}}
var density=medium.x*mask;
if(center.w>0.0){density*=exp(clamp(-center.w*(p.y-colour.w),-80.0,80.0));}
density=clamp(density,0.0,medium.y);
let value=vec4f(density*colour.xyz,density);
if(mode==0u){result+=value;continue;}
let albedo=select(colour.xyz,result.rgb/max(result.a,1e-30),result.a>0.0);
var blended=value;
if(mode==1u){blended=vec4f(result.rgb*colour.xyz*density,result.a*density);}
if(mode==3u){let a=min(result.a,density);blended=vec4f(min(albedo,colour.xyz)*a,a);}
if(mode==4u){let a=max(result.a,density);blended=vec4f(max(albedo,colour.xyz)*a,a);}
result=mix(result,blended,fade);
}
fogVolumeTint=result.rgb/max(result.a,1e-30);
return result.a;
}`;
    const maskDevice = masks.length ? fog._task.engine._device : null;
    const assertMaskDevice = (device: GPUDevice): void => {
        if (maskDevice && maskDevice !== device) {
            throw new Error("Fog volumes with density masks do not support device-loss recovery; recreate the masks and fog on the replacement device.");
        }
    };
    let maskEntries: GPUBindGroupEntry[] | null = null;
    const source: VolumetricFogDensitySource = {
        shader,
        sampleExpression: FOG_VOLUME_SAMPLE_EXPRESSION,
        uniformFloatCount: packed.length,
        ...(masks.length
            ? {
                  _layoutEntries: [
                      { binding: MASK_BINDING, visibility: SS.COMPUTE, sampler: { type: "filtering" } },
                      ...masks.map((_, index) => ({ binding: MASK_BINDING + 1 + index, visibility: SS.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } }) as const),
                  ],
                  _bindGroupEntries(device: GPUDevice): GPUBindGroupEntry[] {
                      assertMaskDevice(device);
                      if (!maskEntries) {
                          const sampler = device.createSampler({
                              label: "fog-volume-mask",
                              addressModeU: "repeat",
                              addressModeV: "repeat",
                              addressModeW: "repeat",
                              magFilter: "linear",
                              minFilter: "linear",
                              mipmapFilter: "linear",
                          });
                          maskEntries = [
                              { binding: MASK_BINDING, resource: sampler },
                              ...masks.map((texture, index) => ({ binding: MASK_BINDING + 1 + index, resource: texture.view })),
                          ];
                      }
                      return maskEntries;
                  },
              }
            : {}),
        isEmpty() {
            refresh();
            return relevant === 0;
        },
        validate() {
            if (source.sampleExpression !== FOG_VOLUME_SAMPLE_EXPRESSION) {
                throw new Error("Fog volume sample expression cannot change.");
            }
            refresh();
        },
        writeUniforms(data) {
            refresh();
            data.set(packed);
        },
    };
    refresh();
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
    const lighting = fog._lighting!;
    if (lighting.phaseFree && !lighting.requirePhaseWeighted) {
        throw new Error("Fog volumes require phase-weighted incident lighting.");
    }
    lighting.requirePhaseWeighted?.();
    const prepare = lighting.prepare.bind(lighting);
    lighting.prepare = async (device) => {
        assertMaskDevice(device);
        const prepared = await prepare(device);
        return {
            ...prepared,
            functionName: "fogVolumeIncidentLighting",
            shader: wgsl`${prepared.shader}
fn fogVolumeIncidentLighting(p:vec3f,z:f32,ray:vec3f,id:vec3u)->vec3f{
return fogVolumeTint*${prepared.functionName ?? "fogIncidentLighting"}(p,z,ray,id);
}`,
        };
    };
    fog._densitySource = source;
    fog._densityShader = shader;
    fog._densityUniformFloatCount = packed.length;
    fog._temporalReset = true;
}
