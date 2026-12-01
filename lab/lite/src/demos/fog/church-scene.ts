import {
    addTaskAfter,
    addTaskBefore,
    addToScene,
    attachFreeControl,
    createBloomPostProcessTask,
    createDirectionalLight,
    createEngine,
    createFreeCamera,
    createGeometryRendererTask,
    createHemisphericLight,
    createMsaaResolveTask,
    createPcfDirectionalShadowGenerator,
    createSceneContext,
    createScreenSpaceGlobalIlluminationPostProcessTask,
    disableLightCookie,
    disposeEngine,
    disposeScene,
    enableLightCookie,
    enableVolumetricFog,
    enableVolumetricFogShadowControls,
    GeometryTextureType,
    getContainerMeshes,
    isPbrMaterial,
    loadGltf,
    markMaterialUboDirty,
    registerSceneWithShadowSupport,
    setPbrEmissive,
    setShadowTaskCasterMeshes,
    splitLinearSceneTasks,
    startEngine,
    type Camera,
    type EngineContext,
    type LightCookie,
    type LightCookieOptions,
    type LinearSceneTasks,
    type Mesh,
    type SceneContext,
} from "babylon-lite";
import { validateFirstFogFrame } from "./fog-render-lifecycle.js";
import { FOG_DEMO_BLOOM_TASK, FOG_DEMO_GI_TASK, installGpuTimings } from "./fog-demo-gpu-timings.js";
import { bindAnisotropy, bindFogColor, bindFogResolution, bindFogStyle, bindSunAnimation, element, input, showValue, type Rgb } from "./fog-demo-controls.js";
import { bindForestCameraKeys } from "./fog-camera-keys.js";
import { CHURCH_FILE, churchAssetUrl } from "./fog-church-assets.js";
import { createFogDust, installDustMotes } from "./fog-dust.js";

/** Lite space: the glTF loader mirrors X, so every glTF position and direction below has its X negated. The default view
 *  faces the sunlit windows from the far aisle, so the shafts scatter towards the camera above the coloured floor patches. */
const CHURCH_CAMERA = { position: [-2.2565, 2.45, -9.3557], target: [5.6255, 2.2372, -3.2052], fov: 0.9076 } as const;
/** Afternoon sun at 36 degrees, entering through the five windows of the +X wall and lighting the nave floor. */
const SUN_ELEVATION = (36 * Math.PI) / 180;
const SUN_AZIMUTH = -0.0872;
const BASE_AMBIENT: Rgb = [0.012, 0.014, 0.02];

/** A pane node's `extras.lightCookie`, in glTF space; `uvRect` holds the glTF texture coordinates at its corners. */
interface PaneCookie {
    readonly center: readonly [number, number, number];
    readonly right: readonly [number, number, number];
    readonly up: readonly [number, number, number];
    readonly uvRect: readonly [number, number, number, number];
}

function paneCookie(mesh: { metadata?: { gltf?: { extras?: unknown } } }): PaneCookie | undefined {
    return (mesh.metadata?.gltf?.extras as { lightCookie?: PaneCookie } | undefined)?.lightCookie;
}

const mirrorX = (value: readonly [number, number, number]): [number, number, number] => [-value[0], value[1], value[2]];

function sunDirection(azimuth: number, elevation: number): Rgb {
    return [-Math.cos(elevation) * Math.cos(azimuth), -Math.sin(elevation), Math.cos(elevation) * Math.sin(azimuth)];
}

/** The scene's phases as frame-graph tasks, with global illumination between the opaque surfaces and the fog, and bloom
 *  before the image processing (see docs/lite/architecture/59-linear-scene-tasks.md). Returns the controls to enable
 *  once the scene runs. */
