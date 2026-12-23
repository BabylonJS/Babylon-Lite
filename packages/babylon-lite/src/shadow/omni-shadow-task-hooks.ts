/** Internal point-light (omnidirectional) shadow task hooks owned by point-light PCF shadow generators.
 *
 *  Renders the six cube faces of the light into the six layers of the generator's depth array: one depth-only
 *  RenderTask, render target and camera facade per face, all fed by a single caster reconciliation. The faces share the
 *  caster set, the no-colour material views and the dirty tracking; only their view-projections differ. Point-light
 *  scenes import this module through `createPcfPointLightShadowGenerator`; no other scene carries it.
 */

import type { Camera } from "../camera/camera.js";
import type { EngineContext } from "../engine/engine.js";
import type { RenderTarget } from "../engine/render-target.js";
import type { Material, MaterialView } from "../material/material.js";
import type { Mesh } from "../mesh/mesh.js";
import type { SceneContext } from "../scene/scene-core.js";
import { _enableTaskMeshPopulation, createRenderTask, type RenderTask } from "../frame-graph/render-task.js";
import { casterVersionSum, createShadowCamera, updateShadowCameraBase, writeShadowUboFields } from "./shadow-base.js";
import { getNoColorView, holdShadowCaster } from "./pcf-shadow-task-hooks.js";
import { resolveShadowCasterMaterial } from "./shadow-caster-terminal.js";
import type { ShadowGenerator, ShadowTaskInternalState } from "./shadow-generator.js";
import { _dropTaskMeshes } from "./shadow-task-meshes.js";

/** Number of cube faces, and of layers in the generator's depth array. */
export const OMNI_FACE_COUNT = 6;

interface OmniCasterSnapshot {
    /** @internal */
    _material: Material;
    /** @internal */
    _terminal: Material;
    /** @internal */
    _renderableGen: number | undefined;
}

interface OmniMaterialSnapshot {
    /** @internal */
    _generation: number | undefined;
    /** @internal Features captured by the cached view; dropped features do not replace this snapshot. */
    _features: unknown;
}

export interface OmniTaskState extends ShadowTaskInternalState {
    /** @internal One depth-only task per cube face, in layer order. */
    _tasks: RenderTask[];
    /** @internal One camera facade per cube face, in layer order. */
    _cameras: Camera[];
    /** @internal Face views, written in place; the camera caches alias them. */
    _faceViews: Float32Array[];
    /** @internal Biased face view-projections, written in place; the camera caches alias them. */
    _faceViewProjs: Float32Array[];
    /** @internal */
    _lastCasterVersion: number;
    /** @internal */
    _lastLightVersion: number;
    /** @internal Floating-origin offset version (active camera worldMatrixVersion) at last render; -1 when never rendered. */
    _lastFoVersion: number;
    /** @internal Floating-origin camera at last render. A replacement camera can report the same version. */
    _lastFoCamera?: Camera | null;
    /** @internal */
    _shadowUboData: Float32Array;
    /** @internal */
    _casterMeshes: readonly Mesh[];
    /** @internal Queued casters; null means held or materialless. */
    _casterSnapshots: Map<Mesh, OmniCasterSnapshot | null>;
    /** @internal No-colour views keyed by terminal caster material, shared by all faces. */
    _materialViews: Map<Material, MaterialView>;
    /** @internal Generation/features captured when each cached view was built. */
    _materialSnapshots: Map<Material, OmniMaterialSnapshot>;
    /** @internal Owning scene — used to read the live floating-origin offset (camera world position). */
    _scene: SceneContext;
}

/** Face projection shared by the six faces, and the writer of the light-position-dependent matrices. */
export interface OmniProjection {
    /** @internal */
    readonly _near: number;
    /** @internal */
    readonly _far: number;
    /** @internal Face field of view in radians: slightly wider than 90° for the PCF guard band. */
    readonly _fov: number;
    /** @internal Write the receiver light matrix into `sg._lightMatrix` and the six face views and biased
     *  view-projections into the state, for the light position minus the floating-origin offset. */
    _write(state: OmniTaskState, offX: number, offY: number, offZ: number): void;
}

