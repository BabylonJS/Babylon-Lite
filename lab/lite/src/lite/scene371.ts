// Scene 371: cloud/cube references and independent fog-volume examples.
import {
    addToScene,
    attachControl,
    createArcRotateCamera,
    createBox,
    createDirectionalLight,
    createEngine,
    createGround,
    createPbrMaterial,
    createSceneContext,
    disposeEngine,
    disposeScene,
    enableVolumetricFog,
    onBeforeRender,
    registerScene,
    registerSceneWithShadowSupport,
    setShadowTaskCasterMeshes,
    startEngine,
    stopEngine,
    unregisterScene,
    type Mesh,
    type SceneContext,
    type VolumetricFog,
    type FogVolume,
} from "babylon-lite";
import { bindFogPageLifecycle, validateFirstFogFrame } from "../demos/fog/fog-render-lifecycle.js";
import { scene371DepthSlices, scene371TileSize, type Scene371Resolution } from "../shared/scene371-resolution.js";

type Settings = {
    volume: "cloud" | "cube" | "volumes";
    shadow: "esm" | "pcf" | "csm";
    sampling: "axial" | "radial";
    resolution: Scene371Resolution;
    temporal: boolean;
    historyWeight: number;
};
type ActiveScene = { scene: SceneContext; fog: VolumetricFog | null; settings: Settings; refreshGrid: () => void; volumes?: { global: FogVolume; camera: FogVolume } };

const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
const params = new URLSearchParams(location.search);

function choice<T extends string>(value: string, supported: readonly T[], name: string): T {
    const selected = supported.find((item) => item === value);
    if (selected === undefined) {
        throw new RangeError(`Scene 371: unknown ${name} "${value}".`);
    }
    return selected;
}

function parseHistoryWeight(value: string): number {
    const weight = Number(value);
    if (value.trim() === "" || !Number.isFinite(weight) || weight < 0 || (weight > 0.99 && weight !== 1)) {
        throw new RangeError("Scene 371: history weight must be within [0, 0.99], or exactly 1 to disable reprojection.");
    }
    return weight;
}