function installPostProcessing(
    scene: SceneContext,
    engine: EngineContext,
    stages: LinearSceneTasks,
    camera: Camera,
    canvas: HTMLCanvasElement,
    opaqueMeshes: Mesh[]
): HTMLInputElement[] {
    const giToggle = input("giEnabled");
    const bloomToggle = input("bloomEnabled");
    // GI bounces the lit opaque surfaces, before the fog and the stained glass, and tints each bounce by the receiver's albedo.
    const opaque = createMsaaResolveTask({ name: `${FOG_DEMO_GI_TASK}-resolve`, sourceTexture: stages.sceneTexture, depth: true }, engine, scene);
    const albedo = createGeometryRendererTask(
        { name: `${FOG_DEMO_GI_TASK}-albedo`, meshes: opaqueMeshes, textureDescriptions: [{ type: GeometryTextureType.ALBEDO }] },
        engine,
        scene
    );
    const gi = createScreenSpaceGlobalIlluminationPostProcessTask(
        {
            name: FOG_DEMO_GI_TASK,
            sourceTexture: opaque.outputTexture,
            depthTexture: opaque.depthTexture!,
            albedoTexture: albedo.geometryAlbedoTexture,
            targetTexture: stages.sceneTexture,
            composition: "accumulate",
            camera,
            intensity: input("giIntensity").valueAsNumber,
            rayLength: input("giRayLength").valueAsNumber,
            rayCount: input("giRayCount").valueAsNumber,
            stepCount: input("giStepCount").valueAsNumber,
            fadeStart: 25,
            fadeEnd: 45,
        },
        engine,
        scene
    );
    addTaskAfter(scene, opaque, stages.opaqueTask);
    addTaskAfter(scene, albedo, opaque);
    addTaskAfter(scene, gi, albedo);
    // Bloom reads the final radiance, fog and stained glass included.
    const final = createMsaaResolveTask({ name: `${FOG_DEMO_BLOOM_TASK}-resolve`, sourceTexture: stages.sceneTexture }, engine, scene);
    const bloom = createBloomPostProcessTask(
        {
            name: FOG_DEMO_BLOOM_TASK,
            sourceTexture: final.outputTexture,
            threshold: input("bloomThreshold").valueAsNumber,
            weight: input("bloomWeight").valueAsNumber,
            kernel: input("bloomKernel").valueAsNumber,
        },
        engine,
        scene
    );
    addTaskBefore(scene, final, stages.imageProcessingTask);
    addTaskBefore(scene, bloom, stages.imageProcessingTask);
    // A switched-off effect skips its tasks entirely; without bloom the image processing reads the MSAA scene target.
    const rewire = (): void => {
        if (giToggle.checked && !gi.executionEnabled) {
            gi.resetVersion++;
        }
        opaque.executionEnabled = albedo.executionEnabled = gi.executionEnabled = giToggle.checked;
        final.executionEnabled = bloom.executionEnabled = bloomToggle.checked;
        stages.source = bloomToggle.checked ? bloom.outputTexture : stages.sceneTexture;
        canvas.dataset.giEnabled = String(giToggle.checked);
        canvas.dataset.bloomEnabled = String(bloomToggle.checked);
    };
    rewire();
    giToggle.addEventListener("change", rewire);
    bloomToggle.addEventListener("change", rewire);
    const bind = (id: string, digits: number, apply: (value: number) => void): HTMLInputElement => {
        const slider = input(id);
        slider.addEventListener("input", () => {
            apply(slider.valueAsNumber);
            showValue(id, slider.valueAsNumber.toFixed(digits));
        });
        return slider;
    };
    const bloomSetting = (field: "threshold" | "weight" | "kernel") => (value: number) => {
        bloom[field] = value;
        bloom.updateUniforms();
    };
    return [
        giToggle,
        bloomToggle,
        bind("giIntensity", 2, (value) => (gi.intensity = value)),
        bind("giRayLength", 1, (value) => (gi.rayLength = value)),
        bind("giRayCount", 0, (value) => (gi.rayCount = value)),
        bind("giStepCount", 0, (value) => (gi.stepCount = value)),
        bind("bloomThreshold", 2, bloomSetting("threshold")),
        bind("bloomWeight", 2, bloomSetting("weight")),
        bind("bloomKernel", 0, bloomSetting("kernel")),
    ];
}

