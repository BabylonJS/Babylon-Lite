/**
 * Demo — Screen-Space Reflections (diagnostic + ground-truth comparison).
 *
 * Visualizes Babylon Lite's opt-in Hi-Z reflection tracer on a polished metallic floor. One geometry pass
 * produces scene color, depth, view normals and reflectivity; the tracer returns incident reflection radiance
 * plus hit confidence, which the showcase and Hill Valley composite here in display space. `?scene=chess`
 * uses the engine's PBR composite instead (`createScreenSpaceReflectionCompositeTask`). There is no temporal
 * reconstruction.
 *
 * Ground truth: the floor is the plane y = 0 and nothing lies below it, so the exact mirror image is a
 * render of every other mesh from the camera reflected through that plane. An arc-rotate camera with
 * beta' = π - beta and a reflected target shares the original right vector and depth, so the reflection
 * at screen pixel (x, y) is the mirror render at (x, H - 1 - y).
 */
import {
    AcesToneMapping,
    addMeshToTask,
    addTask,
    addToScene,
    attachControl,
    attachFreeControl,
    createArcRotateCamera,
    createBox,
    createCustomPostProcessTask,
    createCylinder,
    createDefaultCamera,
    createDepthPyramid,
    createDepthPyramidTask,
    createDirectionalLight,
    createEngine,
    createGenerateMipMapsTask,
    createGeometryRendererTask,
    createGround,
    createHemisphericLight,
    createMipMappedRenderTarget,
    createPbrMaterial,
    createPointLight,
    createRenderTask,
    createSceneContext,
    createScreenSpaceReflectionCompositeTask,
    createScreenSpaceReflectionTask,
    createSphere,
    createSurfaceRenderTargetTexture,
    enableScreenSpaceReflectionReducedResolution,
    createTorus,
    createEnvironmentSpecularTextureDescription,
    GeometryTextureType,
    getEffectiveAspectRatio,
    getRenderTaskGpuTimings,
    getStandardOpacityTexture,
    getStandardSpecularTexture,
    loadBabylon,
    loadCubeTexture,
    loadEnvironment,
    loadGltf,
    markMaterialUboDirty,
    onBeforeRender,
    prefilterCubeTexture,
    registerScene,
    setPbrEmissive,
    setRenderTaskGpuTimingEnabled,
    startEngine,
    tentMipmapFilter,
    wgsl,
} from "babylon-lite";
import type {
    ArcRotateCamera,
    DepthPyramid,
    EngineContext,
    FreeCamera,
    LightBase,
    Mesh,
    PbrMaterialProps,
    PostProcessTask,
    RenderTarget,
    SceneContext,
    SceneNode,
    ScreenSpaceReflectionTask,
    StandardMaterialProps,
    Task,
} from "babylon-lite";
import { configureDemoDecoderBases, demoAssetUrl } from "./demo-asset-url.js";

/** View modes; numeric values are shared with the preview shader and the HTML select. */
const ViewMode = {
    SsrComposite: 0,
    ReflectionBuffer: 1,
    Confidence: 2,
    Base: 3,
    GroundTruthComposite: 4,
    GroundTruthBuffer: 5,
    ReflectiveMask: 6,
    Classification: 7,
    AbsoluteError: 8,
} as const;

// Lit PBR output is display-referred today (gamma 2.2), so composites decode, add linear radiance, re-encode.
/** Specular weight of reflected radiance, as HDRP's Lit applies it to SSR and the sky: the split-sum FGD (Karis,
 *  "Physically Based Shading on Mobile", close to HDRP's preintegrated table) for F0, N·V and perceptual roughness,
 *  times HDRP's multiple-scattering energy compensation `1 + F0·(1/(A + B) − 1)`. */
const SSR_FGD_WGSL = wgsl`fn ssrFgd(f0:vec3f,nDotV:f32,roughness:f32)->vec3f{
let r=roughness*vec4f(-1,-0.0275,-0.572,0.022)+vec4f(1,0.0425,1.04,-0.04);
let a=min(r.x*r.x,exp2(-9.28*nDotV))*r.x+r.y;
let ab=vec2f(-1.04,1.04)*a+r.zw;
return (f0*ab.x+ab.y)*(1+f0*(1/max(ab.x+ab.y,1e-3)-1));
}`;

/** Triangular ±1 LSB dither added to the gamma-encoded final frame before the 8-bit target quantizes it (two interleaved
 *  gradient noises, Jimenez 2014): rough reflections are smooth gradients, which 8 bits otherwise show as bands one level
 *  apart. The pattern is fixed per pixel. */
const FRAME_DITHER_WGSL = wgsl`fn frameDither(p:vec2f)->f32{
let a=fract(52.9829189*fract(dot(p,vec2f(0.06711056,0.00583715))));
let b=fract(52.9829189*fract(dot(p+vec2f(47,17),vec2f(0.06711056,0.00583715))));
return (a+b-1)/255;
}`;

const PREVIEW_WGSL = wgsl`${SSR_FGD_WGSL}
${FRAME_DITHER_WGSL}
fn ssrDecode(c:vec3f)->vec3f{return pow(max(c,vec3f(0)),vec3f(2.2));}
fn ssrEncode(c:vec3f)->vec3f{return pow(clamp(c,vec3f(0),vec3f(1)),vec3f(1/2.2));}
fn ssrLuminance(c:vec3f)->f32{return dot(c,vec3f(0.2126,0.7152,0.0722));}
fn applyPostProcess(color:vec4f,uv:vec2f)->vec4f{
let dims=vec2f(textureDimensions(ssrTexture));
let coord=vec2i(min(uv*dims,dims-1));
let ssr=textureLoad(ssrTexture,coord,0);
let mode=i32(view.mode+0.5);
let dither=frameDither(floor(uv*vec2f(textureDimensions(normalTexture))))*view.dither;
if(mode==3){return vec4f(color.rgb+dither,color.a);}
if(mode==2){return vec4f(vec3f(ssr.a),1);}
if(mode==1){return vec4f(pow(clamp(ssr.rgb,vec3f(0),vec3f(1)),vec3f(1/2.2)),1);}
let gtDims=vec2i(textureDimensions(groundTruthTexture));
let gtCoord=vec2i(min(coord.x,gtDims.x-1),clamp(gtDims.y-1-coord.y,0,gtDims.y-1));
let gt=textureLoad(groundTruthTexture,gtCoord,0).rgb;
if(mode==5){return vec4f(gt,1);}
let gbufferDims=vec2f(textureDimensions(normalTexture));
let gbufferCoord=vec2i(min(uv*gbufferDims,gbufferDims-1));
let normal=textureLoad(normalTexture,gbufferCoord,0);
let reflectivity=textureLoad(reflectivityTexture,gbufferCoord,0);
let roughness=clamp(1-reflectivity.a,0,1);
var weight=0.0;
if(normal.a>0.5&&max(max(reflectivity.r,reflectivity.g),reflectivity.b)>0&&roughness<=view.maxRoughness){
weight=1.0;
if(view.maxRoughness>view.fadeStart){weight=1-smoothstep(view.fadeStart,view.maxRoughness,roughness);}
}
if(mode==6){return vec4f(vec3f(step(0.5,weight)),1);}
let ray=normalize(vec3f((uv.x*2-1)*view.tanHalfFov*view.aspect,(1-uv.y*2)*view.tanHalfFov,1));
let cosine=clamp(dot(normalize(normal.xyz),-ray),0,1);
let fresnel=ssrFgd(reflectivity.rgb,cosine,roughness);
let base=ssrDecode(color.rgb);
var ssrSignal=vec3f(0);
var gtSignal=vec3f(0);
if(weight>0){
ssrSignal=fresnel*ssr.rgb*view.strength;
gtSignal=fresnel*ssrDecode(gt)*weight*view.strength;
}
if(mode==0){return vec4f(ssrEncode(base+ssrSignal)+dither,color.a);}
if(mode==4){return vec4f(ssrEncode(base+gtSignal)+dither,color.a);}
let dim=ssrEncode(base*0.12);
if(weight<=0){return vec4f(dim,1);}
let error=abs(ssrSignal-gtSignal);
if(mode==8){return vec4f(ssrEncode(error*4),1);}
let s=ssrLuminance(ssrSignal);
let g=ssrLuminance(gtSignal);
var result=vec3f(0.16);
if(g>view.epsilon||s>view.epsilon){
if(ssrLuminance(error)<=view.tolerance*g+view.epsilon*0.5){result=vec3f(0.1,0.85,0.25);}
else if(g>view.epsilon&&s<0.1*g){result=vec3f(0.15,0.35,1);}
else if(g<=view.epsilon){result=vec3f(1,0.1,0.9);}
else{result=vec3f(1,0.25,0.08);}
}
return vec4f(result,1);
}`;

