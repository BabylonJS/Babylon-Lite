import { SS } from "../../engine/gpu-flags.js";
import type { EngineContext } from "../../engine/engine.js";
import type { RenderTargetSignature } from "../../engine/render-target.js";
import { targetSignatureKey } from "../../engine/render-target-signature.js";
import { getSceneBindGroupLayout } from "../../render/scene-helpers.js";
import { SCENE_UBO_WGSL } from "../../shader/scene-uniforms.js";
import { computeUboLayout } from "../../shader/ubo-layout.js";
import type { UboField, UboSpec } from "../../shader/fragment-types.js";
import type { ShaderMaterial } from "./shader-material.js";
import { _isShaderSystemUniform } from "./shader-system-dependencies.js";
import type { ResolvedStencil } from "../stencil-state.js";
import type { StencilState } from "../material.js";
import { _getAlphaToCoverageResolver } from "../../render/alpha-to-coverage-hook.js";
import { wgsl, type WgslSource } from "../../shader/wgsl.js";
import { _attributeInfo, _attributeLayout, _getShaderVbSupport } from "./shader-vb-support.js";
import { retireGpuResources } from "../../engine/gpu-resource-retirement.js";
import { _rightHanded } from "#coordinate-system";

/** Stencil resolver, installed only by `enableMaterialStencil`. Module-local with a single exported setter:
 *  when `enableMaterialStencil` is absent from the bundle the setter tree-shakes, the bundler proves this is
 *  always null, and every stencil branch below folds away — stencil-free Shader scenes stay byte-identical. */
let _stencilResolver: ((stencil: StencilState) => ResolvedStencil) | null = null;
/** @internal Install the stencil resolver into the Shader pipeline (called by `enableMaterialStencil`). */
export function _installShaderStencilResolver(resolve: (stencil: StencilState) => ResolvedStencil): void {
    _stencilResolver = resolve;
}

/** Optional ShaderMaterial prelude extension installed only by `enableShaderMaterialInstanceWorld`. */
let _finalWorldResolver: ((material: ShaderMaterial, instanced: boolean) => WgslSource | undefined) | null = null;
/** @internal Install the opt-in ShaderMaterial final-world helper resolver. */
export function _installShaderFinalWorldResolver(resolve: (material: ShaderMaterial, instanced: boolean) => WgslSource | undefined): void {
    _finalWorldResolver = resolve;
}

/** Optional ShaderMaterial prelude extension installed only by `enableShaderMaterialFinalColor`. */
let _finalColorResolver: ((material: ShaderMaterial, hasInstanceColor: boolean) => WgslSource | undefined) | null = null;
/** @internal Install the opt-in ShaderMaterial final-color helper resolver. */
export function _installShaderFinalColorResolver(resolve: (material: ShaderMaterial, hasInstanceColor: boolean) => WgslSource | undefined): void {
    _finalColorResolver = resolve;
}

interface ShaderExternalTexturePipelineResolver {
    layout(entries: GPUBindGroupLayoutEntry[], nextBinding: number, visibility: GPUShaderStageFlags, material: ShaderMaterial): number;
    prelude(source: WgslSource, nextBinding: number, material: ShaderMaterial): readonly [source: WgslSource, nextBinding: number];
}

let _externalTextureResolver: ShaderExternalTexturePipelineResolver | null = null;
let _sharedPipelineCache: ((device: GPUDevice, material: ShaderMaterial) => void) | null = null;

/** @internal Seam installed by enableShaderMaterialPipelineSharing; all sharing semantics live in the seam. */
export function _setSharedShaderPipelineCache(seam: ((device: GPUDevice, material: ShaderMaterial) => void) | null): void {
    _sharedPipelineCache = seam;
}

/** @internal Install the external-texture pipeline operations on explicit binding API use. */
export function _installShaderExternalTexturePipelineResolver(resolver: ShaderExternalTexturePipelineResolver): void {
    _externalTextureResolver = resolver;
}

