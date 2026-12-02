import {
    addToScene,
    createBox,
    createDirectionalLight,
    createEngine,
    createEsmDirectionalShadowGenerator,
    createFreeCamera,
    createGround,
    createPcfSpotlightShadowGenerator,
    createSceneContext,
    createSphere,
    createSpotLight,
    createStandardMaterial,
    loadTexture2D,
    onBeforeRender,
    parseNodeMaterialFromSnippet,
    registerSceneWithShadowSupport,
    setNodeSoftTransparentShadow,
    setShadowTaskCasterMeshes,
    setStandardSoftTransparentShadow,
    startEngine,
} from "babylon-lite";
import {
    bias,
    blurKernel,
    blurScale,
    cameraPosition,
    cameraTarget,
    clear,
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
} from "../shared/scene368-transparent-shadows";
import { SCENE368_NME_JSON } from "../shared/scene368-nme";
import { createBlockLoader } from "../shared/scene368-block-loader";

async function startLiteShadowScene368(canvas: HTMLCanvasElement): Promise<void> {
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
    // Each row pairs a Standard sphere with a Node cube; the row's shadow filter (PCF or ESM) averages both.
    const buildPair = async (z: number) =>
        Promise.all(
            objects.map(async ({ name, x, y, color }) => {
                const isStandard = name === "sphere";
                const mesh = isStandard ? createSphere(engine, sphereSize) : createBox(engine, cubeSize);
                mesh.position.set(x, y, z);
                if (isStandard) {
                    const material = createStandardMaterial();
                    material.diffuseColor = [...color];
                    material.specularColor = [0, 0, 0];
                    material.diffuseTexture = cloud;
                    material.alpha = 0.5;
                    if (!noDither) {
                        setStandardSoftTransparentShadow(material);
                    }
                    mesh.material = material;
                } else {
                    const material = await parseNodeMaterialFromSnippet(engine, "", { json: SCENE368_NME_JSON, blockLoader: createBlockLoader(), textures: { diffuse: cloud } });
                    if (!noDither) {
                        setNodeSoftTransparentShadow(material);
                    }
                    mesh.material = material;
                }
                addToScene(scene, mesh);
                return mesh;
            })
        );
    const pcfCasters = await buildPair(pcfRowZ);
    const esmCasters = await buildPair(esmRowZ);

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

runNumberedScene(startLiteShadowScene368);
