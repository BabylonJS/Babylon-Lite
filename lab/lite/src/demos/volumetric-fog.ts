import { bindFpsCounter, bindUiToggle, element, rememberMenuSections, reportDemoError } from "./fog/fog-demo-controls.js";
import { FOG_DEMO_SCENES, renderFogDemoPanel, type FogDemoSceneId } from "./fog/fog-demo-panels.js";
import { bindFogPageLifecycle } from "./fog/fog-render-lifecycle.js";

type SceneRunner = (canvas: HTMLCanvasElement, signal: AbortSignal) => Promise<void>;

// Each scene is its own chunk: only the selected one is downloaded.
const SCENE_RUNNERS: Record<FogDemoSceneId, () => Promise<SceneRunner>> = {
    cloister: async () => (await import("./fog/cloister-scene.js")).runCloisterScene,
    volumes: async () => (await import("./fog/volumes-scene.js")).runVolumesScene,
    forest: async () => (await import("./fog/forest-scene.js")).runForestScene,
    church: async () => (await import("./fog/church-scene.js")).runChurchScene,
};

const pageEvents = new AbortController();
const unbindPage = bindFogPageLifecycle(pageEvents);
import.meta.hot?.dispose(unbindPage);
const requested = new URLSearchParams(location.search).get("scene");
const fallback = FOG_DEMO_SCENES[0]!.id;
const requestedScene = FOG_DEMO_SCENES.find((scene) => scene.id === requested)?.id ?? fallback;

function installPanel(sceneId: FogDemoSceneId): void {
    renderFogDemoPanel(sceneId);
    rememberMenuSections(sceneId);
    const select = element<HTMLSelectElement>("demoScene");
    select.addEventListener("change", () => {
        const url = new URL(location.href);
        url.searchParams.set("scene", select.value);
        location.assign(url.href);
    });
}

async function main(): Promise<void> {
    const canvas = element<HTMLCanvasElement>("renderCanvas");
    const signal = pageEvents.signal;
    const sceneId = requestedScene;
    installPanel(sceneId);
    canvas.dataset.demoScene = sceneId;
    bindUiToggle(canvas);
    bindFpsCounter(element("fpsCounter"), canvas);
    const run = await SCENE_RUNNERS[sceneId]();
    if (!signal.aborted) {
        await run(canvas, signal);
    }
}

void main().catch((error: unknown) => {
    if (!pageEvents.signal.aborted) {
        reportDemoError(element<HTMLCanvasElement>("renderCanvas"), error);
    }
});
