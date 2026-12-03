import { afterEach, describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import type { RenderTargetSignature } from "../../../packages/babylon-lite/src/engine/render-target";
import { enableMaterialStencil } from "../../../packages/babylon-lite/src/material/enable-material-stencil";
import { enableShaderMaterialFinalColor } from "../../../packages/babylon-lite/src/material/shader/enable-shader-material-final-color";
import { enableShaderMaterialInstanceWorld } from "../../../packages/babylon-lite/src/material/shader/enable-shader-material-instance-world";
import { getShaderExternalTexture } from "../../../packages/babylon-lite/src/material/shader/shader-external-texture";
import { createShaderNoColorMaterialView } from "../../../packages/babylon-lite/src/material/shader/no-color-view";
import { createShaderNormalMaterialView } from "../../../packages/babylon-lite/src/material/shader/normal-view";
import { createShaderMaterial, type ShaderMaterial } from "../../../packages/babylon-lite/src/material/shader/shader-material";
import { enableShaderMaterialPipelineSharing } from "../../../packages/babylon-lite/src/material/shader/enable-shader-material-pipeline-sharing";
import { _setShaderVertexBuffersKey, clearShaderPipelineCache, enableShaderPipelineCache } from "../../../packages/babylon-lite/src/material/shader/shader-pipeline-cache";
import { createMaterialView } from "../../../packages/babylon-lite/src/material/material-view";
import { _setSharedShaderPipelineCache, getOrCreateShaderPipeline, getOrCreateShaderPipelineBindings } from "../../../packages/babylon-lite/src/material/shader/shader-pipeline";
import { _enableShaderVb, setShaderAttributeFormats } from "../../../packages/babylon-lite/src/material/shader/shader-vb";
import { clearSceneBGLCache } from "../../../packages/babylon-lite/src/render/scene-helpers";
import { wgsl, type WgslSource } from "../../../packages/babylon-lite/src/shader/wgsl";

function makeEngine() {
    const createBindGroupLayout = vi.fn((descriptor: GPUBindGroupLayoutDescriptor) => descriptor as unknown as GPUBindGroupLayout);
    const createPipelineLayout = vi.fn((descriptor: GPUPipelineLayoutDescriptor) => descriptor as unknown as GPUPipelineLayout);
    const createShaderModule = vi.fn((descriptor: GPUShaderModuleDescriptor) => descriptor as unknown as GPUShaderModule);
    const createRenderPipeline = vi.fn((descriptor: GPURenderPipelineDescriptor) => descriptor as unknown as GPURenderPipeline);
    const device = {
        createBindGroupLayout,
        createPipelineLayout,
        createShaderModule,
        createRenderPipeline,
    } as unknown as GPUDevice;
    return {
        engine: { _device: device } as unknown as EngineContext,
        createBindGroupLayout,
        createPipelineLayout,
        createShaderModule,
        createRenderPipeline,
    };
}

function makeMaterial(
    fragment: WgslSource = wgsl`@fragment fn mainFragment() -> @location(0) vec4f { return vec4f(1); }`,
    blend?: GPUBlendState,
    topology?: "point-list" | "line-list" | "triangle-list"
) {
    return createShaderMaterial({
        vertexSource: wgsl`@vertex fn mainVertex(input: VertexInput) -> @builtin(position) vec4f { return vec4f(input.position, 1); }`,
        fragmentSource: fragment,
        attributes: ["position"],
        uniforms: ["world", { name: "tint", type: "vec3<f32>" }],
        ...(blend ? { blend } : {}),
        topology,
    });
}

const signature = {
    _colorFormat: "rgba8unorm",
    _depthStencilFormat: "depth24plus",
    _sampleCount: 1,
} as RenderTargetSignature;

describe("per-face stencil pipelines", () => {
    it("inherits shared fields per face and invalidates a local cache hit when the back face changes", () => {
        enableMaterialStencil();
        const { engine, createRenderPipeline } = makeEngine();
        const stencilSignature = { ...signature, _depthStencilFormat: "depth24plus-stencil8" } as const;
        const material = makeMaterial();
        const bindings = getOrCreateShaderPipelineBindings(engine, material);
        material.stencil = { compare: "equal", passOp: "replace", stencilBack: { depthFailOp: "invert" }, writeMask: 0x0f };
        const first = getOrCreateShaderPipeline(engine, stencilSignature, material, bindings);
        expect(createRenderPipeline.mock.lastCall?.[0].depthStencil).toMatchObject({
            stencilFront: { compare: "equal", passOp: "replace", failOp: "keep", depthFailOp: "keep" },
            stencilBack: { compare: "equal", passOp: "replace", failOp: "keep", depthFailOp: "invert" },
            stencilReadMask: 0xff,
            stencilWriteMask: 0x0f,
        });

        material.stencil = { compare: "equal", passOp: "replace", stencilBack: { depthFailOp: "zero" }, writeMask: 0x0f };
        const next = getOrCreateShaderPipeline(engine, stencilSignature, material, bindings);
        expect(next).not.toBe(first);
        expect(createRenderPipeline.mock.lastCall?.[0].depthStencil?.stencilBack?.depthFailOp).toBe("zero");

        material.stencil = { ...material.stencil, stencilFront: { compare: "never" } };
        expect(getOrCreateShaderPipeline(engine, stencilSignature, material, bindings)).not.toBe(next);
        expect(createRenderPipeline.mock.lastCall?.[0].depthStencil).toMatchObject({ stencilFront: { compare: "never" }, stencilBack: { compare: "equal" } });

        material.stencil = { compare: "equal", passOp: "replace", writeMask: 0x0f };
        const shared = getOrCreateShaderPipeline(engine, stencilSignature, material, bindings);
        expect(shared).not.toBe(next);
        const depthStencil = createRenderPipeline.mock.lastCall?.[0].depthStencil;
        expect(depthStencil?.stencilBack).toEqual(depthStencil?.stencilFront);
        material.stencil = { ...material.stencil, stencilFront: { depthFailOp: "keep" } };
        expect(getOrCreateShaderPipeline(engine, stencilSignature, material, bindings)).toBe(shared);
    });
});

describe("ShaderMaterial pipeline cache", () => {
    it("shares layouts, modules, and pipelines across equivalent material instances", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        const { engine, createBindGroupLayout, createPipelineLayout, createShaderModule, createRenderPipeline } = makeEngine();
        const first = makeMaterial();
        const second = makeMaterial();
        enableShaderPipelineCache(engine, [{ material: first }, { material: second }]);
        const firstBindings = getOrCreateShaderPipelineBindings(engine, first);
        const firstPipeline = getOrCreateShaderPipeline(engine, signature, first, firstBindings);
        const counts = {
            bindGroupLayouts: createBindGroupLayout.mock.calls.length,
            pipelineLayouts: createPipelineLayout.mock.calls.length,
            shaderModules: createShaderModule.mock.calls.length,
            pipelines: createRenderPipeline.mock.calls.length,
        };

        const secondBindings = getOrCreateShaderPipelineBindings(engine, second);
        const secondPipeline = getOrCreateShaderPipeline(engine, signature, second, secondBindings);

        expect(secondBindings).toBe(firstBindings);
        expect(secondPipeline).toBe(firstPipeline);
        expect(createBindGroupLayout).toHaveBeenCalledTimes(counts.bindGroupLayouts);
        expect(createPipelineLayout).toHaveBeenCalledTimes(counts.pipelineLayouts);
        expect(createShaderModule).toHaveBeenCalledTimes(counts.shaderModules);
        expect(createRenderPipeline).toHaveBeenCalledTimes(counts.pipelines);
    });

    it("reuses the layout and unchanged vertex module when only fragment WGSL differs", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        const { engine, createPipelineLayout, createShaderModule, createRenderPipeline } = makeEngine();
        const first = makeMaterial();
        const second = makeMaterial(wgsl`@fragment fn mainFragment() -> @location(0) vec4f { return vec4f(0); }`);
        enableShaderPipelineCache(engine, [{ material: first }, { material: second }]);
        const firstBindings = getOrCreateShaderPipelineBindings(engine, first);
        getOrCreateShaderPipeline(engine, signature, first, firstBindings);

        const secondBindings = getOrCreateShaderPipelineBindings(engine, second);
        getOrCreateShaderPipeline(engine, signature, second, secondBindings);

        expect(secondBindings).toBe(firstBindings);
        expect(createPipelineLayout).toHaveBeenCalledTimes(1);
        expect(createShaderModule).toHaveBeenCalledTimes(3);
        expect(createRenderPipeline).toHaveBeenCalledTimes(2);
    });

    it("keeps external-texture layouts separate from ordinary shader layouts", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        const { engine } = makeEngine();
        const ordinary = makeMaterial();
        const external = createShaderMaterial({
            vertexSource: ordinary.vertexSource,
            fragmentSource: ordinary.fragmentSource,
            attributes: ["position"],
            uniforms: ["world", { name: "tint", type: "vec3<f32>" }],
            externalTextures: ["videoSampler"],
        });
        getShaderExternalTexture(external, "videoSampler");
        enableShaderPipelineCache(engine, [{ material: ordinary }, { material: external }]);

        const ordinaryBindings = getOrCreateShaderPipelineBindings(engine, ordinary);
        const externalBindings = getOrCreateShaderPipelineBindings(engine, external);

        expect(externalBindings).not.toBe(ordinaryBindings);
        expect((externalBindings.group1BGL as unknown as GPUBindGroupLayoutDescriptor).entries).toContainEqual({
            binding: 2,
            visibility: 3,
            externalTexture: {},
        });
    });

    it("does not reuse shared cache objects from a lost device", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        const firstEngine = makeEngine();
        const recoveredEngine = makeEngine();
        const first = makeMaterial();
        const second = makeMaterial();
        const meshes = [{ material: first }, { material: second }];

        enableShaderPipelineCache(firstEngine.engine, meshes);
        const before = first._shaderPipelineCache;
        enableShaderPipelineCache(recoveredEngine.engine, meshes);
        const after = first._shaderPipelineCache;

        expect(after).not.toBe(before);
        expect(second._shaderPipelineCache).toBe(after);
    });

    it("uses explicit blend overrides and keeps different states in separate pipelines", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        const { engine, createRenderPipeline } = makeEngine();
        const colorBlend = {
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: { srcFactor: "zero", dstFactor: "zero", operation: "add" },
        } satisfies GPUBlendState;
        const additiveBlend = {
            color: { srcFactor: "one", dstFactor: "one", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one", operation: "add" },
        } satisfies GPUBlendState;
        const first = makeMaterial(undefined, colorBlend);
        const second = makeMaterial(undefined, additiveBlend);
        expect(first.needAlphaBlending).toBe(true);
        expect(first.depthWrite).toBe(false);
        enableShaderPipelineCache(engine, [{ material: first }, { material: second }]);

        getOrCreateShaderPipeline(engine, signature, first, getOrCreateShaderPipelineBindings(engine, first));
        getOrCreateShaderPipeline(engine, signature, second, getOrCreateShaderPipelineBindings(engine, second));

        expect(createRenderPipeline).toHaveBeenCalledTimes(2);
        const firstDescriptor = createRenderPipeline.mock.calls[0]![0];
        const secondDescriptor = createRenderPipeline.mock.calls[1]![0];
        const firstTarget = (firstDescriptor.fragment!.targets as GPUColorTargetState[])[0];
        const secondTarget = (secondDescriptor.fragment!.targets as GPUColorTargetState[])[0];
        expect(firstTarget?.blend).toEqual(colorBlend);
        expect(secondTarget?.blend).toEqual(additiveBlend);
    });

    it("keeps different primitive topologies in separate pipelines", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        const { engine, createRenderPipeline } = makeEngine();
        const triangles = makeMaterial(undefined, undefined, "triangle-list");
        const lines = makeMaterial(undefined, undefined, "line-list");
        enableShaderPipelineCache(engine, [{ material: triangles }, { material: lines }]);

        getOrCreateShaderPipeline(engine, signature, triangles, getOrCreateShaderPipelineBindings(engine, triangles));
        getOrCreateShaderPipeline(engine, signature, lines, getOrCreateShaderPipelineBindings(engine, lines));

        expect(createRenderPipeline).toHaveBeenCalledTimes(2);
        expect(createRenderPipeline.mock.calls[0]![0]!.primitive!.topology).toBe("triangle-list");
        expect(createRenderPipeline.mock.calls[1]![0]!.primitive!.topology).toBe("line-list");
    });

    it.each(["line-strip", "triangle-strip"] as const)("rejects unsupported %s topology before pipeline creation", (topology) => {
        expect(() =>
            createShaderMaterial({
                vertexSource: wgsl`@vertex fn mainVertex(input: VertexInput) -> @builtin(position) vec4f { return vec4f(input.position, 1); }`,
                fragmentSource: wgsl`@fragment fn mainFragment() -> @location(0) vec4f { return vec4f(1); }`,
                attributes: ["position"],
                topology: topology as never,
            })
        ).toThrow("ShaderMaterial: strip topologies are unsupported because indexed draws require a mesh-specific stripIndexFormat.");
    });

    it("specializes getFinalWorld for regular and thin-instanced pipelines", () => {
        clearSceneBGLCache();
        const { engine, createShaderModule } = makeEngine();
        const disabledMaterial = makeMaterial();
        getOrCreateShaderPipeline(engine, signature, disabledMaterial, getOrCreateShaderPipelineBindings(engine, disabledMaterial));
        expect(createShaderModule.mock.calls[0]![0].code).not.toContain("getFinalWorld");

        const material = createShaderMaterial({
            vertexSource: wgsl`@vertex fn mainVertex(input: VertexInput) -> @builtin(position) vec4f { let finalWorld = getFinalWorld(input); return finalWorld * vec4f(input.position, 1); }`,
            fragmentSource: wgsl`@fragment fn mainFragment() -> @location(0) vec4f { return vec4f(1); }`,
            attributes: ["position"],
            uniforms: ["world"],
        });
        enableShaderMaterialInstanceWorld(material);
        const bindings = getOrCreateShaderPipelineBindings(engine, material);

        getOrCreateShaderPipeline(engine, signature, material, bindings);
        const instanceAttrs = `@location(1) world0: vec4<f32>,
@location(2) world1: vec4<f32>,
@location(3) world2: vec4<f32>,
@location(4) world3: vec4<f32>,
`;
        const instanceLayout: GPUVertexBufferLayout = {
            arrayStride: 64,
            stepMode: "instance",
            attributes: [
                { shaderLocation: 1, offset: 0, format: "float32x4" },
                { shaderLocation: 2, offset: 16, format: "float32x4" },
                { shaderLocation: 3, offset: 32, format: "float32x4" },
                { shaderLocation: 4, offset: 48, format: "float32x4" },
            ],
        };
        getOrCreateShaderPipeline(engine, signature, material, bindings, "0", [...bindings.vertexBuffers, instanceLayout], instanceAttrs);

        const vertexSources = createShaderModule.mock.calls.map((call) => call[0].code).filter((code) => code.includes("@vertex fn mainVertex"));
        expect(vertexSources[1]).toContain("fn getFinalWorld(input: VertexInput) -> mat4x4<f32>");
        expect(vertexSources[1]).toContain("return shaderSystem.world;");
        expect(vertexSources[1]).not.toContain("input.world0");
        expect(vertexSources[2]).toContain("return shaderSystem.world * mat4x4<f32>(input.world0, input.world1, input.world2, input.world3);");
    });

    it("preserves getFinalWorld for ShaderMaterial views", () => {
        clearSceneBGLCache();
        const { engine, createShaderModule } = makeEngine();
        const material = createShaderMaterial({
            vertexSource: wgsl`@vertex fn mainVertex(input: VertexInput) -> @builtin(position) vec4f { return getFinalWorld(input) * vec4f(input.position, 1); }`,
            fragmentSource: wgsl`@fragment fn mainFragment() -> @location(0) vec4f { return vec4f(1); }`,
            attributes: ["position"],
            uniforms: ["world"],
        });
        enableShaderMaterialInstanceWorld(material);
        const shadowView = createShaderNoColorMaterialView(material) as unknown as ShaderMaterial;
        const shadowSignature: RenderTargetSignature = {
            _depthStencilFormat: "depth32float",
            _sampleCount: 1,
        };

        getOrCreateShaderPipeline(engine, shadowSignature, shadowView, getOrCreateShaderPipelineBindings(engine, shadowView));
        const normalView = createShaderNormalMaterialView(material) as unknown as ShaderMaterial;
        getOrCreateShaderPipeline(engine, signature, normalView, getOrCreateShaderPipelineBindings(engine, normalView));

        const vertexSources = createShaderModule.mock.calls.map((call) => call[0].code).filter((code) => code.includes("@vertex fn mainVertex"));
        expect(vertexSources).toHaveLength(2);
        for (const source of vertexSources) {
            expect(source).toContain("fn getFinalWorld(input: VertexInput) -> mat4x4<f32>");
            expect(source).toContain("return shaderSystem.world;");
        }
    });

    it("specializes getFinalColor for vertex and thin-instance color sources", () => {
        clearSceneBGLCache();
        const { engine, createShaderModule } = makeEngine();
        const instanceVariant = (baseLocation: number, hasColor: boolean) => ({
            attrs: `@location(${baseLocation}) world0: vec4<f32>,
@location(${baseLocation + 1}) world1: vec4<f32>,
@location(${baseLocation + 2}) world2: vec4<f32>,
@location(${baseLocation + 3}) world3: vec4<f32>,
${hasColor ? `@location(${baseLocation + 4}) instanceColor: vec4<f32>,\n` : ""}`,
            layouts: [
                {
                    arrayStride: 64,
                    stepMode: "instance",
                    attributes: [
                        { shaderLocation: baseLocation, offset: 0, format: "float32x4" },
                        { shaderLocation: baseLocation + 1, offset: 16, format: "float32x4" },
                        { shaderLocation: baseLocation + 2, offset: 32, format: "float32x4" },
                        { shaderLocation: baseLocation + 3, offset: 48, format: "float32x4" },
                    ],
                },
                ...(hasColor
                    ? [
                          {
                              arrayStride: 16,
                              stepMode: "instance" as const,
                              attributes: [{ shaderLocation: baseLocation + 4, offset: 0, format: "float32x4" as const }],
                          },
                      ]
                    : []),
            ] satisfies GPUVertexBufferLayout[],
        });
        const disabledMaterial = makeMaterial();
        getOrCreateShaderPipeline(engine, signature, disabledMaterial, getOrCreateShaderPipelineBindings(engine, disabledMaterial));
        expect(createShaderModule.mock.calls[0]![0].code).not.toContain("getFinalColor");

        const noVertexColor = createShaderMaterial({
            vertexSource: wgsl`@vertex fn mainVertex(input: VertexInput) -> @builtin(position) vec4f { let color = getFinalColor(input); return vec4f(input.position * color.rgb, 1); }`,
            fragmentSource: wgsl`@fragment fn mainFragment() -> @location(0) vec4f { return vec4f(1); }`,
            attributes: ["position"],
        });
        enableShaderMaterialFinalColor(noVertexColor);
        const noVertexBindings = getOrCreateShaderPipelineBindings(engine, noVertexColor);
        getOrCreateShaderPipeline(engine, signature, noVertexColor, noVertexBindings);
        const noVertexInstance = instanceVariant(1, false);
        getOrCreateShaderPipeline(
            engine,
            signature,
            noVertexColor,
            noVertexBindings,
            "matrix",
            [...noVertexBindings.vertexBuffers, ...noVertexInstance.layouts],
            noVertexInstance.attrs
        );
        const noVertexColorInstance = instanceVariant(1, true);
        getOrCreateShaderPipeline(
            engine,
            signature,
            noVertexColor,
            noVertexBindings,
            "color",
            [...noVertexBindings.vertexBuffers, ...noVertexColorInstance.layouts],
            noVertexColorInstance.attrs
        );

        const vertexColor = createShaderMaterial({
            vertexSource: noVertexColor.vertexSource,
            fragmentSource: noVertexColor.fragmentSource,
            attributes: ["position", "color"],
        });
        enableShaderMaterialFinalColor(vertexColor);
        const vertexBindings = getOrCreateShaderPipelineBindings(engine, vertexColor);
        getOrCreateShaderPipeline(engine, signature, vertexColor, vertexBindings);
        const vertexInstance = instanceVariant(2, false);
        getOrCreateShaderPipeline(engine, signature, vertexColor, vertexBindings, "matrix", [...vertexBindings.vertexBuffers, ...vertexInstance.layouts], vertexInstance.attrs);
        const vertexColorInstance = instanceVariant(2, true);
        getOrCreateShaderPipeline(
            engine,
            signature,
            vertexColor,
            vertexBindings,
            "color",
            [...vertexBindings.vertexBuffers, ...vertexColorInstance.layouts],
            vertexColorInstance.attrs
        );

        const vertexSources = createShaderModule.mock.calls
            .map((call) => call[0].code)
            .filter((code) => code.includes("@vertex fn mainVertex") && code.includes("fn getFinalColor"));
        expect(vertexSources).toHaveLength(6);
        expect(vertexSources[0]).toContain("return vec4<f32>(1.0);");
        expect(vertexSources[1]).toContain("return vec4<f32>(1.0);");
        expect(vertexSources[2]).toContain("return input.instanceColor;");
        expect(vertexSources[3]).toContain("return input.color;");
        expect(vertexSources[4]).toContain("return input.color;");
        expect(vertexSources[5]).toContain("return input.color * input.instanceColor;");
    });

    it("preserves getFinalColor for ShaderMaterial views", () => {
        clearSceneBGLCache();
        const { engine, createShaderModule } = makeEngine();
        const material = createShaderMaterial({
            vertexSource: wgsl`@vertex fn mainVertex(input: VertexInput) -> @builtin(position) vec4f { return vec4f(input.position * getFinalColor(input).rgb, 1); }`,
            fragmentSource: wgsl`@fragment fn mainFragment() -> @location(0) vec4f { return vec4f(1); }`,
            attributes: ["position"],
        });
        enableShaderMaterialFinalColor(material);
        const normalView = createShaderNormalMaterialView(material) as unknown as ShaderMaterial;

        getOrCreateShaderPipeline(engine, signature, normalView, getOrCreateShaderPipelineBindings(engine, normalView));

        const vertexSource = createShaderModule.mock.calls.map((call) => call[0].code).find((code) => code.includes("@vertex fn mainVertex"));
        expect(vertexSource).toContain("fn getFinalColor(input: VertexInput) -> vec4<f32>");
        expect(vertexSource).toContain("return vec4<f32>(1.0);");
    });

    it("rejects the instance-world helper without the world system uniform", () => {
        const material = createShaderMaterial({
            vertexSource: wgsl`@vertex fn mainVertex(input: VertexInput) -> @builtin(position) vec4f { return vec4f(input.position, 1); }`,
            fragmentSource: wgsl`@fragment fn mainFragment() -> @location(0) vec4f { return vec4f(1); }`,
            attributes: ["position"],
        });
        expect(() => enableShaderMaterialInstanceWorld(material)).toThrow('enableShaderMaterialInstanceWorld requires the ShaderMaterial to declare the "world" system uniform.');
    });

    it("keeps materials with different declared attribute formats in separate cached bindings", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        _enableShaderVb();
        const { engine, createBindGroupLayout } = makeEngine();
        const first = makeMaterial();
        const second = makeMaterial();
        // Identical names/attributes, but "position" is declared with a different
        // GPUVertexFormat — the two materials must not share a bind group layout, or a
        // shader compiled for one format's WGSL type would be bound with the other's
        // buffer layout.
        setShaderAttributeFormats(first, { position: "float32x3" });
        setShaderAttributeFormats(second, { position: "sint32x3" });
        enableShaderPipelineCache(engine, [{ material: first }, { material: second }]);

        const firstBindings = getOrCreateShaderPipelineBindings(engine, first);
        const callsAfterFirst = createBindGroupLayout.mock.calls.length;
        const secondBindings = getOrCreateShaderPipelineBindings(engine, second);

        expect(secondBindings).not.toBe(firstBindings);
        expect(createBindGroupLayout.mock.calls.length).toBeGreaterThan(callsAfterFirst);
    });

    it("shares cached bindings across materials with identical declared attribute formats", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        _enableShaderVb();
        const { engine, createBindGroupLayout } = makeEngine();
        const first = makeMaterial();
        const second = makeMaterial();
        setShaderAttributeFormats(first, { position: "sint32x3" });
        setShaderAttributeFormats(second, { position: "sint32x3" });
        enableShaderPipelineCache(engine, [{ material: first }, { material: second }]);

        const firstBindings = getOrCreateShaderPipelineBindings(engine, first);
        const callsAfterFirst = createBindGroupLayout.mock.calls.length;
        const secondBindings = getOrCreateShaderPipelineBindings(engine, second);
        expect(secondBindings).toBe(firstBindings);
        expect(createBindGroupLayout.mock.calls.length).toBe(callsAfterFirst);
    });

    it("preserves declared attribute formats in depth and normal material views", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        _enableShaderVb();
        const { engine, createRenderPipeline } = makeEngine();
        const material = createShaderMaterial({
            vertexSource: wgsl`@vertex fn mainVertex(input: VertexInput) -> @builtin(position) vec4f { return input.position; }`,
            fragmentSource: wgsl`@fragment fn mainFragment() -> @location(0) vec4f { return vec4f(1); }`,
            attributes: ["position"],
        });
        setShaderAttributeFormats(material, { position: "float32x4" });
        const shadowView = createShaderNoColorMaterialView(material) as unknown as ShaderMaterial;
        const normalView = createShaderNormalMaterialView(material) as unknown as ShaderMaterial;

        getOrCreateShaderPipeline(
            engine,
            { _depthStencilFormat: "depth32float", _sampleCount: 1 } as RenderTargetSignature,
            shadowView,
            getOrCreateShaderPipelineBindings(engine, shadowView)
        );
        getOrCreateShaderPipeline(engine, signature, normalView, getOrCreateShaderPipelineBindings(engine, normalView));

        expect(createRenderPipeline).toHaveBeenCalledTimes(2);
        for (const call of createRenderPipeline.mock.calls) {
            const positionLayout = call[0].vertex.buffers![0]!;
            expect(positionLayout.arrayStride).toBe(16);
            expect(positionLayout.attributes[0]!.format).toBe("float32x4");
        }
    });
});

