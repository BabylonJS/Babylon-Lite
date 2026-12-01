import { addClusteredLightContainer, createClusteredLightContainer, createClusteredPointLight, type SceneContext } from "babylon-lite";

export function installSponzaFloorLights(scene: SceneContext) {
    const container = createClusteredLightContainer({ horizontalTiles: 32, verticalTiles: 18, zSlices: 32 });
    for (let z = -12; z <= 12; z += 4) {
        for (const x of [-3.2, 3.2]) {
            createClusteredPointLight(container, { position: [x, 1, z], diffuse: [1, 0.92, 0.82], range: 5.5, intensity: 6000 });
        }
    }
    addClusteredLightContainer(scene, container);
    return container;
}
