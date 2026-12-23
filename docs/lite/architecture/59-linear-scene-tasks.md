# Module: Linear Scene Tasks and MSAA Resolve

> Package paths: `packages/babylon-lite/src/frame-graph/linear-scene-tasks.ts`, `packages/babylon-lite/src/frame-graph/msaa-resolve-task.ts`
>
> Related: [post-processes](29-post-process.md) (bloom), [screen-space effects](52-screen-space-effects.md) (global illumination), [volumetric fog](56-volumetric-fog.md#shared-linear-scene-color) (linear scene colour, render phases and final image processing).

## Purpose

`enableVolumetricFog` turns the scene's default render task into a linear HDR
pipeline hidden inside one task:

```text
scene task:  opaque pass → end → after-opaque phase (fog volume + composite) → resumed pass (transparents)
then:        image processing of the scene target (exposure, tone mapping, gamma, contrast) → surface
```

Effects that must run **between** those phases cannot be inserted. Screen-space
global illumination is the main example: it must read the lit opaque surfaces
before the fog is composited, and its bounce must be fogged and covered by
transparents like any other light. Bloom, on the contrary, must read the final
radiance, after transparents, but before tone mapping.

`splitLinearSceneTasks` exposes each phase as an ordinary frame-graph task,
operating on one shared linear HDR target:

| Task                   | Work                                                                              | Writes         |
| ---------------------- | --------------------------------------------------------------------------------- | -------------- |
| `scene` (`opaqueTask`) | opaque and direct draws (cached bundles), clearing colour and depth               | `sceneTexture` |
| `scene-after-opaque`   | the render task's after-opaque phase, when installed and enabled (volumetric fog) | `sceneTexture` |
| `scene-transparent`    | sorted transparent draws, resuming colour and depth                               | `sceneTexture` |
| image processing       | exposure, standard tone mapping, gamma 2.2 and contrast of `source`               | the surface    |

The split module knows nothing about fog or global illumination. The fog keeps
installing its phase on the render task; the after-opaque task only calls that
hook. Applications insert their own tasks between the stages with
`addTaskAfter`/`addTaskBefore`, and choose what the image processing presents
with `source`.

`createMsaaResolveTask` produces the single-sample copies that post-process
tasks need: `sceneTexture` is multisampled whenever the surface uses MSAA (the
default), while post-process and screen-space tasks sample single-sample
textures. A resolve can be placed after any stage.

The church demo builds this graph (task names as in the demo):

```text
shadow
scene                      opaque → sceneTexture (MSAA, rgba16float)
fog-demo-gi-resolve        createMsaaResolveTask(sceneTexture, depth)          → opaque colour (panes included) + depth
fog-demo-gi-albedo         createGeometryRendererTask([ALBEDO])                → receiver albedo
fog-demo-gi                SSGI, composition "accumulate", albedoTexture       → adds albedo × bounce into sceneTexture
scene-after-opaque         volumetric fog volume + composite                    → sceneTexture
fog-demo-dust              createVolumetricFogDustTask: motes lit by the fog    → sceneTexture (read-only depth)
scene-transparent          skips execution without transparent draws or resolve (panes are opaque)
fog-demo-bloom-resolve     createMsaaResolveTask(sceneTexture)                  → final colour, single-sample
fog-demo-bloom             createBloomPostProcessTask                           → colour + bloom
image processing           source = bloom.outputTexture                         → surface
```

## Public API Surface

```ts
/** The phases of a linear HDR scene render task, exposed as frame-graph tasks. */
export interface LinearSceneTasks {
    /** Linear HDR target (`rgba16float`, at the surface's sample count) that the three scene tasks render into. */
    readonly sceneTexture: RenderTarget;
    /** The scene's default render task, drawing opaque and direct renderables only. */
    readonly opaqueTask: Task;
    /** Runs the render task's after-opaque phase (volumetric fog: volume and composite) when installed and enabled. */
    readonly afterOpaqueTask: Task;
    /** Draws the scene's transparent renderables, back to front, over `sceneTexture`. */
    readonly transparentTask: Task;
    /** Final image processing of `source` into the scene's surface. */
    readonly imageProcessingTask: Task;
    /** Linear `rgba16float` colour at the destination surface's dimensions, single-sample or multisampled. Defaults to `sceneTexture`. */
    source: RenderTarget;
}

/** Split the linear HDR rendering of an unregistered scene into opaque, after-opaque and transparent frame-graph tasks. */
export function splitLinearSceneTasks(scene: SceneContext, engine: EngineContext): LinearSceneTasks;

/** Configuration for `createMsaaResolveTask`. */
export interface MsaaResolveTaskConfig {
    name?: string;
    /** Multisampled colour render target to resolve. */
    sourceTexture: RenderTarget;
    /** Also resolve the source's depth attachment (sample 0) into `depthTexture`. Default false. */
    depth?: boolean;
}

/** Resolves a multisampled colour target, and optionally its depth, into single-sample targets it owns. */
export interface MsaaResolveTask extends Task {
    readonly sourceTexture: RenderTarget;
    /** Single-sample colour, same format and size as the source. */
    readonly outputTexture: RenderTarget;
    /** Single-sample `depth32float` target holding the source depth (sample 0), or null. */
    readonly depthTexture: RenderTarget | null;
}

export function createMsaaResolveTask(config: MsaaResolveTaskConfig, engine: EngineContext, scene?: SceneContext): MsaaResolveTask;
```

### Requirements and errors

`splitLinearSceneTasks` throws an `Error` when:

- the scene is registered, or is bound to another engine;
- the scene's default render task (`"scene"`) does not render linear scene colour
  with a shared image-processing task. `enableVolumetricFog` installs both; call
  it, and its opt-ins such as `enableVolumetricFogTransparency`, first;
- scene transmission owns the task's split pass (refraction is not supported with
  the split), or the scene was already split.