/** HDRP-style composite of Lite's tracer output, as Unity's Lit integrates SSR: the tracer already falls back to the
 *  GGX-prefiltered cubemap (HDRP's sky) where confidence is missing, and the reflection is added to the lit color weighted
 *  by the specular FGD. Babylon.js's own combine (`color·(1 − F0) + reflection·Fresnel·F0`) darkens the base instead;
 *  this does not. Surfaces at or below Babylon.js's reflectivity threshold keep their color, as in all three engines. */
const HILL_VALLEY_WGSL = wgsl`${SSR_FGD_WGSL}
${FRAME_DITHER_WGSL}
fn hvDecode(c:vec3f)->vec3f{return pow(max(c,vec3f(0)),vec3f(2.2));}
fn hvEncode(c:vec3f)->vec3f{return pow(clamp(c,vec3f(0),vec3f(1)),vec3f(1/2.2));}
fn applyPostProcess(color:vec4f,uv:vec2f)->vec4f{
let dims=vec2f(textureDimensions(ssrTexture));
let ssr=textureLoad(ssrTexture,vec2i(min(uv*dims,dims-1)),0);
let mode=i32(view.mode+0.5);
let gbufferDims=vec2f(textureDimensions(normalTexture));
let dither=frameDither(floor(uv*gbufferDims))*view.dither;
if(mode==3){return vec4f(color.rgb+dither,color.a);}
if(mode==2){return vec4f(vec3f(ssr.a),1);}
if(mode==1){return vec4f(hvEncode(ssr.rgb),1);}
let coord=vec2i(min(uv*gbufferDims,gbufferDims-1));
let reflectivity=max(textureLoad(reflectivityTexture,coord,0),vec4f(0));
let reflective=max(max(reflectivity.r,reflectivity.g),reflectivity.b)>view.threshold;
if(mode==9){return vec4f(select(vec3f(0),hvEncode(ssr.rgb),reflective),1);}
if(mode==6){return vec4f(vec3f(select(0.0,1.0,reflective)),1);}
if(!reflective){return vec4f(color.rgb+dither,color.a);}
let n=normalize(textureLoad(normalTexture,coord,0).xyz);
let ray=normalize(vec3f((uv.x*2-1)*view.tanHalfFov*view.aspect,(1-uv.y*2)*view.tanHalfFov,1));
let fgd=ssrFgd(reflectivity.rgb,clamp(dot(n,-ray),0,1),clamp(1-reflectivity.a,0,1));
return vec4f(hvEncode(hvDecode(color.rgb)+ssr.rgb*fgd*view.strength)+dither,color.a);
}`;

/** Babylon.js's FxaaPostProcess (fxaa.fragment, FXAA 3.11 quality: subpix 1, edge thresholds 0.166 / 0.0833), applied to
 *  the 8-bit gamma-space frame like the Playground's pass; `fxaa.enabled` 0 passes the frame through. */
const FXAA_WGSL = wgsl`fn fxaaLuma(c:vec4f)->f32{return dot(c.rgb,vec3f(0.2126,0.7152,0.0722));}
fn fxaaFetch(uv:vec2f)->vec4f{return textureSampleLevel(sourceTextureSampler,sourceSampler,uv,0);}
fn applyPostProcess(color:vec4f,uv:vec2f)->vec4f{
if(fxaa.enabled<0.5){return color;}
let texel=1/vec2f(textureDimensions(sourceTextureSampler));
var posM=uv;
let rgbyM=fxaaFetch(uv);
let lumaM=fxaaLuma(rgbyM);
var lumaS=fxaaLuma(fxaaFetch(uv+vec2f(0,1)*texel));
let lumaE=fxaaLuma(fxaaFetch(uv+vec2f(1,0)*texel));
var lumaN=fxaaLuma(fxaaFetch(uv+vec2f(0,-1)*texel));
let lumaW=fxaaLuma(fxaaFetch(uv+vec2f(-1,0)*texel));
let rangeMax=max(max(lumaN,lumaW),max(lumaE,max(lumaS,lumaM)));
let rangeMin=min(min(lumaN,lumaW),min(lumaE,min(lumaS,lumaM)));
let range=rangeMax-rangeMin;
if(range<max(0.0833,rangeMax*0.166)){return rgbyM;}
let lumaNW=fxaaLuma(fxaaFetch(uv+vec2f(-1,-1)*texel));
let lumaSE=fxaaLuma(fxaaFetch(uv+vec2f(1,1)*texel));
let lumaNE=fxaaLuma(fxaaFetch(uv+vec2f(1,-1)*texel));
let lumaSW=fxaaLuma(fxaaFetch(uv+vec2f(-1,1)*texel));
let lumaNS=lumaN+lumaS;
let lumaWE=lumaW+lumaE;
let edgeHorz=abs(-2*lumaW+lumaNW+lumaSW)+abs(-2*lumaM+lumaNS)*2+abs(-2*lumaE+lumaNE+lumaSE);
let edgeVert=abs(-2*lumaS+lumaSW+lumaSE)+abs(-2*lumaM+lumaWE)*2+abs(-2*lumaN+lumaNW+lumaNE);
let horzSpan=edgeHorz>=edgeVert;
let subpixB=((lumaNS+lumaWE)*2+lumaNW+lumaSW+lumaNE+lumaSE)*(1.0/12.0)-lumaM;
if(!horzSpan){lumaN=lumaW;lumaS=lumaE;}
var lengthSign=select(texel.x,texel.y,horzSpan);
let gradientN=lumaN-lumaM;
let gradientS=lumaS-lumaM;
let pairN=abs(gradientN)>=abs(gradientS);
let gradient=max(abs(gradientN),abs(gradientS));
if(pairN){lengthSign=-lengthSign;}
let subpixC=clamp(abs(subpixB)/range,0,1);
var posB=posM;
let offNP=vec2f(select(texel.x,0.0,!horzSpan),select(texel.y,0.0,horzSpan));
if(!horzSpan){posB.x+=lengthSign*0.5;}else{posB.y+=lengthSign*0.5;}
var posN=posB-offNP*1.5;
var posP=posB+offNP*1.5;
let lumaNN=select(lumaS+lumaM,lumaN+lumaM,pairN);
let gradientScaled=gradient*0.25;
let lumaMLTZero=lumaM-lumaNN*0.5<0;
var lumaEndN=fxaaLuma(fxaaFetch(posN))-lumaNN*0.5;
var lumaEndP=fxaaLuma(fxaaFetch(posP))-lumaNN*0.5;
var doneN=abs(lumaEndN)>=gradientScaled;
var doneP=abs(lumaEndP)>=gradientScaled;
if(!doneN){posN-=offNP*3;}
if(!doneP){posP+=offNP*3;}
if(!doneN||!doneP){
if(!doneN){lumaEndN=fxaaLuma(fxaaFetch(posN))-lumaNN*0.5;}
if(!doneP){lumaEndP=fxaaLuma(fxaaFetch(posP))-lumaNN*0.5;}
doneN=abs(lumaEndN)>=gradientScaled;
doneP=abs(lumaEndP)>=gradientScaled;
if(!doneN){posN-=offNP*12;}
if(!doneP){posP+=offNP*12;}
}
let dstN=select(posM.x-posN.x,posM.y-posN.y,!horzSpan);
let dstP=select(posP.x-posM.x,posP.y-posM.y,!horzSpan);
let goodSpan=select((lumaEndP<0)!=lumaMLTZero,(lumaEndN<0)!=lumaMLTZero,dstN<dstP);
let subpixF=(-2*subpixC+3)*subpixC*subpixC;
let pixelOffset=select(0.0,min(dstN,dstP)*(-1/(dstP+dstN))+0.5,goodSpan);
let pixelOffsetSubpix=max(pixelOffset,subpixF*subpixF);
if(!horzSpan){posM.x+=pixelOffsetSubpix*lengthSign;}else{posM.y+=pixelOffsetSubpix*lengthSign;}
return fxaaFetch(posM);
}`;

