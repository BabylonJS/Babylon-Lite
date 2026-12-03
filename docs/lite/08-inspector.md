# Inspector Lite

Inspector Lite is the Inspector V2 experience for applications using [`@babylonjs/lite`](https://www.npmjs.com/package/@babylonjs/lite). It inspects a Lite engine and its registered rendering contexts, with an Explorer, property editing, and debugging tools. Babylon Lite requires WebGPU in a secure context such as HTTPS or localhost; it does not fall back to WebGL.

Inspector Lite is not a drop-in replacement for the full Babylon.js Inspector. It uses a different entry point and engine type, and some full Inspector features are not available.

## Installation

For the features described on this page, use `@babylonjs/inspector` 9.37.0 or later with a compatible `@babylonjs/lite` version. Inspector 9.37.0 requires Lite `^1.39.3`.

```bash
npm install "@babylonjs/lite@^1.39.3" "@babylonjs/inspector@^9.37.0"
```

The packages also require peer dependencies, including Fluent UI and `@babylonjs/core` utilities. npm v7 and later install required peers automatically by default. If your package manager does not install peers automatically, install the required peers listed by the packages explicitly.

If TypeScript reports conflicting WebXR declarations from Babylon Lite and `@babylonjs/core`, set `"skipLibCheck": true` in `tsconfig.json`. This skips checking library declarations while still checking your application code.

## Basic Example

For example, add a canvas and a button to your page:

```html
<div style="position: relative; width: 100%; height: 400px;">
  <canvas id="renderCanvas" style="display: block; width: 100%; height: 100%;"></canvas>
</div>
<button id="hideInspector" type="button">Hide Inspector</button>
```

Then run the following TypeScript in a bundler-based application after the elements exist:

<!-- docs-check:skip Requires the separately installed Inspector package. -->
```ts
import {
  addToScene,
  attachControl,
  createArcRotateCamera,
  createBox,
  createEngine,
  createHemisphericLight,
  createSceneContext,
  createStandardMaterial,
  registerScene,
  startEngine,
} from "@babylonjs/lite";
import { ShowInspector } from "@babylonjs/inspector/lite";

async function main() {
  const canvas = document.querySelector<HTMLCanvasElement>("#renderCanvas");
  const hideButton = document.querySelector<HTMLButtonElement>("#hideInspector");
  if (!canvas || !hideButton) {
    throw new Error("Missing canvas or Inspector button");
  }

  const engine = await createEngine(canvas);
  const scene = createSceneContext(engine);
  const camera = createArcRotateCamera(-Math.PI / 2, 1.1, 5, { x: 0, y: 0, z: 0 });
  scene.camera = camera;
  attachControl(camera, canvas, scene);
  addToScene(scene, createHemisphericLight([0, 1, 0], 1));
  const box = createBox(engine, 1);
  box.material = createStandardMaterial();
  addToScene(scene, box);

  await registerScene(scene);
  await startEngine(engine);

  const inspector = ShowInspector(engine);
  hideButton.addEventListener("click", () => {
    void inspector.dispose().catch(console.error);
  });
}

main().catch(console.error);
```

Pass the Lite `EngineContext`, not a scene, to `ShowInspector`. Register a scene or other rendering context with the engine for it to appear in Explorer. The returned `LiteInspectorToken` can be kept for the Inspector's lifetime: `dispose()` hides it and returns a promise that resolves after cleanup, `isDisposed` reports its state, and `onDisposed` notifies observers. Dispose the Inspector when it is no longer needed; it does not own the application's engine.

`ShowInspector` also accepts shared options such as `layoutMode`, `containerElement`, and `themeMode`. See the [Inspector options](https://doc.babylonjs.com/toolsAndResources/inspectorv2/extensibilityAPI#options) for the common configuration.

To avoid loading the Inspector and its UI until they are needed, dynamically import `@babylonjs/inspector/lite` from an async function instead of importing it at startup.

## Explorer and Properties

Explorer starts with an **Engine** root containing the primary and auxiliary surfaces and their registered rendering contexts. Expand a scene and select an item to inspect its properties. Changes to editable properties affect the running application.

- Inspect scene nodes, meshes, cameras, lights, materials, textures, and their relationships. Shadow generators currently show identity information only.
- Standalone text and sprite renderer layers appear under their rendering contexts. Scene-hosted text, depth-hosted sprite layers, and billboard systems appear in separate scene collections; particle-owned billboards are included there too.
- Animation groups registered with a scene provide playback, speed, looping, weight, and frame controls. Standalone animation managers are not discovered unless their groups are also exposed through a registered scene. The animation curve editor is not available.
- Skeletons and bones are read-only; mesh morph target weights are editable and affect meshes sharing the same morph data. For glTF skeleton discovery, call `enableBoneControl()` or `enableBoneControlForSkinnedAssets()` from `@babylonjs/lite` **before** loading the asset.
- CPU particle systems registered with `registerNodeParticleSet` provide start/stop and supported emission controls. GPU particles and the particle editor are not supported.
- Physics worlds expose bodies, shapes, constraints, and supported properties. Thin-instance body edits apply to all instances, and changes to a shared shape affect its other users. See [Physics](architecture/42-physics.md).
- Frame Graphs expose task enable switches. Disabling a task can leave downstream outputs stale or stop rendering. Flow Graphs are listed as unnamed runtime entries; graph editing and Flow Graph-specific properties are not available.

Asset containers themselves are not listed, though supported resources added to a registered scene can be inspected.

### Texture Preview

Select a texture in Explorer and open **Preview** to inspect sampleable color textures. The preview supports channels, cube faces, array layers, 3D slices, and mip levels. **Refresh** reads the texture again, and **Export Preview as PNG** downloads the displayed subresource and channel selection, not the original texture file.

Depth, integer, multisampled, and other non-sampleable textures cannot be previewed. The preview does not apply the texture's UV transform, `invertY`, exposure, or tone mapping.

### Refreshing Changes

Inspector Lite defaults to polling every 250 ms when there is no saved watch setting. In **Settings**, change **Preferred Watch Mode** to **Manual** to refresh scene-bound UI with the toolbar's **Refresh Properties** button instead. Statistics refresh independently of this setting.

## Picking and Gizmos

Use the **Enable Picking** toolbar button, then tap a mesh on a registered scene's HTML canvas to select it in Explorer and Properties. Picking supports primary and auxiliary canvases; camera drags and taps on empty space preserve the current selection. Press **Escape** or toggle picking off to exit. Picking does not add a selection highlight and does not select non-mesh content or offscreen canvases.

Select a mesh or mesh-hierarchy transform node and use the **Translate**, **Rotate**, **Scale**, or **Bounding Box** toolbar mode to edit it. Translation and rotation support local or world coordinates; scaling uses local axes.

Gizmos support registered scenes on the engine's primary HTML canvas only. Lite allows one gizmo utility layer per canvas, so do not use Inspector gizmos at the same time as application-owned gizmos on that canvas.

## Statistics

The **Statistics** pane shows the engine's draw count, registered surfaces and contexts, deduplicated scene resource counts, and available system information. Texture counts are not a census of all GPU allocations.

Enable **Profile GPU Tasks** to collect GPU task timings when timestamp queries are supported. The task span measures the earliest start through the latest end, rather than summing overlapping tasks. The chart retains up to 120 readbacks at a maximum of four samples per second; **Export GPU Samples to CSV** exports that retained history. Inspector stops only profiling it enabled itself, leaving application-owned profiling running.

Lite does not expose Inspector FPS or CPU frame-step timings. GPU readbacks are asynchronous, so the latest draw count may describe a different frame.

## Debugging and Capture

The **Debug** pane provides ground grids and mesh bounding boxes for registered scenes, as well as physics body and constraint visualization. Bounding boxes follow mesh world transforms, but do not include skeletal or morph deformation or individual thin-instance bounds.

In **Tools**, select a primary or auxiliary surface:

- **Capture Screenshot** downloads the final presented frame as a native-resolution PNG. It includes canvas-rendered content and post-processing, not HTML overlays, and requires an active render loop.
- **Record Video** records an HTML canvas using `captureStream` and `MediaRecorder`. Video recording is unavailable for offscreen canvases or browsers without these APIs.

## Audio

Audio engines are independent of the graphics engine and are not discovered automatically. Attach an existing Babylon Lite audio engine to the token returned by `ShowInspector`:

<!-- docs-check:skip Uses the app's Inspector token and audio engine. -->
```ts
inspector.setAudioEngine(audioEngine);

// Later, detach it or pass a different audio engine.
inspector.setAudioEngine(null);
```

The **Audio Engine** root shows buses, sounds, input sources, playback controls, and supported links to scene entities. Inspector does not create, own, or dispose the audio engine. Browsers may require a user gesture before audio can play. Audio graph inspection uses a guarded adapter for Lite internals; if the runtime layout is unsupported, Inspector reports that the graph is unavailable. See [Audio Engine](architecture/41-audio-engine.md).

## Extending Inspector Lite

Inspector Lite is built from modular services. Pass `serviceDefinitions` to `ShowInspector` to register services for that Inspector instance, or pass `extensionFeeds` to offer optional installable extensions. A service declares the other services it consumes by identity; its factory receives those service instances in the same order and may return an object with `dispose()` to clean up its registrations.

The Lite entry point also re-exports shared Inspector V2 services:

- `IShellService` (`ShellServiceIdentity`) adds toolbar items and side panes.
- `IPropertiesService` (`PropertiesServiceIdentity`) contributes properties for selected entities.
- `ISelectionService` (`SelectionServiceIdentity`) provides shared selection capabilities.
- `ISettingsService` (`SettingsServiceIdentity`) provides shared settings capabilities.
- `IWatcherService` (`WatcherServiceIdentity`) provides shared change-watching capabilities.

These shared contracts are used alongside Lite-specific services such as `IEngineContext`, `IEngineExplorerService`, and `IStatsService`; the full Inspector extensibility documentation applies to the shared service model, but examples tied to Babylon.js scenes need adapting as described below.

Use `IEngineContext` with `EngineContextIdentity` when a service needs the Lite engine being inspected. Unlike the full Inspector's scene context, this engine context stays fixed for the Inspector's lifetime.

The following Explorer and Statistics snippets are alternatives: each registers a different service set and shows its own `ShowInspector` call. In your app, put their imports with the other imports, define the service objects in the setup scope, and make the selected `ShowInspector(engine, ...)` call inside `main()` after `engine` has been created (for example, where the initial setup calls `ShowInspector(engine)`). Here, `engine` is that local `EngineContext`, not a module-global value.

<!-- docs-check:skip Uses the separate Inspector package and the app's engine. -->
```ts
import {
  EngineContextIdentity,
  EngineExplorerServiceIdentity,
  ShowInspector,
  type ExplorerRootProvider,
  type IEngineContext,
  type IEngineExplorerService,
  type ServiceDefinition,
} from "@babylonjs/inspector/lite";

const application = { name: "Application" };
const status = { value: "Ready" };

const rootProvider: ExplorerRootProvider = {
  getRoots: () => [
    {
      id: "application",
      entity: application,
      label: application.name,
      getNodes: () => [
        {
          id: "status",
          entity: status,
          getDisplayInfo: () => ({ name: status.value }),
        },
      ],
    },
  ],
};

const applicationExplorer: ServiceDefinition<[], [IEngineExplorerService, IEngineContext]> = {
  friendlyName: "Application Explorer",
  consumes: [EngineExplorerServiceIdentity, EngineContextIdentity],
  factory: (engineExplorer, engineContext) => {
    console.log("Inspecting", engineContext.engine);
    return engineExplorer.addRootProvider(rootProvider);
  },
};

const inspector = ShowInspector(engine, { serviceDefinitions: [applicationExplorer] });
```

`IEngineExplorerService` is the Lite-specific Explorer contract, and is experimental. Use `addRootProvider` for independent roots alongside the Engine root, as above. Use `addRenderingContextNodeProvider` to add children under matching Lite rendering contexts: its type-guard `predicate` selects contexts, `getNodes` returns `ExplorerNodeDescription`s, and `getSnapshot` returns the object identities used to detect changes. An optional `onChanged` observable can notify the Explorer when those nodes may have changed. A node description has a stable, sibling-unique `id`, a required `getDisplayInfo`, and optionally an `entity` (which makes it selectable), `kind`, and nested `getChildren`.

Use `addRenderingContextPresentationProvider` to override a matching rendering context's display information or icon; the last registered matching provider takes precedence. The shared `IExplorerService` complements this with `addNodeProvider` for children under compatible entity-backed nodes and commands for items and groups. Lite uses engine and rendering-context contracts instead of the full Inspector's scene-specific Explorer contracts.

For a custom Statistics section, consume `IStatsService` with `StatsServiceIdentity`. Section content is a React component that receives the inspected Lite engine as its `context`:

<!-- docs-check:skip Requires the separate Inspector and React packages. -->
```ts
import { createElement } from "react";
import {
  EngineContextIdentity,
  ShowInspector,
  StatsServiceIdentity,
  type IEngineContext,
  type IStatsService,
  type ServiceDefinition,
} from "@babylonjs/inspector/lite";

const applicationStats: ServiceDefinition<[], [IStatsService, IEngineContext]> = {
  friendlyName: "Application statistics",
  consumes: [StatsServiceIdentity, EngineContextIdentity],
  factory: (stats, engineContext) => {
    const section = stats.addSection({ identity: "application", order: 100 });
    const content = stats.addSectionContent({
      key: "application-engine",
      section: "application",
      component: ({ context }) => createElement("span", null, context === engineContext.engine ? "Application engine connected" : "Unexpected engine"),
    });

    return {
      dispose() {
        content.dispose();
        section.dispose();
      },
    };
  },
};

const inspector = ShowInspector(engine, { serviceDefinitions: [applicationStats] });
```

`IAudioEngineContext` with `AudioEngineContextIdentity` is experimental. A service can consume the explicitly attached audio engine and observe when it changes; attach or replace it with `inspector.setAudioEngine(...)` as described in [Audio](#audio). Audio engines are not discovered automatically.

The Lite entry point does not export the full Inspector's `ISceneContext`, `ISceneExplorerService`, `IDebugService`, `IToolsService`, or `IGizmoService`, nor Babylon.js `Scene` contracts. Full Inspector examples that use those APIs are not drop-in for Lite; adapt them to `IEngineContext`, `IEngineExplorerService`, and Lite rendering contexts and data. Lite-compatible color, vector, and quaternion property controls are available from `@babylonjs/shared-ui-components/lite`. See the [Inspector architecture](https://doc.babylonjs.com/toolsAndResources/inspectorv2/architecture) and [extensibility API](https://doc.babylonjs.com/toolsAndResources/inspectorv2/extensibilityAPI) for the shared service model.

The full Inspector's V1 compatibility APIs, Project Authoring and Override Manager, editor handoffs, and Inspector CLI integration are not available through the Lite entry point.
