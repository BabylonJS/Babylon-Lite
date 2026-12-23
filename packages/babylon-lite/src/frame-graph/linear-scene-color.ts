import type { EngineContext } from "../engine/engine.js";
import { retireGpuResources } from "../engine/gpu-resource-retirement.js";
import { createRenderTarget, type RenderTarget } from "../engine/render-target.js";
import { isPbrMaterial, isStandardMaterial } from "../material/material-guards.js";
import { registerLinearImageProcessing } from "../material/pbr/fragments/linear-image-processing-fragment.js";
import type { Mesh } from "../mesh/mesh.js";
import type { SceneContext } from "../scene/scene-core.js";
import { createImageProcessingPresent, type ImageProcessingSource } from "./image-processing-task.js";
import { installLinearRenderTaskExecution } from "./linear-render-task-execute.js";
import { setTaskPassState, type RenderTaskBase } from "./render-task-base.js";
import { beginTaskPass } from "./render-task-phase-pass.js";
import type { Task } from "./task.js";
import { _installTransmissionLinearScene, TRANSMISSION_PRESENT, type TransmissionLinearScene } from "./transmission-linear-scene.js";
import type { Renderable } from "../render/renderable.js";

let preparedScenes: WeakSet<SceneContext> | null = null;
let trackedTasks: WeakSet<RenderTaskBase> | null = null;

/** @internal The shared final present implements only standard or disabled tone mapping. */
export function assertLinearImageProcessing(scene: SceneContext): void {
    const imageProcessing = scene.imageProcessing;
    if (imageProcessing.toneMappingEnabled === true && imageProcessing.toneMapping && imageProcessing.toneMapping.id !== "standard") {
        throw new Error("Linear scene color requires standard tone mapping (or tone mapping disabled).");
    }
}

/** @internal Validate the shared present's tone mapping each frame, and record the command encoder in which the linear
 *  render task completed its opaque pass. Installed only by this feature, so transmission-only bundles carry neither. */
export function trackLinearOpaquePhase(task: RenderTaskBase): void {
    const execute = task.execute?.bind(task);
    if (!execute || (trackedTasks ??= new WeakSet()).has(task)) {
        return;
    }
    trackedTasks.add(task);
    task.execute = () => {
        if (task.enabled === false || task.executionEnabled === false) {
            return 0;
        }
        assertLinearImageProcessing(task.scene);
        const draws = execute();
        task._linearOpaqueEncoder = task.engine._currentEncoder;
        return draws;
    };
}

/** @internal Whether the linear render task completed its opaque pass in this frame's command encoder. */
export function didLinearOpaquePhaseRun(task: RenderTaskBase): boolean {
    const encoder = task._linearOpaqueEncoder;
    return encoder !== undefined && encoder === task.engine._currentEncoder;
}

/** @internal Present to a linear scene's own surface, keeping superseded commands valid until their GPU fence. */
export function createLinearScenePresent(name: string, source: ImageProcessingSource, engine: EngineContext, scene: SceneContext): Task {
    const target = scene.surface.scRT;
    let active: Task | undefined;
    const dispose = (): void => {
        if (active) {
            const previous = active;
            active = undefined;
            retireGpuResources(engine, () => previous.dispose());
        }
    };
    return {
        name,
        engine,
        scene,
        _passes: [],
        record() {
            const format = target._descriptor.format;
            if (!format || (target._descriptor.samples ?? 1) !== 1) {
                throw new Error("Image processing target must be a single-sample color render target.");
            }
            const next = createImageProcessingPresent({ name, source }, engine, scene, target, format);
            next.record();
            dispose();
            active = next;
        },
        execute: () => active?.execute?.() ?? 0,
        dispose,
    };
}

/** @internal Present this render task's linear scene color to its own surface, regardless of opt-in order. A present
 *  that transmission appended before this feature was installed is replaced in place. */
