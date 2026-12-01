import {
    addToScene,
    createBox,
    createDirectionalLight,
    createEngine,
    createEsmDirectionalShadowGenerator,
    createFreeCamera,
    createGround,
    createPbrMaterial,
    createPcfSpotlightShadowGenerator,
    createSceneContext,
    createSphere,
    createSpotLight,
    createStandardMaterial,
    loadTexture2D,
    onBeforeRender,
    registerSceneWithShadowSupport,
    setPbrAlphaCutoff,
    setPbrGammaAlbedo,
    setPbrSoftTransparentShadow,
    setShadowTaskCasterMeshes,
    startEngine,
} from "babylon-lite";
import {
    bias,
    blurKernel,
    blurScale,
    cameraPosition,
    cameraTarget,
    clear,
    cloudCutoff,
    cloudUrl,
    cone,
    cubeSize,
    esmDepthScale,
    esmLightDirection,
    esmLightPosition,
    esmMapSize,
    esmRowZ,
    far,
    groundSize,
    lightDirection,
    lightIntensity,
    lightPosition,
    mapSize,
    near,
    noDither,
    objects,
    pcfRowZ,
    prepareCasterMotion,
    runNumberedScene,
    sphereSize,
} from "../shared/scene366-transparent-shadows";

async function startLiteShadowScene366(canvas: HTMLCanvasElement): Promise<void> {
    const engine = await createEngine(canvas);
    const scene = createSceneContext(engine);
    scene.clearColor = clear;
    const camera = createFreeCamera(cameraPosition, cameraTarget);
    camera.nearPlane = near;
    camera.farPlane = far;
    scene.camera = camera;

    const ground = createGround(engine, groundSize);
    const receiver = createStandardMaterial();
    receiver.diffuseColor = [0.75, 0.75, 0.75];
    receiver.emissiveColor = [0.12, 0.12, 0.12];
    receiver.specularColor = [0, 0, 0];
    ground.material = receiver;
    ground.receiveShadows = true;
    addToScene(scene, ground);

    const cloud = await loadTexture2D(engine, cloudUrl);
    const buildPair = (z: number) =>
        objects.map(({ name, x, y, color, doubleSided }) => {
            const mesh = name === "sphere" ? createSphere(engine, sphereSize) : createBox(engine, cubeSize);
            mesh.position.set(x, y, z);
            const material = createPbrMaterial({ baseColorTexture: cloud, baseColorFactor: [...color, 1], alphaBlend: true, doubleSided, metallicFactor: 0 });
            setPbrGammaAlbedo(material);
            setPbrAlphaCutoff(material, cloudCutoff);
            if (!noDither) {
                setPbrSoftTransparentShadow(material);
            }
            mesh.material = material;
            addToScene(scene, mesh);
            return mesh;
        });
    const pcfCasters = buildPair(pcfRowZ);
    const esmCasters = buildPair(esmRowZ);

    const spot = createSpotLight([...lightPosition], [...lightDirection], cone, 1);
    spot.intensity = lightIntensity;
    addToScene(scene, spot);
    spot.shadowGenerator = createPcfSpotlightShadowGenerator(engine, spot, { mapSize, bias, near, far });
    setShadowTaskCasterMeshes(spot.shadowGenerator, pcfCasters);

    const directional = createDirectionalLight([...esmLightDirection], lightIntensity);
    directional.position.set(...esmLightPosition);
    addToScene(scene, directional);
    directional.shadowGenerator = createEsmDirectionalShadowGenerator(engine, directional, {
        mapSize: esmMapSize,
        depthScale: esmDepthScale,
        bias,
        blurKernel,
        blurScale,
        orthoMinZ: near,
        orthoMaxZ: far,
    });
    setShadowTaskCasterMeshes(directional.shadowGenerator, esmCasters);

    const animate = prepareCasterMotion(pcfCasters, esmCasters);
    if (animate) {
        onBeforeRender(scene, animate);
    }
    await registerSceneWithShadowSupport(scene);
    await startEngine(engine);
}

runNumberedScene(startLiteShadowScene366);
