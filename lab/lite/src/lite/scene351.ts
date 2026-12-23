// Scene 351: volumetric fog atmosphere features. Height fog through a sunlit colonnade with an analytic far field,
// environment ambient, a per-point colour gradient, an emission field and a dense bank that shadows fog and ground.
import {
    addToScene,
    attachControl,
    createArcRotateCamera,
    createBox,
    createDirectionalLight,
    createEngine,
    createGround,
    createPbrMaterial,
    createPcfDirectionalShadowGenerator,
    createSceneContext,
    disposeEngine,
    disposeScene,
    enableVolumetricFog,
    enableVolumetricFogColorField,
    enableVolumetricFogEmissionField,
    enableVolumetricFogEnvironmentAmbient,
    enableVolumetricFogFarField,
    enableVolumetricFogSelfShadowing,
    loadEnvironment,
    registerSceneWithShadowSupport,
    setShadowTaskCasterMeshes,
    startEngine,
    waitForGpuIdle,
    type EngineContext,
    type Mesh,
} from "babylon-lite";

const ENVIRONMENT_URL = "https://assets.babylonjs.com/environments/environmentSpecular.env";
const MAX_DISTANCE = 60;

// A dense, noisy bank beside the colonnade, on the sun side: up to 25 times the height fog at its core.
const BANK_WGSL = `fn bankHash(c:vec3i)->f32{
let p=vec3u(c);
var h=(p.x*1597334677u)^(p.y*3812015801u)^(p.z*2798796415u);
h=(h^(h>>16u))*2246822519u;
h=(h^(h>>13u))*3266489917u;
return f32(h^(h>>16u))*(1.0/4294967296.0);
}
fn bankNoise(p:vec3f)->f32{
let c=vec3i(floor(p));
let f=fract(p);
let s=f*f*(vec3f(3.0)-2.0*f);
let x00=mix(bankHash(c),bankHash(c+vec3i(1,0,0)),s.x);
let x10=mix(bankHash(c+vec3i(0,1,0)),bankHash(c+vec3i(1,1,0)),s.x);
let x01=mix(bankHash(c+vec3i(0,0,1)),bankHash(c+vec3i(1,0,1)),s.x);
let x11=mix(bankHash(c+vec3i(0,1,1)),bankHash(c+vec3i(1,1,1)),s.x);
return mix(mix(x00,x10,s.y),mix(x01,x11,s.y),s.z);
}
fn fogDensityAt(worldPosition:vec3f)->f32{
let q=(worldPosition-vec3f(12.0,6.0,34.0))/vec3f(6.0,4.0,9.0);
let r2=dot(q,q);
let base=fogBaseDensity(worldPosition);
if(r2>=1.0){return base;}
let n=0.65*bankNoise(worldPosition*0.35)+0.35*bankNoise(worldPosition*0.8+vec3f(7.0,3.0,1.0));
return base*(1.0+24.0*(1.0-r2)*(1.0-r2)*smoothstep(0.25,0.65,n));
}`;

// Warm haze near the ground turning cool with height.
const COLOR_WGSL = `fn fogColorAt(p:vec3f)->vec3f{return mix(vec3f(1.0,0.7,0.45),vec3f(0.55,0.75,1.0),smoothstep(0.0,14.0,p.y));}`;

// Four glowing orbs between the columns; the emission is attenuated by the fog in front of them.
const EMISSION_WGSL = `fn fogOrb(p:vec3f,c:vec3f)->f32{let d=p-c;return exp(-dot(d,d)/0.7);}
fn fogEmissionAt(p:vec3f,extinction:f32)->vec3f{
let teal=vec3f(0.25,1.0,0.8)*(fogOrb(p,vec3f(-3.2,1.6,12.0))+fogOrb(p,vec3f(3.0,2.2,20.0)));
let amber=vec3f(1.0,0.55,0.15)*(fogOrb(p,vec3f(3.4,1.4,8.0))+fogOrb(p,vec3f(-2.8,2.4,24.0)));
return 1.6*(teal+amber);
}`;

type PbrMaterial = ReturnType<typeof createPbrMaterial>;

function stone(colour: [number, number, number], roughness: number): PbrMaterial {
    // Dimmed image-based lighting keeps the sun's shadows readable.
    return createPbrMaterial({ baseColorFactor: [colour[0], colour[1], colour[2], 1], metallicFactor: 0, roughnessFactor: roughness, environmentIntensity: 0.35 });
}

