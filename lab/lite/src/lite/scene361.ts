import {
    addMeshToTask,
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
    enableMaterialPlugins,
    loadTexture2D,
    onBeforeRender,
    registerSceneWithShadowSupport,
    setPbrAlphaCutoff,
    setPbrGammaAlbedo,
    setShadowCasterMaterial,
    setShadowTaskCasterMeshes,
    startEngine,
    type MaterialPlugin,
    type PbrMaterialProps,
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
} from "../shared/scene361-transparent-shadows";

const coverage: MaterialPlugin = {
    name: "comparison-bayer-coverage",
    getCustomCode: (stage) =>
        stage === "fragment"
            ? {
                  // Encode the three coordinate bit pairs as base-4 Bayer digits, finest pair first.
                  CUSTOM_FRAGMENT_UPDATE_ALPHA: `
let texel = vec2u(input.clipPos.xy);
let low = (((texel.x & 1u) | ((texel.y & 1u) << 1u)) + 1u) & 3u;
let mid = (((texel.x >> 1u) & 1u) + (texel.y & 2u) + 1u) & 3u;
let high = (((texel.x >> 2u) & 1u) + ((texel.y >> 1u) & 2u) + 1u) & 3u;
if (f32(low * 16u + mid * 4u + high) >= alpha * 64.0) { discard; }`,
              }
            : null,
};

export function createCoverageMaterial(props: Partial<PbrMaterialProps>, cutoff: number): PbrMaterialProps {
    const caster = createPbrMaterial(props);
    setPbrAlphaCutoff(caster, cutoff);
    caster.plugins = [coverage];
    return caster;
}

export async function startLiteShadowScene361(canvas: HTMLCanvasElement): Promise<void> {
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

    // ESM uses the mesh's own material. Shade the same mesh without dither in the explicit color pass.
    const colorTask = noDither ? null : scene.defaultRenderTask!;
    if (colorTask) {
        addMeshToTask(colorTask, ground);
    }
    const cloud = await loadTexture2D(engine, cloudUrl);
    const buildPair = (z: number, esm: boolean) =>
        objects.map(({ name, x, y, color, doubleSided }) => {
            const mesh = name === "sphere" ? createSphere(engine, sphereSize) : createBox(engine, cubeSize);
            mesh.position.set(x, y, z);
            const visible = createPbrMaterial({ baseColorTexture: cloud, baseColorFactor: [...color, 1], alphaBlend: true, doubleSided, metallicFactor: 0 });
            setPbrGammaAlbedo(visible);
            setPbrAlphaCutoff(visible, cloudCutoff);
            mesh.material = visible;
            if (colorTask) {
                const caster = createCoverageMaterial({ baseColorTexture: cloud, doubleSided }, cloudCutoff);
                if (esm) {
                    setPbrGammaAlbedo(caster);
                    mesh.material = caster;
                } else {
                    setShadowCasterMaterial(visible, caster);
                }
                addMeshToTask(colorTask, mesh, { material: visible });
            }
            addToScene(scene, mesh);
            return mesh;
        });
    const pcfCasters = buildPair(pcfRowZ, false);
    const esmCasters = buildPair(esmRowZ, true);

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
    if (!noDither) {
        enableMaterialPlugins(scene);
    }
    await registerSceneWithShadowSupport(scene);
    await startEngine(engine);
}

runNumberedScene(startLiteShadowScene361);