The scene tasks fail at record time if scene transmission replaces the split
pass later. Setting `source` to a target whose format is not `rgba16float` throws
a `TypeError`. Recording the present requires a built source colour texture
with dimensions matching the destination surface (`Error` for a missing
texture, `RangeError` for a size mismatch).

`createMsaaResolveTask` throws an `Error` when the source is single-sample, has
no colour format, or has no depth attachment while `depth` is requested.

### Using `source` at runtime

Assigning a different `source` after recording re-records only the present,
rebinding its source and selecting the pipeline for its sample count. Use
an already-built `rgba16float` target at the surface dimensions. A failed
recording restores the previous source configuration and keeps the previous
pipeline, bindings and uniform buffer live. Assigning the current source is
a no-op.

The graph-facing task stays in place. It records a new inner present against
the candidate source, publishes it only after successful recording, and
retires the old inner task behind the next GPU submission fence.

`Task.executionEnabled = false` skips the effect tasks' per-frame execution.
It does not remove them from the graph, avoid recording on registration or
graph rebuild, or free resources allocated during creation or recording.

## Internal Architecture

### Splitting

1. Find the default render task: the task named `"scene"` with `_renderables`,
   `_linearSceneColor` and a matching `_linearPresent` whose task is in the
   graph, whose source is the render task's target and whose destination is
   the scene surface. Reject it when
   `isTransmissionInstalled(task)` (transmission's split pass) or when already
   split (module-level, lazily created `WeakSet`).
2. Replace `task._executeWithTransmission` (the fog's split executor) by the
   opaque executor:

    ```text
    task._assertLinearReady?.()                       // linear-material guard, before any GPU pass
    phase = task._afterOpaque
    if (phase && phase.enabled()) phase.validate?.()  // e.g. fog readiness, before any GPU pass
    pass = beginTaskPass(task, null, S, load = false)
    draws = drawTaskOpaque(task, pass)
    pass.end()
    ```

    `S` is the target signature's sample count. Frame preparation (binding
    refresh, scene and light UBOs, per-binding updates, transparent sorting) still
    runs in the render task's `execute` before this executor.

3. Insert two tasks right after the render task. Both gate execution on
   `didLinearOpaquePhaseRun(renderTask)`, which checks that the fog-owned
   wrapper completed the opaque task in the current command encoder.
    - `scene-after-opaque`: returns 0 unless the opaque stage ran in this frame
      and an after-opaque phase is enabled; otherwise `phase.execute(engine, S)`.
    - `scene-transparent`: returns 0 unless the opaque stage ran in this frame
      and there are transparent bindings or a resolve colour view. Otherwise it resumes
      the pass (`beginTaskPass(task, rst, S, load = true)`, then
      `setTaskPassState`), draws `task._transparentBindings` and ends the pass. The
      task's resolve target (`_config.rst`), if any, resolves here, at the last
      pass.

    Both check in `record()` that the render task still uses the opaque executor,
    and that the scene, after-opaque and transparent tasks are still in this order
    in the frame graph (other tasks may run between them).

4. Replace the image-processing task at its index, keeping its name and
   destination. Update the shared present record and dispose the old task.
   The replacement reads the selected `source` and uses the same opaque-phase
   guard. It tone maps each sample of a multisampled
   source.

The scene tasks share the render task's state (pass descriptor, scene bind
group, bindings), so they must stay in this order. Tasks inserted between them
must not write `sceneTexture`'s depth (it belongs to the scene passes):
full-screen colour passes and passes that only test depth with a read-only depth
attachment (such as [volumetric fog dust](60-volumetric-fog-dust.md)) are fine.

