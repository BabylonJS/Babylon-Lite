// Scene 369: Hill Valley with screen-space reflections — Playground #PIZ1GK#1116's camera, mirror reflections.
// The geometry renderer draws the scene color (alpha-blended meshes included) with view normals and reflectivity
// (linear F0); the Hi-Z reflection task traces the depth pyramid, falls back to the scene's
// "cubmap_hhv" sky where no hit is found, and a custom post-process adds the reflection weighted by Schlick's Fresnel.
// The Babylon.js reference runs SSRRenderingPipeline with the same mirror settings and Fresnel, its combine made additive.

import {
    addTask,
    addToScene,
    attachFreeControl,
    createCustomPostProcessTask,
    createDepthPyramid,
    createDepthPyramidTask,
    createEngine,
    createGeometryRendererTask,
    createSceneContext,
    createScreenSpaceReflectionTask,
    createSurfaceRenderTargetTexture,
    GeometryTextureType,
    getEffectiveAspectRatio,
    getViewMatrix,
    loadBabylon,
    loadCubeTexture,
    prefilterCubeTexture,
    registerScene,
    startEngine,
    wgsl,
} from "babylon-lite";
import type { FreeCamera, Mat4, SceneNode, StandardMaterialProps } from "babylon-lite";

const HILL_VALLEY_URL = "https://www.babylonjs.com/Scenes/hillvalley/";

// The scene color is display-referred (gamma 2.2); reflections are traced and combined in linear radiance.
const LINEARIZE_WGSL = wgsl`fn applyPostProcess(color:vec4f,uv:vec2f)->vec4f{return vec4f(pow(max(color.rgb,vec3f(0)),vec3f(2.2)),color.a);}`;

// Surfaces whose F0 does not exceed Babylon.js's reflectivityThreshold (0.04) keep their color; the others add the
// reflection (sky fallback included) times Schlick's Fresnel at the view angle.
const COMPOSITE_WGSL = wgsl`fn applyPostProcess(color:vec4f,uv:vec2f)->vec4f{
let coord=vec2i(uv*vec2f(textureDimensions(reflectionTexture)));
let f0=max(textureLoad(reflectivityTexture,coord,0).rgb,vec3f(0));
if(max(max(f0.r,f0.g),f0.b)<=0.04){return color;}
let n=normalize(textureLoad(normalTexture,coord,0).xyz);
let v=-normalize(vec3f((uv.x*2-1)*view.tanHalfFov*view.aspect,(1-uv.y*2)*view.tanHalfFov,view.forwardZ));
let fresnel=f0+(1-f0)*pow(1-max(dot(n,v),0),5);
let radiance=pow(max(color.rgb,vec3f(0)),vec3f(2.2))+textureLoad(reflectionTexture,coord,0).rgb*fresnel;
return vec4f(pow(min(radiance,vec3f(1)),vec3f(1/2.2)),color.a);
}`;

/** VIEW_NORMAL is in Babylon.js's view space, where the camera looks down +Z left-handed and -Z right-handed. A
 *  right-handed build's getViewMatrix mirrors Z (docs/lite/architecture/61-right-handed-system.md), so the sign of
 *  its determinant is the forward Z. */
function viewForwardZ(m: Mat4): number {
    return Math.sign(m[0]! * (m[5]! * m[10]! - m[6]! * m[9]!) - m[1]! * (m[4]! * m[10]! - m[6]! * m[8]!) + m[2]! * (m[4]! * m[9]! - m[5]! * m[8]!));
}

function disableBackFaceCulling(nodes: readonly SceneNode[], prefix: string): void {
    for (const node of nodes) {
        if (node.name.startsWith(prefix) && "material" in node && node.material) {
            (node.material as StandardMaterialProps).backFaceCulling = false;
        }
        disableBackFaceCulling(node.children, prefix);
    }
}

