import { attachControl, createArcRotateCamera, createEngine, disposeEngine, disposeScene, onBeforeRender, registerSceneWithShadowSupport, startEngine } from "babylon-lite";
import { bindFogPageLifecycle, validateFirstFogFrame } from "../demos/fog/fog-render-lifecycle.js";
import { SPONZA_ARCADE_INPUTS, SPONZA_ARCADE_SKY_URL, SPONZA_GALLERY_CAMERA } from "../shared/sponza-arcade-preset.js";
import { attachSponzaCameraMovement } from "../shared/sponza-camera-movement.js";
import { SPONZA_COMPRESSED_MODEL } from "../shared/sponza-fog-inputs.js";
import { createSponzaFogScene, fetchSponzaBytes, loadSponzaModel, type SponzaFogScene } from "../shared/sponza-fog-scene.js";

async function main(): Promise<void> {
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const status = document.getElementById("sceneStatus")!;
    const events = new AbortController();
    const params = new URLSearchParams(location.search);
    const seek = params.get("seekTime");
    const seekTime = seek === null ? null : Number(seek);
    if (seekTime !== null && (seek!.trim() === "" || !Number.isFinite(seekTime) || seekTime < 0)) {
        throw new RangeError("Scene 350: seekTime must be finite nonnegative seconds.");
    }
    const fitCanvas = (): void => {
        canvas.style.transform = `translate(-50%, -50%) scale(${Math.min(innerWidth / 1280, innerHeight / 720)})`;
    };
    fitCanvas();
    window.addEventListener("resize", fitCanvas, { signal: events.signal });
    let engine: Awaited<ReturnType<typeof createEngine>> | null = null;
    let rendering: SponzaFogScene | null = null;
    let detach: (() => void) | null = null;
    let movement: ReturnType<typeof attachSponzaCameraMovement> | null = null;
    let environmentUrl: string | null = null;
    let disposed = false;
    const dispose = (): void => {
        if (disposed) {
            return;
        }
        disposed = true;
        events.abort();
        detach?.();
        movement?.[1]();
        if (rendering) {
            disposeScene(rendering.scene);
        }
        if (engine) {
            disposeEngine(engine);
        }
        if (environmentUrl) {
            URL.revokeObjectURL(environmentUrl);
        }
    };
    events.signal.addEventListener("abort", dispose, { once: true });
    const unbindPage = bindFogPageLifecycle(events);
    import.meta.hot?.dispose(unbindPage);
    try {
        const inputs = SPONZA_ARCADE_INPUTS;
        const pose = SPONZA_GALLERY_CAMERA;
        engine = await createEngine(canvas, { msaaSamples: 1, maxDevicePixelRatio: 1 });
        if (disposed) {
            disposeEngine(engine);
            return;
        }
        const camera = createArcRotateCamera(pose.alpha, pose.beta, pose.radius, { x: pose.target[0], y: pose.target[1], z: pose.target[2] });
        camera.fov = pose.fovRadians;
        camera.nearPlane = pose.nearPlane;
        camera.farPlane = pose.farPlane;
        const [model, environment] = await Promise.all([
            loadSponzaModel(engine, SPONZA_COMPRESSED_MODEL, events.signal),
            fetchSponzaBytes({ ...inputs.environment, url: SPONZA_ARCADE_SKY_URL }, "environment", events.signal),
        ]);
        if (disposed) {
            return;
        }
        environmentUrl = URL.createObjectURL(new Blob([environment], { type: "application/octet-stream" }));
        rendering = await createSponzaFogScene(engine, model, camera, environmentUrl, seekTime ?? 0);
        if (disposed) {
            disposeScene(rendering.scene);
            return;
        }
        URL.revokeObjectURL(environmentUrl);
        environmentUrl = null;
        const { scene, fog, floorFog, lightTypes, floorLightCount } = rendering;
        detach = attachControl(camera, canvas, scene, { keyboard: false });
        movement = attachSponzaCameraMovement(camera, canvas, () => !disposed);
        let alpha = NaN,
            beta = NaN,
            radius = NaN,
            x = NaN,
            y = NaN,
            z = NaN;
        onBeforeRender(scene, (deltaMs) => {
            movement?.[0](deltaMs);
            if (seekTime === null) {
                floorFog.time += deltaMs / 1000;
            }
            if (camera.alpha !== alpha || camera.beta !== beta || camera.radius !== radius || camera.target.x !== x || camera.target.y !== y || camera.target.z !== z) {
                alpha = camera.alpha;
                beta = camera.beta;
                radius = camera.radius;
                x = camera.target.x;
                y = camera.target.y;
                z = camera.target.z;
                canvas.dataset.cameraPose = [alpha, beta, radius, x, y, z].join(",");
            }
        });
        await registerSceneWithShadowSupport(scene);
        if (disposed) {
            return;
        }
        await validateFirstFogFrame(engine, events.signal);
        if (disposed) {
            return;
        }
        void startEngine(engine);
        canvas.dataset.modelSha256 = SPONZA_COMPRESSED_MODEL.sha256;
        canvas.dataset.environmentSha256 = inputs.environment.sha256;
        canvas.dataset.meshCount = String(model.meshes.length);
        canvas.dataset.materialCount = String(model.materials.size);
        canvas.dataset.lightTypes = canvas.dataset.enabledLights = lightTypes.join(",");
        canvas.dataset.clusteredLightCount = String(floorLightCount);
        canvas.dataset.densityVolumes = "2";
        canvas.dataset.floorFog = "true";
        canvas.dataset.floorLights = "true";
        canvas.dataset.floorFogTime = String(seekTime ?? 0);
        canvas.dataset.volumeSize = `${Math.ceil(canvas.width / fog.tileSize)}x${Math.ceil(canvas.height / fog.tileSize)}x${fog.depthSlices}`;
        canvas.dataset.animationFrozen = String(seekTime !== null);
        status.hidden = true;
        canvas.dataset.ready = "true";
    } catch (failure) {
        if (!disposed) {
            dispose();
            throw failure;
        }
    }
}

void main().catch((failure: unknown) => {
    const message = failure instanceof Error ? failure.message : String(failure);
    const canvas = document.getElementById("renderCanvas")!;
    canvas.dataset.error = message;
    const output = document.getElementById("sceneError")!;
    output.textContent = message;
    output.hidden = false;
    document.getElementById("sceneStatus")!.hidden = true;
    console.error(failure);
});
