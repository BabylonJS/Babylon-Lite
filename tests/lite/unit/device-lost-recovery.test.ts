import { describe, expect, it, vi } from "vitest";

import { _enableDeviceLostRecovery, markNextDeviceLossForRecovery } from "../../../packages/babylon-lite/src/engine/device-lost-recovery.js";
import type { DeviceLostRecoveryState } from "../../../packages/babylon-lite/src/engine/device-lost-recovery.js";
import { runDeviceLostRecovery } from "../../../packages/babylon-lite/src/engine/device-lost-recovery-run.js";
import { enableDeviceLostSceneRecovery } from "../../../packages/babylon-lite/src/engine/device-lost-scene-recovery.js";
import { enableDeviceLostSpriteRecovery } from "../../../packages/babylon-lite/src/engine/device-lost-sprite-recovery.js";
import { enableDeviceLostTextRecovery } from "../../../packages/babylon-lite/src/engine/device-lost-text-recovery.js";
import type { EngineContext, RenderingContext } from "../../../packages/babylon-lite/src/engine/engine.js";
import type { SurfaceContext } from "../../../packages/babylon-lite/src/engine/surface.js";
import { buildSampledPbrTextures } from "../../../packages/babylon-lite/src/loader-gltf/gltf-sampler-desc.js";
import { makeSamplerFor } from "../../../packages/babylon-lite/src/loader-gltf/gltf-sampler-desc.js";
import type { GltfMaterialData } from "../../../packages/babylon-lite/src/loader-gltf/gltf-material.js";
import type { Mesh } from "../../../packages/babylon-lite/src/mesh/mesh.js";
import { acquireTexture, releaseTexture, _isTextureReleased } from "../../../packages/babylon-lite/src/resource/gpu-pool.js";
import type { Texture2D, Texture2DOptions } from "../../../packages/babylon-lite/src/texture/texture-2d.js";
import { cloneTexture2D } from "../../../packages/babylon-lite/src/texture/texture-2d.js";
import { rebuildTexture2D } from "../../../packages/babylon-lite/src/texture/texture-recovery.js";
import { createTexture2DFromPixels } from "../../../packages/babylon-lite/src/texture/pixels-texture.js";
import { appendSpriteAtlasFrames, createSpriteAtlasFromFrames } from "../../../packages/babylon-lite/src/sprite/shared/sprite-atlas-packer.js";
import { updateTextureRegion } from "../../../packages/babylon-lite/src/texture/texture-region.js";
import { createStorageBuffer, type StorageBuffer } from "../../../packages/babylon-lite/src/resource/storage-buffer.js";
import { buildGroundRenderable } from "../../../packages/babylon-lite/src/material/pbr/background-ground.js";
import { buildSolidSkyboxRenderable } from "../../../packages/babylon-lite/src/material/pbr/background-solid-skybox.js";
import { buildHdrSkyboxRenderable } from "../../../packages/babylon-lite/src/material/pbr/background-hdr-skybox.js";
import { buildDdsSkyboxRenderable } from "../../../packages/babylon-lite/src/material/pbr/background-dds-skybox.js";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core.js";
import type { EnvironmentTextures } from "../../../packages/babylon-lite/src/loader-env/load-env.js";

function context(kind: string): RenderingContext {
    return {
        _kind: kind,
        _drawCallsPre: 0,
        clearColor: { r: 0, g: 0, b: 0, a: 1 },
        _update(): void {
            return;
        },
        _record(): number {
            return 0;
        },
    };
}

function engineWith(...contexts: RenderingContext[]): EngineContext {
    return {
        surfaces: [{ _renderingContexts: contexts } as unknown as SurfaceContext],
        device: {},
    } as unknown as EngineContext;
}

describe("device-lost background capture opt-in", () => {
    function backgroundEngine(): EngineContext {
        return {
            _device: {
                features: new Set<GPUFeatureName>(),
                lost: new Promise<GPUDeviceLostInfo>(() => undefined),
                createBuffer: (descriptor: GPUBufferDescriptor) => ({
                    getMappedRange: () => new ArrayBuffer(Number(descriptor.size)),
                    unmap: vi.fn(),
                }),
                createTexture: () => ({ createView: () => ({}) }),
                createSampler: () => ({}),
                createBindGroupLayout: () => ({}),
                createBindGroup: () => ({}),
                queue: { writeTexture: vi.fn(), writeBuffer: vi.fn() },
            },
        } as unknown as EngineContext;
    }

    const backgrounds = ["ground", "solid", "hdr", "dds"] as const;
    async function buildBackground(kind: (typeof backgrounds)[number], engine: EngineContext) {
        const origin: [number, number, number] = [1, 2, 3];
        const color: [number, number, number] = [0.2, 0.3, 0.4];
        const scene = {
            surface: { engine },
            clearColor: { r: 0, g: 0, b: 0, a: 1 },
            imageProcessing: { exposure: 0.8, contrast: 1.2 },
        } as unknown as SceneContext;
        const env = { specularCubeView: {}, cubeSampler: {} } as EnvironmentTextures;
        switch (kind) {
            case "ground":
                return buildGroundRenderable(engine, 10, origin, color, undefined, undefined, false);
            case "solid":
                return buildSolidSkyboxRenderable(scene, env, 10, origin, color);
            case "hdr":
                return buildHdrSkyboxRenderable(scene, env, 10, origin, color);
            case "dds":
                return buildDdsSkyboxRenderable(scene, 10, origin, color, "background.dds", false);
        }
    }

    async function withBackgroundFetch(run: () => Promise<void>): Promise<void> {
        const dds = new ArrayBuffer(128 + 6 * 8);
        const header = new Int32Array(dds, 0, 32);
        header[4] = header[3] = header[7] = 1;
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => ({ arrayBuffer: async () => dds }))
        );
        try {
            await run();
        } finally {
            vi.unstubAllGlobals();
        }
    }

    it.each(backgrounds)("does not allocate a %s rebuild closure without recovery", async (kind) => {
        await withBackgroundFetch(async () => {
            expect(await buildBackground(kind, backgroundEngine())).not.toHaveProperty("_rebuild");
        });
    });

    it.each(backgrounds)("does not capture %s for sprite-only recovery", async (kind) => {
        await withBackgroundFetch(async () => {
            const engine = backgroundEngine();
            const recovery = enableDeviceLostSpriteRecovery(engine);
            try {
                expect(await buildBackground(kind, engine)).not.toHaveProperty("_rebuild");
            } finally {
                recovery.disable();
            }
        });
    });

    it.each(backgrounds)("captures %s only while Scene recovery is enabled and supports repeated rebuilds", async (kind) => {
        await withBackgroundFetch(async () => {
            const engine = backgroundEngine();
            const recovery = enableDeviceLostSceneRecovery(engine);
            try {
                const renderable = await buildBackground(kind, engine);
                expect(renderable._rebuild).toBeTypeOf("function");
                const rebuilt = await renderable._rebuild!();
                expect(rebuilt).not.toBe(renderable);
                expect(rebuilt?._rebuild).toBeTypeOf("function");
                expect(await rebuilt!._rebuild!()).not.toBe(rebuilt);
                recovery.disable();
                expect(await buildBackground(kind, engine)).not.toHaveProperty("_rebuild");
            } finally {
                recovery.disable();
            }
        });
    });
});