async function main(): Promise<void> {
    let cameraInertia = params.get("cameraInertia") !== "off";
    const fogRange = choice(params.get("fogRange") ?? "camera", ["camera", "legacy"], "fog range");
    const historyWeight = parseHistoryWeight(params.get("historyWeight") ?? "0.98");
    let resumeHistoryWeight = historyWeight === 1 ? 0.98 : historyWeight;
    const settings: Settings = {
        volume: choice(params.get("fogVolume") ?? "cloud", ["cloud", "cube", "volumes"], "fog volume"),
        shadow: choice(params.get("shadow") ?? "esm", ["esm", "pcf", "csm"], "shadow filtering method"),
        sampling: choice(params.get("sampling") ?? "radial", ["axial", "radial"], "fog sampling"),
        resolution: choice(params.get("volumeSize") ?? "low", ["low", "standard", "depth", "depth320", "fine"], "3D texture size"),
        temporal: params.get("temporal") !== "off" && historyWeight !== 1,
        historyWeight,
    };
    const recovery = params.get("recovery") === "1";
    if (recovery && settings.shadow !== "esm") {
        throw new Error("Scene 371: device-loss recovery currently requires ESM shadows.");
    }
    let seekTime: number | null = null;
    const seek = params.get("seekTime");
    if (seek !== null) {
        seekTime = Number(seek);
        if (seek.trim() === "" || !Number.isFinite(seekTime) || seekTime < 0) {
            throw new RangeError("Scene 371: seekTime must be finite, nonnegative seconds.");
        }
    }
    for (const key of ["animate", "scroll", "fogShadows", "temporal", "cameraInertia"]) {
        const value = params.get(key);
        if (value !== null && value !== "off") {
            throw new RangeError(`Scene 371: ${key} must be "off" when provided.`);
        }
    }
    const view = choice(params.get("view") ?? "elevated", ["elevated", "reference"], "view");
    const events = new AbortController();
    const { signal } = events;
    const unbindPage = bindFogPageLifecycle(events);
    import.meta.hot?.dispose(unbindPage);
    const engine = await createEngine(canvas, { msaaSamples: params.get("msaa") === "1" ? 1 : 4, maxDevicePixelRatio: 1 });
    if (signal.aborted) {
        disposeEngine(engine);
        return;
    }
    const showcase = settings.volume === "volumes";
    const shadowProbe = params.get("shadowProbe") === "1";
    // The default view looks down on the bank from above the cubes, through the gaps of its billowing top; ?view=reference
    // frames the cubes straight on, the fixed view the GPU regression tests sample.
    // Eye and target [y, z] on the x = 0 plane.
    const framing = showcase || shadowProbe || view === "reference" ? null : { eye: [6, -8], target: [1.2, 6] };
    const initialTargetY = showcase ? 2 : (framing?.target[0] ?? 0.7);
    const initialTargetZ = framing?.target[1] ?? 4;
    const camera = createArcRotateCamera(
        -Math.PI / 2,
        shadowProbe ? 0.75 : showcase ? 1.3 : framing ? Math.atan2(framing.target[1]! - framing.eye[1]!, framing.eye[0]! - framing.target[0]!) : Math.atan2(14, 0.55),
        showcase
            ? 20 * Math.max(1, canvas.height / canvas.width)
            : framing
              ? Math.hypot(framing.target[1]! - framing.eye[1]!, framing.eye[0]! - framing.target[0]!)
              : Math.hypot(14, 0.55),
        {
            x: 0,
            y: initialTargetY,
            z: initialTargetZ,
        }
    );
    camera.nearPlane = 0.1;
    camera.farPlane = 60;
    const initialInertia = camera.inertia;
    const initialPanningInertia = camera.panningInertia;
    if (!cameraInertia) {
        camera.inertia = camera.panningInertia = 0;
    }
    const clearCameraMotion = (): void => {
        camera.inertialAlphaOffset = camera.inertialBetaOffset = camera.inertialRadiusOffset = camera.inertialPanningX = camera.inertialPanningY = 0;
    };
    const initialBeta = camera.beta;
    const initialRadius = camera.radius;
    const status = document.getElementById("updateStatus")!;
    const error = document.getElementById("sceneError")!;
    const shape = document.getElementById("shapeToggle") as HTMLButtonElement;
    const toggle = document.getElementById("fogToggle") as HTMLButtonElement;
    const shadowToggle = document.getElementById("fogShadowToggle") as HTMLButtonElement;
    const temporalToggle = document.getElementById("temporalToggle") as HTMLButtonElement;
    const historyInput = document.getElementById("historyWeight") as HTMLInputElement;
    const historyError = document.getElementById("historyWeightError")!;
    const inertiaToggle = document.getElementById("cameraInertia") as HTMLInputElement;
    const volume = document.getElementById("fogVolume") as HTMLSelectElement;
    const volumeExamples = document.getElementById("volumeExamples")!;
    const globalVolumeToggle = document.getElementById("globalVolumeToggle") as HTMLInputElement;
    const cameraVolumeToggle = document.getElementById("cameraVolumeToggle") as HTMLInputElement;
    const resolution = document.getElementById("volumeSize") as HTMLSelectElement;
    const sampling = document.getElementById("fogSampling") as HTMLSelectElement;
    const shadow = document.getElementById("shadowMode") as HTMLSelectElement;
    const dimensions = document.getElementById("volumeDims")!;
    const baseline = params.get("baseline") === "1";
    const telemetry = params.get("telemetry") === "1";
    const hasShadows = params.get("noShadows") !== "1";
    let fogEnabled = !baseline;
    let fogShadows = params.get("fogShadows") !== "off";
    let animating = params.get("animate") !== "off" && params.get("scroll") !== "off";
    let animationSeconds = 0;
    const cloudState = { time: seekTime ?? 0 };
    let active: ActiveScene | null = null;
    let staging: ActiveScene | null = null;
    let detachControl: (() => void) | null = null;
    let revision = 0;
    let applied = -1;
    let building = false;
    let frameCount = 0;
    let probeWidth = 0,
        probeHeight = 0,
        probeCloudTime = NaN;
    let alpha = NaN,
        beta = NaN,
        radius = NaN,
        targetX = NaN,
        targetY = NaN,
        targetZ = NaN;
    const pendingQueries = new Map<string, string | null>();
    const fail = (failure: unknown): void => {
        if (signal.aborted) {
            return;
        }
        const message = failure instanceof Error ? failure.message : String(failure);
        error.hidden = false;
        error.textContent = message;
        canvas.dataset.error = message;
        status.textContent = active ? "Update failed; previous renderer retained." : "Renderer unavailable.";
        console.error(failure);
    };
    const watchGpuErrors = (): void =>
        engine._device.addEventListener(
            "uncapturederror",
            (event) => {
                if (!building) {
                    fail(new Error(event.error.message));
                }
            },
            { signal }
        );
    signal.addEventListener(
        "abort",
        () => {
            stopEngine(engine);
            detachControl?.();
            if (active) {
                disposeScene(active.scene);
            }
            if (staging && staging !== active) {
                disposeScene(staging.scene);
            }
            disposeEngine(engine);
        },
        { once: true }
    );
    watchGpuErrors();
    if (recovery) {
        const recoveryTools = await import("../shared/scene371-recovery.js");
        if (signal.aborted) {
            return;
        }
        recoveryTools.enableDeviceLostSceneRecovery(engine, {
            onRecovered() {
                watchGpuErrors();
                canvas.dataset.recovered = "true";
            },
            onRecoveryFailed: fail,
        });
        const button = document.getElementById("deviceLoss") as HTMLButtonElement;
        button.hidden = false;
        button.addEventListener(
            "click",
            () => {
                canvas.dataset.recovered = "false";
                recoveryTools.forceWebGpuDeviceLossForTesting(engine);
            },
            { signal: events.signal }
        );
    }
    function updateControls(): void {
        const { historyWeight } = settings;
        volume.value = settings.volume;
        resolution.value = settings.resolution;
        sampling.value = settings.sampling;
        shadow.value = settings.shadow;
        toggle.textContent = `Fog: ${fogEnabled ? "On" : "Off"}`;
        toggle.setAttribute("aria-pressed", String(fogEnabled));
        shadowToggle.textContent = `Volumetric shadows: ${fogShadows ? "On" : "Off"}`;
        shadowToggle.setAttribute("aria-pressed", String(fogShadows));
        shape.hidden = settings.volume !== "cloud";
        shape.disabled = seekTime !== null;
        shape.title = seekTime === null ? "" : "Remove seekTime to animate the cloud shape.";
        shape.textContent = seekTime === null ? (animating ? "Pause animation" : "Resume animation") : "Animation frozen";
        temporalToggle.textContent = `Temporal reprojection: ${settings.temporal ? "On" : historyWeight === 1 ? "Off (weight 1)" : "Off"}`;
        temporalToggle.setAttribute("aria-pressed", String(settings.temporal));
        historyInput.value = String(historyWeight);
        historyInput.disabled = !settings.temporal && historyWeight !== 1;
        inertiaToggle.checked = cameraInertia;
        canvas.dataset.cameraInertia = String(cameraInertia);
        canvas.dataset.historyWeight = String(active?.settings.historyWeight ?? historyWeight);
        canvas.dataset.fogEnabled = String(fogEnabled);
        canvas.dataset.fogShadowsEnabled = String(fogShadows);
        canvas.dataset.animating = String(active?.settings.volume === "cloud" && animating && seekTime === null);
        volumeExamples.hidden = settings.volume !== "volumes" || baseline;
        canvas.dataset.globalVolume = String(active?.volumes?.global.enabled ?? false);
        canvas.dataset.cameraVolume = String(active?.volumes?.camera.enabled ?? false);
    }
    function setQuery(url: URL, key: string, value: string | null): void {
        if (value === null) {
            url.searchParams.delete(key);
        } else {
            url.searchParams.set(key, value);
        }
    }
    const query = (key: string, value: string | null): void => {
        const url = new URL(location.href);
        setQuery(url, key, value);
        history.replaceState(null, "", url.href);
    };
    function updateGridLabel(fog: VolumetricFog): void {
        const size = `${Math.ceil(canvas.width / fog.tileSize)}×${Math.ceil(canvas.height / fog.tileSize)}×${fog.depthSlices}`;
        if (canvas.dataset.volumeSize !== size) {
            canvas.dataset.volumeSize = dimensions.textContent = size;
        }
        const tile = String(fog.tileSize);
        if (canvas.dataset.fogTileSize !== tile) {
            canvas.dataset.fogTileSize = tile;
            dimensions.title = `${tile}-pixel tiles (coarsened if required by the viewport budget).`;
        }
    }
    async function create(snapshot: Settings): Promise<ActiveScene> {
        const scene = createSceneContext(engine);
        try {
            scene.camera = camera;
            scene.clearColor = { r: 0.006, g: 0.007, b: 0.008, a: 1 };
            scene.imageProcessing.toneMappingEnabled = true;
            const sun = createDirectionalLight([-0.5, -0.5, 0.53], 1.8);
            addToScene(scene, sun);
            const casters: Mesh[] = [];
            if (hasShadows) {
                switch (snapshot.shadow) {
                    case "esm":
                        sun.shadowGenerator = (await import("../shared/scene371-shadow-esm.js")).createScene371EsmShadow(engine, sun, camera.nearPlane, camera.farPlane);
                        break;
                    case "pcf":
                        sun.shadowGenerator = (await import("../shared/scene371-shadow-pcf.js")).createScene371PcfShadow(engine, sun, camera.nearPlane, camera.farPlane);
                        break;
                    case "csm":
                        sun.shadowGenerator = (await import("../shared/scene371-shadow-csm.js")).createScene371CsmShadow(engine, sun, camera.farPlane);
                        break;
                }
                setShadowTaskCasterMeshes(sun.shadowGenerator, casters);
            }
            const unlit = params.get("unlit") === "1" ? (await import("../shared/scene371-unlit.js")).setPbrUnlit : undefined;
            const addMeshes = (): void => {
                const ground = createGround(engine, { width: 50, height: 50, subdivisions: 1 });
                ground.material = createPbrMaterial({ baseColorFactor: [0.035, 0.04, 0.045, 1], metallicFactor: 0, roughnessFactor: 1 });
                ground.receiveShadows = true;
                addToScene(scene, ground);
                const colors: [number, number, number][] = [
                    [0.85, 0.2, 0.13],
                    [0.13, 0.65, 0.85],
                    [0.85, 0.75, 0.22],
                ];
                for (let index = 0; index < colors.length; index++) {
                    const box = createBox(engine, 2.2);
                    const material = createPbrMaterial({ baseColorFactor: [...colors[index]!, 1], metallicFactor: 0, roughnessFactor: 0.8 });
                    if (index === 0) {
                        unlit?.(material, [0.3, 1, 0.8]);
                    }
                    box.material = material;
                    box.position.set((index - 1) * (snapshot.volume === "volumes" ? 4.5 : 3.2), 1.1, snapshot.volume === "volumes" ? 10.5 : 1 + index * 3);
                    casters.push(box);
                    addToScene(scene, box);
                }
            };
            const early = params.get("early") === "1";
            if (!early) {
                addMeshes();
            }
            if (params.get("transmission") === "before") {
                (await import("../shared/scene371-transmission.js")).enableSceneTransmission(scene, engine);
            }
            const depthSlices = scene371DepthSlices(snapshot.resolution);
            const tileSize = scene371TileSize(snapshot.resolution, canvas.width, canvas.height, depthSlices, snapshot.temporal);
            const density = params.has("density") ? Number(params.get("density")) : snapshot.volume === "cube" ? 0.015 : snapshot.volume === "volumes" ? 0.18 : 0.28;
            const cameraFogRange = fogRange === "camera" ? (await import("../shared/scene371-fog-range.js")).scene371CameraFogRange : null;
            const fog = baseline
                ? null
                : enableVolumetricFog(scene, engine, {
                      density: snapshot.volume === "volumes" ? 0 : density,
                      maxDensity: snapshot.volume === "volumes" ? Math.max(1.4, density * 4.19) : 1.4,
                      albedo: [1, 1, 1],
                      ambientRadiance: [0.05, 0.05, 0.05],
                      sun,
                      sunRadianceScale: snapshot.volume === "cube" ? 10 : 30,
                      shadowsEnabled: fogShadows,
                      anisotropy: 0.35,
                      maxDistance: cameraFogRange?.(camera, canvas.width, canvas.height, snapshot.sampling === "radial") ?? 35,
                      tileSize,
                      depthSlices,
                      ...(snapshot.volume === "volumes"
                          ? {}
                          : {
                                densitySource:
                                    snapshot.volume === "cube"
                                        ? (await import("../shared/scene371-cube-density.js")).createScene371CubeDensitySource()
                                        : (await import("../shared/scene371-cloud-density.js")).createScene371CloudDensitySource(cloudState),
                            }),
                      temporalReprojection: snapshot.temporal,
                      temporalHistoryWeight: snapshot.historyWeight === 1 ? 0 : snapshot.historyWeight,
                      rayDistanceSampling: snapshot.sampling === "radial",
                  });
            const volumes = fog && snapshot.volume === "volumes" ? (await import("../shared/scene371-fog-volumes.js")).installScene371FogVolumes(fog, density, engine) : undefined;
            if (volumes) {
                for (const occluder of volumes.occluders) {
                    casters.push(occluder);
                    addToScene(scene, occluder);
                }
            }
            if (early) {
                addMeshes();
            }
            if (params.get("transmission") === "after") {
                (await import("../shared/scene371-transmission.js")).enableSceneTransmission(scene, engine);
            }
            let gridWidth = 0,
                gridHeight = 0,
                gridResolution: Scene371Resolution | undefined;
            let rangeFov = 0,
                rangeFar = 0;
            const refreshGrid = (): void => {
                if (!fog || (gridWidth === canvas.width && gridHeight === canvas.height && gridResolution === result.settings.resolution)) {
                    return;
                }
                gridWidth = canvas.width;
                gridHeight = canvas.height;
                gridResolution = result.settings.resolution;
                fog.depthSlices = scene371DepthSlices(gridResolution);
                fog.tileSize = scene371TileSize(gridResolution, gridWidth, gridHeight, fog.depthSlices, snapshot.temporal);
                if (cameraFogRange) {
                    fog.maxDistance = cameraFogRange(camera, gridWidth, gridHeight, snapshot.sampling === "radial");
                    rangeFov = camera.fov;
                    rangeFar = camera.farPlane;
                }
                if (result === active && !building) {
                    updateGridLabel(fog);
                }
            };
            const result: ActiveScene = { scene, fog, settings: snapshot, refreshGrid, ...(volumes ? { volumes } : {}) };
            if (fog) {
                // Resize records the frame graph before onBeforeRender, so clamp before it can allocate.
                const resize = scene._resize;
                scene._resize = () => {
                    refreshGrid();
                    resize?.();
                };
            }
            onBeforeRender(scene, (deltaMs) => {
                if (snapshot.volume === "cloud") {
                    if (seekTime === null && animating) {
                        animationSeconds += deltaMs / 1000;
                    }
                    cloudState.time = seekTime ?? animationSeconds;
                }
                if (fog && cameraFogRange && (rangeFov !== camera.fov || rangeFar !== camera.farPlane)) {
                    fog.maxDistance = cameraFogRange(camera, canvas.width, canvas.height, snapshot.sampling === "radial");
                    rangeFov = camera.fov;
                    rangeFar = camera.farPlane;
                }
                if (telemetry) {
                    canvas.dataset.frames = String(++frameCount);
                    if (probeWidth !== canvas.width || probeHeight !== canvas.height) {
                        probeWidth = canvas.width;
                        probeHeight = canvas.height;
                        canvas.dataset.width = String(probeWidth);
                        canvas.dataset.height = String(probeHeight);
                    }
                    if (snapshot.volume === "cloud" && probeCloudTime !== cloudState.time) {
                        probeCloudTime = cloudState.time;
                        canvas.dataset.cloudTime = probeCloudTime.toFixed(3);
                    }
                    if (
                        alpha !== camera.alpha ||
                        beta !== camera.beta ||
                        radius !== camera.radius ||
                        targetX !== camera.target.x ||
                        targetY !== camera.target.y ||
                        targetZ !== camera.target.z
                    ) {
                        alpha = camera.alpha;
                        beta = camera.beta;
                        radius = camera.radius;
                        targetX = camera.target.x;
                        targetY = camera.target.y;
                        targetZ = camera.target.z;
                        canvas.dataset.cameraPose = `${alpha},${beta},${radius},${targetX},${targetY},${targetZ}`;
                    }
                }
            });
            return result;
        } catch (failure) {
            disposeScene(scene);
            throw failure;
        }
    }
    async function register(renderer: ActiveScene): Promise<void> {
        renderer.refreshGrid();
        const { scene } = renderer;
        const device = engine._device;
        device.pushErrorScope("validation");
        try {
            await (hasShadows ? registerSceneWithShadowSupport(scene) : registerScene(scene));
        } finally {
            const validation = await device.popErrorScope();
            if (validation) {
                throw new Error(validation.message);
            }
        }
    }

    function syncRuntimeControls(renderer: ActiveScene): void {
        if (renderer.fog) {
            renderer.fog.enabled = fogEnabled;
            renderer.fog.shadowsEnabled = fogShadows;
            const weight = renderer.settings.historyWeight;
            renderer.fog.temporalHistoryWeight = weight === 1 ? 0 : weight;
        }
        if (renderer.volumes) {
            renderer.volumes.global.enabled = globalVolumeToggle.checked;
            renderer.volumes.camera.enabled = cameraVolumeToggle.checked;
        }
    }

    function publish(renderer: ActiveScene): void {
        const committed = renderer.settings;
        if (committed.historyWeight !== 1) {
            resumeHistoryWeight = committed.historyWeight;
        }
        if (pendingQueries.size) {
            const url = new URL(location.href);
            for (const [key, value] of pendingQueries) {
                setQuery(url, key, value);
            }
            history.replaceState(null, "", url.href);
            pendingQueries.clear();
        }
        canvas.dataset.fogVolume = committed.volume;
        canvas.dataset.fogSampling = committed.sampling;
        canvas.dataset.temporalEnabled = String(committed.temporal);
        canvas.dataset.shadowMode = committed.shadow;
        canvas.dataset.fogDensity = (renderer.fog?.density ?? 0).toFixed(4);
        canvas.dataset.animationFrozen = String(seekTime !== null || committed.volume !== "cloud");
        if (renderer.fog) {
            updateGridLabel(renderer.fog);
        }
        delete canvas.dataset.error;
        error.hidden = true;
        status.textContent = "";
        canvas.dataset.ready = "true";
        updateControls();
    }

    async function rebuild(): Promise<void> {
        if (building || signal.aborted) {
            return;
        }
        building = true;
        try {
            while (applied !== revision && !signal.aborted) {
                const token = revision;
                const previous = active;
                const committed = previous?.settings;
                const snapshot = { ...settings };
                const replace =
                    !committed ||
                    snapshot.volume !== committed.volume ||
                    snapshot.shadow !== committed.shadow ||
                    snapshot.sampling !== committed.sampling ||
                    snapshot.temporal !== committed.temporal;
                const validate = replace || snapshot.resolution !== committed?.resolution;
                let accepted = false;
                let failure: unknown;
                try {
                    if (validate) {
                        canvas.dataset.rebuilding = "true";
                        canvas.dataset.ready = "false";
                        status.textContent = "Updating renderer...";
                        stopEngine(engine);
                    }
                    if (replace) {
                        if (previous) {
                            unregisterScene(previous.scene);
                        }
                        staging = await create(snapshot);
                        if (signal.aborted || token !== revision) {
                            continue;
                        }
                        await register(staging);
                        if (signal.aborted || token !== revision) {
                            continue;
                        }
                    }
                    const candidate = staging ?? previous!;
                    candidate.settings = snapshot;
                    candidate.refreshGrid();
                    syncRuntimeControls(candidate);
                    if (validate) {
                        await validateFirstFogFrame(engine, signal);
                    }
                    if (signal.aborted || token !== revision) {
                        continue;
                    }
                    syncRuntimeControls(candidate);
                    if (staging) {
                        detachControl?.();
                        detachControl = attachControl(camera, canvas, candidate.scene, { keyboard: false });
                        if (previous) {
                            disposeScene(previous.scene);
                        }
                    }
                    active = candidate;
                    staging = null;
                    applied = token;
                    publish(candidate);
                    accepted = true;
                    if (validate) {
                        void startEngine(engine);
                    }
                } catch (reason) {
                    failure = reason;
                } finally {
                    if (!accepted) {
                        if (staging) {
                            // A pending register can finish after pagehide has already disposed the scene.
                            unregisterScene(staging.scene);
                            disposeScene(staging.scene);
                            staging = null;
                        }
                        if (previous && committed && !signal.aborted && validate) {
                            previous.settings = committed;
                            try {
                                if (replace) {
                                    await register(previous);
                                } else {
                                    previous.refreshGrid();
                                }
                                syncRuntimeControls(previous);
                                if (token === revision && !signal.aborted) {
                                    await validateFirstFogFrame(engine, signal);
                                    if (!signal.aborted) {
                                        publishRollback(previous);
                                    }
                                }
                                if (!signal.aborted) {
                                    void startEngine(engine);
                                }
                            } catch (restoreFailure) {
                                if (!signal.aborted) {
                                    detachControl?.();
                                    detachControl = null;
                                    disposeScene(previous.scene);
                                    active = null;
                                    failure = new Error("Scene 371 could not restore the previous renderer.", { cause: restoreFailure });
                                }
                            }
                        }
                    }
                }
                if (!accepted && token === revision && !signal.aborted) {
                    if (committed) {
                        Object.assign(settings, committed);
                    }
                    pendingQueries.clear();
                    applied = token;
                    updateControls();
                    fail(failure);
                }
            }
        } finally {
            building = false;
            if (!signal.aborted) {
                canvas.dataset.rebuilding = "false";
            }
        }
    }
    function publishRollback(renderer: ActiveScene): void {
        if (renderer.fog) {
            updateGridLabel(renderer.fog);
        }
        canvas.dataset.ready = "true";
    }
    const listen = (element: HTMLElement, type: string, callback: () => void): void => element.addEventListener(type, callback, { signal: events.signal });
    const change = (apply: () => void): void => {
        try {
            apply();
            revision++;
            updateControls();
            void rebuild();
        } catch (failure) {
            updateControls();
            fail(failure);
        }
    };
    listen(volume, "change", () =>
        change(() => {
            settings.volume = choice(volume.value, ["cloud", "cube", "volumes"], "fog volume");
            pendingQueries.set("fogVolume", settings.volume);
        })
    );
    listen(globalVolumeToggle, "change", () => {
        if (active?.volumes) {
            active.volumes.global.enabled = globalVolumeToggle.checked;
        }
        updateControls();
    });
    listen(cameraVolumeToggle, "change", () => {
        if (active?.volumes) {
            active.volumes.camera.enabled = cameraVolumeToggle.checked;
        }
        updateControls();
    });
    listen(resolution, "change", () =>
        change(() => {
            settings.resolution = choice(resolution.value, ["low", "standard", "depth", "depth320", "fine"], "3D texture size");
            pendingQueries.set("volumeSize", settings.resolution);
        })
    );
    listen(sampling, "change", () =>
        change(() => {
            settings.sampling = choice(sampling.value, ["axial", "radial"], "fog sampling");
            pendingQueries.set("sampling", settings.sampling);
        })
    );
    listen(shadow, "change", () =>
        change(() => {
            const selected = choice(shadow.value, ["esm", "pcf", "csm"], "shadow filtering");
            if (recovery && selected !== "esm") {
                throw new Error("Scene 371: device-loss recovery currently requires ESM shadows.");
            }
            settings.shadow = selected;
            pendingQueries.set("shadow", selected);
        })
    );
    listen(toggle, "click", () => {
        fogEnabled = !fogEnabled;
        if (active?.fog) {
            active.fog.enabled = fogEnabled;
        }
        updateControls();
    });
    listen(shadowToggle, "click", () => {
        fogShadows = !fogShadows;
        if (active?.fog) {
            active.fog.shadowsEnabled = fogShadows;
        }
        query("fogShadows", fogShadows ? null : "off");
        updateControls();
    });
    listen(temporalToggle, "click", () => {
        if (settings.historyWeight === 1) {
            applyHistoryWeight(String(resumeHistoryWeight));
            return;
        }
        change(() => {
            settings.temporal = !settings.temporal;
            pendingQueries.set("temporal", settings.temporal ? null : "off");
        });
    });
    const applyHistoryWeight = (value: string): void => {
        try {
            const selected = parseHistoryWeight(value);
            historyInput.setCustomValidity("");
            historyInput.removeAttribute("aria-invalid");
            historyError.hidden = true;
            change(() => {
                const temporal = selected === 1 ? false : settings.historyWeight === 1 ? true : settings.temporal;
                pendingQueries.set("historyWeight", String(selected));
                if (temporal !== settings.temporal) {
                    pendingQueries.set("temporal", temporal ? null : "off");
                }
                settings.temporal = temporal;
                settings.historyWeight = selected;
            });
        } catch (failure) {
            const message = failure instanceof Error ? failure.message : String(failure);
            historyInput.setCustomValidity(message);
            historyInput.setAttribute("aria-invalid", "true");
            historyError.textContent = message;
            historyError.hidden = false;
            console.warn(failure);
        }
    };
    listen(historyInput, "change", () => applyHistoryWeight(historyInput.value));
    listen(inertiaToggle, "change", () => {
        cameraInertia = inertiaToggle.checked;
        camera.inertia = cameraInertia ? initialInertia : 0;
        camera.panningInertia = cameraInertia ? initialPanningInertia : 0;
        clearCameraMotion();
        query("cameraInertia", cameraInertia ? null : "off");
        updateControls();
    });
    listen(shape, "click", () => {
        animating = !animating;
        query("animate", animating ? null : "off");
        query("scroll", null);
        updateControls();
    });
    listen(document.getElementById("cameraReset")!, "click", () => {
        clearCameraMotion();
        camera.target.x = 0;
        camera.target.y = initialTargetY;
        camera.target.z = initialTargetZ;
        camera.alpha = -Math.PI / 2;
        camera.beta = initialBeta;
        camera.radius = initialRadius;
    });
    if (baseline) {
        for (const id of [
            "fogToggle",
            "fogShadowToggle",
            "shapeToggle",
            "temporalToggle",
            "historyControl",
            "historyWeightError",
            "fogVolumeControl",
            "volumeControl",
            "samplingControl",
        ]) {
            document.getElementById(id)!.remove();
        }
    }
    updateControls();
    await rebuild();
}

void main().catch((failure: unknown) => {
    const message = failure instanceof Error ? failure.message : String(failure);
    canvas.dataset.error = message;
    const error = document.getElementById("sceneError");
    if (error) {
        error.hidden = false;
        error.textContent = message;
    }
    console.error(failure);
});
