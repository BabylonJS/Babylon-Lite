import { F32 } from "../engine/typed-arrays.js";
import type { EngineContext } from "../engine/engine.js";
import type { RenderTargetSignature } from "../engine/render-target.js";
import { targetSignatureKey } from "../engine/render-target-signature.js";
import type { Mesh } from "../mesh/mesh.js";
import type { Material } from "../material/material.js";
import type { DrawUpdateContext, MeshGroupBuildResult, MeshGroupBuilder, MeshRebuilder, MeshRebuildResources, Renderable } from "../render/renderable.js";
import type { SceneContext } from "../scene/scene-core.js";
import { getSceneBindGroupLayout } from "../render/scene-helpers.js";
import { createUniformBuffer } from "../resource/uniform-buffer.js";
import { packMat4IntoF32 } from "../math/pack-mat4-into-f32.js";
import { SS } from "../engine/gpu-flags.js";
import { wgsl } from "../shader/wgsl.js";

interface PhysicsDebugLineMaterial extends Material {
    color: [number, number, number, number];
}

interface CameraSlot {
    camera: DrawUpdateContext["_camera"];
    data: Float32Array;
    ubo: GPUBuffer;
    bindGroup: GPUBindGroup;
    worldVersion: number;
    cameraVersion: number;
    frame: number;
}

const LINE_WGSL = wgsl`
struct SceneUniforms { viewProjection: mat4x4<f32>, };
struct MeshUniforms { world: mat4x4<f32>, };
struct MaterialUniforms { color: vec4<f32>, };
@group(0) @binding(0) var<uniform> scene: SceneUniforms;
@group(1) @binding(0) var<uniform> mesh: MeshUniforms;
@group(1) @binding(1) var<uniform> mat: MaterialUniforms;
struct VertexOutput { @builtin(position) clipPos: vec4<f32>, };
@vertex fn vsMain(@location(0) position: vec3<f32>) -> VertexOutput {
var out: VertexOutput;
out.clipPos = scene.viewProjection * mesh.world * vec4<f32>(position, 1.0);
return out;
}
@fragment fn fsMain() -> @location(0) vec4<f32> {
return mat.color;
}`;

let _cachedDevice: GPUDevice | null = null;
let _meshBGL: GPUBindGroupLayout | null = null;
let _pipelineCache: Map<string, GPURenderPipeline> | null = null;
let _frameClocks: WeakMap<SceneContext, { frame: number }> | null = null;

/** Per-scene frame counter advanced by a before-render hook, i.e. at the actual frame boundary. */
function getFrameClock(scene: SceneContext): { frame: number } {
    const clocks = (_frameClocks ??= new WeakMap());
    let clock = clocks.get(scene);
    if (!clock) {
        const tick = { frame: 0 };
        clocks.set(scene, tick);
        scene._beforeRender.push(() => {
            tick.frame++;
        });
        clock = tick;
    }
    return clock;
}

function ensureDevice(engine: EngineContext): void {
    if (_cachedDevice !== engine._device) {
        _cachedDevice = engine._device;
        _meshBGL = null;
        _pipelineCache = null;
    }
}

function getMeshBindGroupLayout(engine: EngineContext): GPUBindGroupLayout {
    ensureDevice(engine);
    if (!_meshBGL) {
        _meshBGL = engine._device.createBindGroupLayout({
            label: "physics-debug-line-mesh",
            entries: [
                { binding: 0, visibility: SS.VERTEX, buffer: { type: "uniform" } },
                { binding: 1, visibility: SS.FRAGMENT, buffer: { type: "uniform" } },
            ],
        });
    }
    return _meshBGL;
}

function getPipelineCache(): Map<string, GPURenderPipeline> {
    if (!_pipelineCache) {
        _pipelineCache = new Map();
    }
    return _pipelineCache;
}

function getOrCreateLinePipeline(engine: EngineContext, sig: RenderTargetSignature): GPURenderPipeline {
    ensureDevice(engine);
    const key = targetSignatureKey(sig);
    const cache = getPipelineCache();
    const cached = cache.get(key);
    if (cached) {
        return cached;
    }
    if (!sig._colorFormat) {
        throw new Error("Physics debug lines require a color render target.");
    }

    const device = engine._device;
    const module = device.createShaderModule({ code: LINE_WGSL });
    const pipeline = device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [getSceneBindGroupLayout(engine), getMeshBindGroupLayout(engine)] }),
        vertex: {
            module,
            entryPoint: "vsMain",
            buffers: [
                {
                    arrayStride: 12,
                    attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
                },
            ],
        },
        fragment: {
            module,
            entryPoint: "fsMain",
            targets: [{ format: sig._colorFormat }],
        },
        depthStencil: sig._depthStencilFormat
            ? {
                  format: sig._depthStencilFormat,
                  depthCompare: "always",
                  depthWriteEnabled: false,
              }
            : undefined,
        multisample: { count: sig._sampleCount },
        primitive: { topology: "line-list" },
    });
    cache.set(key, pipeline);
    return pipeline;
}

function clearPhysicsDebugLinePipelineCache(): void {
    _pipelineCache = null;
    _meshBGL = null;
    _cachedDevice = null;
}

