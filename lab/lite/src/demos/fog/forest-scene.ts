import {
    addMeshToTask,
    addTask,
    addToScene,
    attachFreeControl,
    createBox,
    createCsmDirectionalShadowGenerator,
    createDirectionalLight,
    createEngine,
    createFreeCamera,
    createHemisphericLight,
    createPbrMaterial,
    createRenderTarget,
    createRenderTask,
    createSceneContext,
    disposeEngine,
    disposeScene,
    enableMaterialPlugins,
    enableThinInstanceGpuCulling,
    enableVolumetricFog,
    enableVolumetricFogShadowControls,
    enableVolumetricFogTransparency,
    getContainerMeshes,
    getFrameGraph,
    isPbrMaterial,
    loadGltf,
    loadHdrEnvironment,
    markMaterialUboDirty,
    registerSceneWithShadowSupport,
    removeMeshFromTask,
    setPbrSkybox,
    setShadowTaskCasterMeshes,
    startEngine,
    type Mesh,
    type PbrMaterialProps,
} from "babylon-lite";
import { validateFirstFogFrame } from "./fog-render-lifecycle.js";
import { installPineForestGround, type PineForestGroundInfo } from "../../shared/pine-forest-ground.js";
import { installGpuTimings } from "./fog-demo-gpu-timings.js";
import { bindForestCameraKeys } from "./fog-camera-keys.js";
import { directionAtScreenPoint, installForestNightSky } from "./fog-night-sky.js";
import { bindAnisotropy, bindFogColor, bindFogResolution, bindFogStyle, bindSunAnimation, element, input, showValue, type Rgb } from "./fog-demo-controls.js";
import { createWindGust } from "./fog-wind-gust.js";
import { fogBoundsFromGltfOutline } from "./fog-bounds.js";
import { bindFogColorField } from "./fog-color-field.js";
import { bindFogExtras } from "./fog-extras.js";
import { fetchForestGlb, FOREST_FILES, forestAssetUrl, glbImage, glbTriangles, type Glb } from "./fog-forest-assets.js";

/** Default camera: the ruins viewpoint looking up into the moonlit shafts, framed by the user in the live demo
 *  (2026-11-24). crop-pine-forest.mjs keeps 35 m of forest on this side of the ruins. */
const FOREST_CAMERA = {
    position: [16.933073867490606, 5.500630377658549, 50.36421027450283] as Rgb,
    forward: [0.9009418336352015, 0.30287643758792443, -0.310756618529821] as Rgb,
    fov: 0.769618579636727,
};
/** Height of the conversion's original camera: the fog's reference height and the color field's base. */
const FOG_BASE_HEIGHT = 0.922303259372711;
/** Fog fades out over this distance inside the cropped forest's outline. */
const FOG_EDGE_FADE = 8;

/** What crop-pine-forest.mjs embeds in the main GLB (`asset.extras.pineForest`); glTF space, the demo mirrors X. */
interface ForestExtras {
    crop: { outline: { center: [number, number]; radii: number[] } };
    tiledTerrain: PineForestGroundInfo;
}

interface Prototype {
    sourceObject: string;
    instances: number;
}

/** Each prototype's conversion record (node `extras`), by prototype id: the name of its node and of its mesh. */
function prototypesOf(glb: Glb): Map<string, Prototype> {
    const prototypes = new Map<string, Prototype>();
    for (const node of glb.json.nodes ?? []) {
        const extras = node.extras as { sourceObject?: unknown; instanceCount?: unknown } | undefined;
        if (node.mesh === undefined) {
            continue;
        }
        if (!node.name || typeof extras?.sourceObject !== "string" || typeof extras.instanceCount !== "number") {
            throw new Error(`Prototype node ${node.name ?? node.mesh} lacks its conversion extras.`);
        }
        prototypes.set(node.name, { sourceObject: extras.sourceObject, instances: extras.instanceCount });
    }
    return prototypes;
}

const prototypeId = (mesh: Mesh): string | undefined => mesh.name.match(/^prototype_\d{4}/)?.[0];