/** The 8-bit gamma-space frame the composite writes, like Babylon.js's SSRRenderingPipeline output (TEXTURETYPE_UNSIGNED_BYTE)
 *  that its FXAA reads, copied to the canvas by `fxaa`: Babylon.js's FXAA while `enabled()`, a pass-through otherwise
 *  (diagnostic views are never anti-aliased). Call `task.updateUniforms()` every frame. */
function createFxaaOutput(engine: EngineContext, scene: SceneContext, enabled: () => boolean): { frame: RenderTarget; task: PostProcessTask } {
    const frame = createSurfaceRenderTargetTexture(engine, { lbl: "frame", format: "rgba8unorm", samples: 1, size: engine }).rt;
    const task = createCustomPostProcessTask(
        {
            name: "fxaa",
            sourceTexture: frame,
            targetTexture: engine.scRT,
            uniformWGSL: wgsl`struct FxaaSettings{enabled:f32,pad0:f32,pad1:f32,pad2:f32}
@group(0)@binding(2)var<uniform> fxaa:FxaaSettings;`,
            uniformByteLength: 16,
            writeUniforms(data) {
                data[0] = enabled() ? 1 : 0;
            },
            fragmentWGSL: FXAA_WGSL,
        },
        engine,
        scene
    );
    return { frame, task };
}

const HILL_VALLEY_URL = "https://www.babylonjs.com/Scenes/hillvalley/";
/** Camera of Babylon.js Playground #PIZ1GK#1116. */
const HILL_VALLEY_POSITION = [-26.695675321687403, 2.7769661153192278, 21.145217983348115] as const;
const HILL_VALLEY_TARGET = [-27.038161178180832, 2.7243780642457263, 20.20716786084526] as const;
/** SSRRenderingPipeline.reflectivityThreshold default: surfaces at or below it keep their color. */
const BJS_REFLECTIVITY_THRESHOLD = 0.04;

function collectMeshes(entities: readonly (SceneNode | LightBase)[]): Mesh[] {
    const meshes: Mesh[] = [];
    const visit = (node: SceneNode): void => {
        if ("material" in node && (node as Mesh).material) {
            meshes.push(node as Mesh);
        }
        for (const child of node.children) {
            visit(child);
        }
    };
    for (const entity of entities) {
        if ("children" in entity) {
            visit(entity);
        }
    }
    return meshes;
}

/** SSR inputs derived from the geometry pass: the Hi-Z of its depth, and linear radiance with a binomial mip chain (the lit
 *  scene color is display-referred, gamma 2.2; the mips blur rough reflections). Add `tasks` in order after the geometry pass;
 *  `sync` skips them while SSR is disabled, and the mips while no reflection is blurred (only rough hits read them). */
function createSsrInputs(
    engine: EngineContext,
    scene: SceneContext,
    sceneColor: RenderTarget,
    depth: RenderTarget
): { tasks: Task[]; radiance: RenderTarget; depthPyramid: DepthPyramid; sync(ssr: ScreenSpaceReflectionTask): void } {
    const depthPyramid = createDepthPyramid(engine, { width: 1, height: 1, reduce: "nearestFarthest" });
    const hiz = createDepthPyramidTask(engine, scene, { name: "depth-pyramid", pyramid: depthPyramid, source: () => depth });
    const radiance = createMipMappedRenderTarget({ lbl: "linear-color", format: "rgba16float", samples: 1, size: engine });
    const linearize = createCustomPostProcessTask(
        {
            name: "linearize",
            sourceTexture: sceneColor,
            targetTexture: radiance,
            sourceSamplingMode: "nearest",
            fragmentWGSL: wgsl`fn applyPostProcess(color:vec4f,uv:vec2f)->vec4f{return vec4f(pow(max(color.rgb,vec3f(0)),vec3f(2.2)),color.a);}`,
        },
        engine,
        scene
    );
    // Binomial downsampling: rough reflections read coarse levels, which box mips would make shimmer as the camera moves.
    const mips = createGenerateMipMapsTask({ name: "color-mips", targetTexture: radiance, filter: tentMipmapFilter }, engine, scene);
    return {
        tasks: [hiz, linearize, mips],
        radiance,
        depthPyramid,
        sync(ssr: ScreenSpaceReflectionTask): void {
            hiz.executionEnabled = linearize.executionEnabled = ssr.enabled;
            mips.executionEnabled = ssr.enabled && ssr.roughnessBlur > 0 && ssr.maxRoughness > 0;
        },
    };
}

function wireSceneSelect(current: string): void {
    const sceneSelect = document.getElementById("scene") as HTMLSelectElement;
    sceneSelect.value = current;
    sceneSelect.addEventListener("change", () => {
        const url = new URL(location.href);
        url.searchParams.set("scene", sceneSelect.value);
        url.searchParams.delete("view");
        location.href = url.toString();
    });
}

/** Reduced-resolution tracing (`enableScreenSpaceReflectionReducedResolution`), half by default; `&resolution=full|half|quarter`
 *  (or `&half=0`, full) and the select choose it. The min-reflectance slider (`&minReflectance=`) skips the pixels that
 *  reflect too little to matter. */
function wireTracingResolution(ssr: ScreenSpaceReflectionTask, params: URLSearchParams): void {
    const reduced = enableScreenSpaceReflectionReducedResolution(ssr);
    const select = document.getElementById("resolution") as HTMLSelectElement;
    select.value = params.get("resolution") ?? (params.get("half") === "0" ? "full" : "half");
    if (select.selectedIndex < 0) {
        throw new Error(`resolution must be full, half or quarter, found ${params.get("resolution")}.`);
    }
    const apply = (): void => {
        reduced.enabled = select.value !== "full";
        reduced.scale = select.value === "quarter" ? 0.25 : 0.5;
    };
    select.addEventListener("change", apply);
    apply();
    const minReflectance = params.get("minReflectance");
    slider(
        "minReflectance",
        (value) => {
            ssr.minReflectance = value;
        },
        minReflectance === null ? undefined : Number(minReflectance)
    );
}

function setSliderRange(id: string, max: number, value: number): void {
    const input = document.getElementById(id) as HTMLInputElement;
    input.max = String(max);
    input.value = String(value);
}

/** Hill Valley's walk: a ninth of the free camera's default speed, doubled while Shift is held, and C to move down. The
 *  engine's free controls bind Shift to down, so Shift and C are intercepted before them (window capture phase) and C is
 *  forwarded as their PageDown key, keeping their inertia. */
function remapFreeCameraKeys(camera: FreeCamera, canvas: HTMLCanvasElement): void {
    const speed = camera.speed / 9;
    camera.speed = speed;
    const remap = (event: KeyboardEvent): void => {
        if (event.target !== canvas) {
            return;
        }
        if (event.code === "ShiftLeft" || event.code === "ShiftRight") {
            event.stopPropagation();
            camera.speed = event.type === "keydown" ? speed * 2 : speed;
        } else if (event.code === "KeyC") {
            event.stopPropagation();
            canvas.dispatchEvent(new KeyboardEvent(event.type, { code: "PageDown" }));
        }
    };
    window.addEventListener("keydown", remap, true);
    window.addEventListener("keyup", remap, true);
    canvas.addEventListener("blur", () => {
        camera.speed = speed;
    });
}

