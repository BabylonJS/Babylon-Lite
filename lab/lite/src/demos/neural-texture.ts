import {
    acquireTexture,
    addMeshesToTask,
    addTask,
    addToScene,
    attachControl,
    createDefaultCamera,
    createEffectRenderTask,
    createEffectWrapper,
    createEngineWithFeatures,
    createRenderTarget,
    createRenderTask,
    createSceneContext,
    createSurfaceRenderTargetTexture,
    disposeEffectWrapper,
    disposeRenderTargetTexture,
    disposeScene,
    getContainerMeshes,
    getRenderTaskGpuTimings,
    isComputeF16Supported,
    loadEnvironment,
    loadGltf,
    onBeforeRender,
    onRenderTargetTextureResize,
    pauseAnimation,
    readTexturePixelsRGBA8,
    registerScene,
    releaseTexture,
    setEffectTexture,
    setEffectUniforms,
    setGltfNeuralTextureOptions,
    setRenderTaskGpuTimingEnabled,
    startEngine,
} from "babylon-lite";
import type { ArcRotateCamera, EffectWrapper, PbrMaterialProps, RenderTargetTextureResult, SceneContext, Texture2D } from "babylon-lite";
import { NEURAL_ASSETS, NEURAL_MODES } from "./neural-texture-assets.js";
import type { NeuralDemoMode, NeuralView } from "./neural-texture-assets.js";
import { compareNeuralImages, NEURAL_COMPARISON_WGSL } from "./neural-texture-comparison.js";
import { demoAssetUrl } from "./demo-asset-url.js";

function element<T extends HTMLElement>(id: string): T {
    const result = document.getElementById(id);
    if (!result) {
        throw new Error(`Missing neural comparison control ${id}`);
    }
    return result as T;
}

function choice<const T extends string>(value: string | null, values: readonly T[], fallback: T): T {
    return values.find((item) => item === value) ?? fallback;
}

interface DemoScene {
    scene: SceneContext;
    assetName: string;
    camera: ArcRotateCamera;
    overview: NeuralView;
    effect: EffectWrapper;
    reference: RenderTargetTextureResult;
    test: RenderTargetTextureResult;
    detach: () => void;
    loadMs: number;
    referenceMs?: number;
    firstRenderMs: number;
    normalization: number;
    statistics: string;
}

function materialTextures(materials: ReadonlySet<unknown>): Set<Texture2D> {
    const textures = new Set<Texture2D>();
    const pluginTextures: Texture2D[] = [];
    for (const material of materials) {
        const pbr = material as PbrMaterialProps;
        for (const texture of [pbr.baseColorTexture, pbr.normalTexture, pbr.ormTexture, pbr.occlusionTexture, pbr.emissiveTexture, pbr.specGlossTexture]) {
            if (texture) {
                textures.add(texture);
            }
        }
        for (const plugin of pbr.plugins ?? []) {
            if (plugin.isEnabled !== false) {
                plugin.getActiveTextures?.(pluginTextures);
            }
        }
    }
    for (const texture of pluginTextures) {
        textures.add(texture);
    }
    return textures;
}

