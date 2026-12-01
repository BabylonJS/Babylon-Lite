import { BU } from "../engine/gpu-flags.js";
import type { RenderTargetSignature } from "../engine/render-target.js";
import { installLinearMaterialGuard } from "../frame-graph/linear-scene-color.js";
import type { _PbrTaskContributor } from "../material/pbr/pbr-flags.js";
import { createVolumetricFogFragment } from "../material/pbr/fragments/volumetric-fog-fragment.js";
import { createVolumeTexture3D, disposeVolumeTexture3D, type VolumeTexture3D } from "../render/volume/volume-texture.js";
import type { SceneContext } from "../scene/scene-core.js";
import type { VolumetricFog } from "./volumetric-fog.js";
import { FOG_PARAMS_FLOAT_COUNT } from "./volumetric-fog-wgsl.js";
import { installVolumetricFogSurfaceExtension } from "./volumetric-fog-surface.js";

interface SurfaceBindings {
    params: GPUBuffer;
    view: GPUTextureView;
    sampler: GPUSampler;
    control: GPUBuffer;
}

interface TransparentFogState {
    fog: VolumetricFog;
    extension: _PbrTaskContributor;
}

let scenes: WeakMap<SceneContext, TransparentFogState> | null = null;

/** Enable sorted alpha-blended PBR fog sampling before registering the fog's scene.
 *  Refractive scene-color transmission and order-independent transparency are not supported.
 */
export function enableVolumetricFogTransparency(fog: VolumetricFog): void {
    const task = fog._task;
    const scene = task.scene;
    if (fog._disposed || task._disposed || scene._built) {
        throw new Error("Volumetric fog transparency requires live fog on an unregistered scene.");
    }
    const existing = scenes?.get(scene);
    if (existing) {
        if (existing.fog !== fog) {
            throw new Error("Volumetric fog transparency was already installed for another fog.");
        }
        return;
    }
    const engine = task.engine;
    const fragment = createVolumetricFogFragment(fog);
    fog._surfaceTransfer = true;
    const enabledData = new Float32Array(4);
    let device: GPUDevice | null = null;
    let control: GPUBuffer | null = null;
    let primary: { source: NonNullable<VolumetricFog["_gpu"]>; bindings: SurfaceBindings } | null = null;
    let fallback: { volume: VolumeTexture3D; bindings: SurfaceBindings } | null = null;
    let current: SurfaceBindings | null = null;
    let disposed = false;
    const release = (): void => {
        control?.destroy();
        control = null;
        if (fallback) {
            fallback.bindings.params.destroy();
            fallback.bindings.control.destroy();
            disposeVolumeTexture3D(fallback.volume);
            fallback = null;
        }
        primary = null;
        current = null;
    };
    const ensureDevice = (): GPUDevice => {
        if (disposed) {
            throw new Error("Volumetric fog transparency resources were disposed.");
        }
        if (device !== engine._device) {
            release();
            device = engine._device;
            control = device.createBuffer({ label: "fog-surface-control", size: 16, usage: BU.UNIFORM | BU.COPY_DST });
            enabledData[0] = NaN;
        }
        return device;
    };
    const identity = (gpu: GPUDevice): SurfaceBindings => {
        if (!fallback) {
            const volume = createVolumeTexture3D(engine, { label: "fog-surface-identity", width: 1, height: 1, depth: 1, format: "rgba16float" });
            let params: GPUBuffer | null = null;
            let disabled: GPUBuffer | null = null;
            try {
                params = gpu.createBuffer({ label: "fog-surface-identity-params", size: FOG_PARAMS_FLOAT_COUNT * 4, usage: BU.UNIFORM });
                disabled = gpu.createBuffer({ label: "fog-surface-identity-control", size: 16, usage: BU.UNIFORM });
                fallback = { volume, bindings: { params, view: volume.view, sampler: volume.sampler, control: disabled } };
            } catch (error) {
                params?.destroy();
                disabled?.destroy();
                disposeVolumeTexture3D(volume);
                throw error;
            }
        }
        return fallback.bindings;
    };
    const extension: _PbrTaskContributor = {
        id: fragment._id,
        phase: "fragment",
        frag: () => fragment,
        _prepareBindGroup(target: RenderTargetSignature): object {
            const gpu = ensureDevice();
            const source = fog._gpu;
            if (target !== task._targetSignature || !source || fog._disposed) {
                current = identity(gpu);
                return current;
            }
            if (primary?.source !== source) {
                if (source.device !== gpu) {
                    throw new Error("Volumetric fog transparency requires current-device fog resources.");
                }
                primary = { source, bindings: { params: source.paramsBuffer, view: source.integrated.view, sampler: source.integrated.sampler, control: control! } };
            }
            const enabled = source.transferEncoder && source.transferEncoder === engine._currentEncoder ? 1 : 0;
            if (enabledData[0] !== enabled) {
                enabledData[0] = enabled;
                gpu.queue.writeBuffer(control!, 0, enabledData);
            }
            current = primary.bindings;
            return current;
        },
        bind(_context, entries, binding) {
            if (!current) {
                throw new Error("Volumetric fog transparency bindings were not prepared.");
            }
            entries.push(
                { binding: binding++, resource: { buffer: current.params } },
                { binding: binding++, resource: current.view },
                { binding: binding++, resource: current.sampler },
                { binding: binding++, resource: { buffer: current.control } }
            );
            return binding;
        },
    };
    (scenes ??= new WeakMap()).set(scene, { fog, extension });
    installVolumetricFogSurfaceExtension(fog, "transfer", extension);
    installLinearMaterialGuard(task, (renderable) => {
        if (renderable._transmissive) {
            throw new Error("Volumetric fog transparency does not support refractive scene-color transmission.");
        }
    });
    const originalDispose = task.dispose.bind(task);
    task.dispose = () => {
        try {
            originalDispose();
        } finally {
            disposed = true;
            release();
            scenes?.delete(scene);
        }
    };
}