function buildLineRenderable(scene: SceneContext, mesh: Mesh, materialOverride?: Material, resources?: MeshRebuildResources): Renderable {
    const engine = scene.surface.engine;
    const material = (materialOverride ?? mesh.material) as PhysicsDebugLineMaterial;
    const disposers = resources?._lifetimeDisposers ?? [];
    if (!resources) {
        scene._meshDisposables.set(mesh, disposers);
    }
    const materialData = new F32(4);
    materialData.set(material.color);
    const materialUBO = createUniformBuffer(engine, materialData);
    disposers.push(() => materialUBO.destroy());

    // Absolute world data is camera-independent, so every non-floating-origin view shares one slot.
    // Floating-origin views need camera-relative data, so each one recorded in the same frame claims
    // its own slot until submit. Claims reset at the scene's frame boundary (before-render), so the
    // pool is bounded by the views recorded per frame rather than by the history of camera objects.
    // The first slot is allocated with the renderable, so single-view scenes never allocate during a
    // frame and build failures roll back with the task allocation.
    const clock = getFrameClock(scene);
    const createSlot = (camera: DrawUpdateContext["_camera"]): CameraSlot => {
        const data = new F32(16);
        const ubo = createUniformBuffer(engine, data);
        disposers.push(() => ubo.destroy());
        const bindGroup = engine._device.createBindGroup({
            layout: getMeshBindGroupLayout(engine),
            entries: [
                { binding: 0, resource: { buffer: ubo } },
                { binding: 1, resource: { buffer: materialUBO } },
            ],
        });
        return { camera, data, ubo, bindGroup, worldVersion: -1, cameraVersion: -1, frame: -1 };
    };
    const slots: CameraSlot[] = [createSlot(null)];
    const getSlot = (camera: DrawUpdateContext["_camera"]): CameraSlot => {
        const frame = clock.frame;
        const key = camera?._useFloatingOrigin ? camera : null;
        let free: CameraSlot | undefined;
        for (const slot of slots) {
            if (slot.camera === key) {
                slot.frame = frame;
                return slot;
            }
            if (!free && slot.frame !== frame) {
                free = slot;
            }
        }
        const slot = free ?? createSlot(key);
        if (!free) {
            slots.push(slot);
        }
        slot.camera = key;
        slot.frame = frame;
        slot.worldVersion = -1;
        return slot;
    };

    const renderable: Renderable = {
        order: mesh.renderOrder ?? 1000,
        isTransparent: false,
        _direct: true,
        mesh,
        bind(eng, sig) {
            let slot: CameraSlot | null = null;
            return {
                renderable,
                pipeline: getOrCreateLinePipeline(eng as EngineContext, sig),
                update(context) {
                    const camera = context._camera;
                    const s = (slot = getSlot(camera));
                    const cameraVersion = camera?._useFloatingOrigin ? camera.worldMatrixVersion : -1;
                    if (mesh.worldMatrixVersion !== s.worldVersion || cameraVersion !== s.cameraVersion) {
                        packWorld(s.data, mesh, camera);
                        eng._device.queue.writeBuffer(s.ubo, 0, s.data);
                        s.worldVersion = mesh.worldMatrixVersion;
                        s.cameraVersion = cameraVersion;
                    }
                },
                draw(pass) {
                    const gpu = mesh._gpu;
                    pass.setVertexBuffer(0, gpu.positionBuffer);
                    pass.setIndexBuffer(gpu.indexBuffer, gpu.indexFormat);
                    pass.setBindGroup(1, (slot ?? slots[0]!).bindGroup);
                    pass.drawIndexed(gpu.indexCount, 1, gpu._firstIndex ?? 0, gpu._baseVertex);
                    return 1;
                },
            };
        },
    };
    renderable._worldCenter = [mesh.worldMatrix[12]!, mesh.worldMatrix[13]!, mesh.worldMatrix[14]!];
    return renderable;
}

function packWorld(meshData: Float32Array, mesh: Mesh, camera: DrawUpdateContext["_camera"]): void {
    packMat4IntoF32(meshData, mesh.worldMatrix);
    if (camera?._useFloatingOrigin) {
        const cw = camera.worldMatrix;
        const w = mesh.worldMatrix;
        meshData[12] = w[12]! - cw[12]!;
        meshData[13] = w[13]! - cw[13]!;
        meshData[14] = w[14]! - cw[14]!;
    }
}

export const physicsDebugLineGroupBuilder: MeshGroupBuilder = async (scene, meshes): Promise<MeshGroupBuildResult> => {
    const rebuildSingle: MeshRebuilder = buildLineRenderable;
    physicsDebugLineGroupBuilder._rebuildSingle = rebuildSingle;
    scene._disposables.push(clearPhysicsDebugLinePipelineCache);
    return {
        renderables: meshes.map((mesh) => rebuildSingle(scene, mesh)),
        rebuildSingle,
    };
};

export function createPhysicsDebugLineMaterial(color: readonly [number, number, number, number]): PhysicsDebugLineMaterial {
    return {
        _buildGroup: physicsDebugLineGroupBuilder,
        _uboVersion: 0,
        color: [color[0], color[1], color[2], color[3]],
    };
}