export async function runForestScene(canvas: HTMLCanvasElement, signal: AbortSignal): Promise<void> {
    const status = element("status");
    const engine = await createEngine(canvas, { msaaSamples: 1, maxDevicePixelRatio: 1 });
    const scene = createSceneContext(engine, { defaultRenderTask: false });
    let detach: (() => void) | undefined;
    let disposeTimings: (() => void) | undefined;
    let disposeGround: (() => void) | undefined;
    let disposeNightSky: (() => void) | undefined;
    let disposed = false;
    const dispose = (): void => {
        if (disposed) {
            return;
        }
        disposed = true;
        disposeTimings?.();
        detach?.();
        disposeGround?.();
        disposeScene(scene);
        disposeNightSky?.();
        disposeEngine(engine);
    };
    signal.addEventListener("abort", dispose, { once: true });
    if (signal.aborted) {
        dispose();
        return;
    }
    try {
        const pose = FOREST_CAMERA;
        const distance = 12;
        const target = { x: pose.position[0] + pose.forward[0] * distance, y: pose.position[1] + pose.forward[1] * distance, z: pose.position[2] + pose.forward[2] * distance };
        const camera = createFreeCamera({ x: pose.position[0], y: pose.position[1], z: pose.position[2] }, target);
        camera.inertia = 0.7;
        camera.speed = 4 * (1 - camera.inertia);
        camera.angularSensitivity = 500 / (1 - camera.inertia);
        camera.fov = FOREST_CAMERA.fov;
        camera.nearPlane = 0.15;
        camera.farPlane = 140;
        scene.camera = camera;
        scene.clearColor = { r: 0.065, g: 0.095, b: 0.12, a: 1 };
        scene.imageProcessing.toneMappingEnabled = true;
        scene.imageProcessing.exposure = 1;
        const depth = createRenderTarget({ lbl: "forest-depth", dFormat: "depth24plus-stencil8", samples: 1, size: engine });
        const task = createRenderTask({ name: "scene", rt: engine.scRT, depth, autoMirror: false, clr: true }, engine, scene);
        addTask(getFrameGraph(scene), task);
        status.textContent = "Preparing the 1K HDR environment...";
        await loadHdrEnvironment(scene, forestAssetUrl(FOREST_FILES.environment), { faceSize: 128, skipSkybox: true, skipGround: true });
        // Camera-centred PBR skybox at the far plane (reverse-Z depth 0), so the fog treats it as cleared sky.
        const skybox = createBox(engine, 400);
        skybox.name = "pine-forest-environment-skybox";
        const skyboxMaterial = createPbrMaterial({
            metallicFactor: 1,
            roughnessFactor: 0,
            environmentIntensity: 1,
            directIntensity: 0,
            doubleSided: true,
            plugins: [{ name: "pine-forest-skybox-far-depth", getCustomCode: (stage) => (stage === "vertex" ? { CUSTOM_VERTEX_MAIN_END: "out.clipPos.z=0.0;" } : null) }],
        });
        setPbrSkybox(skyboxMaterial);
        skybox.material = skyboxMaterial;
        skybox.parent = camera;
        addToScene(scene, skybox);
        addMeshToTask(task, skybox);
        // Optional starry night sky (a 4x3 cube atlas): without it, Moon mode keeps the dimmed HDR sky.
        // The atlas's brightest nebula (found by block-averaging its faces, which removes the stars) lies below its
        // horizon; rotate it into the open sky right of the moonlit glow and the trees, in the default view.
        const nebula = [-0.57, -0.32, -0.75] as const;
        const skyTarget = directionAtScreenPoint(pose.forward, camera.fov, canvas.width / canvas.height, 0.82, 0.14);
        const nightSky = await installForestNightSky(engine, skyboxMaterial, forestAssetUrl(FOREST_FILES.nightSky), { align: { from: nebula, to: skyTarget } }).catch(
            (error: unknown) => {
                console.warn("Pine forest night sky unavailable; keeping the HDR sky.", error);
                return null;
            }
        );
        disposeNightSky = nightSky?.dispose;

        status.textContent = "Loading the Pine Forest (about 62 MB)...";
        const [mainGlb, casterGlb] = await Promise.all([fetchForestGlb(FOREST_FILES.main), fetchForestGlb(FOREST_FILES.casters)]);
        const extras = mainGlb.json.asset.extras?.pineForest as ForestExtras | undefined;
        if (!extras?.crop?.outline || !extras.tiledTerrain) {
            throw new Error("The forest GLB lacks its pineForest extras: regenerate it with crop-pine-forest.mjs.");
        }
        const prototypes = prototypesOf(mainGlb);
        // Copy the embedded terrain layers out before the loader takes the GLB.
        const terrainImages = new Map<string, string>();
        for (const info of [extras.tiledTerrain.control, ...extras.tiledTerrain.layers.flatMap((layer) => [layer.color, layer.normalRoughness])]) {
            terrainImages.set(info.image, URL.createObjectURL(glbImage(mainGlb, info.image)));
        }
        const [asset, shadowAsset] = await Promise.all([loadGltf(engine, mainGlb.data), loadGltf(engine, casterGlb.data)]).catch((error: unknown) => {
            terrainImages.forEach((url) => URL.revokeObjectURL(url));
            throw error;
        });
        if (disposed) {
            terrainImages.forEach((url) => URL.revokeObjectURL(url));
            return;
        }
        addToScene(scene, asset);
        addToScene(scene, shadowAsset);
        const visible = getContainerMeshes(asset);
        const proxies = getContainerMeshes(shadowAsset);
        const seen = new Set<string>();
        const receivers: Mesh[] = [];
        const materials = new Set<PbrMaterialProps>();
        for (const mesh of visible) {
            const identifier = prototypeId(mesh);
            const prototype = identifier ? prototypes.get(identifier) : undefined;
            if (!identifier || !prototype) {
                throw new Error(`Unreferenced prototype: ${mesh.name}`);
            }
            if ((mesh.thinInstances?.count ?? 1) !== prototype.instances) {
                throw new Error(`Wrong instance count: ${mesh.name}`);
            }
            seen.add(identifier);
            if (mesh.material && isPbrMaterial(mesh.material) && !materials.has(mesh.material)) {
                materials.add(mesh.material);
                mesh.material.environmentIntensity = 0.2;
                markMaterialUboDirty(mesh.material);
            }
            mesh.receiveShadows = true;
            if (mesh.thinInstances) {
                enableThinInstanceGpuCulling(mesh);
            }
            addMeshToTask(task, mesh);
            if (prototype.sourceObject === "terrain_main" || prototype.sourceObject === "river_water") {
                receivers.push(mesh);
            }
        }
        if (seen.size !== prototypes.size) {
            throw new Error("A visible prototype is missing from the loaded scene.");
        }
        for (const mesh of proxies) {
            if (mesh.thinInstances) {
                enableThinInstanceGpuCulling(mesh);
            }
        }
        const terrainMesh = visible.find((mesh) => prototypes.get(prototypeId(mesh) ?? "")?.sourceObject === "terrain_main");
        if (!terrainMesh?.material) {
            throw new Error("Terrain material missing.");
        }
        const terrainMaterial = createPbrMaterial({ doubleSided: true, metallicFactor: 0, roughnessFactor: 1, environmentIntensity: 0.2 });
        status.textContent = "Loading the three tiled PBR terrain layers...";
        try {
            disposeGround = await installPineForestGround(engine, terrainMaterial, extras.tiledTerrain, (image) => terrainImages.get(image)!);
        } finally {
            terrainImages.forEach((url) => URL.revokeObjectURL(url));
        }
        if (disposed) {
            disposeGround();
            return;
        }
        removeMeshFromTask(task, terrainMesh);
        terrainMesh.material = terrainMaterial;
        addMeshToTask(task, terrainMesh);
        materials.add(terrainMaterial);
        enableMaterialPlugins(scene);

        const sun = createDirectionalLight([-0.65, -0.65, 0.2], 3.5);
        sun.diffuse = [1, 0.91, 0.75];
        addToScene(scene, sun);
        const hemisphere = createHemisphericLight([0, 1, 0], 0.5);
        hemisphere.diffuseColor = [0.55, 0.68, 0.86];
        hemisphere.groundColor = [0.15, 0.12, 0.08];
        addToScene(scene, hemisphere);
        sun.shadowGenerator = createCsmDirectionalShadowGenerator(engine, sun, {
            mapSize: 1024,
            numCascades: 3,
            lambda: 0.65,
            cascadeBlendPercentage: 0.1,
            stabilizeCascades: true,
            shadowMaxZ: 110,
            worldSpaceBias: 0.015,
        });
        setShadowTaskCasterMeshes(sun.shadowGenerator, proxies);
        const [visibleTriangles, casterTriangles] = [glbTriangles(mainGlb), glbTriangles(casterGlb)];
        element("geometryStats").textContent = `${visibleTriangles.toLocaleString("en-US")} visible tris / ${casterTriangles.toLocaleString("en-US")} caster tris`;
        canvas.dataset.visibleTriangles = String(visibleTriangles);
        canvas.dataset.shadowTriangles = String(casterTriangles);

        // "Show casters" swaps every shadow-casting mesh for its dedicated caster model; ground and water stay as context.
        const shadowView = input("shadowView");
        const visibleSet = new Set(visible);
        const casterSourceIds = new Set(proxies.map(prototypeId));
        let currentView = visible;
        shadowView.addEventListener("change", () => {
            const nextView = shadowView.checked ? [...receivers, ...proxies] : visible;
            if (shadowView.checked && nextView.some((mesh) => visibleSet.has(mesh) && casterSourceIds.has(prototypeId(mesh) ?? ""))) {
                throw new Error("A visible caster model was not replaced.");
            }
            const nextSet = new Set(nextView);
            const currentSet = new Set(currentView);
            for (const mesh of currentView) {
                if (!nextSet.has(mesh)) {
                    removeMeshFromTask(task, mesh);
                }
            }
            for (const mesh of nextView) {
                if (!currentSet.has(mesh)) {
                    addMeshToTask(task, mesh);
                }
            }
            currentView = nextView;
            canvas.dataset.shadowView = String(shadowView.checked);
        });

        // Demo-only gust: a density source crossing the view ~8 m ahead; outside it, density keeps its 0.06 clamp. A cropped
        // forest also bounds the fog (gust and emission included) to its outline, so no fog floats past the ground's edge.
        const windGust = createWindGust({
            baseMaxDensity: 0.06,
            halfSize: [6, 4, 3],
            distance: () => 8,
            noiseFrequency: 0.6,
            bounds: fogBoundsFromGltfOutline(extras.crop.outline, FOG_EDGE_FADE),
        });
        const dayAmbient: Rgb = [0.02, 0.025, 0.035];
        // Moon mode keeps the surfaces' key and hemispheric lights at full strength, so the forest and the ruins stay
        // readable, and shows the night only in the sky, the reflections and the fog. The fog sees moonlight
        // (0.9 × [0.45, 0.65, 1]) instead of the 3.5 × [1, 0.91, 0.75] key light: per channel, the demo scales the fog's
        // sun radiance by `moonGain` and tints its albedo by `moonTint`, and divides the night fog ambient by the same
        // tint so the tinted albedo scatters exactly [0.002, 0.004, 0.01].
        const moonLight: Rgb = [0.9 * 0.45, 0.9 * 0.65, 0.9];
        const keyLight = sun.diffuse.map((value) => value * sun.intensity);
        const moonFilter = moonLight.map((value, channel) => value / keyLight[channel]!);
        const moonGain = Math.max(...moonFilter);
        const moonTint = moonFilter.map((value) => value / moonGain) as Rgb;
        const nightAmbient = [0.002, 0.004, 0.01].map((value, channel) => value / moonTint[channel]!) as Rgb;
        // The demo opens by moonlight; the Light button switches to daylight.
        let night = true;
        const fog = enableVolumetricFog(scene, engine, {
            density: 0.024,
            maxDensity: windGust.maxDensity,
            densitySource: windGust.densitySource,
            height: FOG_BASE_HEIGHT,
            heightFalloff: 0.015,
            albedo: [0.9, 0.95, 1],
            ambientRadiance: dayAmbient,
            sun,
            sunRadianceScale: 1,
            anisotropy: 0.75,
            maxDistance: 110,
            tileSize: 8,
            depthSlices: 128,
            rayDistanceSampling: true,
            temporalReprojection: true,
            temporalHistoryWeight: 6 / 7,
        });
        const shadowControls = enableVolumetricFogShadowControls(fog);
        // Per-point color: installed after the fog-light selection (shadow controls), before registration. The rainbow
        // starts at a drift phase that tints the moonlit shafts above the ruins green in the default view.
        const fogBaseHeight = FOG_BASE_HEIGHT;
        bindFogColorField(fog, scene, canvas, [fogBaseHeight - 3, fogBaseHeight + 15], windGust, 27);
        // Environment ambient, far field and emission: before transparency, which then fogs distant transparent surfaces.
        // The wisps circle 9 m ahead along the horizontal view direction, about 1.5 m above eye height whatever the pitch.
        const horizontal = Math.hypot(pose.forward[0], pose.forward[2]);
        const fogExtras = bindFogExtras(fog, scene, canvas, {
            windGust,
            groundHeight: pose.position[1] - 1.7,
            hazeThickness: 1,
            wispRadius: 0.35,
            wispSpread: 3,
            anchor: [pose.position[0] + (pose.forward[0] / horizontal) * 9, pose.position[1] + 1.45, pose.position[2] + (pose.forward[2] / horizontal) * 9],
            environmentScale: () => (night ? 0.015 : 1),
            shadowSurfaces: true,
            range: 22,
        });
        enableVolumetricFogTransparency(fog);
        // Custom shafts: crisp, fully dark shadowed shafts and the full base fog ambient.
        const fogStyle = bindFogStyle(
            fog,
            shadowControls,
            canvas,
            () => (night ? nightAmbient : dayAmbient),
            { strength: 2.2, ambient: 1, darkening: 0, hardness: 1, shadowedIntensity: 0 },
            () => (night ? moonGain : 1)
        );
        const fogColor = bindFogColor(fog, input("fogColor"), canvas, () => (night ? moonTint : [1, 1, 1]));
        bindAnisotropy(fog, input("fogAnisotropy"), canvas);
        bindFogResolution(fog, element<HTMLSelectElement>("fogResolution"), canvas);
        const lightButton = element<HTMLButtonElement>("lightToggle");
        const nightSkyToggle = input("nightSky");
        const nightSkyGain = input("nightSkyGain");
        const applyLighting = (): void => {
            skyboxMaterial.environmentIntensity = night ? 0.015 : 1;
            if (nightSky) {
                nightSky.mix = night && nightSkyToggle.checked ? 1 : 0;
                nightSky.gain = nightSkyGain.valueAsNumber;
            }
            markMaterialUboDirty(skyboxMaterial);
            for (const material of materials) {
                material.environmentIntensity = night ? 0.003 : 0.2;
                markMaterialUboDirty(material);
            }
            fogStyle.update();
            fogColor.update();
            fogExtras.update();
            scene.clearColor = night ? { r: 0.003, g: 0.006, b: 0.018, a: 1 } : { r: 0.065, g: 0.095, b: 0.12, a: 1 };
            lightButton.textContent = `Light: ${night ? "Moon" : "Sun"}`;
        };
        applyLighting();
        // Swings the authored sun +/-34 degrees in azimuth and lowers it, starting exactly at its authored direction.
        bindSunAnimation(
            scene,
            sun,
            input("sunAnimate"),
            (t) => {
                const angle = 0.6 * Math.sin(t);
                const c = Math.cos(angle);
                const s = Math.sin(angle);
                return [-0.65 * c + 0.2 * s, -0.65 * (0.6 + 0.4 * Math.abs(Math.cos(t))), 0.65 * s + 0.2 * c];
            },
            canvas
        );
        windGust.bind(scene, camera, canvas);
        const density = input("fogDensity");
        density.addEventListener("input", () => {
            fog.density = density.valueAsNumber;
            showValue(density.id, fog.density.toFixed(3));
            canvas.dataset.fogDensity = String(fog.density);
        });
        const releaseKeys = bindForestCameraKeys(camera, canvas);
        const detachControl = attachFreeControl(camera, canvas, scene);
        detach = () => {
            detachControl();
            releaseKeys();
        };
        status.textContent = "Compiling pipelines and GPU instancing...";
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
        lightButton.addEventListener("click", () => {
            night = !night;
            applyLighting();
        });
        for (const control of [fogButton, shadowButton, lightButton, shadowView, density]) {
            control.disabled = false;
        }
        if (nightSky) {
            nightSkyToggle.addEventListener("change", applyLighting);
            nightSkyGain.addEventListener("input", () => {
                nightSky.gain = nightSkyGain.valueAsNumber;
                showValue(nightSkyGain.id, nightSky.gain.toFixed(2));
                markMaterialUboDirty(skyboxMaterial);
            });
            nightSkyToggle.disabled = nightSkyGain.disabled = false;
        }
        fogStyle.enable();
        fogExtras.enable();
        const instances = [...prototypes.values()].reduce((sum, prototype) => sum + prototype.instances, 0);
        status.textContent = `${prototypes.size} prototypes, ${instances.toLocaleString("en-US")} geometry instances, KTX2 / Meshopt, tiled PBR ground`;
        canvas.dataset.meshCount = String(visible.length);
        canvas.dataset.instanceCount = String(instances);
        canvas.dataset.fogDensity = String(fog.density);
        canvas.dataset.ready = "true";
    } catch (error) {
        dispose();
        throw error;
    }
}