export function ensureLinearScenePresent(owner: RenderTaskBase, engine: EngineContext, name: string): Task {
    const scene = owner.scene;
    const tasks = scene._frameGraph._tasks;
    const source = owner._config.rt;
    const target = scene.surface.scRT;
    const existing = owner._linearPresent;
    const previous = existing ? existing._task : tasks.find((task) => task.name === TRANSMISSION_PRESENT);
    const position = previous ? tasks.indexOf(previous) : -1;
    const presentName = previous?.name === TRANSMISSION_PRESENT ? TRANSMISSION_PRESENT : name;
    if (existing && position !== -1 && existing._source === source && existing._target === target) {
        // SSAO locates transmission's present by name; keep the existing task and its GPU state.
        if (existing._task.name !== presentName) {
            Object.assign(existing._task, { name: presentName });
        }
        return existing._task;
    }
    const present = createLinearScenePresent(presentName, () => scene._outputTexture ?? owner._config.rt, engine, scene);
    if (position === -1) {
        tasks.push(present);
    } else if (previous) {
        tasks[position] = present;
        if (existing) {
            previous.dispose();
        } else {
            retireGpuResources(engine, () => previous.dispose());
        }
    }
    owner._linearPresent = { _task: present, _source: source, _target: target };
    return present;
}

function markMaterialLinear(material: Mesh["material"] | undefined): void {
    if (material && isPbrMaterial(material)) {
        material._linearImageProcessing = true;
        material._renderFeatures = undefined;
    }
}

/** @internal Use the same PBR output variant for transmission and volumetric effects. */
export function prepareSceneLinearPbr(scene: SceneContext): void {
    registerLinearImageProcessing();
    for (const mesh of scene.meshes) {
        markMaterialLinear(mesh.material);
    }
}

/** @internal Track later material additions only after the linear scene target is committed. */
export function trackSceneLinearPbr(scene: SceneContext): void {
    if ((preparedScenes ??= new WeakSet()).has(scene)) {
        return;
    }
    preparedScenes.add(scene);
    const previous = scene._meshMaterialChange;
    const changed: NonNullable<SceneContext["_meshMaterialChange"]> = (mesh, material) => {
        scene._linearMaterialRevision = (scene._linearMaterialRevision ?? 0) + 1;
        previous?.(mesh, material);
        markMaterialLinear(material);
    };
    scene._meshMaterialChange = changed;
    scene._disposables.push(() => {
        preparedScenes?.delete(scene);
        if (scene._meshMaterialChange === changed) {
            scene._meshMaterialChange = previous;
        }
    });
}

/** @internal Retain the PBR linear-output contract for the lifetime of a fog-owned HDR target. */
export function installLinearMaterialGuard(task: RenderTaskBase, validateRenderable?: (renderable: Renderable) => void): void {
    let checkedRenderables: RenderTaskBase["_renderables"] | null = null;
    let checkedVersion: number | undefined;
    let checkedEpoch: number | undefined;
    let checkedRevision: number | undefined;
    task._assertLinearReady = () => {
        if (task._transparentBindings.length > 0 && !validateRenderable) {
            throw new Error("Volumetric fog does not support transparent renderables while its HDR target is installed.");
        }
        const scene = task.scene;
        const renderables = task._renderables;
        if (
            checkedRenderables === renderables &&
            checkedVersion === task._lastVersion &&
            checkedEpoch === scene._materialEpoch &&
            checkedRevision === scene._linearMaterialRevision
        ) {
            return;
        }
        for (const renderable of renderables) {
            const material = renderable.mesh?.material;
            if (
                !material ||
                !(isPbrMaterial(material) ? material._linearImageProcessing === true : !!scene._stdLinearOutput && !renderable.isTransparent && isStandardMaterial(material))
            ) {
                throw new Error(
                    "Linear scene color requires PBR renderables with linear image processing, or opaque Standard materials after enableLinearStandardMaterials(scene)."
                );
            }
            validateRenderable?.(renderable);
        }
        checkedRenderables = renderables;
        checkedVersion = task._lastVersion;
        checkedEpoch = scene._materialEpoch;
        checkedRevision = scene._linearMaterialRevision;
    };
}