function box(engine: EngineContext, material: PbrMaterial, size: [number, number, number], position: [number, number, number]): Mesh {
    const mesh = createBox(engine, { width: size[0], height: size[1], depth: size[2] });
    mesh.material = material;
    mesh.receiveShadows = true;
    mesh.position.set(position[0], position[1], position[2]);
    return mesh;
}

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
    let disposed = false;
    const dispose = (): void => {
        if (disposed) {
            return;
        }
        disposed = true;
        window.removeEventListener("resize", fitCanvas);
        detach?.();
        disposeScene(scene);
        disposeEngine(engine);
    };
    window.addEventListener("pagehide", dispose, { once: true });
    import.meta.hot?.dispose(dispose);
    try {
        // The environment lights the PBR surfaces and, through its harmonics, the fog; the sky stays the clear colour.
        await loadEnvironment(scene, ENVIRONMENT_URL, { skipSkybox: true, skipGround: true, brdfUrl: "/brdf-lut.png" });
        if (disposed) {
            return;
        }
        scene.clearColor = { r: 0.12, g: 0.16, b: 0.24, a: 1 };
        const camera = createArcRotateCamera(-Math.PI / 2, 1.52, 36, { x: 0, y: 4.5, z: 22 });
        camera.nearPlane = 0.1;
        camera.farPlane = 1000;
        scene.camera = camera;
        detach = attachControl(camera, canvas, scene);

        // Sun ahead, above and to the right: the pergola's slats, aligned with the view, cut rays streaming toward the viewer.
        const sun = createDirectionalLight([-0.4, -0.6, -0.69], 2.4);
        sun.diffuse = [1, 0.9, 0.75];
        addToScene(scene, sun);
        // The orthographic shadow projection starts at the light position: place it upstream of the colonnade.
        sun.position.set(-100 * sun.direction.x, 5 - 100 * sun.direction.y, 30 - 100 * sun.direction.z);
        sun.shadowGenerator = createPcfDirectionalShadowGenerator(engine, sun, { mapSize: 2048 });

        const ground = createGround(engine, { width: 1200, height: 1200 });
        ground.material = stone([0.36, 0.34, 0.3], 0.95);
        ground.receiveShadows = true;
        const column = stone([0.72, 0.66, 0.56], 0.8);
        const beam = stone([0.46, 0.36, 0.28], 0.7);
        const casters: Mesh[] = [];
        for (let z = 0; z <= 60; z += 5) {
            casters.push(box(engine, column, [1.1, 10, 1.1], [-6, 5, z]), box(engine, column, [1.1, 10, 1.1], [6, 5, z]));
        }
        for (let x = -5.25; x <= 5.25; x += 1.5) {
            casters.push(box(engine, beam, [0.5, 0.4, 52], [x, 10.2, 26]));
        }
        // Monoliths beyond the 60 m fog volume: only the far field fogs them. They cast no shadow, which keeps the
        // shadow map fitted to the colonnade.
        const monoliths: Mesh[] = [];
        for (const [x, z, height] of [
            [-14, 95, 26],
            [16, 150, 40],
            [-30, 220, 55],
            [24, 320, 70],
        ] as const) {
            monoliths.push(box(engine, column, [8, height, 8], [x, height / 2, z]));
        }
        for (const mesh of [ground, ...casters, ...monoliths]) {
            addToScene(scene, mesh);
        }
        setShadowTaskCasterMeshes(sun.shadowGenerator, casters);

        const fog = enableVolumetricFog(scene, engine, {
            density: 0.024,
            maxDensity: 0.3,
            height: 0,
            heightFalloff: 0.08,
            albedo: [1, 1, 1],
            ambientRadiance: [0, 0, 0],
            densitySource: { shader: BANK_WGSL },
            sun,
            sunRadianceScale: 1.5,
            anisotropy: 0.55,
            maxDistance: MAX_DISTANCE,
            tileSize: 8,
            depthSlices: 128,
            rayDistanceSampling: true,
            temporalReprojection: true,
            temporalHistoryWeight: 6 / 7,
        });
        // Medium terms after the sun selection, self-shadowing before registration, far field before any transparency.
        enableVolumetricFogColorField(fog, { shader: COLOR_WGSL });
        enableVolumetricFogSelfShadowing(fog, { resolution: 64, extent: 50, surfaces: true });
        enableVolumetricFogEnvironmentAmbient(fog, { intensity: 0.12 });
        enableVolumetricFogFarField(fog, { maxOpacity: 0.85 });
        enableVolumetricFogEmissionField(fog, { shader: EMISSION_WGSL });

        await registerSceneWithShadowSupport(scene);
        await startEngine(engine);
        await waitForGpuIdle(engine);
        if (disposed) {
            return;
        }
        canvas.dataset.meshCount = String(casters.length + monoliths.length + 1);
        canvas.dataset.fogFeatures = "density-source,color-field,self-shadow-surfaces,environment-ambient,far-field,emission";
        canvas.dataset.volumeSize = `${Math.ceil(canvas.width / fog.tileSize)}x${Math.ceil(canvas.height / fog.tileSize)}x${fog.depthSlices}`;
        canvas.dataset.maxDistance = String(fog.maxDistance);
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
