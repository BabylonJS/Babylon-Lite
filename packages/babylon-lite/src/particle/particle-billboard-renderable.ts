import { F32 } from "../engine/typed-arrays.js";
import type { EngineContext } from "../engine/engine.js";
import type { Renderable } from "../render/renderable.js";
import { getSceneBindGroupLayout } from "../render/scene-helpers.js";
import { createEmptyUniformBuffer } from "../resource/empty-uniform-buffer.js";
import type { buildBillboardRenderable } from "../sprite/billboard-renderable.js";
import type { BillboardCustomShader } from "../sprite/billboard-custom-shader.js";
import {
    BILLBOARD_SYSTEM_UBO_BYTES,
    buildBillboardSystemUbo,
    createBillboardPipelineCache,
    createBillboardSystemBindGroup,
    getOrCreateBillboardPipeline,
    resetBillboardPipelineCache,
    writeBillboardSystemUboIfDirty,
} from "../sprite/billboard-pipeline.js";
import type { BillboardSpriteSystem, FacingBillboardSpriteSystem } from "../sprite/billboard-sprite.js";
import { createParticleBlend } from "./particle-blend.js";
import { getParticleShaderVariants } from "./particle-shader.js";

const EMPTY_PARAMS: readonly number[] = [];

/** @internal Draw `billboard` with the Multiply variant of its particle shader (see `particle-shader.ts`), before the
 *  generic billboard builder runs. */
export function attachParticleMultiplyShader(billboard: FacingBillboardSpriteSystem): void {
    (billboard as { _customShader?: BillboardCustomShader })._customShader = getParticleShaderVariants(billboard)[1];
    billboard.shaderParams = undefined;
}

/** Build a billboard renderable with an optional second Add pass for MultiplyAdd. */
export function buildParticleBlendBillboardRenderable(
    engine: EngineContext,
    billboard: FacingBillboardSpriteSystem,
    buildBase: typeof buildBillboardRenderable
): { renderable: Renderable; dispose: () => void } {
    const system = billboard as FacingBillboardSpriteSystem;
    // The Add pass draws the ordinary variant of the same particle shader, with the system's render settings.
    const addShader = getParticleShaderVariants(system)[0];
    const addSystem = { ...system, blendMode: createParticleBlend(2), _customShader: addShader, shaderParams: undefined } as BillboardSpriteSystem;
    const built = buildBase(engine, system);
    if (system.blendMode._particlePasses !== 2) {
        return built;
    }

    const pipelineCache = createBillboardPipelineCache();
    // The base renderable owns its UBO privately; keep this second buffer inside the optional mode-4 chunk.
    const uniformBuffer = createEmptyUniformBuffer(engine, BILLBOARD_SYSTEM_UBO_BYTES, "particle-add-billboard-system-ubo");
    const addFx = addShader._createLayerFx(engine, "particle-add-billboard");
    const bindGroups = new Map<GPURenderPipeline, GPUBindGroup>();
    const scratchUbo = new F32(BILLBOARD_SYSTEM_UBO_BYTES / 4);
    const lastUbo = new F32(BILLBOARD_SYSTEM_UBO_BYTES / 4);
    const bindMultiply = built.renderable.bind;
    let uboUploaded = false;
    let disposed = false;

    built.renderable.bind = (bindEngine, target) => {
        if (!target._depthStencilFormat) {
            throw new Error("BillboardSpriteSystem requires a depth-stencil render target.");
        }
        const primary = bindMultiply(bindEngine, target);
        const sampleCount = target._sampleCount === 1 ? 1 : 4;
        const addPipeline = getOrCreateBillboardPipeline(
            bindEngine,
            pipelineCache,
            target._colorFormat!,
            sampleCount,
            addSystem,
            target._depthStencilFormat,
            getSceneBindGroupLayout(bindEngine),
            target._depthCompare ?? "greater-equal"
        );
        let addBindGroup = bindGroups.get(addPipeline);
        if (!addBindGroup) {
            addBindGroup = createBillboardSystemBindGroup(bindEngine, addPipeline, addSystem, uniformBuffer, addFx);
            bindGroups.set(addPipeline, addBindGroup);
        }
        return {
            renderable: built.renderable,
            pipeline: primary.pipeline,
            update(context) {
                primary.update?.(context);
                buildBillboardSystemUbo(system, scratchUbo);
                writeBillboardSystemUboIfDirty(bindEngine._device, uniformBuffer, scratchUbo, lastUbo, !uboUploaded);
                uboUploaded = true;
                // The Add pass reads its own copy of the particle directions, for the modes that use them.
                if (system.visible && system.count > 0) {
                    addFx?.update(EMPTY_PARAMS, 0);
                }
            },
            draw(pass, drawEngine) {
                const primaryDraws = primary.draw(pass, drawEngine);
                if (primaryDraws === 0) {
                    return 0;
                }
                pass.setPipeline(addPipeline);
                pass.setBindGroup(1, addBindGroup);
                pass.drawIndexed(6, system.count, 0, 0, 0);
                // The render task caches `primary.pipeline`; restore it after this hidden second pass.
                pass.setPipeline(primary.pipeline);
                return primaryDraws + 1;
            },
        };
    };

    return {
        renderable: built.renderable,
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            built.dispose();
            uniformBuffer.destroy();
            addFx?.destroy();
            bindGroups.clear();
            resetBillboardPipelineCache(pipelineCache);
        },
    };
}