/** Build (or reuse) the six face tasks. Later caster-set and caster-material changes are reconciled into them. */
export function ensureOmniShadowTaskState(
    engine: EngineContext,
    scene: SceneContext,
    sg: ShadowGenerator,
    casterMeshes: readonly Mesh[],
    existingState: ShadowTaskInternalState | null
): OmniTaskState {
    const existing = existingState as OmniTaskState | null;
    if (existing) {
        reconcileOmniCasters(scene, sg, existing, casterMeshes);
        return existing;
    }
    const mapSize = sg._config._mapSize;
    const tasks: RenderTask[] = [];
    const cameras: Camera[] = [];
    const faceViews: Float32Array[] = [];
    const faceViewProjs: Float32Array[] = [];
    for (let face = 0; face < OMNI_FACE_COUNT; face++) {
        const rt: RenderTarget = {
            _descriptor: {
                size: { width: mapSize, height: mapSize },
                dFormat: "depth32float",
                depthClearValue: 1,
                depthCompare: "less-equal",
                samples: 1,
            },
            _colorTexture: null,
            _colorView: null,
            _depthTexture: sg._depthTexture,
            _depthView: sg._depthTexture.createView({ dimension: "2d", baseArrayLayer: face, arrayLayerCount: 1 }),
            _width: mapSize,
            _height: mapSize,
            _eager: true,
            // Borrowed: the depth array is the generator's receiver-facing shadow map.
            _ownsDepthTexture: false,
        };
        const camera = createShadowCamera(sg);
        // `autoMirror: false`: the render list is the caster set only. An empty set must not mirror the scene into the
        // map, whose receivers sample this very depth array.
        tasks.push(createRenderTask({ name: `omni${face}`, rt, clr: true, cam: camera, autoMirror: false, _skipClusteredLights: true }, engine, scene));
        cameras.push(camera);
        faceViews.push(new Float32Array(16));
        faceViewProjs.push(new Float32Array(16));
    }
    const state: OmniTaskState = {
        _task: {
            record(): void {
                for (const task of tasks) {
                    task.record();
                }
            },
            execute(): number {
                let draws = 0;
                for (const task of tasks) {
                    draws += task.execute?.() ?? 0;
                }
                return draws;
            },
            dispose(): void {
                for (const task of tasks) {
                    task.dispose();
                }
            },
        },
        _tasks: tasks,
        _cameras: cameras,
        _faceViews: faceViews,
        _faceViewProjs: faceViewProjs,
        _lastCasterVersion: -1,
        _lastLightVersion: -1,
        _lastFoVersion: -1,
        _shadowUboData: new Float32Array(24),
        _casterMeshes: [],
        _casterSnapshots: new Map(),
        _materialViews: new Map(),
        _materialSnapshots: new Map(),
        _scene: scene,
    };
    reconcileOmniCasters(scene, sg, state, casterMeshes);
    return state;
}

/** Same invariants as the single-map PCF reconcile, applied to every face task at once: only added, removed, rebuilt or
 *  re-pointed casters are dropped and/or queued; queued casters are resolved by the scheduler in one recording
 *  transaction per face. A caster whose no-colour view cannot be built yet is held out of every face. */