export interface ShaderPipelineBindings {
    readonly group1BGL: GPUBindGroupLayout;
    readonly systemSpec: UboSpec;
    readonly customSpec: UboSpec | null;
    readonly vertexBuffers: readonly GPUVertexBufferLayout[];
    readonly pipelines: Map<string, GPURenderPipeline>;
    /** @internal Async creations in flight, allocated only by the opt-in preparer. */
    _P?: Map<string, Promise<GPURenderPipeline>>;
    /** @internal */
    readonly _pipelineLayout: GPUPipelineLayout;
}

/** @internal Optional cross-material cache, installed only for groups with multiple ShaderMaterials. */
export interface ShaderPipelineCache {
    readonly generation: number;
    getBindings(material: ShaderMaterial): ShaderPipelineBindings | undefined;
    setBindings(material: ShaderMaterial, bindings: ShaderPipelineBindings): void;
    getModule(device: GPUDevice, code: string, label: string): { readonly id: number; readonly module: GPUShaderModule };
    /** @internal */
    _getModules(
        device: GPUDevice,
        material: ShaderMaterial,
        bindings: ShaderPipelineBindings,
        key: string,
        label: string,
        createCodes: () => readonly [vertex: string, fragment: string | null]
    ): readonly [{ readonly id: number; readonly module: GPUShaderModule }, { readonly id: number; readonly module: GPUShaderModule } | null];
    getPipelineKey(
        sig: RenderTargetSignature,
        variantKey: string,
        vertexModuleId: number,
        fragmentModuleId: number,
        vertexBuffers: readonly GPUVertexBufferLayout[],
        material: ShaderMaterial,
        stencilKey: string
    ): string;
}

interface ShaderMaterialPipelineState extends ShaderMaterial {
    readonly source?: ShaderMaterial;
    _shaderDevice?: GPUDevice;
    _shaderBindings?: ShaderPipelineBindings;
    _shaderCustomSpec?: UboSpec | null;
    _shaderCacheGeneration?: number;
}

export function getOrCreateShaderPipelineBindings(engine: EngineContext, material: ShaderMaterial): ShaderPipelineBindings {
    if (material._externalTextureDecls?.length && !_externalTextureResolver) {
        throw new Error("ShaderMaterial external textures require setShaderExternalTexture before pipeline preparation.");
    }
    const state = material as ShaderMaterialPipelineState;
    _sharedPipelineCache?.(engine._device, material);
    const cache = state._shaderPipelineCache;
    if (state._shaderBindings && state._shaderDevice === engine._device && state._shaderCacheGeneration === cache?.generation) {
        return state._shaderBindings;
    }

    let bindings = cache?.getBindings(material);
    if (!bindings) {
        const systemFields: UboField[] = [];
        const customFields: UboField[] = [];
        for (const uniform of material.uniformDecls) {
            (_isShaderSystemUniform(uniform.name) ? systemFields : customFields).push({ _name: uniform.name, _type: uniform.type });
        }
        const systemSpec = computeUboLayout(systemFields.length > 0 ? systemFields : [{ _name: "_pad", _type: "vec4<f32>" }]);
        const customSpec = customFields.length > 0 ? computeUboLayout(customFields) : null;
        const group1BGL = engine._device.createBindGroupLayout({
            label: "shader-material-group1",
            entries: buildBindGroupLayoutEntries(material, customSpec !== null),
        });
        const vbSupport = _getShaderVbSupport();
        bindings = {
            group1BGL,
            systemSpec,
            customSpec,
            vertexBuffers: vbSupport ? vbSupport._layouts(material) : material.attributes.map(_attributeLayout),
            pipelines: new Map(),
            _pipelineLayout: engine._device.createPipelineLayout({ bindGroupLayouts: [getSceneBindGroupLayout(engine), group1BGL] }),
        };
        cache?.setBindings(material, bindings);
    }

    const buffer = state._shaderCustomUbo;
    if (state.source && buffer && buffer !== state.source._shaderCustomUbo) {
        retireGpuResources(state._shaderCustomEngine ?? engine, () => buffer.destroy());
    }
    state._shaderDevice = engine._device;
    state._shaderCacheGeneration = cache?.generation;
    state._shaderBindings = bindings;
    state._shaderCustomSpec = bindings.customSpec;
    state._shaderCustomUbo = state._shaderCustomData = state._shaderCustomBytes = null;
    state._shaderCustomVersion = -1;
    state._shaderCustomEngine = undefined;
    return bindings;
}