The split tasks stay in the graph even with fog disabled. Relative to the
unsplit fog-off path, the split adds a render-pass begin/end only when the
transparent stage draws bindings or performs the scene task's resolve.

### MSAA resolve task

- Creation: `outputTexture = createRenderTarget({ format: source format, samples: 1, size: source size })`;
  with `depth`, `depthTexture = createRenderTarget({ dFormat: "depth32float", samples: 1, size })`
  and an inner `createDepthResolveTask` (source → `depthTexture`). A stencil
  aspect would require stencil load and store operations in the depth-resolve
  pass, and no consumer samples it.
- `record()`: build `outputTexture`, record the inner depth resolve, and bind the
  source colour view to the cached pipeline for the output format.
- `execute()`: rebind if the source colour texture changed, draw one full-screen
  triangle into `outputTexture` (load op `clear`), then run the depth resolve.
  It returns 1 or 2.
- `dispose()`: dispose the inner task and both owned targets.

## Pipeline Configuration

| Pipeline            | Target            | Bindings                                                               | Other                                    |
| ------------------- | ----------------- | ---------------------------------------------------------------------- | ---------------------------------------- |
| MSAA colour resolve | source format, ×1 | 0: source colour, `unfilterable-float`, `texture_multisampled_2d<f32>` | full-screen triangle, no blend, no depth |
| depth resolve       | `depth32float`    | `createDepthResolveTask`                                               | depth-only pass                          |

Colour pipelines are cached per device and output format, created on first use.

## Shader Logic

The colour resolve averages samples in a compressed HDR space.
A plain average lets one very bright sample dominate a pixel: a thin dark window
bar over glass at radiance 8 averages to about 4, which tone maps to white and
erases the bar. Averaging in a compressed space keeps the antialiased edge close
to what a per-sample tone-mapped present gives:

```text
for each sample i:  c_i = load(source, pixel, i)
                    t_i = c_i.rgb / (1 + max(c_i.r, c_i.g, c_i.b))
t   = mean(t_i)
rgb = t / max(1 - max(t.r, t.g, t.b), 1e-4)
a   = mean(c_i.a)
```

