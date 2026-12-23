// Scene 352: fog volumes. A global ground haze, a box cloud shaped by a tiling 3D noise mask with distance fade,
// a multiply tunnel carved through it, an additive tinted sphere, fog self-shadowing, and Standard-material props
// fogged in linear light next to PBR geometry.
import {
    addToScene,
    attachControl,
    createArcRotateCamera,
    createBox,
    createCylinder,
    createDirectionalLight,
    createEngine,
    createFogVolume,
    createFogVolumeDensityTexture,
    createFogVolumeNoiseData,
    createGround,
    createHemisphericLight,
    createPbrMaterial,
    createPcfDirectionalShadowGenerator,
    createSceneContext,
    createSphere,
    createStandardMaterial,
    disposeEngine,
    disposeScene,
    enableLinearStandardMaterials,
    enableVolumetricFog,
    enableVolumetricFogSelfShadowing,
    enableVolumetricFogVolumes,
    registerSceneWithShadowSupport,
    releaseTexture,
    setShadowTaskCasterMeshes,
    startEngine,
    waitForGpuIdle,
    type Mesh,
    type Texture3D,
} from "babylon-lite";

async function main(): Promise<void> {
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const status = document.getElementById("sceneStatus")!;
    const fitCanvas = (): void => {
        canvas.style.transform = `translate(-50%, -50%) scale(${Math.min(innerWidth / 1280, innerHeight / 720)})`;
    };
    fitCanvas();
    window.addEventListener("resize", fitCanvas);
    const engine = await createEngine(canvas, { msaaSamples: 1, maxDevicePixelRatio: 1 });
    const scene = createSceneContext(engine);
    let detach: (() => void) | undefined;
    let noise: Texture3D | undefined;
    let disposed = false;
    const dispose = (): void => {
        if (disposed) {
            return;
        }
        disposed = true;
        window.removeEventListener("resize", fitCanvas);
        detach?.();
        disposeScene(scene);
        if (noise) {
            releaseTexture(noise);
        }
        disposeEngine(engine);
    };
    window.addEventListener("pagehide", dispose, { once: true });
    import.meta.hot?.dispose(dispose);
    try {
        scene.clearColor = { r: 0.14, g: 0.19, b: 0.28, a: 1 };
        const camera = createArcRotateCamera(-Math.PI / 2 + 0.1, 1.45, 46, { x: 0, y: 7, z: 28 });
        camera.nearPlane = 0.1;
        camera.farPlane = 500;
        scene.camera = camera;
        detach = attachControl(camera, canvas, scene);

        // High sun ahead and to the left: the cloud glows by forward scattering and the arcade's piers cut rays through it.
        const sun = createDirectionalLight([0.45, -0.72, -0.53], 2.4);
        sun.diffuse = [1, 0.93, 0.82];
        addToScene(scene, sun);
        // The orthographic shadow projection starts at the light position: place it upstream of the courtyard.
        sun.position.set(-100 * sun.direction.x, 8 - 100 * sun.direction.y, 30 - 100 * sun.direction.z);
        sun.shadowGenerator = createPcfDirectionalShadowGenerator(engine, sun, { mapSize: 2048 });
        // Sky fill for the Standard props; PBR surfaces receive it too.
        addToScene(scene, createHemisphericLight([0, 1, 0], 0.45));

        // Volumetric fog only accepts Standard materials rendered in linear space.
        enableLinearStandardMaterials(scene);
        const ground = createGround(engine, { width: 400, height: 400 });
        ground.material = createPbrMaterial({ baseColorFactor: [0.34, 0.33, 0.3, 1], metallicFactor: 0, roughnessFactor: 0.95 });
        ground.receiveShadows = true;
        const wallMaterial = createPbrMaterial({ baseColorFactor: [0.7, 0.64, 0.55, 1], metallicFactor: 0, roughnessFactor: 0.85 });
        const casters: Mesh[] = [];
        const place = (mesh: Mesh, x: number, y: number, z: number): void => {
            mesh.receiveShadows = true;
            mesh.position.set(x, y, z);
            casters.push(mesh);
        };
        // An arcade along the sunlit side, between the sun and the cloud.
        for (let z = 6; z <= 54; z += 6) {
            const pier = createBox(engine, { width: 2, height: 18, depth: 2.4 });
            pier.material = wallMaterial;
            place(pier, -24, 9, z);
        }
        const lintel = createBox(engine, { width: 2, height: 2, depth: 50.4 });
        lintel.material = wallMaterial;
        place(lintel, -24, 19, 30);
        const standard: [number, number, number][] = [
            [0.75, 0.2, 0.15],
            [0.2, 0.55, 0.3],
            [0.2, 0.35, 0.8],
        ];
        standard.forEach((colour, index) => {
            const material = createStandardMaterial();
            material.diffuseColor = colour;
            material.specularColor = [0.3, 0.3, 0.3];
            material.emissiveColor = [colour[0] * 0.35, colour[1] * 0.35, colour[2] * 0.35];
            const pillar = createCylinder(engine, { height: 9, diameter: 1.6, tessellation: 24 });
            pillar.material = material;
            place(pillar, -8 + index * 7, 4.5, 8 + index * 7);
        });
        const orbMaterial = createStandardMaterial();
        orbMaterial.diffuseColor = [0.9, 0.85, 0.75];
        const orb = createSphere(engine, { diameter: 3, segments: 32 });
        orb.material = orbMaterial;
        place(orb, 6, 1.5, 4);
        for (const mesh of [ground, ...casters]) {
            addToScene(scene, mesh);
        }
        setShadowTaskCasterMeshes(sun.shadowGenerator, casters);

        // Fog-volume mode: every medium is a FogVolume; maxDensity bounds the sum of their maxima.
        const fog = enableVolumetricFog(scene, engine, {
            density: 0,
            maxDensity: 1.6,
            albedo: [1, 1, 1],
            ambientRadiance: [0.015, 0.018, 0.026],
            sun,
            sunRadianceScale: 2.5,
            anisotropy: 0.5,
            maxDistance: 120,
            tileSize: 8,
            depthSlices: 128,
            rayDistanceSampling: true,
            temporalReprojection: true,
            temporalHistoryWeight: 6 / 7,
        });
        noise = createFogVolumeDensityTexture(engine, {
            width: 64,
            height: 64,
            depth: 64,
            data: createFogVolumeNoiseData({ size: 64, frequency: 3, octaves: 3, contrast: 2.2, seed: 11 }),
        });
        const haze = createFogVolume({ name: "haze", shape: "global", density: 0.022, maxDensity: 0.05, height: 0, heightFalloff: 0.12 });
        const cloud = createFogVolume({
            name: "cloud",
            shape: "box",
            size: [40, 14, 26],
            density: 0.16,
            maxDensity: 0.3,
            edgeFade: 0.35,
            densityMask: { texture: noise, tiling: [1.5, 1.5, 1.5] },
            distanceFade: [55, 85],
        });
        cloud.position.set(0, 8, 30);
        // A clear tunnel through the cloud, seen end-on: multiplies the haze and cloud before it by zero.
        const tunnel = createFogVolume({ name: "tunnel", shape: "ellipsoid", size: [11, 9, 30], density: 0, maxDensity: 1, edgeFade: 0.35, blendMode: "multiply" });
        tunnel.position.set(5, 8, 30);
        const ember = createFogVolume({ name: "ember", shape: "ellipsoid", size: [8, 6, 8], density: 0.2, maxDensity: 0.25, edgeFade: 0.6, albedo: [1, 0.45, 0.15] });
        ember.position.set(-4.5, 3, 24);
        // Selection order is blend order.
        enableVolumetricFogVolumes(fog, [haze, cloud, tunnel, ember]);
        enableVolumetricFogSelfShadowing(fog, { resolution: 64, extent: 50 });

        await registerSceneWithShadowSupport(scene);
        await startEngine(engine);
        await waitForGpuIdle(engine);
        if (disposed) {
            return;
        }
        canvas.dataset.meshCount = String(casters.length + 1);
        canvas.dataset.fogVolumes = [haze, cloud, tunnel, ember].map((volume) => `${volume.name}:${volume.shape}:${volume.blendMode}`).join(",");
        canvas.dataset.volumeSize = `${Math.ceil(canvas.width / fog.tileSize)}x${Math.ceil(canvas.height / fog.tileSize)}x${fog.depthSlices}`;
        status.hidden = true;
        canvas.dataset.ready = "true";
    } catch (failure) {
        dispose();
        throw failure;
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