export function getOrCreateShaderPipeline(
    engine: EngineContext,
    sig: RenderTargetSignature,
    material: ShaderMaterial,
    bindings: ShaderPipelineBindings,
    variantKey = "",
    vertexBuffers: readonly GPUVertexBufferLayout[] = bindings.vertexBuffers,
    instanceAttrs = ""
): GPURenderPipeline {
    // `variantKey`, `vertexBuffers` and `instanceAttrs` default to the
    // non-instanced pipeline — byte-for-byte identical behaviour to before
    // instancing existed. The dynamically-imported thin-instance module is the
    // only caller that passes non-default values, so no instancing logic runs
    // for non-instanced scenes.
    const stencil = _resolveShaderPipelineStencil(material);
    const alphaToCoverageResolver = _getAlphaToCoverageResolver();
    const alphaToCoverage = sig._sampleCount > 1 && !!alphaToCoverageResolver?.(material);
    if (alphaToCoverage) {
        variantKey += ":a2c";
    }
    const device = engine._device;
    const cache = (material as ShaderMaterialPipelineState)._shaderPipelineCache;
    const wantsFragment = !!sig._colorFormat || material.depthOnlyFragment;
    const label = material.name ?? "shader";
    let key = _simpleShaderPipelineKey(sig, variantKey, stencil);
    if (!cache) {
        const cached = bindings.pipelines.get(key);
        if (cached) {
            return cached;
        }
    }
    let vertModule: GPUShaderModule;
    let fragModule: GPUShaderModule | null;
    if (cache) {
        // Thin-instance matrices add one layout; the optional RGBA stream adds a second.
        const withInstanceColor = vertexBuffers.length > bindings.vertexBuffers.length + 1;
        // Separator-safe key: each component is JSON-encoded so a "|" inside a variant or attribute list cannot collide.
        const memoKey = JSON.stringify([variantKey, instanceAttrs, withInstanceColor, wantsFragment]);
        const resolved = cache._getModules(device, material, bindings, memoKey, label, () => {
            const basePrelude = buildShaderPrelude(material, bindings.systemSpec, bindings.customSpec, instanceAttrs);
            const finalColor = _finalColorResolver?.(material, withInstanceColor);
            const prelude = finalColor ? wgsl`${basePrelude}${finalColor}` : basePrelude;
            return [`${prelude}\n${material.vertexSource}`, wantsFragment ? `${prelude}\n${material.fragmentSource}` : null];
        });
        key = cache.getPipelineKey(sig, variantKey, resolved[0].id, resolved[1]?.id ?? 0, vertexBuffers, material, stencil?._key ?? "");
        const cached = bindings.pipelines.get(key);
        if (cached) {
            return cached;
        }
        vertModule = resolved[0].module;
        fragModule = resolved[1]?.module ?? null;
    } else {
        const basePrelude = buildShaderPrelude(material, bindings.systemSpec, bindings.customSpec, instanceAttrs);
        const finalColor = _finalColorResolver?.(material, vertexBuffers.length > bindings.vertexBuffers.length + 1);
        const prelude = finalColor ? wgsl`${basePrelude}${finalColor}` : basePrelude;
        vertModule = device.createShaderModule({ label: `${label}-vertex`, code: wgsl`${prelude}\n${material.vertexSource}` });
        fragModule = wantsFragment ? device.createShaderModule({ label: `${label}-fragment`, code: wgsl`${prelude}\n${material.fragmentSource}` }) : null;
    }
    let colorTarget: GPUColorTargetState | null = null;
    if (sig._colorFormat) {
        colorTarget = { format: sig._colorFormat };
        // Explicit blending replaces the default state, including for otherwise opaque materials.
        if (material.blend) {
            colorTarget.blend = material.blend;
        } else if (material.needAlphaBlending) {
            const dstFactor: GPUBlendFactor = material.blendMode === "additive" ? "one" : "one-minus-src-alpha";
            colorTarget.blend = {
                color: { srcFactor: "src-alpha", dstFactor, operation: "add" },
                alpha: { srcFactor: "one", dstFactor, operation: "add" },
            };
        }
    }

    const pipeline = device.createRenderPipeline({
        label: `${label}-pipeline`,
        layout: bindings._pipelineLayout,
        vertex: { module: vertModule, entryPoint: "mainVertex", buffers: vertexBuffers as GPUVertexBufferLayout[] },
        ...(fragModule ? { fragment: { module: fragModule, entryPoint: "mainFragment", targets: colorTarget ? [colorTarget] : [] } } : {}),
        ...(sig._depthStencilFormat
            ? {
                  depthStencil: {
                      format: sig._depthStencilFormat,
                      // The target's declared depth convention wins over the material default: a depth-only
                      // caster authored for the forward-Z shadow map ("less-equal") must still depth-test
                      // correctly when drawn into a reverse-Z camera depth prepass that declares
                      // "greater-equal" — otherwise every fragment fails against the 0-cleared buffer.
                      depthCompare: sig._depthCompare ?? material.depthCompare,
                      // material.depthWrite is authoritative: the material factory already defaults
                      // blended materials to false, and an explicit depthWrite on a blended material
                      // (a volume/veil publishing its fragment depth) must be honoured here.
                      depthWriteEnabled: material.depthWrite,
                      ...(material.depthBias ? { depthBias: material.depthBias } : {}),
                      ...(material.depthBiasSlopeScale ? { depthBiasSlopeScale: material.depthBiasSlopeScale } : {}),
                      // Pre-baked stencil sub-fields, resolved through the opt-in `_stencilResolver` hook above;
                      // applied only on a stencil-capable target — a material reused in the depth32float
                      // shadow/depth pass keeps plain depth state (no stencil → no format mismatch). `stencil`
                      // is a local const that folds to null in stencil-free bundles, so this branch disappears.
                      ...(stencil && sig._depthStencilFormat.includes("stencil") ? stencil._desc : {}),
                  },
              }
            : {}),
        multisample: alphaToCoverage ? { count: sig._sampleCount, alphaToCoverageEnabled: true } : { count: sig._sampleCount },
        // WebGPU defaults an omitted topology to triangle-list.
        primitive: {
            topology: material._topology,
            cullMode: material.backFaceCulling ? "back" : "none",
            // Right-handed: procedural geometry is wound "cw" behind the mirroring view matrix; glTF
            // geometry keeps its own winding, which its renderables key as "|ccw".
            ...(_rightHanded && { frontFace: (variantKey.includes("|ccw") ? "ccw" : "cw") as GPUFrontFace }),
        },
    });
    bindings.pipelines.set(key, pipeline);
    return pipeline;
}