function reconcileOmniCasters(scene: SceneContext, sg: ShadowGenerator, state: OmniTaskState, casterMeshes: readonly Mesh[]): void {
    const casters = state._casterSnapshots;
    const views = state._materialViews;
    const materials = state._materialSnapshots;
    const tasks = state._tasks;
    let drop: Set<Mesh> | undefined;
    let queued: Set<Mesh> | undefined;
    for (const mesh of casterMeshes) {
        const material = mesh.material;
        const terminal = material ? resolveShadowCasterMaterial(material) : null;
        const previous = casters.get(mesh);
        const snapshot = terminal ? materials.get(terminal) : undefined;
        const materialChanged =
            terminal && (!snapshot || snapshot._generation !== terminal._csmGen || (!!terminal._renderFeatures && snapshot._features !== terminal._renderFeatures));
        const changed = materialChanged || !previous || previous._material !== material || previous._terminal !== terminal || previous._renderableGen !== mesh._renderableGen;
        if (!material || (changed && holdShadowCaster(scene, sg, material))) {
            if (previous) {
                (drop ??= new Set()).add(mesh);
            }
            casters.set(mesh, null);
            continue;
        }
        if (changed) {
            if (materialChanged) {
                // Every view is created after this scan: later casters of this terminal also see the invalidation.
                materials.delete(terminal!);
                views.delete(terminal!);
            }
            if (previous) {
                (drop ??= new Set()).add(mesh);
            }
            (queued ??= new Set()).add(mesh);
            casters.delete(mesh);
        }
    }
    if (!drop && !queued && state._casterMeshes === casterMeshes && casters.size === casterMeshes.length) {
        return;
    }
    const next = new Set(casterMeshes);
    for (const [mesh, snapshot] of casters) {
        if (!next.has(mesh)) {
            casters.delete(mesh);
            if (snapshot) {
                (drop ??= new Set()).add(mesh);
            }
        }
    }
    for (const task of tasks) {
        if (drop) {
            _dropTaskMeshes(task, drop);
        }
        if (drop || queued) {
            task._lastVersion = -1;
            task._ob.length = 0;
        }
        if (queued) {
            _enableTaskMeshPopulation(task);
        }
    }
    if (drop || queued) {
        state._lastCasterVersion = -1;
    }
    if (queued) {
        state._recordedVersion = -1;
        for (const mesh of queued) {
            const material = mesh.material!;
            const terminal = resolveShadowCasterMaterial(material);
            // The terminal has no override, so this builds (or reuses) the view of the terminal itself. Build it before
            // the snapshot: the Standard/PBR view factories initialize a standalone terminal's `_renderFeatures`, which
            // an earlier snapshot would miss and read as a change at the next reconcile.
            const view = getNoColorView(terminal, views);
            if (!materials.has(terminal)) {
                materials.set(terminal, { _generation: terminal._csmGen, _features: terminal._renderFeatures });
            }
            for (const task of tasks) {
                task._pendingMeshes!.push({ mesh, material: view ?? material });
            }
            casters.set(mesh, { _material: material, _terminal: terminal, _renderableGen: mesh._renderableGen });
        }
    }
    const used = new Set<Material>();
    for (const snapshot of casters.values()) {
        if (snapshot) {
            used.add(snapshot._terminal);
        }
    }
    for (const material of materials.keys()) {
        if (!used.has(material)) {
            materials.delete(material);
            views.delete(material);
        }
    }
    state._casterMeshes = casterMeshes;
}

/** Render the six faces when the casters, the light or the floating-origin offset changed (or every frame when
 *  forced). The matrices and the receiver UBO are rewritten only when the light matrix moves; the face cameras' change
 *  keys advance on every redraw, as for single-map PCF, so each face task rewrites its scene uniforms. Returns the number
 *  of draws. */
export function renderOmniShadowMap(engine: EngineContext, sg: ShadowGenerator, state: OmniTaskState, projection: OmniProjection): number {
    const casterVersion = casterVersionSum(state._casterMeshes);
    const lightVersion = sg._light._lightVersion;
    // Floating-origin offset = active camera world position (mirrors the mesh-world packer and lights UBO).
    const foCam = engine.useFloatingOrigin ? state._scene.camera : null;
    const foVersion = foCam ? foCam.worldMatrixVersion : 0;
    const foChanged = foVersion !== state._lastFoVersion || foCam !== state._lastFoCamera;
    const lightChanged = lightVersion !== state._lastLightVersion || foChanged;
    if (!sg._config._forceRefreshEveryFrame && casterVersion === state._lastCasterVersion && !lightChanged) {
        return 0;
    }
    if (lightChanged) {
        projection._write(state, foCam ? foCam.worldMatrix[12]! : 0, foCam ? foCam.worldMatrix[13]! : 0, foCam ? foCam.worldMatrix[14]! : 0);
        sg._version++;
        writeShadowUboFields(state._shadowUboData, sg);
        engine._device.queue.writeBuffer(sg._shadowUBO, 0, state._shadowUboData as Float32Array<ArrayBuffer>);
    }
    for (let face = 0; face < OMNI_FACE_COUNT; face++) {
        const camera = state._cameras[face]!;
        camera.fov = projection._fov;
        updateShadowCameraBase(camera, camera.worldMatrixVersion + 1, projection._near, projection._far, state._faceViews[face]!, state._faceViewProjs[face]!);
    }
    state._lastCasterVersion = casterVersion;
    state._lastLightVersion = lightVersion;
    state._lastFoVersion = foVersion;
    state._lastFoCamera = foCam;
    return state._task.execute?.() ?? 0;
}