/** Hill Valley with the camera of Playground #PIZ1GK#1116, composited like Babylon.js's SSRRenderingPipeline. */
async function runHillValley(engine: EngineContext, scene: SceneContext, canvas: HTMLCanvasElement, status: HTMLElement, params: URLSearchParams): Promise<void> {
    const container = await loadBabylon(engine, `${HILL_VALLEY_URL}HillValley.babylon`);
    addToScene(scene, container);
    const camera = scene.camera as FreeCamera;
    camera.position.set(...HILL_VALLEY_POSITION);
    camera.target.set(...HILL_VALLEY_TARGET);
    // The free controls (and the yaw slider below) turn the camera from its yaw/pitch state, which the loader derived from
    // the file's camera: align it with the Playground heading, or the first drag would snap back to the file's view.
    const heading = HILL_VALLEY_TARGET.map((value, i) => value - HILL_VALLEY_POSITION[i]!);
    camera._yaw = Math.atan2(heading[0]!, heading[2]!);
    camera._pitch = Math.atan2(heading[1]!, Math.hypot(heading[0]!, heading[2]!));
    attachFreeControl(camera, canvas, scene);
    remapFreeCameraKeys(camera, canvas);

    const meshes = collectMeshes(container.entities);
    for (const mesh of meshes) {
        if (mesh.name.startsWith("Fils001")) {
            (mesh.material as StandardMaterialProps).backFaceCulling = false;
        }
    }
    // REFLECTIVITY stores linear F0: Standard specular colors are gamma-encoded.
    const reflective = meshes.filter((mesh) => {
        const material = mesh.material as StandardMaterialProps;
        return !!getStandardSpecularTexture(material) || Math.max(...material.specularColor.map((c) => c ** 2.2)) > BJS_REFLECTIVITY_THRESHOLD;
    });
    // Alpha-blended meshes (Standard's rule: opacity texture, alpha < 1 or vertex alpha) write no depth, so a ray can
    // never hit them; if their color were in the SSR source, a ray hitting the surface behind would reflect them at the
    // wrong place (the power lines are quads with an opacity texture). Like HDRP, the tracer reads opaque radiance only and
    // the transparent meshes are drawn after the composite, testing the opaque depth.
    const isTransparent = (mesh: Mesh): boolean => {
        const material = mesh.material as StandardMaterialProps;
        return !!getStandardOpacityTexture(material) || material.alpha < 1 || mesh.hasVertexAlpha === true;
    };
    const transparent = meshes.filter(isTransparent);

    const sceneColor = createSurfaceRenderTargetTexture(engine, { lbl: "scene-color", format: "rgba16float", samples: 1, size: engine }).rt;
    const geometry = createGeometryRendererTask(
        {
            name: "geometry",
            meshes: meshes.filter((mesh) => !isTransparent(mesh)),
            samples: 1,
            textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }, { type: GeometryTextureType.REFLECTIVITY }],
            targetTexture: sceneColor,
            targetTextureClearColor: scene.clearColor,
        },
        engine,
        scene
    );
    const inputs = createSsrInputs(engine, scene, sceneColor, geometry.geometryDepthTexture);
    // `&roughness=r` gives every reflective surface perceptual roughness r: a pass rewrites the reflectivity alpha
    // (1 − roughness) that the tracer and the composite read. `?preset=mirror` is roughness 0.
    const mirror = params.get("preset") === "mirror";
    const roughnessParam = params.get("roughness");
    if (mirror && roughnessParam !== null) {
        throw new Error("?preset=mirror sets roughness 0; it cannot be combined with &roughness.");
    }
    const roughness = mirror ? 0 : roughnessParam === null ? null : Number(roughnessParam);
    if (roughness !== null && !(roughness >= 0 && roughness <= 1)) {
        throw new Error(`roughness must be in [0, 1], found ${roughnessParam}.`);
    }
    let reflectivity = geometry.geometryReflectivityTexture!;
    let roughnessTask: PostProcessTask | null = null;
    if (roughness !== null) {
        reflectivity = createSurfaceRenderTargetTexture(engine, { lbl: "reflectivity-roughness", format: "rgba16float", samples: 1, size: engine }).rt;
        roughnessTask = createCustomPostProcessTask(
            {
                name: "roughness-override",
                sourceTexture: geometry.geometryReflectivityTexture!,
                targetTexture: reflectivity,
                sourceSamplingMode: "nearest",
                uniformWGSL: wgsl`struct RoughnessSettings{glossiness:f32,pad0:f32,pad1:f32,pad2:f32}
@group(0)@binding(2)var<uniform> uniformRoughness:RoughnessSettings;`,
                uniformByteLength: 16,
                writeUniforms(data) {
                    data[0] = 1 - roughness;
                },
                fragmentWGSL: wgsl`fn applyPostProcess(color:vec4f,uv:vec2f)->vec4f{return vec4f(color.rgb,uniformRoughness.glossiness);}`,
            },
            engine,
            scene
        );
    }
    // Mirror rays at roughness 0 need no receiver filter: roughnessBlur 0 skips its passes.
    const settings = { mode: 0, strength: 1, fxaa: true, dither: true, maxDistance: 100, roughnessBlur: mirror ? 0 : 1 };
    // Misses, fading hits and untraced reflective surfaces fall back to the scene's "cubmap_hhv" (its
    // `environmentTexture`), GGX-prefiltered once so rough surfaces reflect a blurred sky.
    const ssr = createScreenSpaceReflectionTask(
        {
            name: "ssr-trace",
            sourceTexture: inputs.radiance,
            depthPyramid: inputs.depthPyramid,
            normalTexture: geometry.geometryViewNormalTexture!,
            reflectivityTexture: reflectivity,
            camera,
            maxDistance: settings.maxDistance,
            maxSteps: 64,
            thickness: 0.1,
            maxRoughness: 1,
            roughnessFadeStart: 1,
            environment: prefilterCubeTexture(engine, await loadCubeTexture(engine, `${HILL_VALLEY_URL}cubmap_hhv`)),
        },
        engine,
        scene
    );

    wireTracingResolution(ssr, params);

    // 8-bit gamma-space frame; like the Playground, anti-alias only the final frames (composite, scene without SSR).
    const output = createFxaaOutput(engine, scene, () => settings.fxaa && (settings.mode === 0 || settings.mode === 3));
    const frame = output.frame;
    const preview = createCustomPostProcessTask(
        {
            name: "ssr-composite",
            sourceTexture: sceneColor,
            targetTexture: frame,
            extraTextureWGSL: wgsl`@group(0)@binding(2)var ssrTexture:texture_2d<f32>;
@group(0)@binding(3)var normalTexture:texture_2d<f32>;
@group(0)@binding(4)var reflectivityTexture:texture_2d<f32>;`,
            extraTextures: [ssr.outputTexture, geometry.geometryViewNormalTexture!, reflectivity],
            uniformWGSL: wgsl`struct HillValleySettings{mode:f32,strength:f32,tanHalfFov:f32,aspect:f32,threshold:f32,dither:f32,pad0:f32,pad1:f32}
@group(0)@binding(5)var<uniform> view:HillValleySettings;`,
            uniformByteLength: 32,
            writeUniforms(data) {
                data[0] = settings.mode;
                data[1] = settings.strength;
                data[2] = Math.tan(camera.fov / 2);
                data[3] = getEffectiveAspectRatio(camera, canvas.width, canvas.height);
                data[4] = BJS_REFLECTIVITY_THRESHOLD;
                data[5] = settings.dither ? 1 : 0;
            },
            fragmentWGSL: HILL_VALLEY_WGSL,
        },
        engine,
        scene
    );
    // Transparent meshes over the final frames only (composite, scene without SSR), never over the diagnostic views.
    const transparentPass = createRenderTask(
        { name: "transparent", rt: frame, depth: geometry.geometryDepthTexture, sharedRt: true, clr: false, cam: camera, autoMirror: false },
        engine,
        scene
    );
    for (const mesh of transparent) {
        addMeshToTask(transparentPass, mesh);
    }
    const fxaa = output.task;
    addTask(scene, geometry);
    if (roughnessTask) {
        addTask(scene, roughnessTask);
    }
    for (const task of inputs.tasks) {
        addTask(scene, task);
    }
    addTask(scene, ssr);
    addTask(scene, preview);
    addTask(scene, transparentPass);
    addTask(scene, fxaa);

    wireSceneSelect("hillvalley");
    const viewSelect = document.getElementById("view") as HTMLSelectElement;
    for (const option of [...viewSelect.options]) {
        if (["4", "5", "7", "8"].includes(option.value)) {
            option.remove();
        }
    }
    viewSelect.add(new Option("Environment fallback (cubemap, reflective pixels)", "9"));
    // The reflection view shows hits only (no environment). The environment view traces no ray (every ray is shorter
    // than a pixel, so the tracer falls back everywhere) and reads the sharp mip, which shows the cube orientation.
    const applySsr = (): void => {
        const environmentView = settings.mode === 9;
        ssr.environmentIntensity = settings.mode === 1 ? 0 : 1;
        ssr.maxDistance = environmentView ? 1e-6 : settings.maxDistance;
        ssr.roughnessBlur = environmentView ? 0 : settings.roughnessBlur;
    };
    const applyMode = (): void => {
        settings.mode = Number(viewSelect.value);
        applySsr();
        transparentPass.enabled = settings.mode === 0 || settings.mode === 3;
    };
    viewSelect.addEventListener("change", applyMode);
    applyMode();
    const cameraSelect = document.getElementById("camera") as HTMLSelectElement;
    cameraSelect.options[0]!.text = "Playground #PIZ1GK#1116";
    for (const id of ["moving", "floorRoughness"]) {
        (document.getElementById(id) as HTMLInputElement).disabled = true;
    }
    document.getElementById("floorRoughness")!.parentElement!.title =
        "Fixture floor only. In Hill Valley the roughness comes from the materials (specular-map alpha), or from &roughness=r in the URL for every reflective surface.";
    (document.getElementById("moving") as HTMLInputElement).checked = false;
    // Camera yaw: an offset from the Playground camera's heading, about world Y through the camera position; "Auto rotate"
    // sweeps it back and forth.
    const cameraYaw = document.getElementById("cameraYaw") as HTMLInputElement;
    const cameraYawValue = document.getElementById("cameraYawValue")!;
    document.getElementById("cameraYawRow")!.hidden = false;
    const baseYaw = camera._yaw;
    const applyYaw = (degrees: number): void => {
        cameraYawValue.textContent = String(Math.round(degrees * 100) / 100);
        // The free controls rotate from their yaw/pitch state; keep it in sync so a later drag continues from here.
        camera._yaw = baseYaw + (degrees * Math.PI) / 180;
        const cosPitch = Math.cos(camera._pitch);
        const position = camera.position;
        camera.target.set(position.x + Math.sin(camera._yaw) * cosPitch, position.y + Math.sin(camera._pitch), position.z + Math.cos(camera._yaw) * cosPitch);
    };
    cameraYaw.addEventListener("input", () => applyYaw(Number(cameraYaw.value)));
    const autoRotate = document.getElementById("orbit") as HTMLInputElement;
    autoRotate.parentElement!.lastChild!.textContent = " Auto rotate";
    let rotateTime = 0;
    const hints = document.querySelectorAll<HTMLElement>(".controls > .hint:not(#legend)");
    hints[0]!.textContent =
        "Lite's Hi-Z tracer with an HDRP-style composite: hits fade to the cubemap fallback, and the reflection is added to the lit scene weighted by the split-sum specular FGD(F0, N·V, roughness).";
    hints[hints.length - 1]!.textContent =
        "Max roughness 1 traces every reflective surface (Standard materials report roughness as 1 − specular-map alpha; &roughness=r overrides it everywhere, ?preset=mirror sets 0). Roughness blur 0 keeps mirror reflections.";

    checkbox("enabled", (enabled) => {
        ssr.enabled = enabled;
        for (const task of inputs.tasks) {
            task.executionEnabled = enabled;
        }
    });
    checkbox(
        "fxaa",
        (enabled) => {
            settings.fxaa = enabled;
        },
        params.get("fxaa") !== "0"
    );
    checkbox(
        "dither",
        (enabled) => {
            settings.dither = enabled;
        },
        params.get("dither") !== "0"
    );
    setSliderRange("maxSteps", 512, 64);
    setSliderRange("maxDistance", 1000, settings.maxDistance);
    setSliderRange("thickness", 1, 0.1);
    setSliderRange("maxRoughness", 1, 1);
    slider("maxSteps", (value) => {
        ssr.maxSteps = value;
    });
    slider("maxDistance", (value) => {
        settings.maxDistance = value;
        applySsr();
    });
    slider("thickness", (value) => {
        ssr.thickness = value;
    });
    slider("edgeFade", (value) => {
        ssr.edgeFade = value;
    });
    slider("maxRoughness", (value) => {
        ssr.maxRoughness = ssr.roughnessFadeStart = value;
    });
    slider(
        "roughnessBlur",
        (value) => {
            settings.roughnessBlur = value;
            applySsr();
        },
        settings.roughnessBlur
    );
    slider("strength", (value) => {
        settings.strength = value;
    });

    const timings = installGpuTimings(engine);
    onBeforeRender(scene, (deltaMs) => {
        if (autoRotate.checked) {
            // ±20° over 12 s, about 10°/s at the centre: a slow mouse look.
            rotateTime += deltaMs * 0.001;
            const degrees = 20 * Math.sin((rotateTime * 2 * Math.PI) / 12);
            cameraYaw.value = String(degrees);
            applyYaw(degrees);
        }
        inputs.sync(ssr);
        preview.updateUniforms();
        fxaa.updateUniforms();
        timings.tick(deltaMs);
    });
    await registerScene(scene);
    await timings.configure();
    await startEngine(engine);
    status.textContent = `Hill Valley · Playground #PIZ1GK#1116 camera · drag to look, WASD/arrows to move, Space/C up/down, Shift ×2 · ${mirror ? "mirror preset" : roughness !== null ? `roughness ${roughness} on every reflective surface` : "material roughness"} · HDRP-style composite · ${reflective.length} reflective meshes`;
    canvas.dataset.ready = "true";
}

