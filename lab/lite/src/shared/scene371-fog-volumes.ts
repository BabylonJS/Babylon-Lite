import { createBox, createFogVolume, createPbrMaterial, enableVolumetricFogVolumes, type EngineContext, type VolumetricFog } from "babylon-lite";

/** Authored shape examples; the cloud/cube native references remain separate. */
export function installScene371FogVolumes(fog: VolumetricFog, density: number, engine: EngineContext) {
    const sun = fog.sun;
    if (!sun) {
        throw new Error("Scene 371 volume examples require the directional sun.");
    }
    sun.position.set(-12 * sun.direction.x, -12 * sun.direction.y, -12 * sun.direction.z);
    const box = createFogVolume({ name: "orange-oriented-box", size: [3.4, 3.8, 3.4], density, albedo: [1, 0.3, 0.07], edgeFade: 0.15 });
    box.position.set(-5.1, 2.2, 4);
    box.rotation.set(0.12, Math.PI / 5, 0.1);
    const sphere = createFogVolume({ name: "cyan-sphere", shape: "ellipsoid", size: [3.2, 3.2, 3.2], density, albedo: [0.08, 0.7, 1], edgeFade: 0.2 });
    sphere.position.set(-1.3, 2, 3);
    const ellipsoid = createFogVolume({ name: "green-ellipsoid", shape: "ellipsoid", size: [4, 2, 2.4], density, albedo: [0.18, 1, 0.12], edgeFade: 0.2 });
    ellipsoid.position.set(1.7, 1.7, 4.5);
    ellipsoid.rotation.y = -Math.PI / 6;
    const torus = createFogVolume({
        name: "pink-custom-torus",
        shape: "custom",
        bounds: { min: [-1.65, -1.65, -0.45], max: [1.65, 1.65, 0.45] },
        density,
        albedo: [1, 0.12, 0.55],
        densitySource: {
            shader: `fn scene371TorusDensity(p:vec3f,offset:u32)->f32{
let distance=length(vec2f(length(p.xy)-1.2,p.z))-0.45;
return 1.0-smoothstep(-0.12,0.0,distance);
}`,
            functionName: "scene371TorusDensity",
        },
    });
    torus.position.set(5.5, 2.2, 4);
    const global = createFogVolume({
        name: "global-height-layer",
        shape: "global",
        enabled: false,
        density: density * 0.04,
        heightFalloff: 0.6,
        albedo: [0.7, 0.8, 1],
    });
    const camera = createFogVolume({
        name: "camera-local-haze",
        space: "camera",
        enabled: false,
        size: [3.5, 2, 4],
        density: density * 0.15,
        edgeFade: 0.35,
        albedo: [0.4, 0.6, 1],
    });
    camera.position.z = 3;
    const material = createPbrMaterial({ baseColorFactor: [0.2, 0.22, 0.25, 1], metallicFactor: 0, roughnessFactor: 0.8 });
    const occluders = [box, sphere, ellipsoid, torus].map((volume) => {
        const post = createBox(engine, 1);
        post.name = `${volume.name}-occluder`;
        post.scaling.set(0.55, 5, 0.55);
        post.position.set(volume.position.x - 4 * sun.direction.x, 2.5, volume.position.z - 4 * sun.direction.z);
        post.material = material;
        post.receiveShadows = true;
        return post;
    });
    enableVolumetricFogVolumes(fog, [box, sphere, ellipsoid, torus, global, camera]);
    return { global, camera, occluders };
}
