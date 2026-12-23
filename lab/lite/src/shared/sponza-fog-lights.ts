import {
    addToScene,
    createPointLight,
    createSpotLight,
    createHemisphericLight,
    createPcfSpotlightShadowGenerator,
    enableVolumetricFogLights,
    setShadowTaskCasterMeshes,
    type SceneContext,
    type EngineContext,
    type VolumetricFog,
    type Mesh,
    type createDirectionalLight,
} from "babylon-lite";

export function installSponzaLights(
    scene: SceneContext,
    engine: EngineContext,
    fog: VolumetricFog,
    sun: ReturnType<typeof createDirectionalLight>,
    meshes: readonly Mesh[],
    sunRadianceScale: number
): readonly string[] {
    const point = createPointLight([-3.0, 5.2, -1.5], 25000);
    point.diffuse = [1, 0.3, 0.08];
    point.range = 10;
    const spot = createSpotLight([-3.0, 6.7, 5.0], [3.0, -6.7, -5.0], Math.PI / 3, 32, 240000);
    spot.diffuse = [0.3, 0.6, 1];
    spot.range = 18;
    const hemisphere = createHemisphericLight([0, 1, 0], 150);
    hemisphere.diffuseColor = [0.45, 0.6, 1];
    hemisphere.groundColor = [0.1, 0.08, 0.04];
    addToScene(scene, point);
    addToScene(scene, spot);
    addToScene(scene, hemisphere);
    const shadow = createPcfSpotlightShadowGenerator(engine, spot, { mapSize: 1024, bias: 0.00005, near: 0.2, far: 18 });
    spot.shadowGenerator = shadow;
    setShadowTaskCasterMeshes(shadow, meshes);
    enableVolumetricFogLights(fog, [
        { light: sun, radianceScale: sunRadianceScale, shadows: true },
        { light: point, radianceScale: 0.05, shadows: false, falloff: "standard" },
        { light: spot, radianceScale: 0.08, shadows: true, falloff: "standard" },
        { light: hemisphere, shadows: false },
    ]);
    return [sun.lightType, point.lightType, spot.lightType, hemisphere.lightType];
}
