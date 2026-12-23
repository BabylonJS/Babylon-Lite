import {
    addToScene,
    attachControl,
    createCylinder,
    createDefaultCamera,
    createDirectionalLight,
    createEngine,
    createFogVolume,
    createFogVolumeDensityTexture,
    createFogVolumeNoiseData,
    createHemisphericLight,
    createPbrMaterial,
    createPcfDirectionalShadowGenerator,
    createSceneContext,
    createStandardMaterial,
    createTorus,
    disposeEngine,
    disposeScene,
    enableLinearStandardMaterials,
    enableVolumetricFog,
    enableVolumetricFogSelfShadowing,
    enableVolumetricFogVolumes,
    getContainerMeshes,
    loadGltf,
    markMaterialUboDirty,
    onBeforeRender,
    registerSceneWithShadowSupport,
    releaseTexture,
    setMeshVisible,
    setPbrUnlit,
    setShadowTaskCasterMeshes,
    startEngine,
    type FogVolumeBlendMode,
    type FogVolumeOptions,
    type Texture3D,
} from "babylon-lite";
import { validateFirstFogFrame } from "./fog-render-lifecycle.js";
import { installGpuTimings } from "./fog-demo-gpu-timings.js";
import { addColorSwatches, bindFogResolution, bindSunAnimation, element, hexToLinearRgb, input, showValue, type Rgb } from "./fog-demo-controls.js";

// Same asset, framing and sun animation as https://playground.babylonjs.com/?webgpu#WLGEJB#45.
const ASSET_URL = "https://assets.babylonjs.com/meshes/GothicCloisterCorner/gothic_cloister_corner.glb";
const CLOUD_SIZE: Rgb = [34, 14, 20];
const FADE_LENGTH = 30;
// Mask drift direction (world axes); each axis wraps on its own, so the periodic noise scrolls without seams.
const WIND_DIRECTION: Rgb = [1, 0.15, 0.35];
// The blend zone is a tunnel through the cloud's whole depth, seen end-on from the initial view.
const ZONE_SIZE: Rgb = [14, 12, CLOUD_SIZE[2]];
const ZONE_TRAVEL = 12;
type ZoneMode = FogVolumeBlendMode | "off";
const ZONE_MODES: Record<ZoneMode, { label: string; max: number; step: number; value: number; hint: string }> = {
    multiply: {
        label: "Factor",
        max: 1,
        step: 0.01,
        value: 0,
        hint: "Multiplies the fog already there by the factor: 0 carves a clear tunnel through the cloud (e.g. keeps outdoor fog out of a room).",
    },
    overwrite: { label: "Density", max: 0.3, step: 0.005, value: 0.08, hint: "Replaces the fog inside the zone with its own uniform density and color." },
    max: { label: "Density", max: 0.3, step: 0.005, value: 0.12, hint: "Raises the fog to at least the zone density: fills the gaps of the cloud." },
    min: { label: "Density", max: 0.3, step: 0.005, value: 0.01, hint: "Caps the fog at the zone density: thins the cloud inside the zone." },
    additive: { label: "Density", max: 0.3, step: 0.005, value: 0.08, hint: "Adds its density and color on top of the other volumes, like an ordinary volume." },
    off: { label: "Density", max: 0.3, step: 0.005, value: 0, hint: "Zone disabled." },
};

