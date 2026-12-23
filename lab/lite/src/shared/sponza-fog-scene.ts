import {
    addToScene,
    createDirectionalLight,
    createPcfDirectionalShadowGenerator,
    createSceneContext,
    disposeScene,
    enablePcfReceiverPlaneBias,
    enableVolumetricFog,
    enableVolumetricFogClusteredLights,
    enableVolumetricFogTransparency,
    getContainerMeshes,
    loadGltf,
    loadHdrEnvironment,
    markMaterialUboDirty,
    setEnvironmentRotation,
    setShadowTaskCasterMeshes,
    type ArcRotateCamera,
    type AssetContainer,
    type EngineContext,
    type Mesh,
    type PbrMaterialProps,
    type SceneContext,
    type VolumetricFog,
} from "babylon-lite";
import { SPONZA_ARCADE_INPUTS } from "./sponza-arcade-preset.js";
import { SPONZA_ARCADE_SHADOW_BIAS, SPONZA_ENVIRONMENT_FACE_SIZE, sponzaSha256 } from "./sponza-fog-inputs.js";
import { installSponzaLights } from "./sponza-fog-lights.js";
import { installSponzaFogVolumes, SPONZA_FLOOR_FOG_DENSITY, type SponzaFloorFogState } from "./sponza-floor-fog.js";
import { installSponzaFloorLights } from "./sponza-floor-lights.js";

export interface SponzaLoadedModel {
    asset: AssetContainer;
    meshes: Mesh[];
    materials: ReadonlySet<PbrMaterialProps>;
}

export interface SponzaFogScene {
    scene: SceneContext;
    fog: VolumetricFog;
    lightTypes: readonly string[];
    floorFog: SponzaFloorFogState;
    floorLightCount: number;
}

export async function fetchSponzaBytes(source: { url: string; bytes: number; sha256: string }, label: string, signal?: AbortSignal): Promise<ArrayBuffer> {
    const response = await fetch(source.url, { signal });
    if (!response.ok) {
        throw new Error(`Sponza: ${label} is unavailable (HTTP ${response.status}).`);
    }
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength !== source.bytes || (await sponzaSha256(bytes)) !== source.sha256) {
        throw new Error(`Sponza: ${label} does not match its verified byte length and SHA-256.`);
    }
    return bytes;
}

export async function loadSponzaModel(engine: EngineContext, source: { url: string; bytes: number; sha256: string }, signal?: AbortSignal): Promise<SponzaLoadedModel> {
    const asset = await loadGltf(engine, await fetchSponzaBytes(source, "model", signal));
    const meshes = getContainerMeshes(asset);
    if (meshes.length === 0) {
        throw new Error("Sponza: the model contains no mesh primitives.");
    }
    const materials = new Set<PbrMaterialProps>();
    for (const mesh of meshes) {
        mesh.receiveShadows = true;
        const material: PbrMaterialProps | null = mesh.material ?? null;
        if (!material) {
            throw new Error("Sponza: a model primitive has no PBR material.");
        }
        materials.add(material);
    }
    return { asset, meshes, materials };
}

export async function createSponzaFogScene(
    engine: EngineContext,
    model: SponzaLoadedModel,
    camera: ArcRotateCamera,
    environmentUrl: string,
    floorFogTime: number
): Promise<SponzaFogScene> {
    const inputs = SPONZA_ARCADE_INPUTS;
    const scene = createSceneContext(engine);
    try {
        scene.camera = camera;
        scene.clearColor = { r: 0, g: 0, b: 0, a: 1 };
        addToScene(scene, model.asset);
        for (const material of model.materials) {
            material.environmentIntensity = (material.environmentIntensity ?? 1) * inputs.environment.intensityMultiplier;
            markMaterialUboDirty(material);
        }
        await loadHdrEnvironment(scene, environmentUrl, { faceSize: SPONZA_ENVIRONMENT_FACE_SIZE, skipSkybox: true, skipGround: true });
        setEnvironmentRotation(scene, (inputs.environment.rotationDegrees * Math.PI) / 180);
        scene.imageProcessing.toneMappingEnabled = false;
        scene.imageProcessing.exposure = inputs.exposure;
        scene.imageProcessing.contrast = 1;
        const floorLights = installSponzaFloorLights(scene);
        const sun = createDirectionalLight([...inputs.sun.direction], inputs.sun.intensity);
        sun.diffuse = [...inputs.sun.color];
        // The caster-fitted shadow depth range starts at the light position: keep it upstream of the whole atrium.
        sun.position.set(-50 * sun.direction.x, -50 * sun.direction.y, -50 * sun.direction.z);
        addToScene(scene, sun);
        const generator = createPcfDirectionalShadowGenerator(engine, sun, {
            mapSize: 2048,
            bias: SPONZA_ARCADE_SHADOW_BIAS,
            orthoMinZ: camera.nearPlane,
            orthoMaxZ: 100,
        });
        enablePcfReceiverPlaneBias(generator);
        sun.shadowGenerator = generator;
        setShadowTaskCasterMeshes(generator, model.meshes);
        const floorFog = { time: floorFogTime };
        const fog = enableVolumetricFog(scene, engine, {
            density: 0,
            maxDensity: inputs.fog.density + SPONZA_FLOOR_FOG_DENSITY,
            albedo: [1, 1, 1],
            ambientRadiance: [0, 0, 0],
            anisotropy: inputs.fog.anisotropy,
            sun,
            sunRadianceScale: inputs.sun.volumetricMultiplier,
            maxDistance: inputs.fog.maxDistance,
            depthMapping: inputs.fog.depthMapping,
            tileSize: inputs.tileSize,
            depthSlices: inputs.depthSlices,
            rayDistanceSampling: true,
            temporalReprojection: true,
            temporalHistoryWeight: inputs.historyWeight,
            shadowsEnabled: true,
        });
        enableVolumetricFogTransparency(fog);
        const lightTypes = installSponzaLights(scene, engine, fog, sun, model.meshes, inputs.sun.volumetricMultiplier);
        enableVolumetricFogClusteredLights(fog, floorLights, { radianceScale: 1, falloff: "standard" });
        installSponzaFogVolumes(fog, floorFog);
        return { scene, fog, lightTypes, floorFog, floorLightCount: floorLights.pointLights.length };
    } catch (failure) {
        disposeScene(scene);
        throw failure;
    }
}