describe("ShaderMaterial pipeline sharing (enableShaderMaterialPipelineSharing)", () => {
    afterEach(() => {
        _setSharedShaderPipelineCache(null);
        _setShaderVertexBuffersKey(null);
        clearShaderPipelineCache();
        clearSceneBGLCache();
        vi.restoreAllMocks();
    });

    const prepare = (engine: EngineContext, material: ShaderMaterial, layouts?: readonly GPUVertexBufferLayout[]) => {
        const bindings = getOrCreateShaderPipelineBindings(engine, material);
        return { bindings, pipeline: getOrCreateShaderPipeline(engine, signature, material, bindings, "", layouts ?? bindings.vertexBuffers) };
    };

    it("leaves late materials uncached unless the application opts in", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        const { engine, createRenderPipeline } = makeEngine();
        const first = prepare(engine, makeMaterial());
        const second = prepare(engine, makeMaterial());
        expect(second.bindings).not.toBe(first.bindings);
        expect(createRenderPipeline).toHaveBeenCalledTimes(2);
    });

    it("preserves compiled scoped caches, bindings and pipelines across late and repeated global enabling", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        const { engine, createBindGroupLayout, createPipelineLayout, createShaderModule, createRenderPipeline } = makeEngine();
        const first = makeMaterial();
        const second = makeMaterial();
        enableShaderPipelineCache(engine, [{ material: first }, { material: second }]);
        const cache = first._shaderPipelineCache;
        const prepared = prepare(engine, first);
        const counts = [
            createBindGroupLayout.mock.calls.length,
            createPipelineLayout.mock.calls.length,
            createShaderModule.mock.calls.length,
            createRenderPipeline.mock.calls.length,
        ];

        enableShaderMaterialPipelineSharing();
        enableShaderMaterialPipelineSharing();
        for (const material of [first, second, makeMaterial()]) {
            const after = prepare(engine, material);
            expect(material._shaderPipelineCache).toBe(cache);
            expect(after.bindings).toBe(prepared.bindings);
            expect(after.pipeline).toBe(prepared.pipeline);
        }
        expect([
            createBindGroupLayout.mock.calls.length,
            createPipelineLayout.mock.calls.length,
            createShaderModule.mock.calls.length,
            createRenderPipeline.mock.calls.length,
        ]).toEqual(counts);
    });

    it("memoizes layouts only after global enabling, without changing scoped keys or resetting the memo", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        const { engine } = makeEngine();
        const material = makeMaterial();
        enableShaderPipelineCache(engine, [{ material }]);
        const cache = material._shaderPipelineCache!;
        const layouts: GPUVertexBufferLayout[] = [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] }];
        const map = vi.spyOn(layouts, "map");
        const key = () => cache.getPipelineKey(signature, "", 1, 2, layouts, material, "");
        const before = key();
        expect(key()).toBe(before);
        expect(map).toHaveBeenCalledTimes(2);

        enableShaderMaterialPipelineSharing();
        expect(key()).toBe(before);
        expect(key()).toBe(before);
        expect(map).toHaveBeenCalledTimes(3);
        enableShaderMaterialPipelineSharing();
        expect(key()).toBe(before);
        expect(map).toHaveBeenCalledTimes(3);
    });

    it("preserves canonical layout keys across late enabling and distinguishes every descriptor field", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        const { engine } = makeEngine();
        const material = makeMaterial();
        enableShaderPipelineCache(engine, [{ material }]);
        const cache = material._shaderPipelineCache!;
        const attribute: GPUVertexAttribute = { shaderLocation: 0, offset: 0, format: "float32x3" };
        const layout: GPUVertexBufferLayout = { arrayStride: 12, attributes: [attribute] };
        const key = (layouts: readonly GPUVertexBufferLayout[]) => cache.getPipelineKey(signature, "", 1, 2, layouts, material, "");
        const before = key([layout]);

        enableShaderMaterialPipelineSharing();
        expect(key([layout])).toBe(before);
        expect(key([{ ...layout, attributes: [{ ...attribute }] }])).toBe(before);
        expect(key([{ ...layout, stepMode: "vertex" }])).toBe(before);
        const different: GPUVertexBufferLayout[] = [
            { ...layout, arrayStride: 24 },
            { ...layout, stepMode: "instance" },
            { ...layout, attributes: [{ ...attribute, shaderLocation: 1 }] },
            { ...layout, attributes: [{ ...attribute, offset: 4 }] },
            { ...layout, attributes: [{ ...attribute, format: "sint32x3" }] },
        ];
        const differentKeys = different.map((descriptor) => key([descriptor]));
        expect(new Set([before, ...differentKeys]).size).toBe(different.length + 1);
    });

    it("shares a late material and a derived view with an equivalent material, without a group build", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        enableShaderMaterialPipelineSharing();
        const { engine, createBindGroupLayout, createShaderModule, createRenderPipeline } = makeEngine();
        const first = prepare(engine, makeMaterial());
        const counts = [createBindGroupLayout.mock.calls.length, createShaderModule.mock.calls.length, createRenderPipeline.mock.calls.length];
        const late = prepare(engine, makeMaterial());
        const view = createMaterialView(makeMaterial(), { features: 0 }) as unknown as ShaderMaterial;
        const viewed = prepare(engine, view);
        expect(late.bindings).toBe(first.bindings);
        expect(late.pipeline).toBe(first.pipeline);
        expect(viewed.pipeline).toBe(first.pipeline);
        expect([createBindGroupLayout.mock.calls.length, createShaderModule.mock.calls.length, createRenderPipeline.mock.calls.length]).toEqual(counts);
        // Repeated lookups on the same device stay stable and allocate nothing.
        expect(prepare(engine, makeMaterial()).pipeline).toBe(first.pipeline);
        expect(createRenderPipeline.mock.calls.length).toBe(counts[2]);
    });

    it("keeps code, layout and pipeline state separate", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        enableShaderMaterialPipelineSharing();
        const { engine } = makeEngine();
        const base = prepare(engine, makeMaterial());
        const otherCode = prepare(engine, makeMaterial(wgsl`@fragment fn mainFragment() -> @location(0) vec4f { return vec4f(0.5); }`));
        const otherBlend = prepare(engine, makeMaterial(undefined, { color: { srcFactor: "one", dstFactor: "one" }, alpha: { srcFactor: "one", dstFactor: "one" } }));
        expect(otherCode.pipeline).not.toBe(base.pipeline);
        expect(otherBlend.pipeline).not.toBe(base.pipeline);
    });

    it("resolves the cache against the current device, so a second GPU builds its own layouts and pipelines", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        enableShaderMaterialPipelineSharing();
        const a = makeEngine();
        const b = makeEngine();
        const material = makeMaterial();
        const view = createMaterialView(material, { features: 0 }) as unknown as ShaderMaterial;
        const onA = prepare(a.engine, material);
        const viewOnA = prepare(a.engine, view);
        const onB = prepare(b.engine, material);
        const viewOnB = prepare(b.engine, view);
        expect(onB.bindings).not.toBe(onA.bindings);
        expect(onB.pipeline).not.toBe(onA.pipeline);
        expect(viewOnB.pipeline).toBe(onB.pipeline);
        expect(viewOnA.pipeline).toBe(onA.pipeline);
        expect(b.createBindGroupLayout).toHaveBeenCalled();
        expect(b.createRenderPipeline).toHaveBeenCalledTimes(1);
        // Back on A: its own cached bindings and pipeline, nothing rebuilt.
        const pipelinesOnA = a.createRenderPipeline.mock.calls.length;
        const again = prepare(a.engine, material);
        expect(again.bindings).toBe(onA.bindings);
        expect(again.pipeline).toBe(onA.pipeline);
        expect(a.createRenderPipeline).toHaveBeenCalledTimes(pipelinesOnA);
    });

    it("retargets a material with an existing shared cache when its engine's real device changes", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        enableShaderMaterialPipelineSharing();
        const initial = makeEngine();
        const recovered = makeEngine();
        const material = makeMaterial();
        const before = prepare(initial.engine, material);

        initial.engine._device = recovered.engine._device;
        const after = prepare(initial.engine, material);
        const late = prepare(initial.engine, makeMaterial());

        expect(after.bindings).not.toBe(before.bindings);
        expect(after.pipeline).not.toBe(before.pipeline);
        expect(late.bindings).toBe(after.bindings);
        expect(late.pipeline).toBe(after.pipeline);
        expect(initial.createRenderPipeline).toHaveBeenCalledTimes(1);
        expect(recovered.createShaderModule).toHaveBeenCalledTimes(2);
        expect(recovered.createRenderPipeline).toHaveBeenCalledTimes(1);
    });

    it("keys distinct vertex layouts apart, traverses each identity once, and shares equal replacements", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        enableShaderMaterialPipelineSharing();
        const { engine, createRenderPipeline } = makeEngine();
        const material = makeMaterial();
        const bindings = getOrCreateShaderPipelineBindings(engine, material);
        const packed: GPUVertexBufferLayout[] = [{ arrayStride: 24, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] }];
        const shifted: GPUVertexBufferLayout[] = [{ arrayStride: 24, attributes: [{ shaderLocation: 0, offset: 12, format: "float32x3" }] }];
        const replacement: GPUVertexBufferLayout[] = shifted.map((layout) => ({ ...layout, attributes: Array.from(layout.attributes) }));
        const packedMap = vi.spyOn(packed, "map");
        const shiftedMap = vi.spyOn(shifted, "map");
        const replacementMap = vi.spyOn(replacement, "map");
        const p1 = getOrCreateShaderPipeline(engine, signature, material, bindings, "", packed);
        const p2 = getOrCreateShaderPipeline(engine, signature, material, bindings, "", shifted);
        const p3 = getOrCreateShaderPipeline(engine, signature, material, bindings, "", packed);
        const p4 = getOrCreateShaderPipeline(engine, signature, material, bindings, "", replacement);
        const p5 = getOrCreateShaderPipeline(engine, signature, material, bindings, "", replacement);
        expect(p2).not.toBe(p1);
        expect(p3).toBe(p1);
        expect(p4).toBe(p2);
        expect(p5).toBe(p2);
        expect(packedMap).toHaveBeenCalledTimes(1);
        expect(shiftedMap).toHaveBeenCalledTimes(1);
        expect(replacementMap).toHaveBeenCalledTimes(1);
        expect(createRenderPipeline).toHaveBeenCalledTimes(2);
    });

    it("renews bindings, modules, and pipelines after clear without disabling sharing or retraversing immutable layouts", () => {
        clearShaderPipelineCache();
        clearSceneBGLCache();
        enableShaderMaterialPipelineSharing();
        const { engine, createShaderModule, createRenderPipeline } = makeEngine();
        const material = makeMaterial();
        const firstBindings = getOrCreateShaderPipelineBindings(engine, material);
        const layouts = firstBindings.vertexBuffers;
        const layoutMap = vi.spyOn(layouts, "map");
        const firstPipeline = getOrCreateShaderPipeline(engine, signature, material, firstBindings);

        clearShaderPipelineCache();
        const nextBindings = getOrCreateShaderPipelineBindings(engine, material);
        const nextPipeline = getOrCreateShaderPipeline(engine, signature, material, nextBindings, "", layouts);
        const late = prepare(engine, makeMaterial(), layouts);

        expect(nextBindings).not.toBe(firstBindings);
        expect(nextPipeline).not.toBe(firstPipeline);
        expect(late.bindings).toBe(nextBindings);
        expect(late.pipeline).toBe(nextPipeline);
        expect(layoutMap).toHaveBeenCalledTimes(1);
        expect(createShaderModule).toHaveBeenCalledTimes(4);
        expect(createRenderPipeline).toHaveBeenCalledTimes(2);
    });
});