export async function runVolumesScene(canvas: HTMLCanvasElement, signal: AbortSignal): Promise<void> {
    const status = element("status");
    const engine = await createEngine(canvas, { maxDevicePixelRatio: 1 });
    const scene = createSceneContext(engine);
    let detach: (() => void) | undefined;
    let disposeTimings: (() => void) | undefined;
    let noise: Texture3D | undefined;
    let disposed = false;
    const dispose = (): void => {
        if (disposed) {
            return;
        }
        disposed = true;
        disposeTimings?.();
        detach?.();
        disposeScene(scene);
        if (noise) {
            releaseTexture(noise);
        }
        disposeEngine(engine);
    };
    signal.addEventListener("abort", dispose, { once: true });
    if (signal.aborted) {
        dispose();
        return;
    }
    try {
        const asset = await loadGltf(engine, ASSET_URL);
        if (disposed) {
            return;
        }
        asset.entities[0]!.rotationQuaternion.set(-Math.SQRT1_2, 0, 0, Math.SQRT1_2);
        addToScene(scene, asset);
        const meshes = getContainerMeshes(asset);
        const camera = createDefaultCamera(scene);
        camera.alpha = -4.75;
        camera.beta = 1.715;
        camera.radius = 37.44;
        camera.nearPlane = 0.1;
        camera.farPlane = 1000;
        camera.wheelPrecision = 10;
        detach = attachControl(camera, canvas, scene);
        const sun = createDirectionalLight([0, -1, 2], 1.5);
        sun.diffuse = [1, 0.96, 0.88];
        addToScene(scene, sun);
        sun.shadowGenerator = createPcfDirectionalShadowGenerator(engine, sun, { mapSize: 2048 });
        const target = camera.target;

        // Standard-material pillars staged in depth (about 23, 30 and 40 m from the initial camera): volumetric fog
        // rejects Standard materials unless enableLinearStandardMaterials(scene) renders them in linear space.
        enableLinearStandardMaterials(scene);
        const pillarSetup: { colour: Rgb; offset: [number, number] }[] = [
            { colour: [0.75, 0.2, 0.15], offset: [-4, 15] },
            { colour: [0.2, 0.55, 0.3], offset: [1, 7] },
            { colour: [0.2, 0.35, 0.8], offset: [7, -3] },
        ];
        const pillars = pillarSetup.map(({ colour, offset }) => {
            const pillar = createCylinder(engine, { height: 9, diameter: 1.6, tessellation: 24 });
            const material = createStandardMaterial();
            material.diffuseColor = colour;
            material.specularColor = [0.3, 0.3, 0.3];
            material.emissiveColor = [colour[0] * 0.3, colour[1] * 0.3, colour[2] * 0.3];
            pillar.material = material;
            pillar.receiveShadows = true;
            pillar.position.set(target.x + offset[0], 4.5, target.z + offset[1]);
            addToScene(scene, pillar);
            return pillar;
        });
        setShadowTaskCasterMeshes(sun.shadowGenerator, [...meshes, ...pillars]);
        // Sky fill for the Standard pillars only: the cloister is unlit and the fog keeps its sun.
        addToScene(scene, createHemisphericLight([0, 1, 0], 0.7));

        // Fog-volume mode: the integrator carries no density of its own; every medium is a FogVolume.
        // maxDensity bounds the sum of the enabled volumes' maxima (haze 0.05 + cloud 0.3 + zone 1).
        const fog = enableVolumetricFog(scene, engine, {
            density: 0,
            maxDensity: 1.4,
            albedo: [1, 1, 1],
            ambientRadiance: [0.06, 0.065, 0.08],
            sun,
            sunRadianceScale: 1.2,
            anisotropy: 0.4,
            maxDistance: 150,
            tileSize: 8,
            depthSlices: 128,
            rayDistanceSampling: true,
            temporalReprojection: true,
            temporalHistoryWeight: 6 / 7,
        });
        status.textContent = "Generating 64^3 3D noise...";
        noise = createFogVolumeDensityTexture(engine, {
            width: 64,
            height: 64,
            depth: 64,
            data: createFogVolumeNoiseData({ size: 64, frequency: 3, octaves: 3, contrast: 2.2, seed: 11 }),
        });
        const haze = createFogVolume({ name: "haze", shape: "global", density: 0.012, maxDensity: 0.05, height: 0, heightFalloff: 0.12 });
        const cloudOptions: FogVolumeOptions = { shape: "box", size: CLOUD_SIZE, density: 0.12, maxDensity: 0.3, edgeFade: 0.35 };
        const cloud = createFogVolume({ ...cloudOptions, name: "cloud", densityMask: { texture: noise, tiling: [1.5, 1.5, 1.5] } });
        const plainCloud = createFogVolume({ ...cloudOptions, name: "plain-cloud", enabled: false });
        const zone = createFogVolume({
            name: "zone",
            shape: "ellipsoid",
            size: ZONE_SIZE,
            density: 0,
            maxDensity: 1,
            edgeFade: 0.35,
            blendMode: "multiply",
            albedo: [1, 0.69, 0.42],
        });
        // The orbit target sits about 11 m above the courtyard, at the far arcade: the cloud fills the courtyard
        // in front of it, 3 to 17 m above the ground.
        const cloudCenter: Rgb = [target.x, target.y - 1, target.z + 9];
        for (const volume of [cloud, plainCloud]) {
            volume.position.set(...cloudCenter);
        }
        // Selection order is blend order: the zone combines with the haze and the cloud before it.
        enableVolumetricFogVolumes(fog, [haze, cloud, plainCloud, zone]);
        // The cloud shadows the haze and itself (after the volumes, before registration).
        const shadowing = enableVolumetricFogSelfShadowing(fog, { resolution: 64, extent: 40, strength: 0 });
        bindSunAnimation(scene, sun, input("sunAnimate"), (t) => [0.5 * Math.sin(t), -Math.abs(Math.cos(t)) / 2, 2], canvas);
        bindFogResolution(fog, element<HTMLSelectElement>("fogResolution"), canvas);

        // Unlit outline of the zone: its end-on cross-section (facing the initial view) and its horizontal section.
        const outlineMaterial = createPbrMaterial({ baseColorFactor: [1, 0.69, 0.42, 1] });
        setPbrUnlit(outlineMaterial);
        const outline = [0, 1].map((index) => {
            const ring = createTorus(engine, { diameter: 2, thickness: 0.03, tessellation: 96 });
            ring.material = outlineMaterial;
            if (index === 0) {
                ring.rotationQuaternion.set(Math.SQRT1_2, 0, 0, Math.SQRT1_2);
                ring.scaling.set(ZONE_SIZE[0] / 2, ZONE_SIZE[0] / 2, ZONE_SIZE[1] / 2);
            } else {
                ring.scaling.set(ZONE_SIZE[0] / 2, ZONE_SIZE[0] / 2, ZONE_SIZE[2] / 2);
            }
            addToScene(scene, ring);
            return ring;
        });

        const controls = {
            haze: input("hazeDensity"),
            cloud: input("cloudDensity"),
            mask: input("cloudMask"),
            tiling: input("cloudTiling"),
            wind: input("cloudWind"),
            fade: input("cloudFade"),
            fadeStart: input("cloudFadeStart"),
            zoneMode: element<HTMLSelectElement>("zoneMode"),
            zoneAmount: input("zoneAmount"),
            zonePosition: input("zonePosition"),
            zoneColor: input("zoneColor"),
            zoneOutline: input("zoneOutline"),
            selfShadow: input("fogSelfShadow"),
            pillars: input("standardPillars"),
        };
        let ready = false;
        const zoneValues = Object.fromEntries(Object.entries(ZONE_MODES).map(([mode, setup]) => [mode, setup.value])) as Record<ZoneMode, number>;
        const zoneMode = (): ZoneMode => controls.zoneMode.value as ZoneMode;
        const showZoneMode = (): void => {
            const setup = ZONE_MODES[zoneMode()];
            element("zoneAmountLabel").textContent = setup.label;
            element("zoneHint").textContent = setup.hint;
            controls.zoneAmount.max = String(setup.max);
            controls.zoneAmount.step = String(setup.step);
            controls.zoneAmount.value = String(zoneValues[zoneMode()]);
            if (ready) {
                for (const control of [controls.zoneAmount, controls.zonePosition, controls.zoneColor, controls.zoneOutline]) {
                    control.disabled = zoneMode() === "off";
                }
            }
        };
        const apply = (): void => {
            haze.density = controls.haze.valueAsNumber;
            haze.enabled = haze.density > 0;
            const fadeStart = controls.fadeStart.valueAsNumber;
            for (const volume of [cloud, plainCloud]) {
                volume.density = controls.cloud.valueAsNumber;
                volume.distanceFade = controls.fade.checked ? [fadeStart, fadeStart + FADE_LENGTH] : null;
            }
            cloud.enabled = controls.mask.checked && cloud.density > 0;
            plainCloud.enabled = !controls.mask.checked && plainCloud.density > 0;
            const tiling = controls.tiling.valueAsNumber;
            cloud.densityMask!.tiling = [tiling, tiling, tiling];
            const mode = zoneMode();
            zoneValues[mode] = controls.zoneAmount.valueAsNumber;
            zone.enabled = mode !== "off";
            if (mode !== "off") {
                zone.blendMode = mode;
            }
            zone.density = zoneValues[mode];
            zone.albedo = hexToLinearRgb(controls.zoneColor.value);
            const zoneX = cloudCenter[0] + controls.zonePosition.valueAsNumber * ZONE_TRAVEL;
            zone.position.set(zoneX, cloudCenter[1], cloudCenter[2]);
            outlineMaterial.baseColorFactor = [zone.albedo[0], zone.albedo[1], zone.albedo[2], 1];
            markMaterialUboDirty(outlineMaterial);
            // setMeshVisible also invalidates the cached render bundles and redraws cached shadow maps.
            for (const ring of outline) {
                ring.position.set(zoneX, cloudCenter[1], cloudCenter[2]);
                setMeshVisible(ring, zone.enabled && controls.zoneOutline.checked);
            }
            for (const pillar of pillars) {
                setMeshVisible(pillar, controls.pillars.checked);
            }
            shadowing.strength = controls.selfShadow.checked ? 1 : 0;
            showValue(controls.haze.id, haze.density.toFixed(3));
            showValue(controls.cloud.id, cloud.density.toFixed(3));
            showValue(controls.tiling.id, tiling.toFixed(1));
            showValue(controls.wind.id, controls.wind.valueAsNumber.toFixed(1));
            showValue(controls.fadeStart.id, `${fadeStart}-${fadeStart + FADE_LENGTH}`);
            showValue(controls.zoneAmount.id, zone.density.toFixed(mode === "multiply" ? 2 : 3));
            showValue(controls.zonePosition.id, `${(zoneX - cloudCenter[0]).toFixed(1)} m`);
            canvas.dataset.fogVolumes = JSON.stringify({
                haze: haze.density,
                cloud: cloud.density,
                mask: controls.mask.checked,
                tiling,
                wind: controls.wind.valueAsNumber,
                offset: cloud.densityMask!.offset,
                fade: cloud.distanceFade,
                zone: mode,
                zoneDensity: zone.density,
                zoneOffset: zoneX - cloudCenter[0],
                outline: controls.zoneOutline.checked,
                selfShadow: shadowing.strength,
                pillars: controls.pillars.checked,
            });
        };
        // Wind scrolls the mask (in repetitions of the box): a still wind leaves the converged volume reused.
        const shift: Rgb = [0, 0, 0];
        onBeforeRender(scene, (deltaMs) => {
            const speed = controls.wind.valueAsNumber;
            if (speed === 0) {
                return;
            }
            const metres = speed * Math.min(deltaMs, 100) * 0.001;
            for (let i = 0; i < 3; i++) {
                shift[i] = (shift[i]! + (metres * WIND_DIRECTION[i]! * controls.tiling.valueAsNumber) / CLOUD_SIZE[i]!) % 1;
            }
            cloud.densityMask!.offset = [shift[0], shift[1], shift[2]];
        });
        controls.zoneMode.addEventListener("change", showZoneMode);
        for (const control of Object.values(controls)) {
            control.addEventListener(control instanceof HTMLInputElement && (control.type === "range" || control.type === "color") ? "input" : "change", apply);
        }
        addColorSwatches(controls.zoneColor, ["#ffb06a", "#ff5a3a", "#ff4ad8", "#8a6aff", "#5aa8ff", "#5affd0", "#ffffff"]);
        showZoneMode();
        apply();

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
        for (const control of [fogButton, shadowButton, ...Object.values(controls)]) {
            control.disabled = false;
        }
        ready = true;
        showZoneMode();
        status.textContent = `${meshes.length} meshes, 4 fog volumes (global haze, 64^3 masked cloud, blend zone)`;
        canvas.dataset.ready = "true";
    } catch (error) {
        dispose();
        throw error;
    }
}