describe("device-lost recovery context dispatch", () => {
    it("captures texture-compression-unaligned and requests it from the replacement device", async () => {
        const engine = engineWith();
        Object.assign(engine, {
            _device: {
                features: new Set<GPUFeatureName>(["texture-compression-unaligned" as GPUFeatureName]),
                lost: new Promise<GPUDeviceLostInfo>(() => undefined),
            },
            _animFrameId: 0,
            _renderFn: null,
            _retirements: null,
        });
        const recoveryRegistration = { _kind: "scene", _recover: vi.fn() };
        const recovery = _enableDeviceLostRecovery(engine, recoveryRegistration);
        const requestDevice = vi.fn(async () => {
            throw new Error("replacement request stopped");
        });
        vi.stubGlobal("navigator", {
            gpu: {
                requestAdapter: vi.fn(async () => ({
                    features: new Set<GPUFeatureName>(["texture-compression-unaligned" as GPUFeatureName]),
                    requestDevice,
                })),
            },
        });

        await expect(runDeviceLostRecovery(engine, engine._deviceLostRecovery!, [recoveryRegistration])).rejects.toThrow("replacement request stopped");

        expect(engine._deviceLostRecovery?._requiredFeatures).toEqual(["texture-compression-unaligned"]);
        expect(requestDevice).toHaveBeenCalledWith({
            requiredFeatures: ["texture-compression-unaligned"],
            requiredLimits: {},
        });
        vi.unstubAllGlobals();
        recovery.disable();
    });

    it("keeps a context recovery strategy enabled until every registration is disabled", () => {
        const enable = vi.fn();
        const disable = vi.fn();
        const engine = {
            _device: {
                features: new Set<GPUFeatureName>(),
                lost: new Promise<GPUDeviceLostInfo>(() => undefined),
            },
        } as unknown as EngineContext;
        const registration = {
            _kind: "scene",
            _recover: vi.fn(),
            _enable: enable,
            _disable: disable,
        };

        const first = _enableDeviceLostRecovery(engine, registration);
        const second = _enableDeviceLostRecovery(engine, registration);
        expect(enable).toHaveBeenCalledTimes(1);
        expect(markNextDeviceLossForRecovery(engine)).toBe(true);

        first.disable();
        expect(disable).not.toHaveBeenCalled();
        expect(markNextDeviceLossForRecovery(engine)).toBe(true);

        second.disable();
        expect(disable).toHaveBeenCalledTimes(1);
        expect(markNextDeviceLossForRecovery(engine)).toBe(false);
    });

    it("registers only requested handlers when unrelated context kinds are active", () => {
        const engine = engineWith(context("scene"), context("sprite-renderer"));
        Object.assign(engine, {
            _device: {
                features: new Set<GPUFeatureName>(),
                lost: new Promise<GPUDeviceLostInfo>(() => undefined),
            },
        });
        const scene = enableDeviceLostSceneRecovery(engine);

        expect(engine._deviceLostRecovery?._registrations.map((registration) => registration._kind)).toEqual(["scene"]);
        scene.disable();
    });

    it("does not remove another registration when its own entry is already absent", () => {
        const engine = {
            _device: {
                features: new Set<GPUFeatureName>(),
                lost: new Promise<GPUDeviceLostInfo>(() => undefined),
            },
        } as unknown as EngineContext;
        const sceneRegistration = { _kind: "scene", _recover: vi.fn() };
        const spriteRegistration = { _kind: "sprite-renderer", _recover: vi.fn() };
        const scene = _enableDeviceLostRecovery(engine, sceneRegistration);
        _enableDeviceLostRecovery(engine, spriteRegistration);
        engine._deviceLostRecovery!._registrations.splice(0, 1);

        scene.disable();

        expect(engine._deviceLostRecovery!._registrations).toEqual([spriteRegistration]);
    });

    it("keeps shared texture capture alive across repeated and cross-kind handles", () => {
        const engine = {
            _device: {
                features: new Set<GPUFeatureName>(),
                lost: new Promise<GPUDeviceLostInfo>(() => undefined),
            },
        } as unknown as EngineContext;

        const scene = enableDeviceLostSceneRecovery(engine);
        const sprite1 = enableDeviceLostSpriteRecovery(engine);
        const sprite2 = enableDeviceLostSpriteRecovery(engine);
        const text = enableDeviceLostTextRecovery(engine);
        expect(engine._dlr).toBeDefined();
        expect(engine._deviceLostRecovery?._registrations.map((registration) => registration._kind)).toEqual(["scene", "sprite-renderer", "sprite-renderer", "text-renderer"]);

        sprite1.disable();
        scene.disable();
        expect(engine._dlr).toBeDefined();

        sprite2.disable();
        expect(engine._dlr).toBeUndefined();
        text.disable();
        text.disable();
        expect(markNextDeviceLossForRecovery(engine)).toBe(false);
    });

    it("retains mesh geometry only while Scene recovery is enabled", () => {
        const engine = {
            _device: {
                features: new Set<GPUFeatureName>(),
                lost: new Promise<GPUDeviceLostInfo>(() => undefined),
            },
        } as unknown as EngineContext;
        const mesh = {} as Mesh;
        const indices = new Uint16Array([0, 1, 2]);
        const sprite = enableDeviceLostSpriteRecovery(engine);

        engine._dlr!.m(mesh, null, null, null, indices, "uint16");
        expect(mesh._cpuGpuIndices).toBeUndefined();

        const scene = enableDeviceLostSceneRecovery(engine);
        engine._dlr!.m(mesh, null, null, null, indices, "uint16");
        expect(mesh._cpuGpuIndices).toBe(indices);

        scene.disable();
        const replacement = new Uint16Array([2, 1, 0]);
        engine._dlr!.m(mesh, null, null, null, replacement, "uint16");
        expect(mesh._cpuGpuIndices).toBe(indices);
        sprite.disable();
    });

    it("captures URL texture options by value", () => {
        const engine = {
            _device: {
                features: new Set<GPUFeatureName>(),
                lost: new Promise<GPUDeviceLostInfo>(() => undefined),
            },
        } as unknown as EngineContext;
        const options: Texture2DOptions = { mipMaps: false };
        const texture = {} as Texture2D;
        const recovery = enableDeviceLostSceneRecovery(engine);

        engine._dlr!.u(texture, "texture.png", options);
        options.mipMaps = true;

        expect(texture._recoverySource).toEqual({ kind: "url", url: "texture.png", opts: { mipMaps: false } });
        recovery.disable();
    });

    it("restores the glTF sampler settings used before device loss", async () => {
        const samplerDescriptors: GPUSamplerDescriptor[] = [];
        const engine = {
            _device: {
                features: new Set<GPUFeatureName>(),
                lost: new Promise<GPUDeviceLostInfo>(() => undefined),
                createTexture: vi.fn(() => ({
                    createView: vi.fn(() => ({})),
                })),
                createSampler: vi.fn((descriptor: GPUSamplerDescriptor) => {
                    samplerDescriptors.push(descriptor);
                    return {};
                }),
                queue: {
                    writeTexture: vi.fn(),
                },
            },
        } as unknown as EngineContext;
        const texture = {} as Texture2D;
        const recovery = enableDeviceLostSceneRecovery(engine);

        engine._dlr!.b(texture, null, true, true, new Uint8Array([255, 255, 255, 255]));
        await rebuildTexture2D(engine, texture);

        expect(samplerDescriptors).toContainEqual({
            addressModeU: "repeat",
            addressModeV: "repeat",
            minFilter: "linear",
            magFilter: "linear",
            mipmapFilter: "linear",
            maxAnisotropy: 4,
        });
        recovery.disable();
    });

    it("preserves non-default glTF sampler settings through recovery", async () => {
        const samplerDescriptors: GPUSamplerDescriptor[] = [];
        const makeDevice = (): GPUDevice =>
            ({
                features: new Set<GPUFeatureName>(),
                lost: new Promise<GPUDeviceLostInfo>(() => undefined),
                createTexture: vi.fn(() => ({
                    createView: vi.fn(() => ({})),
                })),
                createSampler: vi.fn((descriptor: GPUSamplerDescriptor) => {
                    samplerDescriptors.push(descriptor);
                    return {};
                }),
                queue: {
                    writeTexture: vi.fn(),
                },
            }) as unknown as GPUDevice;
        const device = makeDevice();
        const engine = { _device: device } as unknown as EngineContext;
        const defaultSampler = {} as GPUSampler;
        const bitmap = {} as ImageBitmap;
        const texture = {
            texture: {} as GPUTexture,
            view: {} as GPUTextureView,
            sampler: defaultSampler,
            width: 1,
            height: 1,
        } as Texture2D;
        const textureInfo = { index: 0 };
        const material = {
            _rawMatDef: {
                pbrMetallicRoughness: {
                    baseColorTexture: textureInfo,
                    metallicRoughnessTexture: textureInfo,
                },
            },
            _baseColorImage: bitmap,
            _baseColorFactor: [1, 1, 1, 1],
            _metallicRoughnessImage: bitmap,
            _occlusionImage: bitmap,
            _normalImage: null,
            _emissiveImage: null,
            _roughnessFactor: 1,
            _metallicFactor: 1,
        } as unknown as GltfMaterialData;
        const recovery = enableDeviceLostSceneRecovery(engine);
        engine._dlr!.b(texture, null, true, true, new Uint8Array([255, 255, 255, 255]));
        const samplerFor = makeSamplerFor(
            engine,
            {
                textures: [{ sampler: 0 }],
                samplers: [{ wrapS: 33071, wrapT: 33648, magFilter: 9728, minFilter: 9728 }],
            },
            defaultSampler
        );
        const textures = buildSampledPbrTextures(engine, material, defaultSampler, vi.fn(), samplerFor, () => texture, undefined);

        samplerDescriptors.length = 0;
        engine._device = { ...device };
        await rebuildTexture2D(engine, textures.baseColorTexture!);

        expect(samplerDescriptors).toContainEqual({
            addressModeU: "clamp-to-edge",
            addressModeV: "mirror-repeat",
            minFilter: "nearest",
            magFilter: "nearest",
            mipmapFilter: "linear",
            lodMaxClamp: 0,
            maxAnisotropy: 1,
        });
        recovery.disable();
    });

    it("captures raw pixels and their options by value", () => {
        const engine = {
            _device: {
                features: new Set<GPUFeatureName>(),
                lost: new Promise<GPUDeviceLostInfo>(() => undefined),
            },
        } as unknown as EngineContext;
        const texture = { width: 1, height: 1 } as Texture2D;
        const data = new Uint8Array([1, 2, 3, 4]);
        const options = { srgb: true, minFilter: "nearest" as GPUFilterMode };
        const recovery = enableDeviceLostSpriteRecovery(engine);

        engine._dlr!.p(texture, data, options);
        data[0] = 9;
        options.minFilter = "linear";

        expect(texture._recoverySource).toMatchObject({
            kind: "pixels",
            data: new Uint8Array([1, 2, 3, 4]),
            options: { srgb: true, minFilter: "nearest" },
        });
        recovery.disable();
    });
});