/** @internal Resolve only the variant suffix needed for pre-module async deduplication. */
/** @internal Resolve the optional stencil state used by pipeline preparation and draws. */
export function _resolveShaderPipelineStencil(material: ShaderMaterial): ResolvedStencil | null {
    return material.stencil && _stencilResolver ? _stencilResolver(material.stencil) : null;
}

/** @internal Build the per-material pipeline key when no cross-material cache is installed. */
export function _simpleShaderPipelineKey(sig: RenderTargetSignature, variantKey: string, stencil: ResolvedStencil | null): string {
    return `${targetSignatureKey(sig)}${variantKey}${stencil ? `:${stencil._key}` : ""}`;
}

export function _resolveShaderPipelineVariantKey(sig: RenderTargetSignature, material: ShaderMaterial, variantKey: string): string {
    const alphaToCoverageResolver = _getAlphaToCoverageResolver();
    return sig._sampleCount > 1 && !!alphaToCoverageResolver?.(material) ? `${variantKey}:a2c` : variantKey;
}

function buildBindGroupLayoutEntries(material: ShaderMaterial, hasCustomUbo: boolean): GPUBindGroupLayoutEntry[] {
    // Local (not module-level): reading the WebGPU flag globals must be deferred until
    // first device/pipeline use so importing the engine never requires them to exist.
    const SHADER_STAGE_ALL = SS.VERTEX | SS.FRAGMENT;
    const entries: GPUBindGroupLayoutEntry[] = [{ binding: 0, visibility: SHADER_STAGE_ALL, buffer: { type: "uniform" } }];
    let nextBinding = 1;
    if (hasCustomUbo) {
        entries.push({ binding: nextBinding++, visibility: SHADER_STAGE_ALL, buffer: { type: "uniform" } });
    }
    for (const sampler of material.samplerDecls) {
        const isArray = sampler.viewDimension === "2d-array";
        const sampleType = sampler.comparison === true ? "depth" : (sampler.sampleType ?? "float");
        entries.push({
            binding: nextBinding++,
            visibility: SHADER_STAGE_ALL,
            texture: {
                sampleType,
                viewDimension: isArray ? "2d-array" : "2d",
            },
        });
        entries.push({
            binding: nextBinding++,
            visibility: SHADER_STAGE_ALL,
            sampler: { type: sampler.comparison === true ? "comparison" : sampleType === "float" ? "filtering" : "non-filtering" },
        });
    }
    nextBinding = _externalTextureResolver?.layout(entries, nextBinding, SHADER_STAGE_ALL, material) ?? nextBinding;
    for (const _storage of material.storageBufferDecls) {
        entries.push({
            binding: nextBinding++,
            visibility: SHADER_STAGE_ALL,
            buffer: { type: "read-only-storage" },
        });
    }
    return entries;
}