export async function runChurchScene(canvas: HTMLCanvasElement, signal: AbortSignal): Promise<void> {
    const status = element("status");
    const engine = await createEngine(canvas, { maxDevicePixelRatio: 1 });
    const scene = createSceneContext(engine);
    let detach: (() => void) | undefined;
    let disposeTimings: (() => void) | undefined;
    let disposed = false;
    const dispose = (): void => {
        if (disposed) {
            return;
        }
        disposed = true;
        disposeTimings?.();
        detach?.();
        disposeScene(scene);
        disposeEngine(engine);
    };
    signal.addEventListener("abort", dispose, { once: true });
    if (signal.aborted) {
        dispose();
        return;
    }
    try {
        const asset = await loadGltf(engine, churchAssetUrl(CHURCH_FILE));
        if (disposed) {
            return;
        }
        addToScene(scene, asset);
        const meshes = getContainerMeshes(asset);
        // The stained-glass panes carry their cookie rectangle; everything else is opaque masonry, wood or iron.
        const panes = meshes.filter((mesh) => paneCookie(mesh));
        const casters = meshes.filter((mesh) => !paneCookie(mesh));
        const glass = panes[0]?.material;
        if (!glass || !isPbrMaterial(glass) || !glass.baseColorTexture) {
            throw new Error("The church's stained-glass panes or their texture are missing.");
        }
        // Opaque panes are drawn with the other opaque surfaces, so screen-space GI bounces their bright, coloured light
        // onto the window reveals and arches. Blended at the glTF alpha 0.85, they would only be drawn after the GI.
        glass.alphaBlend = false;
        glass.alpha = 1;
        for (const mesh of meshes) {
            mesh.receiveShadows = true;
        }

        const camera = createFreeCamera(
            { x: CHURCH_CAMERA.position[0], y: CHURCH_CAMERA.position[1], z: CHURCH_CAMERA.position[2] },
            { x: CHURCH_CAMERA.target[0], y: CHURCH_CAMERA.target[1], z: CHURCH_CAMERA.target[2] }
        );
        camera.inertia = 0.7;
        camera.speed = 4 * (1 - camera.inertia);
        camera.angularSensitivity = 500 / (1 - camera.inertia);
        camera.fov = CHURCH_CAMERA.fov;
        camera.nearPlane = 0.1;
        camera.farPlane = 200;
        scene.camera = camera;
        scene.clearColor = { r: 0.5, g: 0.62, b: 0.78, a: 1 };
        scene.imageProcessing.toneMappingEnabled = true;

        const sun = createDirectionalLight(sunDirection(SUN_AZIMUTH, SUN_ELEVATION), 5);
        sun.diffuse = [1, 0.93, 0.82];
        addToScene(scene, sun);
        const fill = createHemisphericLight([0, 1, 0], 0.12);
        fill.diffuseColor = [0.6, 0.7, 0.9];
        fill.groundColor = [0.2, 0.17, 0.14];
        addToScene(scene, fill);
        // The sun sits at the origin, inside the nave: its depth range must reach the walls on both sides of it.
        sun.shadowGenerator = createPcfDirectionalShadowGenerator(engine, sun, { mapSize: 4096, orthoMinZ: -60, orthoMaxZ: 60 });
        // The panes cast no shadow: their cookies tint the light that the window openings let through.
        setShadowTaskCasterMeshes(sun.shadowGenerator, casters);

        // One cookie per pane, sampling the pane's own stained-glass atlas region (identical regions share a layer).
        // The extras hold glTF coordinates (V down). A KTX2 atlas keeps its rows top first and sets invertY, which the
        // cookie copy undoes, so its rectangle is given V up.
        const transmittance = input("cookieTransmittance");
        const atlas = glass.baseColorTexture;
        const cookieOptions: LightCookieOptions[] = panes.map((mesh) => {
            const pane = paneCookie(mesh)!;
            const [uLeft, vBottom, uRight, vTop] = pane.uvRect;
            const uvRect: [number, number, number, number] = atlas.invertY ? [uLeft, 1 - vBottom, uRight, 1 - vTop] : [uLeft, vBottom, uRight, vTop];
            return { texture: atlas, position: mirrorX(pane.center), right: mirrorX(pane.right), up: mirrorX(pane.up), uvRect };
        });
        const cookieColor = (): Rgb => [transmittance.valueAsNumber, transmittance.valueAsNumber, transmittance.valueAsNumber];
        let cookies: LightCookie[] = cookieOptions.map((options) => enableLightCookie(scene, sun, { ...options, color: cookieColor() }));

        // Drifting dust: animated noise modulating the density, visible only where the shafts light it.
        const dust = createFogDust();
        const fog = enableVolumetricFog(scene, engine, {
            densitySource: dust.densitySource,
            density: 0.025,
            maxDensity: 0.12,
            height: 0,
            heightFalloff: 0,
            albedo: [1, 1, 1],
            ambientRadiance: BASE_AMBIENT,
            sun,
            sunRadianceScale: 1,
            anisotropy: 0.6,
            maxDistance: 40,
            tileSize: 8,
            depthSlices: 128,
            rayDistanceSampling: true,
            temporalReprojection: true,
            temporalHistoryWeight: 6 / 7,
        });
        const shadowControls = enableVolumetricFogShadowControls(fog);
        // The panes show the sunlight they transmit: their emissive strength makes them far brighter than the nave.
        const windowRadiance = input("windowRadiance");
        const glassEmission: Rgb = [windowRadiance.valueAsNumber, windowRadiance.valueAsNumber, windowRadiance.valueAsNumber];
        setPbrEmissive(glass, glassEmission);
        const stages = splitLinearSceneTasks(scene, engine);
        const postControls = installPostProcessing(scene, engine, stages, camera, canvas, casters);
        // Dust motes after the fog, lit by it: they glint in the shafts and take the stained-glass colours.
        const moteControls = installDustMotes(scene, fog, stages, canvas);
        // Physical shafts: the Marked style darkens view rays crossing mostly shadowed fog, which is almost every ray indoors.
        const fogStyle = bindFogStyle(fog, shadowControls, canvas, () => BASE_AMBIENT, { strength: 5, ambient: 1, darkening: 0, hardness: 0, shadowedIntensity: 1 });
        bindFogColor(fog, input("fogColor"), canvas);
        bindAnisotropy(fog, input("fogAnisotropy"), canvas);
        bindFogResolution(fog, element<HTMLSelectElement>("fogResolution"), canvas);
        // Swings the sun +/-26 degrees in azimuth along the nave and between 28 and 44 degrees of elevation.
        bindSunAnimation(scene, sun, input("sunAnimate"), (t) => sunDirection(SUN_AZIMUTH + 0.45 * Math.sin(t), SUN_ELEVATION + 0.14 * Math.sin(0.5 * t)), canvas);

        const density = input("fogDensity");
        density.addEventListener("input", () => {
            fog.density = density.valueAsNumber;
            showValue(density.id, fog.density.toFixed(3));
            canvas.dataset.fogDensity = String(fog.density);
        });
        transmittance.addEventListener("input", () => {
            for (const cookie of cookies) {
                cookie.color = cookieColor();
            }
            showValue(transmittance.id, transmittance.valueAsNumber.toFixed(2));
        });
        windowRadiance.addEventListener("input", () => {
            glassEmission.fill(windowRadiance.valueAsNumber);
            markMaterialUboDirty(glass);
            showValue(windowRadiance.id, windowRadiance.valueAsNumber.toFixed(1));
        });
        const cookieToggle = input("lightCookies");
        cookieToggle.addEventListener("change", () => {
            if (cookieToggle.checked) {
                cookies = cookieOptions.map((options) => enableLightCookie(scene, sun, { ...options, color: cookieColor() }));
            } else {
                for (const cookie of cookies) {
                    disableLightCookie(scene, cookie);
                }
                cookies = [];
            }
            canvas.dataset.cookieCount = String(cookies.length);
        });

        const releaseKeys = bindForestCameraKeys(camera, canvas);
        const detachControl = attachFreeControl(camera, canvas, scene);
        detach = () => {
            detachControl();
            releaseKeys();
        };
        status.textContent = "Compiling pipelines...";
        await registerSceneWithShadowSupport(scene);
        if (disposed) {
            return;
        }
        disposeTimings = await installGpuTimings(engine, element<HTMLDetailsElement>("gpuTimings"));
        if (disposed) {
            disposeTimings();
            return;
        }
        await validateFirstFogFrame(engine, signal);
        if (disposed) {
            return;
        }
        void startEngine(engine);

        const fogButton = element<HTMLButtonElement>("fogToggle");
        const shadowButton = element<HTMLButtonElement>("shadowToggle");
        fogButton.addEventListener("click", () => {
            fog.enabled = !fog.enabled;
            fogButton.textContent = `Fog: ${fog.enabled ? "On" : "Off"}`;
        });
        shadowButton.addEventListener("click", () => {
            fog.shadowsEnabled = !fog.shadowsEnabled;
            shadowButton.textContent = `Fog shadows: ${fog.shadowsEnabled ? "On" : "Off"}`;
        });
        for (const control of [fogButton, shadowButton, density, transmittance, cookieToggle, windowRadiance, ...postControls, ...dust.bind(scene, canvas), ...moteControls]) {
            control.disabled = false;
        }
        fogStyle.enable();
        status.textContent = `${cookies.length} stained-glass light cookies, ${meshes.length} meshes, 4096 PCF shadow map`;
        canvas.dataset.meshCount = String(meshes.length);
        canvas.dataset.cookieCount = String(cookies.length);
        canvas.dataset.fogDensity = String(fog.density);
        canvas.dataset.ready = "true";
    } catch (error) {
        dispose();
        throw error;
    }
}