describe("device-lost recovery unrecoverable context guard", () => {
    function recoverableEngine(...contexts: RenderingContext[]): EngineContext {
        const engine = engineWith(...contexts);
        Object.assign(engine, { _animFrameId: 0, _renderFn: null, _retirements: null });
        return engine;
    }

    const state = { _requiredFeatures: [] as GPUFeatureName[] } as unknown as DeviceLostRecoveryState;

    it("refuses to recover, without touching the GPU, when a registered context kind has no strategy", async () => {
        // Recovering around it would swap in a replacement device, report success, and leave the
        // text renderer drawing with buffers owned by the dead device — a use-after-free that kills
        // the whole browser renderer process a frame later instead of failing cleanly here.
        const engine = recoverableEngine(context("scene"), context("text-renderer"));
        const requestAdapter = vi.fn();
        vi.stubGlobal("navigator", { gpu: { requestAdapter } });

        await expect(runDeviceLostRecovery(engine, state, [{ _kind: "scene", _recover: vi.fn() }])).rejects.toThrow(/text-renderer/);

        expect(requestAdapter).not.toHaveBeenCalled();
        vi.unstubAllGlobals();
    });

    it("reports every abandoned kind, deduplicated and in a stable order", async () => {
        // Several contexts of the same abandoned kind are one problem, not many, and the order the
        // surfaces happen to be walked in must not change the message.
        const engine = recoverableEngine(context("sprite-renderer"), context("effect-renderer"), context("sprite-renderer"));
        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn() } });

        await expect(runDeviceLostRecovery(engine, state, [{ _kind: "text-renderer", _recover: vi.fn() }])).rejects.toThrow(/kind: effect-renderer, sprite-renderer\./);

        vi.unstubAllGlobals();
    });

    it("proceeds to reacquire a device once every registered context kind is covered", async () => {
        const engine = recoverableEngine(context("scene"), context("text-renderer"));
        const requestAdapter = vi.fn(async () => null);
        vi.stubGlobal("navigator", { gpu: { requestAdapter } });

        const registrations = [
            { _kind: "scene", _recover: vi.fn() },
            { _kind: "text-renderer", _recover: vi.fn() },
        ];
        await expect(runDeviceLostRecovery(engine, state, registrations)).rejects.toThrow(/adapter not available/);

        expect(requestAdapter).toHaveBeenCalledTimes(1);
        vi.unstubAllGlobals();
    });
});

