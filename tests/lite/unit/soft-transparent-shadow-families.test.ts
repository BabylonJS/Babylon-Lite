import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine";
import type { RenderTargetSignature } from "../../../packages/babylon-lite/src/engine/render-target";
import type { MaterialView } from "../../../packages/babylon-lite/src/material/material";
import type { Mesh } from "../../../packages/babylon-lite/src/mesh/mesh";
import { createTransformNode } from "../../../packages/babylon-lite/src/scene/transform-node";
import { createSceneContext } from "../../../packages/babylon-lite/src/scene/scene";
import type { SceneContext } from "../../../packages/babylon-lite/src/scene/scene-core";
import { clearSceneBGLCache } from "../../../packages/babylon-lite/src/render/scene-helpers";
import { createStandardMaterial } from "../../../packages/babylon-lite/src/material/standard/create-standard-material";
import type { Texture2D } from "../../../packages/babylon-lite/src/texture/texture-2d";
import type { StandardMaterialProps } from "../../../packages/babylon-lite/src/material/standard/standard-material";
import { createStandardNoColorMaterialView } from "../../../packages/babylon-lite/src/material/standard/no-color-view";
import { createStandardEsmShadowMaterialView } from "../../../packages/babylon-lite/src/material/standard/esm-shadow-view";
import { setStandardSoftTransparentShadow } from "../../../packages/babylon-lite/src/material/standard/set-std-soft-transparent-shadow";
import { clearStandardPipelineCache } from "../../../packages/babylon-lite/src/material/standard/standard-pipeline";
import { _installStdMaterialVariantKey, _stdMaterialVariantKey } from "../../../packages/babylon-lite/src/material/standard/standard-flags";
import { buildStandardMeshRenderables } from "../../../packages/babylon-lite/src/material/standard/standard-renderable";
import { createBuildState } from "../../../packages/babylon-lite/src/material/node/node-emitter";
import { createNodeEsmShadowMaterialView } from "../../../packages/babylon-lite/src/material/node/esm-shadow-view";
import { createNodeNoColorMaterialView } from "../../../packages/babylon-lite/src/material/node/no-color-view";
import type { NodeMaterial } from "../../../packages/babylon-lite/src/material/node/node-material";
import { compileNodePipeline } from "../../../packages/babylon-lite/src/material/node/node-pipeline";
import { buildNodeMeshRenderables } from "../../../packages/babylon-lite/src/material/node/node-renderable";
import { setNodeSoftTransparentShadow } from "../../../packages/babylon-lite/src/material/node/set-node-soft-transparent-shadow";
import { NODE_GEOMETRY_OUTPUT } from "../../../packages/babylon-lite/src/material/node/node-flags";
import { createMaterialView } from "../../../packages/babylon-lite/src/material/material-view";

const compact = (source: string): string => source.replace(/\s+/g, "");
const noColor = { _colorFormat: undefined, _depthStencilFormat: "depth32float", _sampleCount: 1 } as unknown as RenderTargetSignature;
const esmColor = { _colorFormat: "rgba16float", _depthStencilFormat: "depth32float", _sampleCount: 1 } as RenderTargetSignature;
const colour = { _colorFormat: "rgba8unorm", _depthStencilFormat: "depth24plus", _sampleCount: 1 } as RenderTargetSignature;
const DITHER = "_s1*16u+_s2*4u+_s4";

function makeDevice() {
    const createShaderModule = vi.fn((descriptor: GPUShaderModuleDescriptor) => descriptor);
    const device = {
        createBindGroupLayout: vi.fn((descriptor) => descriptor),
        createPipelineLayout: vi.fn((descriptor) => descriptor),
        createBindGroup: vi.fn((descriptor) => descriptor),
        createShaderModule,
        createRenderPipeline: vi.fn((descriptor) => descriptor),
        createSampler: vi.fn((descriptor) => descriptor),
        createTexture: vi.fn(() => ({ createView: vi.fn(() => ({})), destroy: vi.fn() })),
        createBuffer: vi.fn((descriptor: GPUBufferDescriptor) => ({
            size: descriptor.size,
            destroy: vi.fn(),
            getMappedRange: () => new ArrayBuffer(Number(descriptor.size)),
            unmap: vi.fn(),
        })),
        queue: { writeBuffer: vi.fn(), writeTexture: vi.fn() },
        limits: { maxTextureDimension2D: 8192 },
    } as unknown as GPUDevice;
    return { device, createShaderModule };
}

