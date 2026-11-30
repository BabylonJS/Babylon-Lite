import { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import { WebGPUEngine } from "@babylonjs/core/Engines/webgpuEngine";
import { DirectionalLight } from "@babylonjs/core/Lights/directionalLight";
import { SpotLight } from "@babylonjs/core/Lights/spotLight";
import { ShadowGenerator } from "@babylonjs/core/Lights/Shadows/shadowGenerator";
import "@babylonjs/core/Lights/Shadows/shadowGeneratorSceneComponent";
import { Material } from "@babylonjs/core/Materials/material";
import { PBRMaterial } from "@babylonjs/core/Materials/PBR/pbrMaterial";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import { Color4 } from "@babylonjs/core/Maths/math.color";
import { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import { MeshBuilder } from "@babylonjs/core/Meshes/meshBuilder";
import { Scene } from "@babylonjs/core/scene";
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
    objects,
    pcfRowZ,
    prepareCasterMotion,
    runNumberedScene,
    sphereSize,
} from "../shared/scene361-transparent-shadows";

export async function startBjsShadowScene361(canvas: HTMLCanvasElement): Promise<void> {
    const engine = new WebGPUEngine(canvas, { antialias: true, adaptToDeviceRatio: true });
    await engine.initAsync();
    const scene = new Scene(engine);
    scene.clearColor = new Color4(clear.r, clear.g, clear.b, clear.a);
    const camera = new FreeCamera("camera", new Vector3(cameraPosition.x, cameraPosition.y, cameraPosition.z), scene);
    camera.setTarget(new Vector3(cameraTarget.x, cameraTarget.y, cameraTarget.z));
    camera.minZ = near;
    camera.maxZ = far;

    const ground = MeshBuilder.CreateGround("ground", groundSize, scene);
    const receiver = new StandardMaterial("receiver", scene);
    receiver.diffuseColor.set(0.75, 0.75, 0.75);
    receiver.emissiveColor.set(0.12, 0.12, 0.12);
    receiver.specularColor.set(0, 0, 0);
    ground.material = receiver;
    ground.receiveShadows = true;

    const spot = new SpotLight("spot", new Vector3(...lightPosition), new Vector3(...lightDirection), cone, 1, scene);
    spot.intensity = lightIntensity;
    const pcf = new ShadowGenerator(mapSize, spot);
    pcf.usePercentageCloserFiltering = true;

    const directional = new DirectionalLight("directional", new Vector3(...esmLightDirection), scene);
    directional.position.set(...esmLightPosition);
    directional.intensity = lightIntensity;
    directional.shadowMinZ = near;
    directional.shadowMaxZ = far;
    const esm = new ShadowGenerator(esmMapSize, directional);
    esm.useBlurExponentialShadowMap = true;
    esm.useKernelBlur = true;
    esm.blurKernel = blurKernel;
    esm.blurScale = blurScale;
    esm.depthScale = esmDepthScale;

    for (const shadows of [pcf, esm]) {
        shadows.transparencyShadow = true;
        shadows.enableSoftTransparentShadow = true;
        shadows.bias = bias;
    }

    const cloud = await new Promise<Texture>((resolve, reject) => {
        const texture = new Texture(
            cloudUrl,
            scene,
            undefined,
            undefined,
            undefined,
            () => resolve(texture),
            (message) => reject(new Error(message ?? `Could not load ${cloudUrl}`))
        );
    });
    cloud.hasAlpha = true;
    const buildPair = (z: number, shadows: ShadowGenerator) =>
        objects.map(({ name, x, y, color, doubleSided }) => {
            const id = `${name}-${shadows === pcf ? "pcf" : "esm"}`;
            const mesh = name === "sphere" ? MeshBuilder.CreateSphere(id, sphereSize, scene) : MeshBuilder.CreateBox(id, { size: cubeSize }, scene);
            mesh.position.set(x, y, z);
            mesh.rotationQuaternion = Quaternion.Identity();
            const material = new PBRMaterial(id, scene);
            material.albedoColor.set(color[0], color[1], color[2]);
            material.albedoTexture = cloud;
            material.useAlphaFromAlbedoTexture = true;
            material.transparencyMode = Material.MATERIAL_ALPHATESTANDBLEND;
            material.alphaCutOff = cloudCutoff;
            material.metallic = 0;
            material.roughness = 1;
            material.backFaceCulling = !doubleSided;
            material.twoSidedLighting = doubleSided;
            mesh.material = material;
            shadows.addShadowCaster(mesh);
            return mesh;
        });
    const animate = prepareCasterMotion(buildPair(pcfRowZ, pcf), buildPair(esmRowZ, esm));
    if (animate) {
        scene.onBeforeRenderObservable.add(animate);
    }
    await scene.whenReadyAsync();
    engine.resize();
    const firstFrame = new Promise<void>((resolve) => scene.onAfterRenderObservable.addOnce(() => resolve()));
    engine.runRenderLoop(() => scene.render());
    window.addEventListener("resize", () => engine.resize());
    await firstFrame;
}

runNumberedScene(startBjsShadowScene361);