describe("device-lost recovery unreferenced texture rebuild", () => {
    function device(): GPUDevice {
        return {
            features: new Set<GPUFeatureName>(),
            lost: new Promise<GPUDeviceLostInfo>(() => undefined),
            createTexture: vi.fn((descriptor: GPUTextureDescriptor) => {
                const size = descriptor.size as GPUExtent3DDict;
                return {
                    format: descriptor.format,
                    usage: descriptor.usage,
                    dimension: descriptor.dimension ?? "2d",
                    width: size.width,
                    height: size.height ?? 1,
                    depthOrArrayLayers: size.depthOrArrayLayers ?? 1,
                    sampleCount: descriptor.sampleCount ?? 1,
                    mipLevelCount: descriptor.mipLevelCount ?? 1,
                    createView: vi.fn((viewDescriptor?: GPUTextureViewDescriptor) => ({ viewDescriptor })),
                    destroy: vi.fn(),
                };
            }),
            createSampler: vi.fn(() => ({})),
            queue: { writeTexture: vi.fn(), copyExternalImageToTexture: vi.fn() },
        } as unknown as GPUDevice;
    }

    function trackingEngine(): EngineContext {
        return {
            _device: device(),
            device: {},
            surfaces: [],
            _animFrameId: 0,
            _renderFn: null,
            _retirements: null,
        } as unknown as EngineContext;
    }

    it.each(["before", "during"] as const)("restores CPU-backed storage registered %s the replacement-device request", async (timing) => {
        const engine = trackingEngine();
        const createBuffer = (descriptor: GPUBufferDescriptor): GPUBuffer => {
            const bytes = new ArrayBuffer(Number(descriptor.size));
            return { getMappedRange: () => bytes, unmap: vi.fn(), destroy: vi.fn() } as unknown as GPUBuffer;
        };
        const limits = { maxBufferSize: 1024, maxStorageBufferBindingSize: 1024, maxStorageBuffersPerShaderStage: 8 };
        Object.assign(engine._device, { limits, createBuffer: vi.fn(createBuffer) });
        const replacement = device();
        Object.assign(replacement, { limits, createBuffer: vi.fn(createBuffer) });
        const recovery = enableDeviceLostSpriteRecovery(engine);
        let storage: StorageBuffer | undefined;
        const addStorage = (): void => {
            storage = createStorageBuffer(engine, new Uint32Array([7, 11]), "cpu-storage");
        };
        if (timing === "before") {
            addStorage();
        }
        const requestDevice = vi.fn(async () => {
            if (timing === "during") {
                addStorage();
            }
            return replacement;
        });
        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice })) } });
        try {
            await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, []);
            expect(replacement.createBuffer).toHaveBeenCalledOnce();
            expect(Array.from(new Uint32Array(storage!._buffer!.getMappedRange()))).toEqual([7, 11]);
            expect(requestDevice).toHaveBeenCalledWith({
                requiredFeatures: [],
                requiredLimits: timing === "before" ? limits : {},
            });
        } finally {
            vi.unstubAllGlobals();
            recovery.disable();
        }
    });

    /** Stands in for a texture from `createTexture2DFromPixels`, which takes an ownership reference
     *  on what it returns — recovery reads that reference to tell a live texture from a released
     *  one, so a fixture without it does not model a texture the application still owns. */
    function pixelsTexture(): Texture2D {
        const tex = { texture: { destroy: vi.fn() } as unknown as GPUTexture, view: {} as GPUTextureView, sampler: {} as GPUSampler, width: 1, height: 1 } as Texture2D;
        acquireTexture(tex);
        return tex;
    }

    it("tracks captured textures weakly so tracking never keeps an app texture alive", () => {
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const texture = pixelsTexture();

        engine._dlr!.p(texture, new Uint8Array([1, 2, 3, 4]), {});

        const tracked = Array.from(engine._deviceLostRecovery!._textures);
        expect(tracked).toHaveLength(1);
        expect(tracked[0]).toBeInstanceOf(WeakRef);
        expect(tracked[0]!.deref()).toBe(texture);
        recovery.disable();
    });

    it("rebuilds a recoverable texture that no registered rendering context references", async () => {
        // A sprite atlas page the app owns but has not drawn from yet is reachable from nothing the
        // per-kind recovery walks visit. Leaving it on the lost device turns the next writeTexture
        // into a use-after-free that kills the browser renderer process long after recovery
        // "succeeded", so recovery rebuilds every captured texture regardless of reachability.
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const texture = pixelsTexture();
        engine._dlr!.p(texture, new Uint8Array([1, 2, 3, 4]), {});
        const lost = texture.texture;

        const replacement = device();
        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });

        const order: string[] = [];
        const registrations = [
            {
                _kind: "sprite-renderer",
                _recover: vi.fn(() => {
                    order.push(`recover:${texture.texture === lost ? "stale" : "rebuilt"}`);
                }),
            },
        ];
        await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, registrations);

        expect(texture.texture).not.toBe(lost);
        expect(replacement.createTexture).toHaveBeenCalledTimes(1);
        // Textures are valid before any context handler runs, so handlers can bind them directly.
        expect(order).toEqual(["recover:rebuilt"]);
        vi.unstubAllGlobals();
        recovery.disable();
    });

    it("restores bytes appended after creation and keeps the wrapper identity the app holds", async () => {
        // LineLayout's shape: an atlas page is populated in bitmap mode, goes idle when the app
        // switches to outline (no Sprite2DLayer references it any more), survives a device loss,
        // and is bound again when the app switches back — so nothing referenced it at loss time
        // and reachability never found it. The app still holds the same wrapper and the same
        // frame indices into it, so the rebuild has to restore the appended glyph bytes into that
        // same object rather than hand back a replacement.
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const atlas = pixelsTexture();
        atlas.width = 2;
        atlas.height = 1;
        engine._dlr!.p(atlas, new Uint8Array([1, 1, 1, 1, 0, 0, 0, 0]), {});
        // A glyph appended after creation only ever reaches the CPU shadow through `w`.
        engine._dlr!.w(atlas, new Uint8Array([9, 9, 9, 9]), 1, 0, 1, 1);
        const lost = atlas.texture;

        const replacement = device();
        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });
        await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, [{ _kind: "sprite-renderer", _recover: vi.fn() }]);

        expect(atlas.texture).not.toBe(lost);
        const upload = vi.mocked(replacement.queue.writeTexture).mock.calls[0];
        expect(Array.from(upload![1] as Uint8Array)).toEqual([1, 1, 1, 1, 9, 9, 9, 9]);
        vi.unstubAllGlobals();
        recovery.disable();
    });

    it.each(["byte", "word", "data-view"] as const)("recovers strided regional pixel updates from a %s view", async (kind) => {
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const atlas = createTexture2DFromPixels(engine, new Uint8Array(48).fill(1), 4, 3);
        const lost = atlas.texture;
        const bytes = new Uint8Array(64).fill(255);
        bytes.set([7, 8, 9, 10], 8);
        bytes.set([11, 12, 13, 14], 20);
        const data = kind === "byte" ? new Uint8Array(bytes.buffer, 6, 24) : kind === "word" ? new Uint16Array(bytes.buffer, 6, 12) : new DataView(bytes.buffer, 6, 24);
        const region = { x: 2, y: 1, width: 1, height: 2, dataOffset: 2, bytesPerRow: 12 };
        const expected = new Uint8Array(48).fill(1);
        expected.set([7, 8, 9, 10], 24);
        expected.set([11, 12, 13, 14], 40);

        try {
            updateTextureRegion(engine, atlas, data, region);
            expect(atlas._recoverySource).toMatchObject({ kind: "pixels", data: expected });
            expect(() => updateTextureRegion(engine, atlas, new DataView(bytes.buffer, 6, 8), region)).toThrow(/cannot hold/);
            expect(engine._device.queue.writeTexture).toHaveBeenCalledTimes(2);
            expect(atlas._recoverySource).toMatchObject({ kind: "pixels", data: expected });
            bytes.fill(99);
            region.x = 0;
            region.dataOffset = 0;

            const replacement = device();
            vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });
            await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, [{ _kind: "sprite-renderer", _recover: vi.fn() }]);

            expect(atlas.texture).not.toBe(lost);
            expect(replacement.queue.writeTexture).toHaveBeenCalledTimes(1);
            const upload = vi.mocked(replacement.queue.writeTexture).mock.calls[0];
            expect(upload![1]).toEqual(expected);
            expect(upload![2]).toEqual({ bytesPerRow: 16, rowsPerImage: 3 });
        } finally {
            vi.unstubAllGlobals();
            recovery.disable();
            releaseTexture(atlas);
        }
    });

    it("keeps an empty atlas page upload- and copy-free until its first append, then restores the appended frame", async () => {
        // A 2048² empty glyph page used to allocate, upload and mirror 16 MB of zeros at startup.
        // WebGPU zero-initializes textures, so the page skips all three, and its recovery mirror is
        // only allocated when a frame is appended.
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const atlas = createSpriteAtlasFromFrames(engine, [], { capacityPx: [2, 2], paddingPx: 0 });
        const recover = async (): Promise<GPUDevice> => {
            const replacement = device();
            vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });
            await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, [{ _kind: "sprite-renderer", _recover: vi.fn() }]);
            return replacement;
        };

        try {
            expect(engine._device.queue.writeTexture).not.toHaveBeenCalled();
            expect(atlas.texture._recoverySource).toMatchObject({ kind: "pixels", data: null });

            const emptyReplacement = await recover();
            expect(emptyReplacement.createTexture).toHaveBeenCalledTimes(1);
            expect(emptyReplacement.queue.writeTexture).not.toHaveBeenCalled();
            const rebuilt = vi.mocked(emptyReplacement.createTexture).mock.results[0]!.value as GPUTexture;
            expect(atlas.texture.texture).toBe(rebuilt);

            appendSpriteAtlasFrames(engine, atlas, [{ pixels: new Uint8Array([9, 9, 9, 9]), width: 1, height: 1 }]);
            expect(emptyReplacement.queue.writeTexture).toHaveBeenCalledTimes(1);
            expect(vi.mocked(emptyReplacement.queue.writeTexture).mock.calls[0]![0].texture).toBe(rebuilt);
            const expected = new Uint8Array(16);
            expected.set([9, 9, 9, 9]);
            expect(atlas.texture._recoverySource).toMatchObject({ kind: "pixels", data: expected });

            const lost = atlas.texture.texture;
            const replacement = await recover();
            expect(atlas.texture.texture).not.toBe(lost);
            expect(replacement.queue.writeTexture).toHaveBeenCalledTimes(1);
            expect(vi.mocked(replacement.queue.writeTexture).mock.calls[0]![1]).toEqual(expected);
        } finally {
            vi.unstubAllGlobals();
            recovery.disable();
            releaseTexture(atlas.texture);
        }
    });

    it("does not capture regional uploads when recovery is disabled", () => {
        const engine = trackingEngine();
        const texture = createTexture2DFromPixels(engine, new Uint8Array(16), 2, 2);
        try {
            updateTextureRegion(engine, texture, new DataView(new ArrayBuffer(8), 2, 4), { x: 1, y: 1, width: 1, height: 1, bytesPerRow: 4 });
            expect(engine._dlr).toBeUndefined();
            expect(texture._recoverySource).toBeUndefined();
            expect(engine._device.queue.writeTexture).toHaveBeenCalledTimes(2);
        } finally {
            releaseTexture(texture);
        }
    });

    it("rebuilds each texture once per device even when a handler walks it again", async () => {
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const texture = pixelsTexture();
        engine._dlr!.p(texture, new Uint8Array([1, 2, 3, 4]), {});

        const replacement = device();
        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });
        await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, [{ _kind: "sprite-renderer", _recover: vi.fn() }]);

        const rebuilt = texture.texture;
        await rebuildTexture2D(engine, texture);

        expect(texture.texture).toBe(rebuilt);
        expect(replacement.createTexture).toHaveBeenCalledTimes(1);
        vi.unstubAllGlobals();
        recovery.disable();
    });

    it("carries the rebuilt texture across to a derived wrapper nothing references", async () => {
        // `cloneTexture2D` spreads the base, so the clone inherits `_recoverySource` but owns its
        // own `texture` field and never passes through the capture stamp. If it is outside every
        // registered context at loss time a reachability walk never finds it, and it survives
        // recovery still holding the lost device's texture — the same use-after-free, one hop
        // removed. Deriving a wrapper tracks it like any other captured texture.
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const base = pixelsTexture();
        engine._dlr!.p(base, new Uint8Array([1, 2, 3, 4]), {});
        const clone = cloneTexture2D(base, { uScale: 2 });
        const lost = clone.texture;
        expect(lost).toBe(base.texture);

        const replacement = device();
        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });
        await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, [{ _kind: "sprite-renderer", _recover: vi.fn() }]);

        expect(clone.texture).not.toBe(lost);
        // Sharing one upload is the whole point of cloning, so the clone adopts the base's
        // rebuilt texture rather than uploading a second copy of an identical image.
        expect(clone.texture).toBe(base.texture);
        expect(clone.view).toBe(base.view);
        expect(replacement.createTexture).toHaveBeenCalledTimes(1);
        expect(clone.uScale).toBe(2);
        vi.unstubAllGlobals();
        recovery.disable();
    });

    it("rebuilds a derived wrapper whose base was collected", async () => {
        // A clone does not keep its base alive, so an app can hold one long after the base wrapper
        // is gone. Reaching derived wrappers only by way of their base would strand the clone on
        // the lost device in exactly that case, so each one is tracked in its own right.
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const base = pixelsTexture();
        engine._dlr!.p(base, new Uint8Array([1, 2, 3, 4]), {});
        const clone = cloneTexture2D(base, { uScale: 2 });
        const lost = clone.texture;

        // Stands in for the base being collected: its weak entry is gone, the clone's is not.
        const tracked = engine._deviceLostRecovery!._textures;
        for (const ref of tracked) {
            if (ref.deref() === base) {
                tracked.delete(ref);
            }
        }
        expect(tracked.size).toBe(1);
        expect(tracked.values().next().value!.deref()).toBe(clone);

        const replacement = device();
        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });
        await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, [{ _kind: "sprite-renderer", _recover: vi.fn() }]);

        expect(clone.texture).not.toBe(lost);
        expect(replacement.createTexture).toHaveBeenCalledTimes(1);
        vi.unstubAllGlobals();
        recovery.disable();
    });

    it("gives a derived wrapper back its own sampler rather than the base's", async () => {
        // The glTF sampler path derives a wrapper that shares the base image but deliberately
        // carries a different wrap/filter sampler. Samplers belong to the device too, so that one
        // has to be rebuilt from its own captured descriptor — handing it the base's sampler would
        // silently change how the asset renders after a recovery.
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const base = pixelsTexture();
        engine._dlr!.p(base, new Uint8Array([1, 2, 3, 4]), {});
        const ownSampler = {} as GPUSampler;
        const ownDesc: GPUSamplerDescriptor = { addressModeU: "clamp-to-edge", addressModeV: "mirror-repeat" };
        engine._deviceLostRecovery!._samplerDescriptors.set(ownSampler, ownDesc);
        const derived = { ...base, sampler: ownSampler };
        engine._dlr!.d(base, derived);

        const replacement = device();
        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });
        await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, [{ _kind: "sprite-renderer", _recover: vi.fn() }]);

        expect(derived.texture).toBe(base.texture);
        expect(derived.sampler).not.toBe(ownSampler);
        expect(derived.sampler).not.toBe(base.sampler);
        expect(vi.mocked(replacement.createSampler).mock.calls.at(-1)?.[0]).toEqual(ownDesc);
        // Re-registered under the rebuilt sampler so a second loss can resolve it the same way.
        expect(engine._deviceLostRecovery!._samplerDescriptors.get(derived.sampler)).toBe(ownDesc);
        vi.unstubAllGlobals();
        recovery.disable();
    });

    it("uploads one texture when a handler walks a clone whose base was already rebuilt", async () => {
        // Rebuilding is keyed on the shared recovery source, not the wrapper, so a per-kind walk
        // reaching a clone after the tracked set rebuilt its base adopts that upload instead of
        // making a second identical one (and, for a url source, re-fetching it over the network).
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const base = pixelsTexture();
        engine._dlr!.p(base, new Uint8Array([1, 2, 3, 4]), {});
        const clone = cloneTexture2D(base, { uScale: 2 });

        const replacement = device();
        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });
        await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, [{ _kind: "sprite-renderer", _recover: vi.fn() }]);
        await rebuildTexture2D(engine, clone);

        expect(replacement.createTexture).toHaveBeenCalledTimes(1);
        expect(clone.texture).toBe(base.texture);
        vi.unstubAllGlobals();
        recovery.disable();
    });

    it("rebuilds a shared upload once and leaves every wrapper pointing at the same resources", async () => {
        // `cloneTexture2D` exists so several wrappers can share one upload under different UV
        // transforms. Recovery has to preserve that: rebuilding per wrapper would put N identical
        // images in VRAM and re-fetch url sources N times, and letting the wrappers drift onto
        // different textures, views or samplers would break the sharing the loader depends on.
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const base = pixelsTexture();
        engine._dlr!.p(base, new Uint8Array([1, 2, 3, 4]), {});
        const first = cloneTexture2D(base, { uScale: 2 });
        const second = cloneTexture2D(base, { vScale: 3 });

        const replacement = device();
        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });
        await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, [{ _kind: "sprite-renderer", _recover: vi.fn() }]);

        expect(replacement.createTexture).toHaveBeenCalledTimes(1);
        for (const clone of [first, second]) {
            expect(clone.texture).toBe(base.texture);
            expect(clone.view).toBe(base.view);
            expect(clone.sampler).toBe(base.sampler);
        }
        expect(first.uScale).toBe(2);
        expect(second.vScale).toBe(3);
        vi.unstubAllGlobals();
        recovery.disable();
    });

    // A destroyed texture is one the application has said it is done with. Rebuilding it would
    // allocate a replacement and hand a live texture back to a disposed wrapper — and for the kinds
    // recovery re-owns, take a reference nothing will ever release. Every recoverable kind can
    // reach that state: `releaseTexture` is public API, and its first call destroys a texture whose
    // creator took no reference of its own, which is how `solid` and glTF-uploaded textures start.
    const recoverableKinds: ReadonlyArray<readonly [string, boolean, (engine: EngineContext, tex: Texture2D) => void]> = [
        ["url", true, (engine, tex) => engine._dlr!.u(tex, "atlas.png", { mipMaps: false })],
        ["raw-pixel", true, (engine, tex) => engine._dlr!.p(tex, new Uint8Array([1, 2, 3, 4]), {})],
        ["render-target", true, (engine, tex) => engine._dlr!.r(tex, 1, 1, "rgba8unorm", {})],
        [
            "dynamic",
            true,
            (engine, tex) =>
                engine._dlr!.t(tex, {
                    kind: "dynamic",
                    width: 1,
                    height: 1,
                    format: "rgba8unorm",
                    levels: 1,
                    samplerDesc: {},
                    source: null,
                    flipY: true,
                    premultipliedAlpha: false,
                }),
        ],
        ["solid", false, (engine, tex) => engine._dlr!.s(tex, 1, 0, 0, 1)],
        ["bitmap", false, (engine, tex) => engine._dlr!.b(tex, null, false, false, new Uint8Array([1, 2, 3, 4]))],
    ];

    /** A texture as its creator hands it out: `owned` kinds arrive with the creator's reference
     *  already taken, the rest with no owner at all. */
    function sourceTexture(owned: boolean): Texture2D {
        const tex = { texture: { destroy: vi.fn() } as unknown as GPUTexture, view: {} as GPUTextureView, sampler: {} as GPUSampler, width: 1, height: 1 } as Texture2D;
        if (owned) {
            acquireTexture(tex);
        }
        return tex;
    }

    /** A device whose loss the test triggers, so recovery is driven through the real `arm`
     *  coordinator instead of by calling `runDeviceLostRecovery` directly. */
    function losableDevice(): { gpu: GPUDevice; lose: () => void } {
        let lose!: () => void;
        const lost = new Promise<GPUDeviceLostInfo>((resolve) => (lose = () => resolve({ reason: "unknown", message: "" } as GPUDeviceLostInfo)));
        return { gpu: { ...(device() as unknown as object), lost } as unknown as GPUDevice, lose };
    }

    async function recoverWithoutRebuilding(engine: EngineContext): Promise<GPUDevice> {
        const replacement = device();
        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });
        await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, [{ _kind: "sprite-renderer", _recover: vi.fn() }]);
        vi.unstubAllGlobals();
        return replacement;
    }

    it("carries only the ownership recovery does not re-establish itself", async () => {
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const texture = sourceTexture(true); // the creator's reference
        acquireTexture(texture); // a renderable's bind group
        engine._dlr!.p(texture, new Uint8Array([1, 2, 3, 4]), {});

        const replacement = device();
        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });
        await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, [
            {
                _kind: "sprite-renderer",
                // Models `rebuildSceneGpu`: the mesh's queued texture release is discarded and the
                // bind group rebuild re-acquires, so recovery restores this reference by itself.
                _recover: () => void acquireTexture(texture),
            },
        ]);
        vi.unstubAllGlobals();

        const rebuilt = texture.texture as unknown as { destroy: ReturnType<typeof vi.fn> };
        // Final disposal: the scene releases the renderable's reference, the application the
        // creator's. Carrying the pre-loss count on top of the handler's re-acquire would leave one
        // reference nothing can ever release, so neither call would destroy the texture.
        expect(releaseTexture(texture)).toBe(false);
        expect(releaseTexture(texture)).toBe(true);
        expect(rebuilt.destroy).toHaveBeenCalledTimes(1);
        // And detection still works afterwards, so a later loss skips the rebuild.
        expect(_isTextureReleased(texture)).toBe(true);
        recovery.disable();
    });

    it("settles only its own engine's textures when two recoveries interleave", async () => {
        // A lost GPU process loses every device on the page at once, so engines recover
        // concurrently and their async rebuilds overlap. Engine A parks inside its handlers while
        // engine B runs its whole recovery: B must not settle A's textures, whose handlers have not
        // re-acquired yet, or A is restored to its full pre-loss count and then acquired on top of
        // that — one reference nothing can ever release.
        const engineA = trackingEngine();
        const engineB = trackingEngine();
        const recoveryA = enableDeviceLostSpriteRecovery(engineA);
        const recoveryB = enableDeviceLostSpriteRecovery(engineB);
        const textureA = sourceTexture(true); // the creator's reference
        acquireTexture(textureA); // a renderable's bind group
        engineA._dlr!.p(textureA, new Uint8Array([1, 2, 3, 4]), {});
        const textureB = sourceTexture(true);
        acquireTexture(textureB);
        engineB._dlr!.p(textureB, new Uint8Array([1, 2, 3, 4]), {});

        let enteredHandlersA!: () => void;
        const inHandlersA = new Promise<void>((resolve) => (enteredHandlersA = resolve));
        let resumeA!: () => void;
        const parkedA = new Promise<void>((resolve) => (resumeA = resolve));

        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => device()) })) } });
        const recoverA = runDeviceLostRecovery(engineA, engineA._deviceLostRecovery!, [
            {
                _kind: "sprite-renderer",
                _recover: async () => {
                    enteredHandlersA();
                    await parkedA;
                    acquireTexture(textureA);
                },
            },
        ]);
        // A is now past its rebuild and inside its handlers, ownership queued but not yet settled.
        await inHandlersA;
        await runDeviceLostRecovery(engineB, engineB._deviceLostRecovery!, [{ _kind: "sprite-renderer", _recover: () => void acquireTexture(textureB) }]);
        expect(engineA._deviceLostRecovery!._pendingOwnership).toHaveLength(1);
        expect(engineB._deviceLostRecovery!._pendingOwnership).toBeUndefined();
        resumeA();
        await recoverA;
        vi.unstubAllGlobals();

        // Final disposal for each: the scene releases the renderable's reference, the application
        // the creator's. A texture settled by the other engine's run would still hold one.
        const rebuiltA = textureA.texture as unknown as { destroy: ReturnType<typeof vi.fn> };
        expect(releaseTexture(textureA)).toBe(false);
        expect(releaseTexture(textureA)).toBe(true);
        expect(rebuiltA.destroy).toHaveBeenCalledTimes(1);
        const rebuiltB = textureB.texture as unknown as { destroy: ReturnType<typeof vi.fn> };
        expect(releaseTexture(textureB)).toBe(false);
        expect(releaseTexture(textureB)).toBe(true);
        expect(rebuiltB.destroy).toHaveBeenCalledTimes(1);
        recoveryA.disable();
        recoveryB.disable();
    });

    it("holds off arming a replacement device until the run in flight has settled", async () => {
        // Recovery installs the replacement on the engine long before its handlers finish, while
        // `_armedDevice` still names the lost device. Enabling another recovery kind in that window
        // arms the replacement, so losing it would start a second run on this same engine — two
        // runs sharing one pending-ownership queue, one device and one surface list, each able to
        // top up the other's textures before its handlers had re-acquired them. Arming waits for
        // the run in flight, and because `GPUDevice.lost` is a promise the deferred loss is
        // recovered afterwards rather than dropped.
        const engine = trackingEngine();
        const first = losableDevice();
        engine._device = first.gpu;
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const texture = sourceTexture(true); // the creator's reference
        acquireTexture(texture); // a renderable's bind group
        engine._dlr!.p(texture, new Uint8Array([1, 2, 3, 4]), {});

        let enteredHandlers!: () => void;
        const inHandlers = new Promise<void>((resolve) => (enteredHandlers = resolve));
        let resume!: () => void;
        const parked = new Promise<void>((resolve) => (resume = resolve));
        let firstSettled!: () => void;
        const firstRun = new Promise<void>((resolve) => (firstSettled = resolve));
        let secondSettled!: () => void;
        const secondRun = new Promise<void>((resolve) => (secondSettled = resolve));
        let runs = 0;
        const parking = _enableDeviceLostRecovery(engine, {
            _kind: "scene",
            // Models a handler rebuilding bind groups: it re-acquires the reference recovery hands
            // back to it, which is why settling waits for every handler to have run.
            _recover: async () => {
                enteredHandlers();
                await parked;
                acquireTexture(texture);
            },
            _onRecovered: () => (runs++ === 0 ? firstSettled() : secondSettled()),
        });

        const second = losableDevice();
        const replacements = [second.gpu, device()];
        const requestDevice = vi.fn(async () => replacements.shift()!);
        vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice })) } });

        first.lose();
        await inHandlers;

        // The replacement is installed on the engine and its run is parked mid-handler. A
        // registration enabled now must not arm it, so losing it must not start a second run.
        const late = _enableDeviceLostRecovery(engine, { _kind: "text-renderer", _recover: vi.fn() });
        second.lose();
        await new Promise((resolve) => setTimeout(resolve, 0)); // drains every pending microtask
        expect(requestDevice).toHaveBeenCalledTimes(1);
        expect(engine._device).toBe(second.gpu);

        resume();
        await firstRun;
        // Held off, not dropped: the loss suffered during the window is recovered once the first
        // run has settled, so the engine does not stay on a dead device.
        await secondRun;
        expect(requestDevice).toHaveBeenCalledTimes(2);
        vi.unstubAllGlobals();

        // Two serialized runs leave the texture exactly as owned as it was before the loss. This
        // is an end-state sanity check rather than the overlap detector: the assertions above are
        // what fail if arming is not held off, because a second concurrent run reaches
        // `requestDevice` and swaps `engine._device` while the first is still parked.
        const rebuilt = texture.texture as unknown as { destroy: ReturnType<typeof vi.fn> };
        expect(releaseTexture(texture)).toBe(false);
        expect(releaseTexture(texture)).toBe(true);
        expect(rebuilt.destroy).toHaveBeenCalledTimes(1);
        late.disable();
        parking.disable();
        recovery.disable();
    });

    for (const [kind, owned, capture] of recoverableKinds) {
        it(`does not rebuild a ${kind} texture the application has already released`, async () => {
            const engine = trackingEngine();
            const recovery = enableDeviceLostSpriteRecovery(engine);
            const texture = sourceTexture(owned);
            capture(engine, texture);

            const disposed = texture.texture as unknown as { destroy: ReturnType<typeof vi.fn> };
            expect(releaseTexture(texture)).toBe(true);
            expect(disposed.destroy).toHaveBeenCalled();
            expect(_isTextureReleased(texture)).toBe(true);

            expect((await recoverWithoutRebuilding(engine)).createTexture).not.toHaveBeenCalled();
            recovery.disable();
        });

        it(`does not rebuild a ${kind} texture for a sibling wrapper when a clone performs the final release`, async () => {
            // Every wrapper in a derived family is tracked separately but shares one GPU texture, so
            // whichever wrapper releases last destroys it for all of them. Recovery has to read the
            // family as released whichever wrapper it visits first, or the sibling rebuilds a
            // texture the application has finished with. Two owners here: for creator-owned kinds
            // the creator's plus one the application took for the clone, otherwise one per wrapper.
            const engine = trackingEngine();
            const recovery = enableDeviceLostSpriteRecovery(engine);
            const base = sourceTexture(owned);
            capture(engine, base);
            const clone = cloneTexture2D(base, { uScale: 2 });
            if (!owned) {
                acquireTexture(base);
            }
            acquireTexture(clone);
            expect(Array.from(engine._deviceLostRecovery!._textures)).toHaveLength(2);

            const shared = base.texture as unknown as { destroy: ReturnType<typeof vi.fn> };
            expect(releaseTexture(base)).toBe(false);
            expect(releaseTexture(clone)).toBe(true);
            expect(shared.destroy).toHaveBeenCalled();
            // Release is tracked on the shared GPU texture, so it reads the same from either wrapper.
            expect(_isTextureReleased(base)).toBe(true);
            expect(_isTextureReleased(clone)).toBe(true);

            expect((await recoverWithoutRebuilding(engine)).createTexture).not.toHaveBeenCalled();
            expect(base.texture).toBe(shared);
            expect(clone.texture).toBe(shared);
            recovery.disable();
        });
    }

    it("carries every reference a derived family held onto the rebuilt texture", async () => {
        // `cloneTexture2D` leaves acquire/release pairing to the caller, so a family can hold more
        // than one reference to its single GPU texture. Restoring only the creator's would bring the
        // replacement back short: the application still owes the releases it took out before the
        // loss, and the first of them would destroy the texture while a sibling still points at it.
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const base = sourceTexture(true);
        engine._dlr!.p(base, new Uint8Array([1, 2, 3, 4]), {});
        const clone = cloneTexture2D(base, { uScale: 2 });
        acquireTexture(clone);

        const lost = base.texture;
        expect((await recoverWithoutRebuilding(engine)).createTexture).toHaveBeenCalledTimes(1);
        expect(base.texture).not.toBe(lost);
        expect(clone.texture).toBe(base.texture);

        // Both references survive the rebuild, so it takes both releases to destroy it — and the
        // clone is still pointing at a live texture after the first.
        expect(releaseTexture(base)).toBe(false);
        expect(_isTextureReleased(clone)).toBe(false);
        expect(releaseTexture(clone)).toBe(true);
        recovery.disable();
    });

    it("counts the dynamic rebuild's own reference instead of doubling it", async () => {
        // `dynamic` is the reason ownership is carried as a top-up rather than a flat re-acquire:
        // its rebuild module restores the creator's reference itself, so adding another here would
        // leave a reference nothing ever releases and the texture would outlive its wrapper.
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const texture = sourceTexture(true);
        engine._dlr!.t(texture, { kind: "dynamic", width: 1, height: 1, format: "rgba8unorm", levels: 1, samplerDesc: {}, source: null, flipY: true, premultipliedAlpha: false });

        const lost = texture.texture;
        expect((await recoverWithoutRebuilding(engine)).createTexture).toHaveBeenCalledTimes(1);
        expect(texture.texture).not.toBe(lost);

        // One owner before the loss, so exactly one release destroys it afterwards.
        expect(releaseTexture(texture)).toBe(true);
        recovery.disable();
    });

    it("rebuilds a texture no owner has released, including kinds whose creator takes no reference", async () => {
        // The mirror of the skip: a `solid` texture has no owner at all, and that has to keep
        // reading as live. Treating "no owner" as released would skip every glTF and solid texture
        // in a scene and leave them on the lost device — the use-after-free this all exists to stop.
        const engine = trackingEngine();
        const recovery = enableDeviceLostSpriteRecovery(engine);
        const texture = sourceTexture(false);
        engine._dlr!.s(texture, 1, 0, 0, 1);
        expect(_isTextureReleased(texture)).toBe(false);

        const lost = texture.texture;
        expect((await recoverWithoutRebuilding(engine)).createTexture).toHaveBeenCalledTimes(1);
        expect(texture.texture).not.toBe(lost);
        recovery.disable();
    });

    // `createTexture2D`, `createTexture2DFromPixels` and `createRenderTexture2D` each take an
    // ownership reference on the GPU texture they hand back, and that reference is what keeps it
    // alive for as long as the application holds the wrapper. A replacement GPUTexture starts at
    // ref-count 0, so recovery has to take it again — otherwise the first consumer to bind and then
    // unbind the rebuilt texture drops it to zero and destroys it out from under the application.
    const creatorOwned: ReadonlyArray<readonly [string, (engine: EngineContext, tex: Texture2D) => void]> = [
        ["url", (engine, tex) => engine._dlr!.u(tex, "atlas.png", { mipMaps: false })],
        ["raw-pixel", (engine, tex) => engine._dlr!.p(tex, new Uint8Array([1, 2, 3, 4]), {})],
        ["render-target", (engine, tex) => engine._dlr!.r(tex, 1, 1, "rgba8unorm", {})],
    ];

    for (const [kind, capture] of creatorOwned) {
        it(`keeps a rebuilt ${kind} texture alive through one consumer acquire and release cycle`, async () => {
            const engine = trackingEngine();
            const recovery = enableDeviceLostSpriteRecovery(engine);
            const texture = pixelsTexture();
            capture(engine, texture);

            const replacement = device();
            vi.stubGlobal("navigator", { gpu: { requestAdapter: vi.fn(async () => ({ features: new Set<GPUFeatureName>(), requestDevice: vi.fn(async () => replacement) })) } });
            vi.stubGlobal(
                "fetch",
                vi.fn(async () => ({ blob: vi.fn(async () => ({})) }))
            );
            vi.stubGlobal(
                "createImageBitmap",
                vi.fn(async () => ({ width: 1, height: 1, close: vi.fn() }))
            );
            await runDeviceLostRecovery(engine, engine._deviceLostRecovery!, [{ _kind: "sprite-renderer", _recover: vi.fn() }]);

            const rebuilt = texture.texture as unknown as { destroy: ReturnType<typeof vi.fn> };
            // A material binds the texture and later unbinds it.
            acquireTexture(texture);

            expect(releaseTexture(texture)).toBe(false);
            expect(rebuilt.destroy).not.toHaveBeenCalled();
            expect(texture._recoverySource).toBeDefined();
            vi.unstubAllGlobals();
            recovery.disable();
        });
    }
});