beforeEach(() => {
    clearStandardPipelineCache();
    clearSceneBGLCache();
});

describe("Standard soft transparent shadows", () => {
    const views = [
        ["no-colour", createStandardNoColorMaterialView, noColor],
        ["ESM", (material: StandardMaterialProps) => createStandardEsmShadowMaterialView(material, {} as GPUBuffer), esmColor],
    ] as const;

    /** Fragment WGSL of the pass `makeView` of `material` compiles into, built through the real group closure. */
    function fragmentOf(
        scene: SceneContext,
        createShaderModule: ReturnType<typeof vi.fn>,
        material: StandardMaterialProps,
        makeView: ((material: StandardMaterialProps) => MaterialView) | null,
        signature: RenderTargetSignature
    ): string {
        const mesh = Object.assign(createTransformNode("soft-shadow"), {
            material,
            visible: true,
            receiveShadows: false,
            _gpu: { positionBuffer: {}, normalBuffer: {}, uvBuffer: {}, indexBuffer: {}, indexCount: 3, indexFormat: "uint16" },
        }) as unknown as Mesh;
        scene._groups.set(material._buildGroup, [mesh]);
        const { rebuildSingle } = buildStandardMeshRenderables(scene, [mesh], {});
        createShaderModule.mockClear();
        rebuildSingle!(scene, mesh, makeView?.(material)).bind(scene.surface.engine, signature);
        return compact((createShaderModule.mock.calls.at(-1)![0] as GPUShaderModuleDescriptor).code);
    }

    function setup() {
        const { device, createShaderModule } = makeDevice();
        const engine = { _device: device, _disposables: [], canvas: { width: 64, height: 64 }, format: "rgba8unorm", msaaSamples: 1 } as unknown as EngineContext;
        Object.assign(engine, { engine });
        return { scene: createSceneContext(engine, { defaultRenderTask: false }), createShaderModule };
    }

    it.each(views)("dithers the opted-in material's %s shadow pass by its alpha, after alpha is final", (_name, makeView, signature) => {
        const { scene, createShaderModule } = setup();
        const material = createStandardMaterial();
        material.alpha = 0.5;
        setStandardSoftTransparentShadow(material);
        const code = fragmentOf(scene, createShaderModule, material, makeView, signature);
        expect(code).toContain(`if(f32(${DITHER})>=alpha*64.0){discard;}`);
        expect(code.indexOf("varalpha=")).toBeLessThan(code.indexOf("let_s1="));
    });

    it.each(views)("keeps an ordinary material's %s pass undithered even after another one opted in", (_name, makeView, signature) => {
        const { scene, createShaderModule } = setup();
        const optedIn = createStandardMaterial();
        setStandardSoftTransparentShadow(optedIn);
        const plain = createStandardMaterial();
        expect(fragmentOf(scene, createShaderModule, optedIn, makeView, signature)).toContain(DITHER);
        expect(fragmentOf(scene, createShaderModule, plain, makeView, signature)).not.toContain(DITHER);
    });

    it.each(views)("scales the %s dither by the diffuse texture alpha when there is one", (_name, makeView, signature) => {
        const { scene, createShaderModule } = setup();
        const material = createStandardMaterial();
        material.diffuseTexture = { texture: { createView: () => ({}), destroy: vi.fn() }, view: {}, sampler: {}, width: 1, height: 1 } as unknown as Texture2D;
        setStandardSoftTransparentShadow(material);
        expect(fragmentOf(scene, createShaderModule, material, makeView, signature)).toContain(`if(f32(${DITHER})>=alpha*_ds.a*64.0){discard;}`);
    });

    it("composes its shader identity with other variant-key resolvers, once each", () => {
        const optedIn = createStandardMaterial();
        setStandardSoftTransparentShadow(optedIn);
        const other = (): string => ":other";
        _installStdMaterialVariantKey(other);
        _installStdMaterialVariantKey(other);
        setStandardSoftTransparentShadow(createStandardMaterial());
        expect(_stdMaterialVariantKey!(optedIn)).toMatch(/^(:sts:other|:other:sts)$/);
        expect(_stdMaterialVariantKey!(createStandardMaterial())).toBe(":other");
    });

    it("does not dither the opted-in material's own colour pass", () => {
        const { scene, createShaderModule } = setup();
        const material = createStandardMaterial();
        setStandardSoftTransparentShadow(material);
        expect(fragmentOf(scene, createShaderModule, material, null, colour)).not.toContain(DITHER);
    });
});

