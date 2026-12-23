import {
    addToScene,
    attachControl,
    createBox,
    createDefaultCamera,
    createDirectionalLight,
    createEngine,
    createPbrMaterial,
    createPcfDirectionalShadowGenerator,
    createSceneContext,
    disposeEngine,
    disposeScene,
    enableMaterialPlugins,
    enableVolumetricFog,
    enableVolumetricFogShadowControls,
    getContainerMeshes,
    loadGltf,
    loadHdrEnvironment,
    registerSceneWithShadowSupport,
    setPbrSkybox,
    setShadowTaskCasterMeshes,
    startEngine,
} from "babylon-lite";
import { validateFirstFogFrame } from "./fog-render-lifecycle.js";
import { installGpuTimings } from "./fog-demo-gpu-timings.js";
import {
    bindAnisotropy,
    bindFogColor,
    bindFogResolution,
    bindFogStyle,
    bindSunAnimation,
    element,
    hexToLinearRgb,
    input,
    showValue,
    type Rgb,
    type ShaftStyle,
} from "./fog-demo-controls.js";
import { createWindGust } from "./fog-wind-gust.js";
import { bindFogColorField } from "./fog-color-field.js";
import { bindFogExtras } from "./fog-extras.js";
import { fetchRgbePanorama, installSmoothHdrSky } from "./fog-hdr-sky.js";

// Same asset, framing and sun animation as https://playground.babylonjs.com/?webgpu#WLGEJB#45.
const ASSET_URL = "https://assets.babylonjs.com/meshes/GothicCloisterCorner/gothic_cloister_corner.glb";
const SKY_URL = "https://assets.babylonjs.com/environments/umhlanga_sunrise_1k.hdr";
const BASE_AMBIENT: Rgb = [0.02, 0.022, 0.03];
/** Warm sunlit fog: strong forward scattering and bright, sharp shafts over the Marked preset's dark shadows. */
const FOG_COLOR = "#ffd9a8";
const SHAFT_STYLE: ShaftStyle = { strength: 5.6, ambient: 0.2, darkening: 0.85, hardness: 0.73, shadowedIntensity: 0.1 };