/** Khronos glTF sample "A Beautiful Game" (ASWF, CC BY 4.0): a varnished chessboard and glossy pieces, KTX2 (ETC1S) + Draco. */
const CHESS_URL = "https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/ABeautifulGame/glTF-Binary-KTX-ETC1S-Draco/ABeautifulGame.glb";
const CHESS_ENVIRONMENT_URL = "https://assets.babylonjs.com/environments/environmentSpecular.env";

/** The linear composite with the scene's image processing applied as PBR applies it in its shader (exposure, tone mapping
 *  — none, standard or ACES —, gamma 2.2, contrast), then the frame dither, into the 8-bit frame FXAA reads. Views:
 *  composite, linear PBR color without SSR, reflection buffer, confidence. */
const CHESS_WGSL = wgsl`${AcesToneMapping.helpersWGSL}
${FRAME_DITHER_WGSL}
fn applyPostProcess(color:vec4f,uv:vec2f)->vec4f{
let dims=vec2f(textureDimensions(ssrTexture));
let coord=vec2i(min(uv*dims,dims-1));
let mode=i32(view.mode+0.5);
let ssr=textureLoad(ssrTexture,coord,0);
if(mode==2){return vec4f(vec3f(ssr.a),1);}
var c=color.rgb;
if(mode==1){c=ssr.rgb;}
if(mode==3){c=textureLoad(baseTexture,coord,0).rgb;}
c=max(c,vec3f(0))*view.exposure;
if(view.toneMapping>1.5){c=ACESFitted(c);}else if(view.toneMapping>0.5){c=1-exp2(-1.590579*c);}
c=clamp(pow(c,vec3f(1/2.2)),vec3f(0),vec3f(1));
let highContrast=c*c*(3-2*c);
if(view.contrast<1){c=mix(vec3f(0.5),c,view.contrast);}else{c=mix(c,highContrast,view.contrast-1);}
return vec4f(max(c,vec3f(0))+frameDither(floor(uv*dims))*view.dither,1);
}`;

/** A glTF PBR scene with image-based lighting, composited by the engine: the geometry pass writes the linear PBR color and
 *  each material's environment-specular share (`createEnvironmentSpecularTextureDescription`), and
 *  `createScreenSpaceReflectionCompositeTask` replaces that IBL reflection by the traced one where rays hit. The reflections
 *  carry no environment of their own: misses keep each material's exact IBL. */