async function main(): Promise<void> {
    const canvas = element<HTMLCanvasElement>("renderCanvas");
    const status = element("ntStatus");
    const asset = element<HTMLSelectElement>("ntAsset");
    const viewpoint = element<HTMLSelectElement>("ntView");
    const mode = element<HTMLSelectElement>("ntMode");
    const filter = element<HTMLSelectElement>("ntFilter");
    const weights = element<HTMLSelectElement>("ntWeights");
    const precision = element<HTMLSelectElement>("ntPrecision");
    const compare = element<HTMLInputElement>("ntCompare");
    const comparisonView = element<HTMLSelectElement>("ntCompareView");
    const params = new URLSearchParams(location.search);
    for (const [name, definition] of Object.entries(NEURAL_ASSETS)) {
        asset.add(new Option(definition.label, name));
    }
    for (const [name, label] of Object.entries(NEURAL_MODES)) {
        mode.add(new Option(label, name));
    }
    asset.value = choice(params.get("asset"), Object.keys(NEURAL_ASSETS), "haunted_house");
    mode.value = choice(params.get("mode"), Object.keys(NEURAL_MODES), "loadtime");
    filter.value = choice(params.get("filter"), ["bilinear", "nearest", "trilinear", "stochastic"], "bilinear");
    weights.value = choice(params.get("weights"), ["texture", "uniform"], "texture");
    precision.value = choice(params.get("precision"), ["f32", "f16"], "f32");
    compare.checked = params.get("compare") === "1" || params.get("compare") === "true";
    comparisonView.value = params.get("compareView") === "split" ? "split" : "diff";
    const fillViews = (selected = 0): void => {
        viewpoint.replaceChildren(new Option("Overview", "0"));
        NEURAL_ASSETS[asset.value]!.views.forEach((view, index) => viewpoint.add(new Option(view.name, String(index + 1))));
        viewpoint.value = String(selected >= 0 && selected <= NEURAL_ASSETS[asset.value]!.views.length ? selected : 0);
    };
    fillViews(Number(params.get("view")) || 0);
    const f16 = await isComputeF16Supported();
    const engine = await createEngineWithFeatures(canvas, {
        msaaSamples: 4,
        maxDevicePixelRatio: 1,
        requiredFeatures: f16 ? ["shader-f16"] : [],
    });
    const f16Option = Array.from(precision.options).find((option) => option.value === "f16")!;
    f16Option.disabled = !f16;
    if (!f16 && precision.value === "f16") {
        throw new Error("This adapter does not support shader-f16; use ?precision=f32.");
    }
    await setRenderTaskGpuTimingEnabled(engine, true);
    const withSlash = (value: string): string => (value.endsWith("/") ? value : `${value}/`);
    const neuralBase = withSlash(params.get("neuralBase") ?? "https://assets.babylonjs.com/meshes/NeuralTexture/");
    const originalBase = withSlash(params.get("originalBase") ?? "https://assets.babylonjs.com/meshes/");
    const tail = params.get("neural") ?? "neural";
    const neuralTail = tail === "neural" || tail.startsWith("neural_") ? tail : `neural_${tail}`;
    const url = (name: string, sampling: NeuralDemoMode): string =>
        sampling === "original" ? `${originalBase}${name}.glb` : `${neuralBase}${name}_${sampling === "ktx" ? "ktx" : neuralTail}.glb`;
    const frames = async (): Promise<void> => {
        for (let index = 0; index < 3; index++) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
    };
    let current: DemoScene | null = null;
    let started = false;
    let pending = 0;
    let running: Promise<void> | null = null;
    let frameSum = 0;
    let frameCount = 0;
    let frameMs = 0;
    const uniforms = new Float32Array(4);
    const report = (error: unknown): void => {
        console.error(error);
        status.textContent = `Error: ${error instanceof Error ? error.message : String(error)}`;
        status.style.color = "#f88";
        status.dataset.state = "error";
    };
    const updatePresentation = (): void => {
        comparisonView.disabled = !compare.checked;
        for (const control of [filter, weights, precision]) {
            control.disabled = mode.value !== "runtime";
        }
        if (current) {
            uniforms[0] = !compare.checked ? 0 : comparisonView.value === "split" ? 2 : 1;
            uniforms[1] = current.normalization;
            setEffectUniforms(current.effect, uniforms);
        }
    };
    const applyView = (): void => {
        if (!current) {
            return;
        }
        const view = NEURAL_ASSETS[current.assetName]!.views[Number(viewpoint.value) - 1] ?? current.overview;
        const camera = current.camera;
        camera.inertialAlphaOffset = camera.inertialBetaOffset = camera.inertialRadiusOffset = camera.inertialPanningX = camera.inertialPanningY = 0;
        camera.target.x = view.target[0];
        camera.target.y = view.target[1];
        camera.target.z = view.target[2];
        camera.alpha = view.alpha;
        camera.beta = view.beta;
        camera.radius = view.radius;
        camera.nearPlane = view.radius * 0.01;
        camera.farPlane = view.radius * 100;
        camera.panningSensibility = 1000 / Math.max(view.radius, 0.001);
        camera.wheelPrecision = 100 / view.radius;
    };
    const renderStatistics = (): void => {
        if (!current) {
            return;
        }
        const materials = new Set(current.scene.meshes.map((mesh) => mesh.material));
        const textures = materialTextures(materials);
        element("ntStats").textContent = [
            `load: test ${current.loadMs.toFixed(0)} ms${current.referenceMs === undefined ? "" : `, ref ${current.referenceMs.toFixed(0)} ms`}, first render +${current.firstRenderMs.toFixed(0)} ms`,
            ...(current.statistics ? [current.statistics] : []),
            `meshes ${current.scene.meshes.length}  materials ${materials.size}  textures ${textures.size}`,
        ].join("\n");
    };
    const refreshStats = async (): Promise<void> => {
        if (!current || !compare.checked) {
            return;
        }
        await frames();
        const [reference, test] = await Promise.all([readTexturePixelsRGBA8(engine, current.reference.texture), readTexturePixelsRGBA8(engine, current.test.texture)]);
        const result = compareNeuralImages(reference.pixels, test.pixels);
        current.normalization = result.normalization;
        current.statistics = result.text;
        updatePresentation();
    };
    const rebuild = async (): Promise<void> => {
        const time = performance.now();
        const assetName = asset.value;
        const testMode = mode.value as NeuralDemoMode;
        const comparing = compare.checked;
        const superseded = () => Boolean(pending & 1);
        if (current) {
            current.detach();
            disposeScene(current.scene);
            disposeEffectWrapper(current.effect);
            current = null;
        }
        status.textContent = `Loading ${NEURAL_MODES[testMode]}: ${assetName} ...`;
        status.style.color = "#9cf";
        status.dataset.state = "loading";
        const scene = createSceneContext(engine, { defaultRenderTask: false });
        scene.clearColor = { r: 0.12, g: 0.12, b: 0.12, a: 1 };
        let effect: EffectWrapper | undefined;
        let detach: (() => void) | undefined;
        const targets: RenderTargetTextureResult[] = [];
        const retained = new Set<Texture2D>();
        const attachAsset = (container: Awaited<ReturnType<typeof loadGltf>>) => {
            addToScene(scene, container);
            const meshes = getContainerMeshes(container);
            for (const texture of materialTextures(new Set(meshes.map((mesh) => mesh.material)))) {
                if (!retained.has(texture)) {
                    // Until the scene is built, no renderable owns these glTF textures.
                    acquireTexture(texture);
                    retained.add(texture);
                }
            }
            for (const group of container.animationGroups ?? []) {
                pauseAnimation(group);
            }
            return meshes;
        };
        try {
            setGltfNeuralTextureOptions(engine, {
                decodeInShader: testMode === "runtime",
                runtimeFilter: choice(filter.value, ["bilinear", "nearest", "trilinear", "stochastic"], "bilinear"),
                runtimeWeights: choice(weights.value, ["texture", "uniform"], "texture"),
                runtimePrecision: choice(precision.value, ["f32", "f16"], "f32"),
                bakeMips: choice(params.get("bakeMips"), ["generate", "neural"], "generate"),
                lodBias: Number(params.get("lodBias") ?? 0),
            });
            const testStart = performance.now();
            const testAsset = await loadGltf(engine, url(assetName, testMode));
            const loadMs = performance.now() - testStart;
            const testMeshes = attachAsset(testAsset);
            if (superseded()) {
                return;
            }
            let referenceMs: number | undefined;
            let referenceMeshes = testMeshes;
            if (comparing) {
                const refStart = performance.now();
                const referenceAsset = await loadGltf(engine, url(assetName, "original"));
                referenceMs = performance.now() - refStart;
                referenceMeshes = attachAsset(referenceAsset);
                if (superseded()) {
                    return;
                }
            }
            const camera = createDefaultCamera(scene);
            const overview: NeuralView = {
                name: "Overview",
                alpha: Math.PI / 2 + 0.5,
                beta: Math.PI / 2.3,
                radius: (camera.radius / 3 / Math.sin(camera.fov / 2)) * 1.05,
                target: [camera.target.x, camera.target.y, camera.target.z],
            };
            await loadEnvironment(scene, "https://assets.babylonjs.com/environments/environmentSpecular.env", {
                brdfUrl: demoAssetUrl("./brdf-lut.png", import.meta.url),
                skipSkybox: true,
                skipGround: true,
            });
            if (superseded()) {
                return;
            }
            scene.imageProcessing = { exposure: 1, contrast: 1, toneMappingEnabled: false };
            const target = (name: string): RenderTargetTextureResult => {
                const result = createSurfaceRenderTargetTexture(engine, { lbl: name, format: "rgba8unorm", samples: 1, size: engine });
                targets.push(result);
                return result;
            };
            const reference = target("neural-reference");
            const test = target("neural-test");
            const render = (name: string, resolve: RenderTargetTextureResult) =>
                createRenderTask(
                    {
                        name,
                        rt: createRenderTarget({ lbl: name, format: "rgba8unorm", dFormat: "depth24plus-stencil8", samples: 4, size: engine }),
                        rst: resolve.rt,
                        clr: true,
                        clrColor: scene.clearColor,
                        autoMirror: false,
                    },
                    engine,
                    scene
                );
            const referenceTask = render("reference", reference);
            const testTask = render("test", test);
            referenceTask.enabled = comparing;
            addMeshesToTask(referenceTask, referenceMeshes);
            addMeshesToTask(testTask, testMeshes);
            addTask(scene, referenceTask);
            addTask(scene, testTask);
            effect = createEffectWrapper(engine, {
                name: "neural-comparison",
                fragmentWGSL: NEURAL_COMPARISON_WGSL,
                bindings: [
                    { binding: 0, name: "reference", kind: "texture" },
                    { binding: 1, name: "test", kind: "texture" },
                    { binding: 2, kind: "sampler", textureBinding: "test" },
                    { binding: 3, kind: "uniform", uniformByteLength: 16 },
                ],
            });
            const bind = (): void => {
                setEffectTexture(effect!, "reference", reference.texture);
                setEffectTexture(effect!, "test", test.texture);
            };
            bind();
            onRenderTargetTextureResize(reference, bind);
            onRenderTargetTextureResize(test, bind);
            addTask(scene, createEffectRenderTask({ name: "comparison", effect, target: engine.scRT }, engine, scene));
            onBeforeRender(scene, (deltaMs) => {
                frameSum += deltaMs;
                frameCount++;
                if (frameSum >= 500) {
                    frameMs = frameSum / frameCount;
                    frameSum = frameCount = 0;
                }
            });
            status.textContent = "Compiling shaders ...";
            await registerScene(scene);
            if (superseded()) {
                return;
            }
            const next: DemoScene = (current = {
                scene,
                assetName,
                camera,
                overview,
                effect,
                reference,
                test,
                loadMs,
                referenceMs,
                firstRenderMs: 0,
                normalization: 0.01,
                statistics: "",
                detach: (detach = attachControl(camera, canvas, scene)),
            });
            try {
                applyView();
                updatePresentation();
                if (!started) {
                    await startEngine(engine);
                    started = true;
                }
                await frames();
                next.firstRenderMs = performance.now() - time;
            } catch (error) {
                current = null;
                throw error;
            }
        } finally {
            if (!current) {
                detach?.();
                disposeScene(scene);
                if (effect) {
                    disposeEffectWrapper(effect);
                }
                targets.forEach(disposeRenderTargetTexture);
            }
            retained.forEach(releaseTexture);
        }
    };
    const request = (flags: number): Promise<void> => {
        pending |= flags;
        running ??= (async () => {
            try {
                while (pending) {
                    const work = pending;
                    pending = 0;
                    try {
                        if (work & 1) {
                            await rebuild();
                        } else if (work & 2) {
                            applyView();
                        }
                        if (pending & 1) {
                            continue;
                        }
                        await refreshStats();
                        renderStatistics();
                        if (current && !(pending & 1)) {
                            status.textContent = "Ready";
                            status.dataset.state = "ready";
                        }
                    } catch (error) {
                        if (pending & 1) {
                            console.error(error);
                        } else {
                            report(error);
                        }
                    }
                }
            } finally {
                running = null;
            }
        })();
        return running;
    };
    asset.addEventListener("change", () => {
        fillViews();
        void request(1);
    });
    for (const control of [mode, filter, weights, precision, compare]) {
        control.addEventListener("change", () => {
            void request(1);
        });
    }
    viewpoint.addEventListener("change", () => {
        void request(2);
    });
    comparisonView.addEventListener("change", updatePresentation);
    let statsTimer = 0;
    const scheduleStats = (): void => {
        window.clearTimeout(statsTimer);
        statsTimer = window.setTimeout(() => {
            void request(4);
        }, 600);
    };
    canvas.addEventListener("pointerup", scheduleStats);
    canvas.addEventListener("wheel", scheduleStats, { passive: true });
    window.addEventListener("resize", scheduleStats);
    window.setInterval(() => {
        const timings = getRenderTaskGpuTimings(engine);
        element("ntPerf").textContent =
            `GPU ${timings.status === "available" ? `${timings.totalDurationMs.toFixed(2)} ms` : timings.status} | frame ${frameMs ? `${frameMs.toFixed(1)} ms` : "-"}`;
    }, 500);
    await request(1);
}

void main().catch((error: unknown) => {
    console.error(error);
    const status = element("ntStatus");
    status.textContent = `Error: ${error instanceof Error ? error.message : String(error)}`;
    status.dataset.state = "error";
    status.style.color = "#f88";
});