/** @internal Retarget a scene render task only once, regardless of which feature enabled linear output first. */
export function ensureLinearRenderTask(task: RenderTaskBase, engine: EngineContext): RenderTarget {
    if (task.engine !== engine) {
        throw new Error("Linear scene color: render task belongs to a different engine.");
    }
    if (task._linearSceneColor) {
        trackLinearOpaquePhase(task);
        return task._config.rt;
    }
    const cfg = task._config;
    if (cfg.sharedRt) {
        throw new Error("Linear scene color requires a render task that owns its color target.");
    }
    const oldDesc = cfg.rt._descriptor;
    const sampleCount = oldDesc.samples ?? 1;
    const newRt = createRenderTarget({
        lbl: "scene-linear",
        format: "rgba16float",
        dFormat: cfg.depth ? undefined : (oldDesc.dFormat ?? "depth24plus-stencil8"),
        depthClearValue: oldDesc.depthClearValue,
        depthCompare: oldDesc.depthCompare,
        samples: sampleCount,
        size: cfg.rt === task.scene.surface.scRT ? task.scene.surface : oldDesc.size,
    });
    cfg.rt = newRt;
    cfg.rst = undefined;
    const signature = task._targetSignature as {
        _colorFormat?: GPUTextureFormat;
        _depthStencilFormat?: GPUTextureFormat;
        _depthCompare?: GPUCompareFunction;
        _sampleCount: number;
    };
    signature._colorFormat = "rgba16float";
    signature._depthStencilFormat = cfg.depth?._descriptor.dFormat ?? newRt._descriptor.dFormat;
    signature._depthCompare = newRt._descriptor.depthCompare ?? cfg.depth?._descriptor.depthCompare;
    signature._sampleCount = sampleCount;
    task._ob.length = 0;
    task._lastVersion = -1;

    installLinearRenderTaskExecution(task);
    trackLinearOpaquePhase(task);
    return newRt;
}

let splitPasses: WeakSet<NonNullable<RenderTaskBase["_executeWithTransmission"]>> | null = null;
let sharedTasks: WeakSet<RenderTaskBase> | null = null;

/** @internal Whether scene-color transmission owns the task's split pass (rather than this feature). */
export function isTransmissionInstalled(task: RenderTaskBase): boolean {
    return !!task._executeWithTransmission && !splitPasses?.has(task._executeWithTransmission);
}

const transmissionHooks: TransmissionLinearScene = {
    _installed: isTransmissionInstalled,
    _retarget: ensureLinearRenderTask,
    _present: ensureLinearScenePresent,
    _afterOpaque: runAfterOpaquePhase,
};

/** @internal Install this feature's split pass unless transmission owns it; transmission then runs the after-opaque
 *  phase from its own split pass, through the coordination installed below. */
export function installLinearSplitPass(task: RenderTaskBase, execute: NonNullable<RenderTaskBase["_executeWithTransmission"]>): void {
    (sharedTasks ??= new WeakSet()).add(task);
    _installTransmissionLinearScene((owner) => (sharedTasks?.has(owner) ? transmissionHooks : undefined));
    if (!isTransmissionInstalled(task)) {
        (splitPasses ??= new WeakSet()).add(execute);
        task._executeWithTransmission = execute;
    }
}

/** End the opaque segment, run the installed after-opaque phase, then resume the pass for transparencies (or report it ended). */
function runAfterOpaquePhase(task: RenderTaskBase, pass: GPURenderPassEncoder, resolveView: GPUTextureView | null, sampleCount: number): [GPURenderPassEncoder | null, number] {
    task._assertLinearReady?.();
    const phase = task._afterOpaque;
    if (!phase?.enabled()) {
        return [pass, 0];
    }
    phase.validate?.();
    pass.end();
    const draws = phase.execute(task.engine, sampleCount);
    if (task._transparentBindings.length === 0 && !resolveView) {
        return [null, draws];
    }
    const next = beginTaskPass(task, resolveView, sampleCount, true);
    setTaskPassState(task, next);
    return [next, draws];
}