async function runChess(engine: EngineContext, scene: SceneContext, canvas: HTMLCanvasElement, status: HTMLElement, params: URLSearchParams): Promise<void> {
    configureDemoDecoderBases(import.meta.url);
    const [asset] = await Promise.all([
        loadGltf(engine, CHESS_URL),
        loadEnvironment(scene, CHESS_ENVIRONMENT_URL, { brdfUrl: demoAssetUrl("./brdf-lut.png", import.meta.url), skipSkybox: true, skipGround: true }),
    ]);
    addToScene(scene, asset);
    const camera = createDefaultCamera(scene);
    // A low view across the board: the varnish reflects the pieces at grazing angles.
    camera.alpha = -2.2;
    camera.beta = 1.36;
    camera.radius *= 0.42;
    attachControl(camera, canvas, scene);
    const size = camera.radius;
    // ACES like the model's reference renders, brighter than Babylon.js's default-environment exposure loadEnvironment set
    // (its contrast 1.2 is kept).
    scene.imageProcessing.toneMappingEnabled = true;
    scene.imageProcessing.toneMapping = AcesToneMapping;
    scene.imageProcessing.exposure = 1.6;

    // Linear clear color: a dark backdrop once tone-mapped.
    const clearColor = { r: 0.006, g: 0.008, b: 0.012, a: 1 };
    const linearColor = createMipMappedRenderTarget({ lbl: "linear-color", format: "rgba16float", samples: 1, size: engine });
    const geometry = createGeometryRendererTask(
        {
            name: "geometry",
            samples: 1,
            textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }, { type: GeometryTextureType.REFLECTIVITY }, createEnvironmentSpecularTextureDescription()],
            targetTexture: linearColor,
            targetTextureClearColor: clearColor,
        },
        engine,
        scene
    );
    const depthPyramid = createDepthPyramid(engine, { width: 1, height: 1, reduce: "nearestFarthest" });
    const hiz = createDepthPyramidTask(engine, scene, { name: "depth-pyramid", pyramid: depthPyramid, source: () => geometry.geometryDepthTexture });
    const mips = createGenerateMipMapsTask({ name: "color-mips", targetTexture: linearColor, filter: tentMipmapFilter }, engine, scene);
    const ssr = createScreenSpaceReflectionTask(
        {
            name: "ssr-trace",
            sourceTexture: linearColor,
            depthPyramid,
            normalTexture: geometry.geometryViewNormalTexture!,
            reflectivityTexture: geometry.geometryReflectivityTexture!,
            camera,
            maxDistance: size * 2,
            maxSteps: 128,
            thickness: size * 0.02,
        },
        engine,
        scene
    );
    wireTracingResolution(ssr, params);
    const composite = createScreenSpaceReflectionCompositeTask(
        { name: "ssr-composite", reflections: ssr, specularTexture: geometry.geometryEnvironmentSpecularTexture! },
        engine,
        scene
    );

    const settings = { mode: 0, fxaa: params.get("fxaa") !== "0", dither: params.get("dither") !== "0" };
    const output = createFxaaOutput(engine, scene, () => settings.fxaa && (settings.mode === 0 || settings.mode === 3));
    const display = createCustomPostProcessTask(
        {
            name: "display",
            sourceTexture: composite.outputTexture,
            targetTexture: output.frame,
            sourceSamplingMode: "nearest",
            extraTextureWGSL: wgsl`@group(0)@binding(2)var ssrTexture:texture_2d<f32>;
@group(0)@binding(3)var baseTexture:texture_2d<f32>;`,
            extraTextures: [ssr.outputTexture, linearColor],
            uniformWGSL: wgsl`struct ChessSettings{mode:f32,exposure:f32,contrast:f32,toneMapping:f32,dither:f32,pad0:f32,pad1:f32,pad2:f32}
@group(0)@binding(4)var<uniform> view:ChessSettings;`,
            uniformByteLength: 32,
            writeUniforms(data) {
                const imageProcessing = scene.imageProcessing;
                data[0] = settings.mode;
                data[1] = imageProcessing.exposure;
                data[2] = imageProcessing.contrast;
                data[3] = imageProcessing.toneMappingEnabled ? (imageProcessing.toneMapping === AcesToneMapping ? 2 : 1) : 0;
                data[4] = settings.dither ? 1 : 0;
            },
            fragmentWGSL: CHESS_WGSL,
        },
        engine,
        scene
    );
    const ssrTasks: Task[] = [hiz, mips, ssr];
    for (const task of [geometry, ...ssrTasks, composite, display, output.task]) {
        addTask(scene, task);
    }

    wireSceneSelect("chess");
    const viewSelect = document.getElementById("view") as HTMLSelectElement;
    for (const option of [...viewSelect.options]) {
        if (!["0", "1", "2", "3"].includes(option.value)) {
            option.remove();
        }
    }
    viewSelect.addEventListener("change", () => {
        settings.mode = Number(viewSelect.value);
    });
    for (const id of ["camera", "moving", "floorRoughness"]) {
        (document.getElementById(id) as HTMLInputElement).disabled = true;
    }
    (document.getElementById("moving") as HTMLInputElement).checked = false;
    const hints = document.querySelectorAll<HTMLElement>(".controls > .hint:not(#legend)");
    hints[0]!.textContent =
        "Engine composite for PBR materials: the geometry pass writes the linear PBR color and each material's environment-specular share; createScreenSpaceReflectionCompositeTask replaces that IBL reflection by the traced one where rays hit, weighted by the material's specular response. Misses keep the exact IBL.";
    hints[hints.length - 1]!.textContent = "Roughness comes from the glTF textures (board ≈ 0.27, pieces 0.1–0.4). Roughness blur 0 keeps mirror reflections.";

    checkbox("enabled", (enabled) => {
        ssr.enabled = enabled;
        for (const task of ssrTasks) {
            task.executionEnabled = enabled;
        }
    });
    const orbit = checkbox("orbit", () => undefined);
    checkbox(
        "fxaa",
        (enabled) => {
            settings.fxaa = enabled;
        },
        settings.fxaa
    );
    checkbox(
        "dither",
        (enabled) => {
            settings.dither = enabled;
        },
        settings.dither
    );
    setSliderRange("maxSteps", 512, ssr.maxSteps);
    // Scene-relative distance and thickness ranges: the board is about a metre across.
    for (const [id, min, max, value] of [
        ["maxDistance", size * 0.1, size * 4, ssr.maxDistance],
        ["thickness", size * 0.002, size * 0.1, ssr.thickness],
    ] as const) {
        const input = document.getElementById(id) as HTMLInputElement;
        input.min = String(min);
        input.max = String(max);
        input.step = "any";
        input.value = String(value);
    }
    slider("maxSteps", (value) => {
        ssr.maxSteps = value;
    });
    slider("maxDistance", (value) => {
        ssr.maxDistance = value;
    });
    slider("thickness", (value) => {
        ssr.thickness = value;
    });
    slider("edgeFade", (value) => {
        ssr.edgeFade = value;
    });
    slider("maxRoughness", (value) => {
        ssr.maxRoughness = value;
        ssr.roughnessFadeStart = (value * 2) / 3;
    });
    slider("roughnessBlur", (value) => {
        ssr.roughnessBlur = value;
    });
    slider("strength", (value) => {
        composite.strength = value;
    });

    const timings = installGpuTimings(engine);
    onBeforeRender(scene, (deltaMs) => {
        if (orbit.checked) {
            camera.alpha += deltaMs * 0.00012;
        }
        mips.executionEnabled = ssr.enabled && ssr.roughnessBlur > 0 && ssr.maxRoughness > 0;
        display.updateUniforms();
        output.task.updateUniforms();
        timings.tick(deltaMs);
    });
    await registerScene(scene);
    await timings.configure();
    await startEngine(engine);
    status.textContent = `A Beautiful Game (Khronos glTF sample, CC BY 4.0) · ${scene.meshes.length} meshes · PBR + IBL · engine composite (createScreenSpaceReflectionCompositeTask) · drag to orbit · the glass pawn tops are opaque: the geometry pass drops transmission`;
    canvas.dataset.ready = "true";
}

function slider(id: string, update: (value: number) => void, initial?: number): void {
    const input = document.getElementById(id) as HTMLInputElement;
    const output = document.getElementById(`${id}Value`)!;
    if (initial !== undefined) {
        input.value = String(initial);
    }
    const apply = (): void => {
        output.textContent = input.value;
        update(Number(input.value));
    };
    input.addEventListener("input", apply);
    apply();
}

function checkbox(id: string, update: (checked: boolean) => void, initial?: boolean): HTMLInputElement {
    const input = document.getElementById(id) as HTMLInputElement;
    if (initial !== undefined) {
        input.checked = initial;
    }
    input.addEventListener("change", () => update(input.checked));
    update(input.checked);
    return input;
}

interface DemoScene {
    floor: Mesh;
    /** Every mesh except the floor: rendered by the mirrored ground-truth camera. */
    reflected: Mesh[];
    sphere: Mesh;
}

/** Interactive defaults of the showcase: a rough floor and a moderate step budget. */
const DEMO_FLOOR_ROUGHNESS = 0.365;
const DEMO_MAX_STEPS = 144;

/** Showcase camera presets (Babylon arc-rotate parameters). */
interface CameraPreset {
    readonly name: string;
    readonly label: string;
    readonly alpha: number;
    readonly beta: number;
    readonly radius: number;
    readonly target: readonly [number, number, number];
}
const CAMERA_PRESETS: readonly CameraPreset[] = [
    { name: "front", label: "Front", alpha: -Math.PI / 2, beta: 1.25, radius: 12, target: [0, 1.2, 1] },
    { name: "grazing", label: "Grazing", alpha: -Math.PI / 2 + 0.25, beta: 1.45, radius: 10, target: [0, 0.8, 1.5] },
    { name: "side", label: "Side", alpha: -Math.PI / 2 - 0.7, beta: 1.1, radius: 11, target: [0.5, 1, 1.5] },
    { name: "high", label: "High", alpha: -Math.PI / 2 + 0.4, beta: 0.85, radius: 13, target: [0, 0.5, 1.5] },
];

