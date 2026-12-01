import { BU, SS } from "../engine/gpu-flags.js";
import type { _PbrTaskContributor } from "../material/pbr/pbr-flags.js";
import { writeWorldLightDirection } from "../light/light-base.js";
import { onBeforeRender } from "../scene/scene-core.js";
import { wgsl, type WgslSource } from "../shader/wgsl.js";
import type { VolumetricFog } from "./volumetric-fog.js";
import { installVolumetricFogSurfaceExtension } from "./volumetric-fog-surface.js";

/** @internal Transmission to an upward directional light through the global height atmosphere. */
export function heightFogSunTransmittance(height: number, density: number, baseHeight: number, falloff: number, cosine: number): number {
    if (density === 0) {
        return 1;
    }
    if (falloff === 0) {
        return 0;
    }
    const path = Math.max(baseHeight - height, 0) + Math.exp(-Math.max(height - baseHeight, 0) * falloff) / falloff;
    return Math.exp((-density * path) / Math.max(cosine, 0.001));
}

/** @internal Shared height-atmosphere equation for froxels and PBR surfaces. */
export function heightFogSunTransmittanceWgsl(): WgslSource {
    return wgsl`fn heightFogSunTransmittance(height:f32,density:f32,baseHeight:f32,falloff:f32,cosine:f32)->f32{
if(density==0.0){return 1.0;}
if(falloff==0.0){return 0.0;}
let path=max(baseHeight-height,0.0)+exp(-max(height-baseHeight,0.0)*falloff)/falloff;
return exp(-density*path/max(cosine,0.001));
}`;
}

/** Attenuate the scene's sole directional sun through the fog's global height atmosphere.
 *  Install before registration. Environment and emissive illumination remain unchanged.
 */
export function enableVolumetricFogSunAttenuation(fog: VolumetricFog): void {
    const task = fog._task;
    const scene = task.scene;
    if (fog._disposed || task._disposed || scene._built || fog._lightTransport) {
        throw new Error("Volumetric fog sun attenuation requires live, unregistered fog without another light-transport feature.");
    }
    const validate = (): void => {
        if (fog._densitySource?.sampleExpression) {
            throw new Error("Analytic surface sun attenuation requires the legacy global height medium, not independent fog volumes.");
        }
        const clustered = scene._clusteredLightContainer;
        if (
            !fog.sun ||
            scene.lights.length !== 1 ||
            scene.lights[0] !== fog.sun ||
            (fog._lighting && !fog._lighting.phaseFree) ||
            (clustered && (clustered.pointLights.length > 0 || clustered.spotLights.length > 0))
        ) {
            throw new Error("Volumetric fog sun attenuation currently requires the fog's sun as the scene's only light.");
        }
    };
    validate();
    const helper = heightFogSunTransmittanceWgsl();
    fog._lightTransport = {
        _analytic: true,
        validate,
        shader: wgsl`${helper}
fn fogLightTransmittance(position:vec3f)->f32{
return heightFogSunTransmittance(position.y,fogParams.fog.x,fogParams.fog.y,fogParams.fog.z,-fogParams.sunDirection.y);
}`,
    };
    const data = new Float32Array(8);
    const previous = new Float32Array(8);
    const disabledControl = new Float32Array(4);
    previous.fill(NaN);
    let device: GPUDevice | null = null;
    let active: { buffer: GPUBuffer } | null = null;
    let disabled: { buffer: GPUBuffer } | null = null;
    let current: { buffer: GPUBuffer } | null = null;
    const release = (): void => {
        active?.buffer.destroy();
        disabled?.buffer.destroy();
        active = disabled = current = null;
    };
    const update = (): void => {
        if (device !== task.engine._device) {
            release();
            device = task.engine._device;
        }
        if (!active) {
            return;
        }
        if (fog._disposed) {
            if (previous[4] !== 0) {
                device!.queue.writeBuffer(active.buffer, 16, disabledControl);
                previous[4] = 0;
            }
            return;
        }
        validate();
        const sun = fog.sun!;
        writeWorldLightDirection(data, 4, sun.worldMatrix, sun.direction);
        data[0] = fog.density;
        data[1] = fog.height;
        data[2] = fog.heightFalloff;
        data[3] = Math.max(-data[5]!, 0.001);
        data[4] = fog.enabled ? 1 : 0;
        data[5] = data[6] = data[7] = 0;
        let changed = false;
        for (let index = 0; index < data.length; index++) {
            if (!Number.isFinite(data[index])) {
                throw new RangeError("Volumetric fog sun attenuation requires finite physical uniforms.");
            }
            changed ||= data[index] !== previous[index];
        }
        if (data[0]! < 0 || data[2]! < 0) {
            throw new RangeError("Volumetric fog sun attenuation requires nonnegative density and height falloff.");
        }
        if (changed) {
            device!.queue.writeBuffer(active.buffer, 0, data);
            previous.set(data);
        }
    };
    const extension: _PbrTaskContributor = {
        id: "volumetric-fog-sun-attenuation",
        phase: "fragment",
        frag: () => ({
            _id: "volumetric-fog-sun-attenuation",
            _bindings: [{ _name: "fogHeightSun", _type: { _kind: "uniform-buffer" }, _visibility: SS.FRAGMENT }],
            _helperFunctions: wgsl`struct fogHeightSunUniforms{medium:vec4f,control:vec4f,};\n${helper}`,
            _fragmentSlots: {
                AD: wgsl`if(fogHeightSun.control.x>0.0){
let sunTransmission=heightFogSunTransmittance(input.worldPos.y,fogHeightSun.medium.x,fogHeightSun.medium.y,fogHeightSun.medium.z,fogHeightSun.medium.w);
directDiffuse*=sunTransmission;
directSpecular*=sunTransmission;
}`,
            },
        }),
        _prepareBindGroup(target): object {
            const gpu = task.engine._device;
            if (device !== gpu) {
                release();
                device = gpu;
            }
            if (target !== task._targetSignature || fog._disposed) {
                disabled ??= { buffer: gpu.createBuffer({ label: "fog-sun-disabled", size: 32, usage: BU.UNIFORM }) };
                current = disabled;
            } else {
                if (!active) {
                    active = { buffer: gpu.createBuffer({ label: "fog-sun-atmosphere", size: 32, usage: BU.UNIFORM | BU.COPY_DST }) };
                    previous.fill(NaN);
                    update();
                }
                current = active;
            }
            return current;
        },
        bind(_context, entries, binding) {
            if (!current) {
                throw new Error("Volumetric fog sun attenuation bindings were not prepared.");
            }
            entries.push({ binding, resource: { buffer: current.buffer } });
            return binding + 1;
        },
    };
    installVolumetricFogSurfaceExtension(fog, "lighting", extension);
    onBeforeRender(scene, update);
    const dispose = task.dispose.bind(task);
    task.dispose = () => {
        try {
            dispose();
        } finally {
            release();
        }
    };
}