describe("Node soft transparent shadows", () => {
    function nodeFixture() {
        const { device, createShaderModule } = makeDevice();
        const engine = { _device: device, format: "rgba8unorm", msaaSamples: 1 } as unknown as EngineContext;
        const state = createBuildState();
        state.vertexAttributes.push({ _name: "position", _type: "vec3<f32>", _gpuFormat: "float32x3", _arrayStride: 12 });
        const vertex = "_NME_VTX_OUTPUT_ = meshU.world * vec4<f32>(in.position, 1.0);";
        const fragment = "_NME_FRAG_OUTPUT_ = vec4<f32>(1.0, 1.0, 1.0, 0.5);";
        const compile = compileNodePipeline(state, vertex, fragment, { _engine: engine, _format: engine.format, _msaaSamples: 1 });
        const material = {
            _compile: compile,
            _state: state,
            _graph: { backFaceCulling: true },
            _vertexBody: vertex,
            _fragmentBody: fragment,
            _vertexAttrNames: ["position"],
            _renderFeatures: { features: 0 },
            _needsAlphaBlending: true,
            _uniformValues: new Map(),
            _uboDirty: false,
            _shadowGenerators: [],
        } as unknown as NodeMaterial;
        const mesh = {
            material,
            children: [],
            worldMatrix: new Float32Array(16),
            worldMatrixVersion: 0,
            _gpu: { positionBuffer: {}, indexBuffer: {}, indexCount: 3, indexFormat: "uint32" },
        } as unknown as Mesh;
        const scene = { surface: { engine }, lights: [], _disposables: [] } as unknown as SceneContext;
        return { engine, scene, mesh, material, createShaderModule };
    }

    const nodeViews = [
        ["no-colour", (material: NodeMaterial) => createNodeNoColorMaterialView(material)],
        ["ESM", (material: NodeMaterial) => createNodeEsmShadowMaterialView(material, {} as GPUBuffer)],
    ] as const;

    function shaderOf(optIn: boolean, makeView: (material: NodeMaterial) => MaterialView | NodeMaterial): string {
        const { engine, scene, mesh, material, createShaderModule } = nodeFixture();
        if (optIn) {
            setNodeSoftTransparentShadow(material);
        }
        const result = buildNodeMeshRenderables(scene, [mesh], makeView(material) as NodeMaterial, { _lifetimeDisposers: [] });
        result.renderables[0]!.bind(engine, { _sampleCount: 1, _colorFormat: engine.format });
        return compact(createShaderModule.mock.calls.at(-1)![0].code);
    }

    it.each(nodeViews)("dithers the opted-in material's %s shadow pass by the graph's output alpha", (_name, makeView) => {
        const code = shaderOf(true, makeView);
        expect(code).toContain(`if(f32(${DITHER})>=_NME_FRAG_OUTPUT_.a*64.0){discard;}`);
        expect(code.indexOf("_NME_FRAG_OUTPUT_=vec4<f32>(1.0,1.0,1.0,0.5);")).toBeLessThan(code.indexOf("let_s1="));
    });

    it.each(nodeViews)("leaves a material that did not opt in untouched in its %s pass", (_name, makeView) => {
        expect(shaderOf(false, makeView)).not.toContain(DITHER);
    });

    it("does not dither the opted-in material's own colour pass", () => {
        expect(shaderOf(true, (material) => material)).not.toContain(DITHER);
    });

    it("exposes the dither only to the caster views, not to a geometry view", () => {
        const { material } = nodeFixture();
        const plain = material._fragmentBody;
        setNodeSoftTransparentShadow(material);
        expect(material._fragmentBody).toBe(plain);
        expect((createMaterialView(material, { features: NODE_GEOMETRY_OUTPUT }) as unknown as NodeMaterial)._fragmentBody).toBe(plain);
        expect((createNodeNoColorMaterialView(material) as unknown as NodeMaterial)._fragmentBody).toContain("discard");
    });
});