function buildShowcaseScene(engine: EngineContext, scene: SceneContext): DemoScene {
    scene.clearColor = { r: 0.012, g: 0.016, b: 0.026, a: 1 };
    const floor = createGround(engine, { width: 18, height: 18 });
    floor.material = createPbrMaterial({ baseColorFactor: [0.72, 0.74, 0.78, 1], metallicFactor: 1, roughnessFactor: DEMO_FLOOR_ROUGHNESS });
    addToScene(scene, floor);

    const reflected: Mesh[] = [];
    const place = (mesh: Mesh, material: PbrMaterialProps, x: number, y: number, z: number): Mesh => {
        mesh.position.set(x, y, z);
        mesh.material = material;
        addToScene(scene, mesh);
        reflected.push(mesh);
        return mesh;
    };
    const glossy = (r: number, g: number, b: number, metallic = 0, roughness = 0.35): PbrMaterialProps =>
        createPbrMaterial({ baseColorFactor: [r, g, b, 1], metallicFactor: metallic, roughnessFactor: roughness });
    const glowing = (r: number, g: number, b: number): PbrMaterialProps => {
        const material = glossy(0.02, 0.02, 0.02, 0, 0.6);
        setPbrEmissive(material, [r, g, b]);
        return material;
    };

    const wall = place(createBox(engine), glossy(0.08, 0.1, 0.16, 0, 0.7), 0, 2.5, 5.5);
    wall.scaling.set(16, 5, 0.25);
    const stripeColors: [number, number, number][] = [
        [3.2, 0.45, 0.12],
        [0.2, 1.6, 3.4],
        [0.35, 2.8, 0.75],
        [2.8, 0.25, 2.2],
    ];
    for (let i = 0; i < stripeColors.length; i++) {
        const [r, g, b] = stripeColors[i]!;
        const stripe = place(createBox(engine), glowing(r, g, b), -5.25 + i * 3.5, 2.6, 5.3);
        stripe.scaling.set(0.28, 3.8, 0.1);
    }

    const pillarColors: [number, number, number][] = [
        [0.85, 0.16, 0.08],
        [0.95, 0.62, 0.1],
        [0.12, 0.62, 0.28],
        [0.12, 0.34, 0.9],
        [0.62, 0.18, 0.78],
    ];
    for (let i = 0; i < pillarColors.length; i++) {
        const [r, g, b] = pillarColors[i]!;
        const height = 1.4 + ((i * 7) % 5) * 0.45;
        const pillar = place(createBox(engine), glossy(r, g, b), -4.8 + i * 2.4, height / 2, 2.4 - (i % 2) * 1.2);
        pillar.scaling.set(0.8, height, 0.8);
    }

    const ring = place(createTorus(engine, { diameter: 2.1, thickness: 0.32, tessellation: 64 }), glossy(1, 0.72, 0.28, 1, 0.18), 2.2, 1.35, -0.6);
    ring.rotation.x = Math.PI / 2;
    ring.rotation.y = -0.45;
    place(createCylinder(engine, { diameter: 0.9, height: 2.8, tessellation: 48 }), glossy(0.9, 0.92, 0.95, 0, 0.12), -2.8, 1.4, -1.2);
    const sphere = place(createSphere(engine, { diameter: 1.4, segments: 48 }), glossy(0.95, 0.08, 0.32, 0, 0.22), 0, 0.7, -1.5);

    addToScene(scene, createHemisphericLight([0, 1, 0], 0.45));
    addToScene(scene, createDirectionalLight([-0.35, -1, 0.45], 1.25));
    addToScene(scene, createPointLight([0, 3.5, -2], 0.8));
    return { floor, reflected, sphere };
}

function applyView(camera: ArcRotateCamera, view: CameraPreset): void {
    camera.alpha = view.alpha;
    camera.beta = view.beta;
    camera.radius = view.radius;
    camera.target.x = view.target[0];
    camera.target.y = view.target[1];
    camera.target.z = view.target[2];
    camera.inertialAlphaOffset = camera.inertialBetaOffset = camera.inertialRadiusOffset = 0;
    camera.inertialPanningX = camera.inertialPanningY = 0;
}

/** Averages per-task GPU timestamps over 250 ms windows into the #gpuTimingValues panel. */
function installGpuTimings(engine: EngineContext): { configure(): Promise<void>; tick(deltaMs: number): void } {
    const gpuTiming = document.getElementById("gpuTiming") as HTMLInputElement;
    const gpuTimingValues = document.getElementById("gpuTimingValues")!;
    const timingSums = new Map<string, { sum: number; count: number }>();
    let timingFrame = -1;
    let timingRefreshMs = 0;
    const collect = (): void => {
        const snapshot = getRenderTaskGpuTimings(engine);
        if (!gpuTiming.checked || snapshot.status !== "available" || snapshot.frameIndex === timingFrame) {
            return;
        }
        timingFrame = snapshot.frameIndex;
        for (const task of snapshot.tasks) {
            const sample = timingSums.get(task.name) ?? { sum: 0, count: 0 };
            sample.sum += task.durationMs;
            sample.count++;
            timingSums.set(task.name, sample);
        }
    };
    const show = (): void => {
        const snapshot = getRenderTaskGpuTimings(engine);
        if (snapshot.status !== "available") {
            gpuTimingValues.textContent = snapshot.status === "error" ? `GPU timing error: ${snapshot.error}` : `GPU timings ${snapshot.status}.`;
            return;
        }
        const lines: string[] = [];
        let total = 0;
        let reflections = 0;
        for (const [name, sample] of timingSums) {
            if (sample.count) {
                const ms = sample.sum / sample.count;
                lines.push(`${name}: ${ms.toFixed(3)} ms`);
                total += ms;
                // Only the reflections' own tasks carry the ssr- prefix; their inputs (geometry, depth pyramid, mips) do not.
                reflections += name.startsWith("ssr-") ? ms : 0;
            }
            sample.sum = 0;
            sample.count = 0;
        }
        if (lines.length) {
            lines.push("", `ssr-*: ${reflections.toFixed(3)} ms`, `total: ${total.toFixed(3)} ms`);
        }
        gpuTimingValues.textContent = lines.length ? lines.join("\n") : "Waiting for GPU timestamp readback...";
    };
    const configure = async (): Promise<void> => {
        try {
            await setRenderTaskGpuTimingEnabled(engine, gpuTiming.checked);
        } catch (error) {
            console.error(error);
            gpuTiming.checked = false;
        }
        gpuTiming.disabled = !getRenderTaskGpuTimings(engine).supported;
        timingSums.clear();
        show();
    };
    gpuTiming.addEventListener("change", () => {
        void configure();
    });
    return {
        configure,
        tick(deltaMs: number): void {
            collect();
            timingRefreshMs += deltaMs;
            if (timingRefreshMs >= 250) {
                timingRefreshMs = 0;
                show();
            }
        },
    };
}