function buildShaderPrelude(material: ShaderMaterial, systemSpec: UboSpec, customSpec: UboSpec | null, instanceAttrs = ""): string {
    let source = wgsl`${SCENE_UBO_WGSL}
struct ShaderSystemUniforms {
${systemSpec._structBody}
}
@group(1) @binding(0) var<uniform> shaderSystem: ShaderSystemUniforms;
`;
    if (customSpec) {
        source = wgsl`${source}struct ShaderUniforms {
${customSpec._structBody}
}
@group(1) @binding(1) var<uniform> shaderUniforms: ShaderUniforms;
`;
    }
    let nextBinding = customSpec ? 2 : 1;
    for (const sampler of material.samplerDecls) {
        const isArray = sampler.viewDimension === "2d-array";
        const isDepth = sampler.comparison === true || sampler.sampleType === "depth";
        const texType = isDepth ? (isArray ? "texture_depth_2d_array" : "texture_depth_2d") : isArray ? "texture_2d_array<f32>" : "texture_2d<f32>";
        const samplerType = sampler.comparison === true ? "sampler_comparison" : "sampler";
        source = wgsl`${source}@group(1) @binding(${nextBinding++}) var ${sampler.name}: ${texType};
@group(1) @binding(${nextBinding++}) var ${sampler.name}Sampler: ${samplerType};
`;
    }
    [source, nextBinding] = _externalTextureResolver?.prelude(source, nextBinding, material) ?? [source, nextBinding];
    for (const storage of material.storageBufferDecls) {
        source = wgsl`${source}@group(1) @binding(${nextBinding++}) var<storage, read> ${storage.name}: ${storage.type};
`;
    }
    for (const define of material.defines) {
        source = wgsl`${source}const ${define.name}: ${typeof define.value === "boolean" ? "bool" : "f32"} = ${formatDefineValue(define.value)};
`;
    }
    source = wgsl`${source}struct VertexInput {
`;
    const vbSupport = _getShaderVbSupport();
    for (let i = 0; i < material.attributes.length; i++) {
        const attr = material.attributes[i]!;
        source = wgsl`${source}@location(${i}) ${attr}: ${vbSupport?._wgslType(material, attr) ?? _attributeInfo(attr)._type},
`;
    }
    source = wgsl`${source}${instanceAttrs}`;
    source = wgsl`${source}};
`;
    const finalWorld = _finalWorldResolver?.(material, instanceAttrs !== "");
    if (finalWorld) {
        source = wgsl`${source}${finalWorld}`;
    }
    return source;
}

function formatDefineValue(value: boolean | number): string {
    if (typeof value === "boolean") {
        return value ? "true" : "false";
    }
    if (Number.isInteger(value)) {
        return `${value}.0`;
    }
    return String(value);
}