Uniform areas are unchanged. A resolved edge holds slightly less energy than the
plain average; this is the intended trade-off. The resolve is meant for linear
HDR colour.

## State Machine / Lifecycle

```text
enableVolumetricFog (+ its opt-ins)   linear target, after-opaque phase, image processing
splitLinearSceneTasks                 opaque executor, after-opaque and transparent tasks, new image processing
create and insert effect tasks, set source
registerScene                         record in frame-graph order
frame                                 scene → … → after-opaque → … → transparent → … → image processing
resize / device lost                  whole graph re-recorded
source = x (after registration)       image processing re-recorded
fog disposed                          after-opaque task finds no phase and does nothing
disposeScene                          tasks disposed with the frame graph
```

## Babylon.js Equivalence Map

| Babylon.js                                           | Babylon Lite                                       |
| ---------------------------------------------------- | -------------------------------------------------- |
| Rendering groups / `onAfterRenderingGroupObservable` | `opaqueTask`, `afterOpaqueTask`, `transparentTask` |
| MSAA `samples` on post-process render targets        | `createMsaaResolveTask`                            |
| `ImageProcessingPostProcess`                         | `imageProcessingTask` with `source`                |

## Dependencies

- `frame-graph/render-task-phase-pass.ts` (`beginTaskPass`) and
  `frame-graph/render-task-base.ts` (the same `setTaskPassState`,
  `drawTaskOpaque` and `drawList` used by the ordinary scene path);
- `frame-graph/linear-scene-color.ts` (`isTransmissionInstalled`);
- `frame-graph/image-processing-task.ts`, `frame-graph/depth-resolve-task.ts`;
- `engine/render-target.ts`, `engine/gpu-flags.ts`, `shader/wgsl.ts`.

Everything above is already loaded by volumetric fog, except the depth resolve.
No fog, render-task, transmission or image-processing module imports these
modules, so scenes that do not call them carry none of their code.

## Test Specification

`tests/lite/unit/linear-scene-tasks.test.ts`, with plain-object scenes and a fake
device:

- the split inserts `scene-after-opaque` and `scene-transparent` right after the
  scene task, replaces the image processing at the same index with the same name,
  updates the shared present record, and disposes the old task;
- rejects a registered scene, a foreign engine, a scene without linear colour, a
  transmission-owned split pass, and a second split;
- the opaque executor validates the guard and the enabled phase before beginning
  a pass, and draws opaque only;
- the after-opaque task executes an enabled phase only after opaque has run in
  the current frame, and the present also skips if opaque did not run;
- the transparent task resumes with load operations and draws only transparent
  bindings, and skips the pass when there are no bindings and no resolve view;
- `source` defaults to `sceneTexture`, rejects non-`rgba16float` targets,
  checks the built texture and matching dimensions at record time, and
  re-records only the present on a change after recording. A rejected change
  preserves the previous source;
- the MSAA resolve rejects single-sample sources and missing depth, owns
  single-sample colour (source format) and `depth32float` depth, executes one or
  two passes into them, rebinds after a source change, and disposes its targets;
- the resolve WGSL contains the compress, average and expand steps.

The demo is checked visually; parity scenes do not use these modules.

## File Manifest

- `packages/babylon-lite/src/frame-graph/linear-scene-tasks.ts`
- `packages/babylon-lite/src/frame-graph/msaa-resolve-task.ts`
- `packages/babylon-lite/src/index.ts`: exports `splitLinearSceneTasks`,
  `LinearSceneTasks`, `createMsaaResolveTask`, `MsaaResolveTask`,
  `MsaaResolveTaskConfig`.
- `tests/lite/unit/linear-scene-tasks.test.ts`
- `lab/lite/src/demos/fog/church-scene.ts`, `fog-demo-panels.ts`,
  `fog-demo-gpu-timings.ts`: church demo graph with global illumination before
  the fog, dust motes after it, and bloom.