export async function runCloisterScene(canvas: HTMLCanvasElement, signal: AbortSignal): Promise<void> {
    const status = element("status");
    const engine = await createEngine(canvas, { maxDevicePixelRatio: 1 });
    const scene = createSceneContext(engine);
    let detach: (() => void) | undefined;
    let disposeTimings: (() => void) | undefined;
    let disposeSky: (() => void) | undefined;
    let disposed = false;
    const dispose = (): void => {
        if (disposed) {
            return;
        }
        disposed = true;
        disposeTimings?.();
        detach?.();
        disposeScene(scene);
        disposeSky?.();
        disposeEngine(engine);
    };
    signal.addEventListener("abort", dispose, { once: true });
    if (signal.aborted) {
        dispose();
        return;
    }
    try {
        // The unlit cloister ignores image-based lighting: the HDR feeds the optional fog environment ambient, and the
        // skybox reads the panorama itself, bilinearly filtered.
        const [asset, , panorama] = await Promise.all([
            loadGltf(engine, ASSET_URL),
            loadHdrEnvironment(scene, SKY_URL, { faceSize: 512, skipSkybox: true, skipGround: true }),
            fetchRgbePanorama(SKY_URL),
        ]);
        if (disposed) {
            return;
        }
        // The Playground multiplies an X+90 degree turn into Babylon's RH->LH __root__ (rotation (0,1,0,0),
        // scaling (1,1,-1)). Lite's __root__ is scaling (-1,1,1); this rotation yields the identical matrix.
        asset.entities[0]!.rotationQuaternion.set(-Math.SQRT1_2, 0, 0, Math.SQRT1_2);
        addToScene(scene, asset);
        const meshes = getContainerMeshes(asset);

        // createDefaultCamera frames the rotated asset, then the Playground pose is applied.
        const camera = createDefaultCamera(scene);
        camera.alpha = -4.75;
        camera.beta = 1.715;
        camera.radius = 37.44;
        camera.nearPlane = 0.1;
        camera.farPlane = 1000;
        camera.wheelPrecision = 10;
        detach = attachControl(camera, canvas, scene);

        // Camera-centred PBR skybox sampling the HDR, drawn at the far plane (reverse-Z depth 0): the fog treats its
        // pixels as cleared sky, so the volume fogs it up to its range and the optional far field beyond.
        const skybox = createBox(engine, 400);
        skybox.name = "cloister-environment-skybox";
        const skyboxMaterial = createPbrMaterial({
            metallicFactor: 1,
            roughnessFactor: 0,
            environmentIntensity: 1,
            directIntensity: 0,
            doubleSided: true,
            plugins: [{ name: "cloister-skybox-far-depth", getCustomCode: (stage) => (stage === "vertex" ? { CUSTOM_VERTEX_MAIN_END: "out.clipPos.z=0.0;" } : null) }],
        });
        setPbrSkybox(skyboxMaterial);
        // The 1k panorama (about 2.8 texels per degree) would show as blocks through the nearest-texel environment cube.
        disposeSky = installSmoothHdrSky(engine, skyboxMaterial, panorama).dispose;
        skybox.material = skyboxMaterial;
        skybox.parent = camera;
        addToScene(scene, skybox);
        enableMaterialPlugins(scene);

        // The material is KHR_materials_unlit (baked lighting): like the Playground, the sun only drives the fog.
        const sun = createDirectionalLight([0, -1, 2], 1.5);
        sun.diffuse = [1, 0.96, 0.88];
        addToScene(scene, sun);
        sun.shadowGenerator = createPcfDirectionalShadowGenerator(engine, sun, { mapSize: 2048 });
        setShadowTaskCasterMeshes(sun.shadowGenerator, meshes);

        // Demo-only gust: a density source crossing the view halfway to the orbit target; outside it, density keeps its 0.08 clamp.
        const windGust = createWindGust({ baseMaxDensity: 0.08, halfSize: [12, 8, 8], distance: () => 0.5 * camera.radius, noiseFrequency: 0.3 });
        const fog = enableVolumetricFog(scene, engine, {
            density: 0.01,
            maxDensity: windGust.maxDensity,
            densitySource: windGust.densitySource,
            height: 0,
            heightFalloff: 0,
            albedo: hexToLinearRgb(FOG_COLOR),
            ambientRadiance: BASE_AMBIENT,
            sun,
            sunRadianceScale: 1,
            anisotropy: 0.71,
            maxDistance: 150,
            tileSize: 8,
            depthSlices: 128,
            rayDistanceSampling: true,
            temporalReprojection: true,
            temporalHistoryWeight: 6 / 7,
        });
        const shadowControls = enableVolumetricFogShadowControls(fog);
        // Per-point color: installed after the fog-light selection (shadow controls), before registration.
        bindFogColorField(fog, scene, canvas, [0, 18], windGust);
        const target = camera.target;
        const fogExtras = bindFogExtras(fog, scene, canvas, {
            windGust,
            groundHeight: 0,
            hazeThickness: 2.5,
            wispRadius: 1.3,
            wispSpread: 8,
            anchor: [target.x, target.y + 3, target.z],
        });
        const fogStyle = bindFogStyle(fog, shadowControls, canvas, () => BASE_AMBIENT, SHAFT_STYLE);
        bindFogColor(fog, input("fogColor"), canvas);
        bindAnisotropy(fog, input("fogAnisotropy"), canvas);
        bindFogResolution(fog, element<HTMLSelectElement>("fogResolution"), canvas);
        // Playground: direction.x = 0.5 sin(t), direction.y = -|cos(t)| / 2, direction.z stays 2.
        bindSunAnimation(scene, sun, input("sunAnimate"), (t) => [0.5 * Math.sin(t), -Math.abs(Math.cos(t)) / 2, 2], canvas);
        windGust.bind(scene, camera, canvas);

        const density = input("fogDensity");
        density.addEventListener("input", () => {
            fog.density = density.valueAsNumber;
            showValue(density.id, fog.density.toFixed(3));
            canvas.dataset.fogDensity = String(fog.density);
        });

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
        for (const control of [fogButton, shadowButton, density]) {
            control.disabled = false;
        }
        fogStyle.enable();
        fogExtras.enable();
        status.textContent = `${meshes.length} meshes, unlit material, 2048 PCF shadow map, HDR skybox`;
        canvas.dataset.meshCount = String(meshes.length);
        canvas.dataset.fogDensity = String(fog.density);
        canvas.dataset.ready = "true";
    } catch (error) {
        dispose();
        throw error;
    }
}