async function main(): Promise<void> {
    const initStart = performance.now();
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const engine = await createEngine(canvas, { msaaSamples: 1 });
    const scene = createSceneContext(engine, { defaultRenderTask: false });

    const container = await loadBabylon(engine, `${HILL_VALLEY_URL}HillValley.babylon`);
    addToScene(scene, container);
    const camera = scene.camera as FreeCamera;
    camera.position.set(-26.695675321687403, 2.7769661153192278, 21.145217983348115);
    camera.target.set(-27.038161178180832, 2.7243780642457263, 20.20716786084526);
    attachFreeControl(camera, canvas, scene);
    // Like the Playground: the power lines are single-sided quads.
    disableBackFaceCulling(
        container.entities.filter((entity): entity is SceneNode => "children" in entity),
        "Fils001"
    );

    const sceneColor = createSurfaceRenderTargetTexture(engine, { lbl: "scene369-color", format: "rgba16float", samples: 1, size: engine }).rt;
    // Alpha-blended meshes (the power lines) blend into the scene color only, writing neither depth nor normals: the
    // reflections read them where a ray hits the surface behind, as Babylon.js reflects its final image.
    const geometry = createGeometryRendererTask(
        {
            name: "scene369-geometry",
            samples: 1,
            textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }, { type: GeometryTextureType.REFLECTIVITY }],
            targetTexture: sceneColor,
            targetTextureClearColor: scene.clearColor,
        },
        engine,
        scene
    );
    const radiance = createCustomPostProcessTask(
        { name: "scene369-linearize", sourceTexture: sceneColor, sourceSamplingMode: "nearest", fragmentWGSL: LINEARIZE_WGSL },
        engine,
        scene
    );
    const depthPyramid = createDepthPyramid(engine, { width: 1, height: 1, reduce: "nearestFarthest" });
    const hiz = createDepthPyramidTask(engine, scene, { name: "scene369-hiz", pyramid: depthPyramid, source: () => geometry.geometryDepthTexture });
    const reflections = createScreenSpaceReflectionTask(
        {
            name: "scene369-reflections",
            sourceTexture: radiance.outputTexture,
            depthPyramid,
            normalTexture: geometry.geometryViewNormalTexture!,
            reflectivityTexture: geometry.geometryReflectivityTexture!,
            camera,
            maxDistance: 1000,
            maxSteps: 512,
            thickness: 0.1,
            edgeFade: 0,
            maxRoughness: 1,
            roughnessFadeStart: 1,
            roughnessBlur: 0,
            environment: prefilterCubeTexture(engine, await loadCubeTexture(engine, `${HILL_VALLEY_URL}cubmap_hhv`)),
        },
        engine,
        scene
    );
    const composite = createCustomPostProcessTask(
        {
            name: "scene369-composite",
            sourceTexture: sceneColor,
            targetTexture: engine.scRT,
            extraTextures: [reflections.outputTexture, geometry.geometryViewNormalTexture!, geometry.geometryReflectivityTexture!],
            extraTextureWGSL: wgsl`@group(0)@binding(2)var reflectionTexture:texture_2d<f32>;
@group(0)@binding(3)var normalTexture:texture_2d<f32>;
@group(0)@binding(4)var reflectivityTexture:texture_2d<f32>;`,
            uniformWGSL: wgsl`struct View{tanHalfFov:f32,aspect:f32,forwardZ:f32,pad:f32}
@group(0)@binding(5)var<uniform> view:View;`,
            uniformByteLength: 16,
            writeUniforms(data) {
                data[0] = Math.tan(camera.fov / 2);
                data[1] = getEffectiveAspectRatio(camera, canvas.width, canvas.height);
                data[2] = viewForwardZ(getViewMatrix(camera));
            },
            fragmentWGSL: COMPOSITE_WGSL,
        },
        engine,
        scene
    );
    addTask(scene, geometry);
    addTask(scene, radiance);
    addTask(scene, hiz);
    addTask(scene, reflections);
    addTask(scene, composite);

    await registerScene(scene);
    await startEngine(engine);
    canvas.dataset.drawCalls = String(engine.drawCallCount);
    canvas.dataset.initMs = String(performance.now() - initStart);
    canvas.dataset.ready = "true";
}

main().catch((error: unknown) => {
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement | null;
    if (canvas) {
        canvas.dataset.error = error instanceof Error ? error.message : String(error);
    }
    console.error(error);
});