async function main(): Promise<void> {
    const params = new URLSearchParams(location.search);
    const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
    const status = document.getElementById("status")!;
    const engine = await createEngine(canvas, { msaaSamples: 1, maxDevicePixelRatio: 1 });
    const scene = createSceneContext(engine, { defaultRenderTask: false });
    if (params.get("scene") === "hillvalley") {
        await runHillValley(engine, scene, canvas, status, params);
        return;
    }
    if (params.get("scene") === "chess") {
        await runChess(engine, scene, canvas, status, params);
        return;
    }
    const camera = createArcRotateCamera(-Math.PI / 2.35, 1.2, 12, { x: 0, y: 1.1, z: 0.4 });
    camera.fov = 0.8;
    camera.nearPlane = 0.1;
    camera.farPlane = 80;
    scene.camera = camera;
    attachControl(camera, canvas, scene);

    const demo = buildShowcaseScene(engine, scene);
    const floorMaterial = demo.floor.material as PbrMaterialProps;

    const sceneColor = createSurfaceRenderTargetTexture(engine, { lbl: "scene-color", format: "rgba16float", samples: 1, size: engine }).rt;
    const geometry = createGeometryRendererTask(
        {
            name: "geometry",
            samples: 1,
            textureDescriptions: [{ type: GeometryTextureType.VIEW_NORMAL }, { type: GeometryTextureType.REFLECTIVITY }],
            targetTexture: sceneColor,
            targetTextureClearColor: scene.clearColor,
        },
        engine,
        scene
    );
    const inputs = createSsrInputs(engine, scene, sceneColor, geometry.geometryDepthTexture);
    const ssr = createScreenSpaceReflectionTask(
        {
            name: "ssr-trace",
            sourceTexture: inputs.radiance,
            depthPyramid: inputs.depthPyramid,
            normalTexture: geometry.geometryViewNormalTexture!,
            reflectivityTexture: geometry.geometryReflectivityTexture!,
            camera,
            maxDistance: 40,
            thickness: 0.15,
        },
        engine,
        scene
    );

    wireTracingResolution(ssr, params);

    const mirrorCamera = createArcRotateCamera(camera.alpha, Math.PI - camera.beta, camera.radius, { x: camera.target.x, y: -camera.target.y, z: camera.target.z });
    const syncMirrorCamera = (): void => {
        mirrorCamera.alpha = camera.alpha;
        mirrorCamera.beta = Math.PI - camera.beta;
        mirrorCamera.radius = camera.radius;
        mirrorCamera.target.x = camera.target.x;
        mirrorCamera.target.y = -camera.target.y;
        mirrorCamera.target.z = camera.target.z;
        mirrorCamera.fov = camera.fov;
        mirrorCamera.nearPlane = camera.nearPlane;
        mirrorCamera.farPlane = camera.farPlane;
    };
    const groundTruthTarget = createSurfaceRenderTargetTexture(engine, {
        lbl: "ground-truth",
        format: "rgba16float",
        dFormat: "depth24plus-stencil8",
        samples: 1,
        size: engine,
    }).rt;
    const groundTruth = createRenderTask(
        { name: "ground-truth", rt: groundTruthTarget, clr: true, clrColor: scene.clearColor, cam: mirrorCamera, autoMirror: false },
        engine,
        scene
    );
    for (const mesh of demo.reflected) {
        addMeshToTask(groundTruth, mesh);
    }

    const settings: { mode: number; strength: number; maxRoughness: number; fadeStart: number; fxaa: boolean; dither: boolean } = {
        mode: ViewMode.SsrComposite,
        strength: 1,
        maxRoughness: 0.6,
        fadeStart: 0.4,
        fxaa: false,
        dither: false,
    };
    // Anti-alias only the final frames (SSR and ground-truth composites, scene without SSR), never the diagnostic views.
    const output = createFxaaOutput(
        engine,
        scene,
        () => settings.fxaa && (settings.mode === ViewMode.SsrComposite || settings.mode === ViewMode.GroundTruthComposite || settings.mode === ViewMode.Base)
    );
    const preview = createCustomPostProcessTask(
        {
            name: "ssr-composite",
            sourceTexture: sceneColor,
            targetTexture: output.frame,
            extraTextureWGSL: wgsl`@group(0)@binding(2)var ssrTexture:texture_2d<f32>;
@group(0)@binding(3)var normalTexture:texture_2d<f32>;
@group(0)@binding(4)var reflectivityTexture:texture_2d<f32>;
@group(0)@binding(5)var groundTruthTexture:texture_2d<f32>;`,
            extraTextures: [ssr.outputTexture, geometry.geometryViewNormalTexture!, geometry.geometryReflectivityTexture!, groundTruthTarget],
            uniformWGSL: wgsl`struct ViewSettings{mode:f32,strength:f32,tanHalfFov:f32,aspect:f32,maxRoughness:f32,fadeStart:f32,epsilon:f32,tolerance:f32,dither:f32,pad0:f32,pad1:f32,pad2:f32}
@group(0)@binding(6)var<uniform> view:ViewSettings;`,
            uniformByteLength: 48,
            writeUniforms(data) {
                data[0] = settings.mode;
                data[1] = settings.strength;
                data[2] = Math.tan(camera.fov / 2);
                data[3] = getEffectiveAspectRatio(camera, canvas.width, canvas.height);
                data[4] = settings.maxRoughness;
                data[5] = settings.fadeStart;
                // Classification thresholds in linear radiance: absolute floor and relative tolerance.
                data[6] = 0.004;
                data[7] = 0.1;
                data[8] = settings.dither ? 1 : 0;
            },
            fragmentWGSL: PREVIEW_WGSL,
        },
        engine,
        scene
    );
    addTask(scene, geometry);
    for (const task of inputs.tasks) {
        addTask(scene, task);
    }
    addTask(scene, ssr);
    addTask(scene, groundTruth);
    addTask(scene, preview);
    addTask(scene, output.task);

    const needsGroundTruth = (mode: number): boolean =>
        mode === ViewMode.GroundTruthComposite || mode === ViewMode.GroundTruthBuffer || mode === ViewMode.Classification || mode === ViewMode.AbsoluteError;
    const viewSelect = document.getElementById("view") as HTMLSelectElement;
    const legend = document.getElementById("legend")!;
    const applyMode = (): void => {
        settings.mode = Number(viewSelect.value);
        groundTruth.enabled = needsGroundTruth(settings.mode);
        legend.hidden = settings.mode !== ViewMode.Classification;
    };
    viewSelect.addEventListener("change", applyMode);
    applyMode();

    wireSceneSelect("showcase");

    const cameraSelect = document.getElementById("camera") as HTMLSelectElement;
    for (const view of CAMERA_PRESETS) {
        cameraSelect.add(new Option(view.label, view.name));
    }
    const requestedView = params.get("view");
    cameraSelect.value = CAMERA_PRESETS.some((view) => view.name === requestedView) ? requestedView! : "free";
    const applyCameraPreset = (): void => {
        const view = CAMERA_PRESETS.find((candidate) => candidate.name === cameraSelect.value);
        if (view) {
            applyView(camera, view);
        }
    };
    cameraSelect.addEventListener("change", applyCameraPreset);
    applyCameraPreset();
    canvas.addEventListener("pointerdown", () => {
        cameraSelect.value = "free";
    });

    checkbox("enabled", (enabled) => {
        ssr.enabled = enabled;
        for (const task of inputs.tasks) {
            task.executionEnabled = enabled;
        }
    });
    const moving = checkbox("moving", () => undefined, true);
    const orbit = checkbox("orbit", () => undefined);
    // On by default; `&fxaa=0`, `&dither=0` turn them off.
    checkbox(
        "fxaa",
        (enabled) => {
            settings.fxaa = enabled;
        },
        params.get("fxaa") !== "0"
    );
    checkbox(
        "dither",
        (enabled) => {
            settings.dither = enabled;
        },
        params.get("dither") !== "0"
    );
    slider(
        "maxSteps",
        (value) => {
            ssr.maxSteps = value;
        },
        DEMO_MAX_STEPS
    );
    slider("maxDistance", (value) => {
        ssr.maxDistance = value;
    });
    slider("thickness", (value) => {
        ssr.thickness = value;
    });
    slider("edgeFade", (value) => {
        ssr.edgeFade = value;
    });
    slider(
        "floorRoughness",
        (value) => {
            floorMaterial.roughnessFactor = value;
            markMaterialUboDirty(floorMaterial);
        },
        DEMO_FLOOR_ROUGHNESS
    );
    slider("maxRoughness", (value) => {
        settings.maxRoughness = ssr.maxRoughness = value;
        settings.fadeStart = ssr.roughnessFadeStart = (value * 2) / 3;
    });
    slider("roughnessBlur", (value) => {
        ssr.roughnessBlur = value;
    });
    slider("strength", (value) => {
        settings.strength = value;
    });

    const timings = installGpuTimings(engine);

    const sphere = demo.sphere;
    const sphereX = sphere.position.x;
    const sphereZ = sphere.position.z;
    let time = 0;
    onBeforeRender(scene, (deltaMs) => {
        inputs.sync(ssr);
        if (moving.checked) {
            time += deltaMs * 0.001;
            sphere.position.x = sphereX + Math.sin(time * 0.8) * 2.6;
            sphere.position.z = sphereZ + Math.cos(time * 0.8) * 0.9;
        }
        if (orbit.checked) {
            camera.alpha += deltaMs * 0.00008;
            cameraSelect.value = "free";
        }
        syncMirrorCamera();
        preview.updateUniforms();
        output.task.updateUniforms();
        timings.tick(deltaMs);
    });

    await registerScene(scene);
    await timings.configure();
    await startEngine(engine);
    status.textContent = "Current-frame Hi-Z mirror tracing · No temporal accumulation · Drag to orbit, wheel to zoom";
    canvas.dataset.ready = "true";
}

void main().catch((error: unknown) => {
    console.error(error);
    document.getElementById("status")!.textContent = String(error);
    document.getElementById("renderCanvas")!.dataset.error = String(error);
});
